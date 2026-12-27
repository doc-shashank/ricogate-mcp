'use strict';

const fs = require('fs');
const { execFile } = require('child_process');
const { isSensitiveRelPath, codedError, HttpError } = require('../../security');
const { readTextFileAsync } = require('../../tools/shared/fs-helpers');
const {
  getAllLspSpecs,
  getLspSpecById,
  resolveLanguageIdForFile,
  findMatchingEnabledServer,
  detectWorkspaceLanguagesAsync
} = require('./catalog');
const { createLspInstaller } = require('./installer');
const {
  absPathToUri,
  uriToAbsPath,
  createLspJsonRpcClient
} = require('./jsonrpc-client');

const IDLE_SWEEP_INTERVAL_MS = 60_000;
const POST_EDIT_DIAG_TIMEOUT_MS = 1500;
const POST_EDIT_MAX_DIAGS = 15;

const SEVERITY_LABEL = { 1: 'error', 2: 'warning', 3: 'info', 4: 'hint' };
const SYMBOL_KIND_LABEL = {
  1: 'File', 2: 'Module', 3: 'Namespace', 4: 'Package', 5: 'Class',
  6: 'Method', 7: 'Property', 8: 'Field', 9: 'Constructor', 10: 'Enum',
  11: 'Interface', 12: 'Function', 13: 'Variable', 14: 'Constant',
  15: 'String', 16: 'Number', 17: 'Boolean', 18: 'Array', 19: 'Object',
  20: 'Key', 21: 'Null', 22: 'EnumMember', 23: 'Struct', 24: 'Event',
  25: 'Operator', 26: 'TypeParameter'
};

function sampleProcessRssMbAsync(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return Promise.resolve(null);
  return new Promise((resolve) => {
    if (process.platform === 'win32') {
      execFile(
        'tasklist',
        ['/FI', `PID eq ${pid}`, '/FO', 'CSV', '/NH'],
        { shell: false, windowsHide: true, timeout: 3000, maxBuffer: 64 * 1024 },
        (err, stdout) => {
          if (err || !stdout) return resolve(null);
          const m = stdout.match(/"([\d,]+)\s*K"/i);
          if (!m) return resolve(null);
          const kb = Number.parseInt(m[1].replace(/,/g, ''), 10);
          resolve(Number.isFinite(kb) ? Math.round((kb / 1024) * 10) / 10 : null);
        }
      );
    } else {
      execFile(
        'ps',
        ['-o', 'rss=', '-p', String(pid)],
        { shell: false, timeout: 3000, maxBuffer: 16 * 1024 },
        (err, stdout) => {
          if (err || !stdout) return resolve(null);
          const kb = Number.parseInt(String(stdout).trim(), 10);
          resolve(Number.isFinite(kb) ? Math.round((kb / 1024) * 10) / 10 : null);
        }
      );
    }
  });
}

function formatHoverContents(contents) {
  if (!contents) return '';
  if (typeof contents === 'string') return contents;
  if (Array.isArray(contents)) {
    return contents.map(formatHoverContents).filter(Boolean).join('\n\n');
  }
  if (typeof contents === 'object') {
    if (typeof contents.value === 'string') {
      return contents.language ? `\`\`\`${contents.language}\n${contents.value}\n\`\`\`` : contents.value;
    }
  }
  return '';
}

function flattenDocumentSymbols(symbols, depth = 0, out = [], limit = 200) {
  if (!Array.isArray(symbols)) return out;
  for (const s of symbols) {
    if (out.length >= limit) break;
    if (!s || !s.name) continue;
    const range = s.selectionRange || s.range || s.location?.range;
    const line = range?.start?.line != null ? range.start.line + 1 : 1;
    const kind = SYMBOL_KIND_LABEL[s.kind] || 'Symbol';
    const detail = s.detail ? ` — ${String(s.detail).slice(0, 80)}` : '';
    out.push(`${'  '.repeat(depth)}L${line} [${kind}] ${s.name}${detail}`);
    if (Array.isArray(s.children) && s.children.length) {
      flattenDocumentSymbols(s.children, depth + 1, out, limit);
    }
  }
  return out;
}

function createLspManager({
  ricogateMcpHome,
  backendStore,
  onLog = () => {},
  scheduleDashboardPush = () => {},
  now = Date.now
}) {
  const installer = createLspInstaller({ ricogateMcpHome, backendStore, onLog, scheduleDashboardPush });
  // key: `${workspaceId}::${langId}` -> { workspaceId, langId, client, startingPromise, status, error, rssMb, rssWarning, startedAt }
  const instances = new Map();

  function keyOf(wsId, langId) {
    return `${String(wsId || 'default')}::${String(langId || '').toLowerCase()}`;
  }

  function getLimits() {
    return backendStore?.getState?.()?.lsp?.limits || {
      idleTimeoutMs: 900_000,
      maxPerWorkspace: 2,
      maxGlobal: 4,
      maxRssMb: 0,
      autoRestartOnRss: false
    };
  }

  function isUriSafeInWorkspace(ws, uri) {
    const abs = uriToAbsPath(uri);
    if (!abs || !ws || !ws.pathGuard) return { ok: false, rel: '' };
    let resolved;
    try {
      resolved = ws.pathGuard.resolveInProject(abs);
    } catch {
      return { ok: false, rel: '' };
    }
    const rel = ws.pathGuard.relOf(resolved);
    if (ws.protectSecrets && (isSensitiveRelPath(rel) || ws.pathGuard.isSensitivePath(resolved))) {
      return { ok: false, rel: '' };
    }
    return { ok: true, abs: resolved, rel };
  }

  async function enforceConcurrencyCaps(wsId, excludeKey) {
    const limits = getLimits();
    const runningForWs = [];
    const runningAll = [];
    for (const [k, inst] of instances.entries()) {
      if (k === excludeKey || !inst.client || inst.client.closed) continue;
      runningAll.push({ k, inst });
      if (inst.workspaceId === wsId) runningForWs.push({ k, inst });
    }
    runningForWs.sort((a, b) => (a.inst.client.lastActivityAt || 0) - (b.inst.client.lastActivityAt || 0));
    while (runningForWs.length >= limits.maxPerWorkspace) {
      const victim = runningForWs.shift();
      if (!victim) break;
      onLog('info', `Evicting idle LSP "${victim.inst.langId}" in workspace ${wsId} (maxPerWorkspace=${limits.maxPerWorkspace})`);
      await stopInstance(victim.inst.workspaceId, victim.inst.langId);
    }
    const stillRunning = [...instances.entries()]
      .filter(([k, inst]) => k !== excludeKey && inst.client && !inst.client.closed)
      .sort((a, b) => (a[1].client.lastActivityAt || 0) - (b[1].client.lastActivityAt || 0));
    while (stillRunning.length >= limits.maxGlobal) {
      const [, victim] = stillRunning.shift();
      if (!victim) break;
      onLog('info', `Evicting oldest idle LSP "${victim.langId}" (maxGlobal=${limits.maxGlobal})`);
      await stopInstance(victim.workspaceId, victim.langId);
    }
  }

  async function ensureStarted(ws, langId) {
    if (!ws || !ws.projectRoot || ws.rootMissing) {
      throw codedError('NO_ACTIVE_FOLDER', 'Workspace has no active folder for LSP.');
    }
    const spec = getLspSpecById(backendStore, langId);
    if (!spec) {
      throw codedError('LSP_NOT_CONFIGURED', `Unknown language server "${langId}".`);
    }
    const key = keyOf(ws.id, spec.id);
    const existing = instances.get(key);
    if (existing) {
      if (existing.startingPromise) return await existing.startingPromise;
      if (existing.client && !existing.client.closed) return existing.client;
    }

    const binInfo = await installer.resolveLspBinaryAsync(spec, ws.projectRoot);
    if (!binInfo.path) {
      throw codedError(
        'LSP_NOT_INSTALLED',
        `Language server "${spec.name}" is not installed or found on PATH. Download it or attach a custom path in the Backend → LSP tab.`
      );
    }

    await enforceConcurrencyCaps(ws.id, key);

    const inst = {
      workspaceId: ws.id,
      langId: spec.id,
      client: null,
      startingPromise: null,
      status: 'starting',
      error: '',
      rssMb: null,
      rssWarning: false,
      startedAt: now()
    };
    instances.set(key, inst);
    scheduleDashboardPush('backends');

    const startPromise = (async () => {
      const client = createLspJsonRpcClient({
        command: binInfo.path,
        args: binInfo.args || [],
        cwd: ws.projectRoot,
        rootUri: absPathToUri(ws.projectRoot),
        workspaceName: ws.name || ws.id,
        onLog,
        onExit: ({ code, error }) => {
          if (instances.get(key) === inst) {
            inst.status = error ? 'error' : 'stopped';
            if (error) inst.error = error;
            else if (code && code !== 0) inst.error = `Exited with code ${code}`;
            inst.rssMb = null;
            scheduleDashboardPush('backends');
          }
        },
        onDiagnostics: () => {
          scheduleDashboardPush('backends');
        }
      });
      inst.client = client;
      try {
        await client.start();
        inst.status = 'running';
        inst.error = '';
        inst.startingPromise = null;
        scheduleDashboardPush('backends');
        return client;
      } catch (err) {
        inst.status = 'error';
        inst.error = err.message;
        inst.startingPromise = null;
        try { client.forceKill(); } catch {}
        scheduleDashboardPush('backends');
        throw codedError('LSP_START_FAILED', `Failed to start LSP "${spec.name}": ${err.message}`);
      }
    })();

    inst.startingPromise = startPromise;
    return await startPromise;
  }

  async function stopInstance(wsId, langId) {
    const key = keyOf(wsId, langId);
    const inst = instances.get(key);
    if (!inst) return false;
    instances.delete(key);
    if (inst.client && !inst.client.closed) {
      await inst.client.shutdown().catch(() => { try { inst.client.forceKill(); } catch {} });
    }
    scheduleDashboardPush('backends');
    return true;
  }

  async function restartInstance(ws, langId) {
    await stopInstance(ws.id, langId);
    return await ensureStarted(ws, langId);
  }

  async function stopWorkspace(wsId) {
    const targetPrefix = `${String(wsId || 'default')}::`;
    const stops = [];
    for (const [k, inst] of [...instances.entries()]) {
      if (k.startsWith(targetPrefix)) {
        stops.push(stopInstance(inst.workspaceId, inst.langId));
      }
    }
    await Promise.all(stops);
  }

  function stopAll() {
    if (idleSweepTimer) {
      clearInterval(idleSweepTimer);
      idleSweepTimer = null;
    }
    for (const [, inst] of [...instances.entries()]) {
      if (inst.client) {
        try { inst.client.forceKill(); } catch {}
      }
    }
    instances.clear();
  }

  async function runIdleAndRssSweep() {
    const limits = getLimits();
    const ts = now();
    for (const [k, inst] of [...instances.entries()]) {
      if (!inst.client || inst.client.closed) {
        if (inst.status === 'running') {
          inst.status = 'stopped';
          inst.rssMb = null;
        }
        continue;
      }
      const idleMs = ts - (inst.client.lastActivityAt || inst.startedAt || ts);
      if (limits.idleTimeoutMs > 0 && idleMs >= limits.idleTimeoutMs) {
        onLog('info', `Auto-stopping idle LSP "${inst.langId}" in workspace ${inst.workspaceId} (idle ${Math.round(idleMs / 60000)}m)`);
        await stopInstance(inst.workspaceId, inst.langId);
        continue;
      }
      if (inst.client.pid) {
        const rss = await sampleProcessRssMbAsync(inst.client.pid);
        if (rss !== null && instances.get(k) === inst) {
          inst.rssMb = rss;
          inst.rssWarning = limits.maxRssMb > 0 && rss > limits.maxRssMb;
          if (inst.rssWarning && limits.autoRestartOnRss) {
            onLog('warn', `LSP "${inst.langId}" exceeded RAM cap (${rss} MB > ${limits.maxRssMb} MB) — stopping for clean restart on next use`);
            await stopInstance(inst.workspaceId, inst.langId);
          }
        }
      }
    }
  }

  let idleSweepTimer = setInterval(() => {
    runIdleAndRssSweep().catch(() => {});
  }, IDLE_SWEEP_INTERVAL_MS);
  if (typeof idleSweepTimer.unref === 'function') idleSweepTimer.unref();

  async function syncFileToClientAsync(ws, client, spec, absPath) {
    ws.pathGuard.assertNotSensitive(absPath);
    const rel = ws.pathGuard.relOf(absPath);
    if (ws.protectSecrets && isSensitiveRelPath(rel)) {
      throw codedError('SECRET_GUARD', `Access to sensitive file "${rel}" is blocked by Secret Guard.`);
    }
    const text = await readTextFileAsync(absPath, 2 * 1024 * 1024);
    const languageId = resolveLanguageIdForFile(spec, absPath);
    return { ...client.syncDocument(absPath, languageId, text), text, rel };
  }

  function formatLocationList(ws, rawLocs, limit = 50) {
    const arr = Array.isArray(rawLocs) ? rawLocs : (rawLocs ? [rawLocs] : []);
    const lines = [];
    let filteredOut = 0;
    for (const loc of arr) {
      if (lines.length >= limit) break;
      const uri = loc?.targetUri || loc?.uri || '';
      const range = loc?.targetSelectionRange || loc?.targetRange || loc?.range;
      if (!uri || !range) continue;
      const check = isUriSafeInWorkspace(ws, uri);
      if (!check.ok) {
        filteredOut++;
        continue;
      }
      const l = (range.start?.line ?? 0) + 1;
      const c = (range.start?.character ?? 0) + 1;
      lines.push(`${check.rel}:${l}:${c}`);
    }
    return { lines, filteredOut, total: arr.length };
  }

  async function queryToolActionAsync(ws, args, signal = null) {
    const enabled = Array.isArray(ws?.lspConfig?.enabledServers) ? ws.lspConfig.enabledServers : [];
    if (!enabled.length) {
      throw codedError('LSP_NOT_CONFIGURED', 'No language servers are enabled for this workspace. Enable one in the Backend → LSP tab.');
    }
    const action = String(args.action || '').trim();
    const limit = Number.isInteger(args.limit) ? Math.min(200, Math.max(1, args.limit)) : 50;

    let absPath = '';
    let relPath = '';
    if (args.path) {
      absPath = ws.pathGuard.resolveInProject(args.path);
      ws.pathGuard.assertNotSensitive(absPath);
      relPath = ws.pathGuard.relOf(absPath);
      if (ws.protectSecrets && isSensitiveRelPath(relPath)) {
        throw codedError('SECRET_GUARD', `Access to sensitive file "${relPath}" is blocked by Secret Guard.`);
      }
    }

    const spec = findMatchingEnabledServer(backendStore, enabled, absPath, args.language || '');
    if (!spec) {
      throw codedError(
        'LSP_NOT_CONFIGURED',
        absPath
          ? `No enabled language server handles "${relPath}". Enabled servers: ${enabled.join(', ')}.`
          : `No matching enabled language server found. Enabled servers: ${enabled.join(', ')}.`
      );
    }

    const client = await ensureStarted(ws, spec.id);

    if (action === 'diagnostics') {
      const includeWarnings = !!args.include_warnings;
      const maxSeverity = includeWarnings ? 2 : 1;
      let diagSets = [];
      if (absPath) {
        const synced = await syncFileToClientAsync(ws, client, spec, absPath);
        const rec = await client.waitForDiagnostics(absPath, synced.prevDiagSeq, POST_EDIT_DIAG_TIMEOUT_MS, signal);
        if (rec) diagSets = [rec];
      } else {
        diagSets = client.getDiagnostics(null);
      }
      const outLines = [];
      let errorCount = 0;
      let warningCount = 0;
      for (const rec of diagSets) {
        const check = isUriSafeInWorkspace(ws, rec.uri);
        if (!check.ok) continue;
        for (const d of (rec.diagnostics || [])) {
          const sev = d.severity || 1;
          if (sev === 1) errorCount++;
          else if (sev === 2) warningCount++;
          if (sev > maxSeverity) continue;
          if (outLines.length >= limit) break;
          const line = (d.range?.start?.line ?? 0) + 1;
          const col = (d.range?.start?.character ?? 0) + 1;
          const src = d.source ? `[${d.source}] ` : '';
          const msg = String(d.message || '').replace(/\s+/g, ' ').trim().slice(0, 240);
          outLines.push(`${check.rel}:${line}:${col} ${SEVERITY_LABEL[sev] || 'error'}: ${src}${msg}`);
        }
      }
      const header = `LSP Diagnostics (${spec.name}${relPath ? ` · ${relPath}` : ''}): ${errorCount} error(s), ${warningCount} warning(s)`;
      return {
        text: outLines.length ? `${header}\n${outLines.join('\n')}` : `${header}\nNo matching diagnostics.`,
        meta: { action, language: spec.id, path: relPath || '.', errorCount, warningCount, count: outLines.length }
      };
    }

    if (action === 'workspace_symbols') {
      const query = String(args.query || '');
      const result = await client.request('workspace/symbol', { query }, { timeoutMs: 12_000, signal });
      const items = Array.isArray(result) ? result : [];
      const lines = [];
      for (const item of items) {
        if (lines.length >= limit) break;
        const uri = item?.location?.uri || '';
        const check = isUriSafeInWorkspace(ws, uri);
        if (!check.ok) continue;
        const line = (item.location?.range?.start?.line ?? 0) + 1;
        const kind = SYMBOL_KIND_LABEL[item.kind] || 'Symbol';
        const container = item.containerName ? ` (${item.containerName})` : '';
        lines.push(`${check.rel}:${line} [${kind}] ${item.name}${container}`);
      }
      return {
        text: lines.length ? lines.join('\n') : `No workspace symbols matched "${query}".`,
        meta: { action, language: spec.id, query, count: lines.length }
      };
    }

    if (!absPath) {
      throw codedError('VALIDATION_ERROR', `path is required for lsp action "${action}"`);
    }

    const synced = await syncFileToClientAsync(ws, client, spec, absPath);

    if (action === 'symbols') {
      const result = await client.request('textDocument/documentSymbol', {
        textDocument: { uri: synced.uri }
      }, { timeoutMs: 12_000, signal });
      const lines = flattenDocumentSymbols(result, 0, [], limit);
      return {
        text: lines.length ? `Symbols in ${relPath} (${spec.name}):\n${lines.join('\n')}` : `No symbols returned for ${relPath}.`,
        meta: { action, language: spec.id, path: relPath, count: lines.length }
      };
    }

    if (!Number.isInteger(args.line) || args.line < 1) {
      throw codedError('VALIDATION_ERROR', `line (1-based integer) is required for lsp action "${action}"`);
    }
    const lineIdx = args.line - 1;
    let charIdx = Number.isInteger(args.character) && args.character >= 1 ? args.character - 1 : 0;
    if (args.symbol && typeof args.symbol === 'string' && args.symbol.trim()) {
      const fileLines = synced.text.replace(/\r\n/g, '\n').split('\n');
      const targetLine = fileLines[lineIdx] || '';
      const foundCol = targetLine.indexOf(args.symbol.trim());
      if (foundCol >= 0) charIdx = foundCol;
    }
    const position = { line: lineIdx, character: charIdx };

    if (action === 'hover') {
      const result = await client.request('textDocument/hover', {
        textDocument: { uri: synced.uri },
        position
      }, { timeoutMs: 10_000, signal });
      const hoverText = formatHoverContents(result?.contents).trim();
      return {
        text: hoverText || `No hover information at ${relPath}:${args.line}:${charIdx + 1}.`,
        meta: { action, language: spec.id, path: relPath, line: args.line, character: charIdx + 1 }
      };
    }

    if (action === 'definition') {
      const result = await client.request('textDocument/definition', {
        textDocument: { uri: synced.uri },
        position
      }, { timeoutMs: 12_000, signal });
      const { lines, filteredOut } = formatLocationList(ws, result, limit);
      const note = filteredOut > 0 ? `\n[note: omitted ${filteredOut} external location(s) outside workspace jail]` : '';
      return {
        text: (lines.length ? lines.join('\n') : `No definition found at ${relPath}:${args.line}:${charIdx + 1}.`) + note,
        meta: { action, language: spec.id, path: relPath, line: args.line, count: lines.length }
      };
    }

    if (action === 'references') {
      const result = await client.request('textDocument/references', {
        textDocument: { uri: synced.uri },
        position,
        context: { includeDeclaration: true }
      }, { timeoutMs: 15_000, signal });
      const { lines, filteredOut } = formatLocationList(ws, result, limit);
      const note = filteredOut > 0 ? `\n[note: omitted ${filteredOut} external location(s) outside workspace jail]` : '';
      return {
        text: (lines.length ? `${lines.length} reference(s):\n${lines.join('\n')}` : `No references found at ${relPath}:${args.line}:${charIdx + 1}.`) + note,
        meta: { action, language: spec.id, path: relPath, line: args.line, count: lines.length }
      };
    }

    throw codedError('VALIDATION_ERROR', `Unsupported lsp action: ${action}`);
  }

  async function collectPostEditDiagnosticsAsync(ws, editedFiles, signal = null) {
    if (!ws || !ws.lspConfig || !ws.lspConfig.postEditDiagnostics) return null;
    const enabled = Array.isArray(ws.lspConfig.enabledServers) ? ws.lspConfig.enabledServers : [];
    if (!enabled.length || !Array.isArray(editedFiles) || !editedFiles.length) return null;

    const maxSeverity = ws.lspConfig.includeWarnings ? 2 : 1;
    const collected = [];
    let errorCount = 0;
    let warningCount = 0;

    for (const item of editedFiles.slice(0, 6)) {
      if (signal?.aborted) break;
      if (!item || !item.abs || !item.rel) continue;
      if (ws.protectSecrets && (isSensitiveRelPath(item.rel) || ws.pathGuard.isSensitivePath(item.abs))) continue;
      const spec = findMatchingEnabledServer(backendStore, enabled, item.abs);
      if (!spec) continue;
      try {
        const client = await ensureStarted(ws, spec.id);
        const text = typeof item.content === 'string'
          ? item.content
          : (Buffer.isBuffer(item.newBuf) ? item.newBuf.toString('utf8') : await fs.promises.readFile(item.abs, 'utf8'));
        const languageId = resolveLanguageIdForFile(spec, item.abs);
        const synced = client.syncDocument(item.abs, languageId, text);
        const rec = await client.waitForDiagnostics(item.abs, synced.prevDiagSeq, POST_EDIT_DIAG_TIMEOUT_MS, signal);
        if (!rec || !Array.isArray(rec.diagnostics)) continue;
        const sorted = rec.diagnostics.slice().sort((a, b) => (a.severity || 1) - (b.severity || 1));
        for (const d of sorted) {
          const sev = d.severity || 1;
          if (sev === 1) errorCount++;
          else if (sev === 2) warningCount++;
          if (sev > maxSeverity) continue;
          if (collected.length >= POST_EDIT_MAX_DIAGS) continue;
          const line = (d.range?.start?.line ?? 0) + 1;
          const col = (d.range?.start?.character ?? 0) + 1;
          const src = d.source ? `[${d.source}] ` : '';
          const msg = String(d.message || '').replace(/\s+/g, ' ').trim().slice(0, 200);
          collected.push(`${item.rel}:${line}:${col} ${SEVERITY_LABEL[sev] || 'error'}: ${src}${msg}`);
        }
      } catch {
        // Post-edit diagnostics must never fail the underlying edit!
      }
    }

    if (!collected.length) return null;
    const extraCount = (errorCount + (ws.lspConfig.includeWarnings ? warningCount : 0)) - collected.length;
    const tail = extraCount > 0 ? `\n... (+${extraCount} more diagnostic${extraCount === 1 ? '' : 's'} — call lsp(action: "diagnostics") for full list)` : '';
    return {
      text: `[LSP Diagnostics]\n${collected.join('\n')}${tail}`,
      meta: { errorCount, warningCount, shown: collected.length }
    };
  }

  async function getWorkspaceLspStatusAsync(ws) {
    const specs = getAllLspSpecs(backendStore);
    const detected = (ws && ws.projectRoot && !ws.rootMissing)
      ? await detectWorkspaceLanguagesAsync(ws.projectRoot, backendStore)
      : [];
    const detectedSet = new Set(detected);
    const enabledSet = new Set(Array.isArray(ws?.lspConfig?.enabledServers) ? ws.lspConfig.enabledServers : []);
    const overrides = backendStore?.getState?.()?.lsp?.servers || {};

    const servers = await Promise.all(specs.map(async (spec) => {
      const bin = await installer.resolveLspBinaryAsync(spec, ws?.projectRoot || '');
      const managedInstalled = bin.source === 'managed'
        ? true
        : (typeof installer.hasManagedFilesAsync === 'function' ? await installer.hasManagedFilesAsync(spec) : false);
      const inst = instances.get(keyOf(ws?.id || 'default', spec.id)) || null;
      const isRunning = !!(inst && inst.client && !inst.client.closed && inst.status === 'running');
      let rssMb = inst?.rssMb ?? null;
      if (isRunning && inst.client.pid) {
        const sampled = await sampleProcessRssMbAsync(inst.client.pid);
        if (sampled !== null) {
          inst.rssMb = sampled;
          rssMb = sampled;
        }
      }
      const installState = installer.getInstallState(spec.id);
      return {
        id: spec.id,
        name: spec.name,
        description: spec.description,
        custom: !!spec.custom,
        extensions: spec.extensions || [],
        canInstall: !!spec.installStrategy,
        detected: detectedSet.has(spec.id),
        enabled: enabledSet.has(spec.id),
        binaryPath: bin.path || '',
        binarySource: bin.source || 'missing',
        managedInstalled,
        customPath: overrides[spec.id]?.customPath || '',
        args: overrides[spec.id]?.args || spec.defaultArgs || [],
        installState,
        runtime: {
          status: isRunning ? 'running' : (inst?.status || 'stopped'),
          pid: isRunning ? inst.client.pid : null,
          rssMb,
          rssWarning: !!(inst && inst.rssWarning),
          startedAt: isRunning ? new Date(inst.startedAt).toISOString() : null,
          uptimeMs: isRunning ? Math.max(0, now() - inst.startedAt) : 0,
          diagnosticsCount: isRunning ? inst.client.diagnosticsCount : 0,
          error: inst?.error || ''
        }
      };
    }));

    return {
      detectedLanguages: detected,
      workspaceConfig: ws?.lspConfig || { enabledServers: [], postEditDiagnostics: true, includeWarnings: false },
      limits: getLimits(),
      activeGlobalCount: [...instances.values()].filter(i => i.client && !i.client.closed).length,
      servers
    };
  }

  async function handleLifecycleActionAsync(ws, { action, langId }) {
    const spec = getLspSpecById(backendStore, langId);
    if (!spec) throw new HttpError(404, `Unknown LSP server: ${langId}`);
    if (action === 'start') {
      await ensureStarted(ws, spec.id);
      return { status: 'running' };
    }
    if (action === 'stop') {
      await stopInstance(ws.id, spec.id);
      return { status: 'stopped' };
    }
    if (action === 'restart') {
      await restartInstance(ws, spec.id);
      return { status: 'running' };
    }
    throw new HttpError(400, `Invalid LSP lifecycle action: ${action}`);
  }

  return {
    installer,
    ensureStarted,
    stopInstance,
    restartInstance,
    stopWorkspace,
    stopAll,
    runIdleAndRssSweep,
    queryToolActionAsync,
    collectPostEditDiagnosticsAsync,
    getWorkspaceLspStatusAsync,
    handleLifecycleActionAsync
  };
}

module.exports = {
  sampleProcessRssMbAsync,
  createLspManager
};
