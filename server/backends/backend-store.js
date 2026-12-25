'use strict';

const fs = require('fs');
const path = require('path');
const { HttpError } = require('../security');
const { writePrivateJsonAtomic } = require('../storage/atomic-file');

const BACKENDS_SCHEMA_VERSION = 1;
const SERVICE_BINARY_IDS = ['rg', 'fd', 'git', 'astGrep'];
const VALID_WEB_PROVIDERS = new Set(['builtin', 'jina', 'firecrawl', 'tavily', 'custom']);
const VALID_WS_WEB_PROVIDERS = new Set(['inherit', 'builtin', 'jina', 'firecrawl', 'tavily', 'custom']);
const VALID_BUDGET_MODES = new Set(['economy', 'balanced', 'full']);
const VALID_WS_BUDGET_MODES = new Set(['inherit', 'economy', 'balanced', 'full']);
const VALID_RTK_SCOPES = new Set(['shell_and_presets', 'shell_only']);
const VALID_WS_RTK_SCOPES = new Set(['inherit', 'shell_and_presets', 'shell_only']);
const VALID_CUSTOM_LSP_ID_RE = /^[a-z0-9][a-z0-9_-]{0,31}$/;
const MAX_CUSTOM_LSP_SERVERS = 16;

function defaultOptimizerState() {
  return {
    budgetMode: 'balanced',
    builtinCompactor: {
      enabled: true,
      collapseCr: true,
      foldRepeats: true,
      compactTests: true,
      compactLintBuild: true,
      stripWebChrome: true
    },
    rtk: {
      enabled: false,
      customPath: '',
      scope: 'shell_and_presets'
    },
    rereadDedup: null // null = auto (ON in economy, OFF in balanced/full); boolean = explicit override
  };
}

function defaultBackendState() {
  return {
    version: BACKENDS_SCHEMA_VERSION,
    services: {
      binaries: {
        rg: { enabled: true, customPath: '' },
        fd: { enabled: true, customPath: '' },
        git: { enabled: true, customPath: '' },
        astGrep: { enabled: true, customPath: '' }
      },
      webProvider: {
        provider: 'builtin',
        apiKey: '',
        endpointUrl: '',
        authHeader: '',
        allowLoopbackEndpoint: false,
        fallbackToBuiltin: true
      }
    },
    lsp: {
      servers: {},
      customServers: [],
      limits: {
        idleTimeoutMs: 900_000,
        maxPerWorkspace: 2,
        maxGlobal: 4,
        maxRssMb: 0,
        autoRestartOnRss: false
      }
    },
    optimizer: defaultOptimizerState()
  };
}

function sanitizePathString(raw, { strict = false, fieldName = 'customPath' } = {}) {
  if (raw === undefined || raw === null) return '';
  const s = String(raw).trim();
  if (!s) return '';
  if (/[\r\n\0]/.test(s) || s.length > 1024) {
    if (strict) throw new HttpError(400, `${fieldName} must be a single-line path <= 1024 chars`);
    return '';
  }
  if (strict && !path.isAbsolute(s)) {
    throw new HttpError(400, `${fieldName} must be an absolute filesystem path`);
  }
  return path.isAbsolute(s) ? s : '';
}

function sanitizeStringArray(raw, { maxItems = 24, maxLen = 256, strict = false, fieldName = 'args' } = {}) {
  if (raw === undefined || raw === null) return [];
  if (!Array.isArray(raw)) {
    if (strict) throw new HttpError(400, `${fieldName} must be an array of strings`);
    return [];
  }
  const out = [];
  for (const item of raw.slice(0, maxItems)) {
    if (typeof item !== 'string') {
      if (strict) throw new HttpError(400, `${fieldName} items must be strings`);
      continue;
    }
    const s = item.trim();
    if (!s) continue;
    if (/[\r\n\0]/.test(s) || s.length > maxLen) {
      if (strict) throw new HttpError(400, `${fieldName} items must be single-line strings <= ${maxLen} chars`);
      continue;
    }
    out.push(s);
  }
  return out;
}

function normalizeCustomLspEntry(raw, { strict = false } = {}) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new HttpError(400, 'Custom LSP entry must be an object');
  }
  const id = String(raw.id || '').trim().toLowerCase();
  if (!VALID_CUSTOM_LSP_ID_RE.test(id)) {
    throw new HttpError(400, 'Custom LSP id must match /^[a-z0-9][a-z0-9_-]{0,31}$/');
  }
  const name = String(raw.name || id).replace(/[\r\n\0]+/g, ' ').trim().slice(0, 60);
  if (!name) throw new HttpError(400, 'Custom LSP name is required');
  const command = String(raw.command || '').trim();
  if (!command || /[\r\n\0]/.test(command) || command.length > 1024) {
    throw new HttpError(400, 'Custom LSP command must be a non-empty single-line executable name or path');
  }
  const args = sanitizeStringArray(raw.args, { maxItems: 24, maxLen: 256, strict, fieldName: 'args' });
  const rawExts = Array.isArray(raw.extensions)
    ? raw.extensions
    : String(raw.extensions || '').split(/[,\s]+/).filter(Boolean);
  const extensions = [];
  for (const e of rawExts.slice(0, 24)) {
    const clean = String(e || '').trim().toLowerCase();
    if (!clean) continue;
    const withDot = clean.startsWith('.') ? clean : `.${clean}`;
    if (/^\.[a-z0-9._+-]{1,16}$/.test(withDot) && !extensions.includes(withDot)) {
      extensions.push(withDot);
    }
  }
  if (strict && !extensions.length) {
    throw new HttpError(400, 'Custom LSP must specify at least one file extension (e.g. ".zig")');
  }
  const rootMarkers = sanitizeStringArray(raw.rootMarkers, { maxItems: 16, maxLen: 80, strict, fieldName: 'rootMarkers' });
  return { id, name, command, args, extensions, rootMarkers, custom: true };
}

function normalizeLspLimits(raw, fallback = defaultBackendState().lsp.limits, { strict = false } = {}) {
  const src = (raw && typeof raw === 'object') ? raw : {};
  const clampInt = (val, def, min, max, label) => {
    if (val === undefined || val === null || val === '') return def;
    const n = Number(val);
    if (!Number.isFinite(n) || !Number.isInteger(n) || n < min || n > max) {
      if (strict) throw new HttpError(400, `${label} must be an integer between ${min} and ${max}`);
      return Number.isFinite(n) ? Math.min(max, Math.max(min, Math.round(n))) : def;
    }
    return n;
  };
  return {
    idleTimeoutMs: clampInt(src.idleTimeoutMs, fallback.idleTimeoutMs, 60_000, 7_200_000, 'idleTimeoutMs'),
    maxPerWorkspace: clampInt(src.maxPerWorkspace, fallback.maxPerWorkspace, 1, 6, 'maxPerWorkspace'),
    maxGlobal: clampInt(src.maxGlobal, fallback.maxGlobal, 1, 16, 'maxGlobal'),
    maxRssMb: clampInt(src.maxRssMb, fallback.maxRssMb, 0, 32_768, 'maxRssMb'),
    autoRestartOnRss: src.autoRestartOnRss !== undefined ? !!src.autoRestartOnRss : !!fallback.autoRestartOnRss
  };
}

function sanitizeWorkspaceBackendOverrides(raw) {
  const out = { binaries: {}, webProvider: 'inherit' };
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return out;
  if (raw.binaries && typeof raw.binaries === 'object') {
    for (const id of SERVICE_BINARY_IDS) {
      const entry = raw.binaries[id];
      if (!entry || typeof entry !== 'object') continue;
      const clean = {};
      if (typeof entry.enabled === 'boolean') clean.enabled = entry.enabled;
      const cp = sanitizePathString(entry.customPath, { strict: false });
      if (cp) clean.customPath = cp;
      if (Object.keys(clean).length) out.binaries[id] = clean;
    }
  }
  const wp = typeof raw.webProvider === 'string' ? raw.webProvider.trim().toLowerCase() : 'inherit';
  out.webProvider = VALID_WS_WEB_PROVIDERS.has(wp) ? wp : 'inherit';
  return out;
}

function sanitizeWorkspaceLspConfig(raw) {
  const src = (raw && typeof raw === 'object' && !Array.isArray(raw)) ? raw : {};
  const enabledServers = [];
  if (Array.isArray(src.enabledServers)) {
    for (const item of src.enabledServers) {
      const s = String(item || '').trim().toLowerCase();
      if (s && VALID_CUSTOM_LSP_ID_RE.test(s) && !enabledServers.includes(s)) {
        enabledServers.push(s);
      }
    }
  }
  return {
    enabledServers,
    postEditDiagnostics: src.postEditDiagnostics !== undefined ? !!src.postEditDiagnostics : true,
    includeWarnings: !!src.includeWarnings
  };
}

function sanitizeWorkspaceOptimizerConfig(raw) {
  const src = (raw && typeof raw === 'object') ? raw : {};
  const rawMode = String(src.budgetMode || 'inherit').trim().toLowerCase();
  const rawScope = String(src.rtkScope || 'inherit').trim().toLowerCase();
  return {
    budgetMode: VALID_WS_BUDGET_MODES.has(rawMode) ? rawMode : 'inherit',
    builtinCompactorEnabled: typeof src.builtinCompactorEnabled === 'boolean' ? src.builtinCompactorEnabled : null,
    rtkEnabled: typeof src.rtkEnabled === 'boolean' ? src.rtkEnabled : null,
    rtkScope: VALID_WS_RTK_SCOPES.has(rawScope) ? rawScope : 'inherit',
    rtkCustomPath: sanitizePathString(src.rtkCustomPath, { strict: false }),
    rereadDedup: typeof src.rereadDedup === 'boolean' ? src.rereadDedup : null
  };
}

function resolveEffectiveOptimizerConfig(globalOpt, wsOpt) {
  const g = (globalOpt && typeof globalOpt === 'object') ? globalOpt : defaultOptimizerState();
  const w = sanitizeWorkspaceOptimizerConfig(wsOpt);
  const budgetMode = w.budgetMode !== 'inherit'
    ? w.budgetMode
    : (VALID_BUDGET_MODES.has(g.budgetMode) ? g.budgetMode : 'balanced');
  const gBuiltin = (g.builtinCompactor && typeof g.builtinCompactor === 'object') ? g.builtinCompactor : defaultOptimizerState().builtinCompactor;
  const builtinMaster = budgetMode === 'full'
    ? false
    : (w.builtinCompactorEnabled !== null ? w.builtinCompactorEnabled : gBuiltin.enabled !== false);
  const gRtk = (g.rtk && typeof g.rtk === 'object') ? g.rtk : defaultOptimizerState().rtk;
  const rtkEnabled = w.rtkEnabled !== null ? w.rtkEnabled : !!gRtk.enabled;
  const rtkScope = w.rtkScope !== 'inherit'
    ? w.rtkScope
    : (VALID_RTK_SCOPES.has(gRtk.scope) ? gRtk.scope : 'shell_and_presets');
  const rtkCustomPath = w.rtkCustomPath || gRtk.customPath || '';
  const rereadDedup = w.rereadDedup !== null
    ? w.rereadDedup
    : (typeof g.rereadDedup === 'boolean' ? g.rereadDedup : budgetMode === 'economy');

  return {
    budgetMode,
    builtinCompactor: {
      enabled: builtinMaster,
      collapseCr: builtinMaster && gBuiltin.collapseCr !== false,
      foldRepeats: builtinMaster && gBuiltin.foldRepeats !== false,
      compactTests: builtinMaster && gBuiltin.compactTests !== false,
      compactLintBuild: builtinMaster && gBuiltin.compactLintBuild !== false,
      stripWebChrome: builtinMaster && gBuiltin.stripWebChrome !== false
    },
    rtk: {
      enabled: rtkEnabled,
      scope: rtkScope,
      customPath: rtkCustomPath
    },
    rereadDedup,
    compactSchemas: budgetMode === 'economy'
  };
}

function maskSecretHint(secret) {
  const s = String(secret || '');
  if (!s) return '';
  if (s.length <= 4) return '••••';
  return '••••' + s.slice(-4);
}

function createBackendStore({
  ricogateMcpHome,
  registerRedactSecret = () => {},
  scheduleDashboardPush = () => {}
} = {}) {
  const filePath = path.join(ricogateMcpHome, 'backends.json');
  let state = defaultBackendState();

  function registerConfiguredSecrets(st) {
    const wp = st?.services?.webProvider;
    if (wp?.apiKey) registerRedactSecret(wp.apiKey);
    if (wp?.authHeader) {
      registerRedactSecret(wp.authHeader);
      const colonIdx = wp.authHeader.indexOf(':');
      if (colonIdx > 0) {
        const val = wp.authHeader.slice(colonIdx + 1).trim();
        if (val.length >= 6) registerRedactSecret(val);
      }
    }
  }

  function load() {
    const def = defaultBackendState();
    let raw = null;
    try {
      raw = JSON.parse(fs.readFileSync(filePath, 'utf8'));
    } catch {
      state = def;
      return state;
    }
    if (!raw || typeof raw !== 'object') {
      state = def;
      return state;
    }
    const next = defaultBackendState();
    const rawBins = raw.services?.binaries;
    if (rawBins && typeof rawBins === 'object') {
      for (const id of SERVICE_BINARY_IDS) {
        const b = rawBins[id];
        if (!b || typeof b !== 'object') continue;
        next.services.binaries[id] = {
          enabled: b.enabled !== false,
          customPath: sanitizePathString(b.customPath, { strict: false })
        };
      }
    }
    const rawWp = raw.services?.webProvider;
    if (rawWp && typeof rawWp === 'object') {
      const p = String(rawWp.provider || 'builtin').trim().toLowerCase();
      next.services.webProvider = {
        provider: VALID_WEB_PROVIDERS.has(p) ? p : 'builtin',
        apiKey: typeof rawWp.apiKey === 'string' ? rawWp.apiKey.trim().slice(0, 512) : '',
        endpointUrl: typeof rawWp.endpointUrl === 'string' ? rawWp.endpointUrl.trim().slice(0, 1024) : '',
        authHeader: typeof rawWp.authHeader === 'string' ? rawWp.authHeader.trim().slice(0, 512) : '',
        allowLoopbackEndpoint: !!rawWp.allowLoopbackEndpoint,
        fallbackToBuiltin: rawWp.fallbackToBuiltin !== false
      };
    }
    const rawLsp = raw.lsp;
    if (rawLsp && typeof rawLsp === 'object') {
      if (rawLsp.servers && typeof rawLsp.servers === 'object') {
        for (const [langId, entry] of Object.entries(rawLsp.servers)) {
          if (!VALID_CUSTOM_LSP_ID_RE.test(langId) || !entry || typeof entry !== 'object') continue;
          const cp = sanitizePathString(entry.customPath, { strict: false });
          const args = sanitizeStringArray(entry.args, { strict: false });
          if (cp || args.length) {
            next.lsp.servers[langId] = { customPath: cp, args };
          }
        }
      }
      if (Array.isArray(rawLsp.customServers)) {
        const seenIds = new Set();
        for (const item of rawLsp.customServers.slice(0, MAX_CUSTOM_LSP_SERVERS)) {
          try {
            const norm = normalizeCustomLspEntry(item, { strict: false });
            if (!seenIds.has(norm.id)) {
              seenIds.add(norm.id);
              next.lsp.customServers.push(norm);
            }
          } catch {}
        }
      }
      next.lsp.limits = normalizeLspLimits(rawLsp.limits, def.lsp.limits, { strict: false });
    }
    const rawOpt = raw.optimizer;
    if (rawOpt && typeof rawOpt === 'object') {
      const bm = String(rawOpt.budgetMode || 'balanced').trim().toLowerCase();
      next.optimizer.budgetMode = VALID_BUDGET_MODES.has(bm) ? bm : 'balanced';
      if (rawOpt.builtinCompactor && typeof rawOpt.builtinCompactor === 'object') {
        const b = rawOpt.builtinCompactor;
        next.optimizer.builtinCompactor = {
          enabled: b.enabled !== false,
          collapseCr: b.collapseCr !== false,
          foldRepeats: b.foldRepeats !== false,
          compactTests: b.compactTests !== false,
          compactLintBuild: b.compactLintBuild !== false,
          stripWebChrome: b.stripWebChrome !== false
        };
      }
      if (rawOpt.rtk && typeof rawOpt.rtk === 'object') {
        const rs = String(rawOpt.rtk.scope || 'shell_and_presets').trim().toLowerCase();
        next.optimizer.rtk = {
          enabled: !!rawOpt.rtk.enabled,
          customPath: sanitizePathString(rawOpt.rtk.customPath, { strict: false }),
          scope: VALID_RTK_SCOPES.has(rs) ? rs : 'shell_and_presets'
        };
      }
      if (typeof rawOpt.rereadDedup === 'boolean') {
        next.optimizer.rereadDedup = rawOpt.rereadDedup;
      } else {
        next.optimizer.rereadDedup = null;
      }
    }
    state = next;
    registerConfiguredSecrets(state);
    return state;
  }

  function save() {
    registerConfiguredSecrets(state);
    writePrivateJsonAtomic(filePath, state);
    scheduleDashboardPush('backends');
  }

  function getState() {
    return state;
  }

  function getPublicState() {
    const wp = state.services.webProvider;
    return {
      version: state.version,
      services: {
        binaries: Object.fromEntries(
          SERVICE_BINARY_IDS.map(id => [id, { ...state.services.binaries[id] }])
        ),
        webProvider: {
          provider: wp.provider,
          hasApiKey: !!wp.apiKey,
          apiKeyHint: maskSecretHint(wp.apiKey),
          endpointUrl: wp.endpointUrl || '',
          hasAuthHeader: !!wp.authHeader,
          authHeaderHint: wp.authHeader ? wp.authHeader.split(':')[0] : '',
          allowLoopbackEndpoint: !!wp.allowLoopbackEndpoint,
          fallbackToBuiltin: wp.fallbackToBuiltin !== false
        }
      },
      lsp: {
        servers: JSON.parse(JSON.stringify(state.lsp.servers)),
        customServers: state.lsp.customServers.map(s => ({ ...s, args: [...s.args], extensions: [...s.extensions], rootMarkers: [...s.rootMarkers] })),
        limits: { ...state.lsp.limits }
      },
      optimizer: {
        budgetMode: state.optimizer.budgetMode,
        builtinCompactor: { ...state.optimizer.builtinCompactor },
        rtk: { ...state.optimizer.rtk },
        rereadDedup: state.optimizer.rereadDedup
      }
    };
  }

  function updateGlobalServices({ binaries, webProvider } = {}) {
    if (binaries && typeof binaries === 'object') {
      for (const [id, entry] of Object.entries(binaries)) {
        if (!SERVICE_BINARY_IDS.includes(id)) {
          throw new HttpError(400, `Unknown service binary id: ${id}`);
        }
        if (!entry || typeof entry !== 'object') continue;
        const cur = state.services.binaries[id] || { enabled: true, customPath: '' };
        const nextEnabled = entry.enabled !== undefined ? !!entry.enabled : cur.enabled;
        const nextPath = entry.customPath !== undefined
          ? sanitizePathString(entry.customPath, { strict: true, fieldName: `${id}.customPath` })
          : cur.customPath;
        state.services.binaries[id] = { enabled: nextEnabled, customPath: nextPath };
      }
    }
    if (webProvider && typeof webProvider === 'object') {
      const cur = state.services.webProvider;
      const nextProv = webProvider.provider !== undefined
        ? String(webProvider.provider || 'builtin').trim().toLowerCase()
        : cur.provider;
      if (!VALID_WEB_PROVIDERS.has(nextProv)) {
        throw new HttpError(400, `Invalid webProvider: ${nextProv}`);
      }
      let nextKey = cur.apiKey;
      if (webProvider.clearApiKey) nextKey = '';
      else if (typeof webProvider.apiKey === 'string' && webProvider.apiKey.trim()) {
        const k = webProvider.apiKey.trim();
        if (/[\r\n\0]/.test(k) || k.length > 512) throw new HttpError(400, 'Invalid apiKey');
        nextKey = k;
      }
      let nextAuthHeader = cur.authHeader;
      if (webProvider.clearAuthHeader) nextAuthHeader = '';
      else if (typeof webProvider.authHeader === 'string' && webProvider.authHeader.trim()) {
        const h = webProvider.authHeader.trim();
        if (/[\r\n\0]/.test(h) || h.length > 512 || !h.includes(':')) {
          throw new HttpError(400, 'authHeader must be formatted as "Header-Name: value"');
        }
        nextAuthHeader = h;
      }
      let nextEndpoint = cur.endpointUrl;
      if (webProvider.endpointUrl !== undefined) {
        const u = String(webProvider.endpointUrl || '').trim();
        if (u) {
          let parsed;
          try { parsed = new URL(u.replace(/\{\{url\}\}/g, 'https://example.com')); } catch {
            throw new HttpError(400, 'endpointUrl must be a valid URL');
          }
          if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
            throw new HttpError(400, 'endpointUrl must use https:// or http://');
          }
          if (parsed.protocol === 'http:' && !webProvider.allowLoopbackEndpoint && !cur.allowLoopbackEndpoint) {
            throw new HttpError(400, 'http:// endpointUrl requires allowLoopbackEndpoint: true (for local reader sidecars)');
          }
        }
        nextEndpoint = u.slice(0, 1024);
      }
      state.services.webProvider = {
        provider: nextProv,
        apiKey: nextKey,
        endpointUrl: nextEndpoint,
        authHeader: nextAuthHeader,
        allowLoopbackEndpoint: webProvider.allowLoopbackEndpoint !== undefined ? !!webProvider.allowLoopbackEndpoint : !!cur.allowLoopbackEndpoint,
        fallbackToBuiltin: webProvider.fallbackToBuiltin !== undefined ? !!webProvider.fallbackToBuiltin : cur.fallbackToBuiltin !== false
      };
    }
    save();
    return getPublicState();
  }

  function updateLspGlobal({ limits, serverOverride, addCustomServer, deleteCustomServerId } = {}) {
    if (limits && typeof limits === 'object') {
      state.lsp.limits = normalizeLspLimits(limits, state.lsp.limits, { strict: true });
    }
    if (serverOverride && typeof serverOverride === 'object') {
      const langId = String(serverOverride.langId || '').trim().toLowerCase();
      if (!VALID_CUSTOM_LSP_ID_RE.test(langId)) {
        throw new HttpError(400, `Invalid langId: ${langId}`);
      }
      const cp = serverOverride.customPath !== undefined
        ? sanitizePathString(serverOverride.customPath, { strict: true, fieldName: `${langId}.customPath` })
        : (state.lsp.servers[langId]?.customPath || '');
      const args = serverOverride.args !== undefined
        ? sanitizeStringArray(serverOverride.args, { strict: true, fieldName: `${langId}.args` })
        : (state.lsp.servers[langId]?.args || []);
      if (!cp && !args.length) delete state.lsp.servers[langId];
      else state.lsp.servers[langId] = { customPath: cp, args };
    }
    if (addCustomServer && typeof addCustomServer === 'object') {
      const norm = normalizeCustomLspEntry(addCustomServer, { strict: true });
      const idx = state.lsp.customServers.findIndex(s => s.id === norm.id);
      if (idx >= 0) {
        state.lsp.customServers[idx] = norm;
      } else {
        if (state.lsp.customServers.length >= MAX_CUSTOM_LSP_SERVERS) {
          throw new HttpError(400, `Maximum of ${MAX_CUSTOM_LSP_SERVERS} custom LSP servers reached`);
        }
        state.lsp.customServers.push(norm);
      }
    }
    if (typeof deleteCustomServerId === 'string' && deleteCustomServerId.trim()) {
      const targetId = deleteCustomServerId.trim().toLowerCase();
      state.lsp.customServers = state.lsp.customServers.filter(s => s.id !== targetId);
      delete state.lsp.servers[targetId];
    }
    save();
    return getPublicState();
  }

  function updateOptimizerGlobal({ budgetMode, builtinCompactor, rtk, rereadDedup } = {}) {
    if (budgetMode !== undefined) {
      const bm = String(budgetMode || '').trim().toLowerCase();
      if (!VALID_BUDGET_MODES.has(bm)) {
        throw new HttpError(400, `Invalid budgetMode: ${budgetMode}`);
      }
      state.optimizer.budgetMode = bm;
    }
    if (builtinCompactor && typeof builtinCompactor === 'object') {
      const cur = state.optimizer.builtinCompactor;
      state.optimizer.builtinCompactor = {
        enabled: builtinCompactor.enabled !== undefined ? !!builtinCompactor.enabled : cur.enabled,
        collapseCr: builtinCompactor.collapseCr !== undefined ? !!builtinCompactor.collapseCr : cur.collapseCr,
        foldRepeats: builtinCompactor.foldRepeats !== undefined ? !!builtinCompactor.foldRepeats : cur.foldRepeats,
        compactTests: builtinCompactor.compactTests !== undefined ? !!builtinCompactor.compactTests : cur.compactTests,
        compactLintBuild: builtinCompactor.compactLintBuild !== undefined ? !!builtinCompactor.compactLintBuild : cur.compactLintBuild,
        stripWebChrome: builtinCompactor.stripWebChrome !== undefined ? !!builtinCompactor.stripWebChrome : cur.stripWebChrome
      };
    }
    if (rtk && typeof rtk === 'object') {
      const cur = state.optimizer.rtk;
      let nextScope = cur.scope;
      if (rtk.scope !== undefined) {
        const rs = String(rtk.scope || '').trim().toLowerCase();
        if (!VALID_RTK_SCOPES.has(rs)) {
          throw new HttpError(400, `Invalid rtk.scope: ${rtk.scope}`);
        }
        nextScope = rs;
      }
      const nextCustomPath = rtk.customPath !== undefined
        ? sanitizePathString(rtk.customPath, { strict: true, fieldName: 'rtk.customPath' })
        : cur.customPath;
      state.optimizer.rtk = {
        enabled: rtk.enabled !== undefined ? !!rtk.enabled : cur.enabled,
        customPath: nextCustomPath,
        scope: nextScope
      };
    }
    if (rereadDedup !== undefined) {
      state.optimizer.rereadDedup = typeof rereadDedup === 'boolean' ? rereadDedup : null;
    }
    save();
    return getPublicState();
  }

  load();

  return {
    filePath,
    load,
    save,
    getState,
    getPublicState,
    updateGlobalServices,
    updateLspGlobal,
    updateOptimizerGlobal
  };
}

module.exports = {
  BACKENDS_SCHEMA_VERSION,
  SERVICE_BINARY_IDS,
  VALID_WEB_PROVIDERS,
  VALID_WS_WEB_PROVIDERS,
  VALID_BUDGET_MODES,
  VALID_WS_BUDGET_MODES,
  VALID_RTK_SCOPES,
  VALID_WS_RTK_SCOPES,
  VALID_CUSTOM_LSP_ID_RE,
  defaultOptimizerState,
  defaultBackendState,
  sanitizeWorkspaceBackendOverrides,
  sanitizeWorkspaceLspConfig,
  sanitizeWorkspaceOptimizerConfig,
  resolveEffectiveOptimizerConfig,
  normalizeCustomLspEntry,
  maskSecretHint,
  createBackendStore
};
