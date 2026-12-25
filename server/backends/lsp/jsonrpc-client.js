'use strict';

const { spawn } = require('child_process');
const { pathToFileURL, fileURLToPath } = require('url');
const { buildSafeChildEnv } = require('../../security');
const { killProcessTree } = require('../../tools/shared/process-primitives');
const { resolveWin32PresetSpawn } = require('../../tools/shared/process-resolver');

function normalizeUriKey(uri) {
  const s = String(uri || '').trim();
  if (!s) return '';
  if (process.platform === 'win32') {
    try {
      return fileURLToPath(s).toLowerCase();
    } catch {
      return s.toLowerCase();
    }
  }
  try {
    return fileURLToPath(s);
  } catch {
    return s;
  }
}

function absPathToUri(absPath) {
  return pathToFileURL(absPath).toString();
}

function uriToAbsPath(uri) {
  try {
    return fileURLToPath(String(uri || ''));
  } catch {
    return '';
  }
}

function createLspJsonRpcClient({
  command,
  args = [],
  cwd,
  rootUri,
  workspaceName = 'workspace',
  onLog = () => {},
  onExit = () => {},
  onDiagnostics = () => {}
}) {
  let child = null;
  let nextReqId = 1;
  let closed = false;
  let initialized = false;
  let serverCapabilities = {};
  let startedAt = Date.now();
  let lastActivityAt = Date.now();
  const pending = new Map(); // id -> { resolve, reject, timer, method }
  const openedDocs = new Map(); // uriKey -> { uri, version, text, languageId }
  const diagnosticsByUri = new Map(); // uriKey -> { uri, diagnostics, seq, updatedAt }
  const diagWaiters = new Map(); // uriKey -> Set<{ minSeq, resolve }>

  let rxBuf = Buffer.alloc(0);
  let expectedLen = -1;

  function touch() {
    lastActivityAt = Date.now();
  }

  function writeMessage(obj) {
    if (!child || !child.stdin || child.stdin.destroyed || closed) {
      throw new Error('LSP client is not running');
    }
    const payload = Buffer.from(JSON.stringify(obj), 'utf8');
    const header = Buffer.from(`Content-Length: ${payload.length}\r\n\r\n`, 'ascii');
    child.stdin.write(Buffer.concat([header, payload]));
  }

  function notify(method, params) {
    touch();
    writeMessage({ jsonrpc: '2.0', method, params });
  }

  function request(method, params, { timeoutMs = 15_000, signal = null } = {}) {
    if (closed) return Promise.reject(new Error('LSP server is closed'));
    if (signal?.aborted) return Promise.reject(new Error('LSP request aborted'));
    touch();
    const id = nextReqId++;
    return new Promise((resolve, reject) => {
      let settled = false;
      const cleanup = () => {
        pending.delete(id);
        if (timer) clearTimeout(timer);
        if (signal && onAbort) {
          try { signal.removeEventListener('abort', onAbort); } catch {}
        }
      };
      const done = (err, val) => {
        if (settled) return;
        settled = true;
        cleanup();
        if (err) reject(err);
        else resolve(val);
      };
      const onAbort = () => {
        try { notify('$/cancelRequest', { id }); } catch {}
        done(new Error(`LSP request "${method}" aborted`));
      };
      const timer = setTimeout(() => {
        try { notify('$/cancelRequest', { id }); } catch {}
        done(new Error(`LSP request "${method}" timed out after ${timeoutMs}ms`));
      }, timeoutMs);
      if (typeof timer.unref === 'function') timer.unref();
      if (signal) signal.addEventListener('abort', onAbort, { once: true });
      pending.set(id, { resolve: (v) => done(null, v), reject: (e) => done(e), method });
      try {
        writeMessage({ jsonrpc: '2.0', id, method, params });
      } catch (err) {
        done(err);
      }
    });
  }

  function handleIncomingMessage(msg) {
    touch();
    if (!msg || typeof msg !== 'object') return;
    // Response to our request
    if (msg.id !== undefined && msg.method === undefined) {
      const p = pending.get(msg.id);
      if (!p) return;
      if (msg.error) {
        const err = new Error(msg.error.message || `LSP error ${msg.error.code}`);
        err.lspCode = msg.error.code;
        p.reject(err);
      } else {
        p.resolve(msg.result);
      }
      return;
    }
    // Server -> Client request (must respond so server doesn't stall)
    if (msg.id !== undefined && typeof msg.method === 'string') {
      if (msg.method === 'workspace/configuration') {
        const items = Array.isArray(msg.params?.items) ? msg.params.items : [];
        try { writeMessage({ jsonrpc: '2.0', id: msg.id, result: items.map(() => ({})) }); } catch {}
      } else if (msg.method === 'client/registerCapability' || msg.method === 'window/workDoneProgress/create') {
        try { writeMessage({ jsonrpc: '2.0', id: msg.id, result: null }); } catch {}
      } else {
        try { writeMessage({ jsonrpc: '2.0', id: msg.id, result: null }); } catch {}
      }
      return;
    }
    // Server -> Client notification
    if (msg.method === 'textDocument/publishDiagnostics' && msg.params && typeof msg.params.uri === 'string') {
      const uri = msg.params.uri;
      const key = normalizeUriKey(uri);
      const prev = diagnosticsByUri.get(key);
      const seq = (prev ? prev.seq : 0) + 1;
      const list = Array.isArray(msg.params.diagnostics) ? msg.params.diagnostics : [];
      const rec = { uri, diagnostics: list, seq, updatedAt: Date.now() };
      diagnosticsByUri.set(key, rec);
      onDiagnostics(rec);
      const waiters = diagWaiters.get(key);
      if (waiters && waiters.size) {
        for (const w of [...waiters]) {
          if (seq >= w.minSeq) {
            waiters.delete(w);
            w.resolve(rec);
          }
        }
        if (waiters.size === 0) diagWaiters.delete(key);
      }
    }
  }

  function processRxBuffer() {
    while (true) {
      if (expectedLen < 0) {
        const sepIdx = rxBuf.indexOf('\r\n\r\n');
        if (sepIdx < 0) return;
        const headerStr = rxBuf.subarray(0, sepIdx).toString('ascii');
        rxBuf = rxBuf.subarray(sepIdx + 4);
        const m = /Content-Length:\s*(\d+)/i.exec(headerStr);
        if (!m) continue;
        expectedLen = Number.parseInt(m[1], 10);
        if (!Number.isFinite(expectedLen) || expectedLen < 0 || expectedLen > 32 * 1024 * 1024) {
          expectedLen = -1;
          rxBuf = Buffer.alloc(0);
          return;
        }
      }
      if (rxBuf.length < expectedLen) return;
      const bodyBuf = rxBuf.subarray(0, expectedLen);
      rxBuf = rxBuf.subarray(expectedLen);
      expectedLen = -1;
      let parsed;
      try { parsed = JSON.parse(bodyBuf.toString('utf8')); } catch { continue; }
      handleIncomingMessage(parsed);
    }
  }

  function failAllPending(reason) {
    for (const [id, p] of [...pending.entries()]) {
      pending.delete(id);
      p.reject(new Error(reason));
    }
    for (const [, waiters] of [...diagWaiters.entries()]) {
      for (const w of waiters) w.resolve(null);
    }
    diagWaiters.clear();
  }

  async function start() {
    const spec = await resolveWin32PresetSpawn(command, args, cwd);
    startedAt = Date.now();
    lastActivityAt = startedAt;
    child = spawn(spec.file, spec.args, {
      cwd,
      env: buildSafeChildEnv(),
      shell: false,
      windowsHide: true,
      windowsVerbatimArguments: !!spec.windowsVerbatimArguments,
      detached: process.platform !== 'win32'
    });

    const spawnErrPromise = new Promise((_, reject) => {
      child.once('error', (err) => {
        closed = true;
        failAllPending(`LSP spawn error: ${err.message}`);
        onExit({ code: -1, error: err.message });
        reject(err);
      });
    });

    child.stdout.on('data', (chunk) => {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      rxBuf = rxBuf.length ? Buffer.concat([rxBuf, buf]) : buf;
      processRxBuffer();
    });

    child.stderr.on('data', (chunk) => {
      const msg = chunk.toString('utf8').trim();
      if (msg) onLog('info', `[LSP stderr] ${msg.slice(0, 240)}`);
    });

    child.on('close', (code) => {
      const wasClosed = closed;
      closed = true;
      failAllPending(`LSP server exited (code ${code ?? -1})`);
      if (!wasClosed) onExit({ code: code ?? -1 });
    });

    const initPromise = request('initialize', {
      processId: process.pid,
      clientInfo: { name: 'Ricogate MCP', version: '0.0.30' },
      rootUri: rootUri || absPathToUri(cwd),
      workspaceFolders: [{ uri: rootUri || absPathToUri(cwd), name: workspaceName }],
      capabilities: {
        textDocument: {
          synchronization: { dynamicRegistration: false, didSave: true },
          publishDiagnostics: { relatedInformation: true },
          definition: { linkSupport: true },
          references: {},
          hover: { contentFormat: ['markdown', 'plaintext'] },
          documentSymbol: { hierarchicalDocumentSymbolSupport: true }
        },
        workspace: {
          workspaceFolders: true,
          symbol: {}
        }
      }
    }, { timeoutMs: 25_000 });

    const initResult = await Promise.race([initPromise, spawnErrPromise]);
    serverCapabilities = (initResult && initResult.capabilities) || {};
    initialized = true;
    notify('initialized', {});
    return initResult;
  }

  function syncDocument(absPath, languageId, text) {
    const uri = absPathToUri(absPath);
    const key = normalizeUriKey(uri);
    const existing = openedDocs.get(key);
    const prevDiagSeq = diagnosticsByUri.get(key)?.seq || 0;
    if (!existing) {
      openedDocs.set(key, { uri, version: 1, text, languageId });
      notify('textDocument/didOpen', {
        textDocument: { uri, languageId, version: 1, text }
      });
    } else if (existing.text !== text) {
      existing.version += 1;
      existing.text = text;
      notify('textDocument/didChange', {
        textDocument: { uri, version: existing.version },
        contentChanges: [{ text }]
      });
      notify('textDocument/didSave', {
        textDocument: { uri },
        text
      });
    } else {
      notify('textDocument/didSave', {
        textDocument: { uri },
        text
      });
    }
    return { uri, key, prevDiagSeq };
  }

  function getDiagnostics(absPath) {
    if (!absPath) {
      return [...diagnosticsByUri.values()];
    }
    const key = normalizeUriKey(absPathToUri(absPath));
    return diagnosticsByUri.get(key) || null;
  }

  function waitForDiagnostics(absPath, prevSeq = 0, timeoutMs = 1500, signal = null) {
    const uri = absPathToUri(absPath);
    const key = normalizeUriKey(uri);
    const cur = diagnosticsByUri.get(key);
    if (cur && cur.seq > prevSeq) return Promise.resolve(cur);
    if (closed || signal?.aborted || timeoutMs <= 0) return Promise.resolve(cur || null);
    return new Promise((resolve) => {
      let settled = false;
      const waiter = {
        minSeq: prevSeq + 1,
        resolve: (rec) => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          if (signal && onAbort) { try { signal.removeEventListener('abort', onAbort); } catch {} }
          resolve(rec || diagnosticsByUri.get(key) || null);
        }
      };
      const onAbort = () => {
        const set = diagWaiters.get(key);
        if (set) { set.delete(waiter); if (!set.size) diagWaiters.delete(key); }
        waiter.resolve(diagnosticsByUri.get(key) || null);
      };
      const timer = setTimeout(() => {
        const set = diagWaiters.get(key);
        if (set) { set.delete(waiter); if (!set.size) diagWaiters.delete(key); }
        waiter.resolve(diagnosticsByUri.get(key) || null);
      }, timeoutMs);
      if (typeof timer.unref === 'function') timer.unref();
      if (signal) signal.addEventListener('abort', onAbort, { once: true });
      let set = diagWaiters.get(key);
      if (!set) { set = new Set(); diagWaiters.set(key, set); }
      set.add(waiter);
    });
  }

  async function shutdown() {
    if (closed) return;
    const pid = child?.pid;
    try {
      if (initialized) {
        await request('shutdown', null, { timeoutMs: 2500 }).catch(() => {});
        try { notify('exit', null); } catch {}
      }
    } catch {}
    closed = true;
    failAllPending('LSP client stopped');
    if (pid) {
      setTimeout(() => {
        try { killProcessTree(pid); } catch {}
      }, 250).unref();
    }
  }

  function forceKill() {
    closed = true;
    const pid = child?.pid;
    failAllPending('LSP client killed');
    if (pid) {
      try { killProcessTree(pid); } catch {}
    }
  }

  return {
    get pid() { return child?.pid ?? null; },
    get closed() { return closed; },
    get initialized() { return initialized; },
    get capabilities() { return serverCapabilities; },
    get startedAt() { return startedAt; },
    get lastActivityAt() { return lastActivityAt; },
    get diagnosticsCount() {
      let n = 0;
      for (const rec of diagnosticsByUri.values()) n += (rec.diagnostics?.length || 0);
      return n;
    },
    start,
    notify,
    request,
    syncDocument,
    getDiagnostics,
    waitForDiagnostics,
    shutdown,
    forceKill
  };
}

module.exports = {
  normalizeUriKey,
  absPathToUri,
  uriToAbsPath,
  createLspJsonRpcClient
};
