#!/usr/bin/env node
/*
 * Ricogate MCP — server composition root
 * Copyright (C) 2026 Shashank Agrahari (doc-shashank)
 * Licensed under GNU AGPL-3.0-only (see LICENSE). Original upstream Easy MCP
 * portions remain Copyright (c) 2026 Anh Phong under the MIT License (see NOTICE).
 *
 * Wires config/keystore, observability, presets, workspaces, profiles, tunnels,
 * OAuth 2.1, local dashboard/admin routes, and MCP Streamable HTTP / SSE transports.
 * Binds 127.0.0.1 only; remote access goes through the configured tunnel.
 */
'use strict';

const http = require('http');
const fs = require('fs');
const path = require('path');
const os = require('os');
const crypto = require('crypto');

const {
  HttpError,
  safeEqual,
  realpathOrAncestor,
  isLoopbackHost,
  isLocalAdminRequest,
  hostAllowed
} = require('./security');
const { createConfigStore } = require('./storage/config-store');
const { canonicalProjectKey } = require('./storage/atomic-file');
const { createServerLogger } = require('./observability/logger');
const { createOsNotifier } = require('./observability/os-notifier');
const { prewarmSystemBinariesAsync } = require('./tools/shared/process-resolver');
const { createKeyStore } = require('./auth/key-store');
const { createOAuthManager, isOAuthPublicPath } = require('./auth/oauth');
const { createLifecycleController } = require('./lifecycle/restart');
const { createTunnelManager } = require('./tunnel');
const { createProfileManager } = require('./profiles');
const { createBackendStore } = require('./backends/backend-store');
const { createLspManager } = require('./backends/lsp/manager');
const { createWorkspaceManager } = require('./workspaces');
const { createPresetStore } = require('./presets');
const { createAdminRouter, isAdminRoutePath } = require('./routes/admin');
const { createMcpRouter, parseTransportRoute, extractOAuthWorkspaceId } = require('./routes/mcp');
const {
  buildRicogateIconSvg,
  buildRicogateIconPng,
  buildRicogateIcoBuffer
} = require('./shared/icon');

const PUBLIC_ICON_PATH_RE = /^(?:\/w\/(?:ws_default|ws_[a-f0-9]{6,12}))?\/(icon\.png|ricogate-icon\.png|apple-touch-icon\.png|icon\.svg|ricogate-icon\.svg|favicon\.ico)$/;

let VERSION = '0.0.0';
try {
  VERSION = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'package.json'), 'utf8')).version || VERSION;
} catch {}

const VALUE_FLAGS = new Set(['--port', '--token']);

function sendJson(res, code, obj) {
  if (res.writableEnded || res.destroyed) return;
  if (res.headersSent) {
    try { res.end(); } catch {}
    return;
  }
  const body = JSON.stringify(obj);
  res.writeHead(code, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) });
  res.end(body);
}

function readBody(req, maxBytes = 10_000_000, timeoutMs = 120_000) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    let settled = false;
    let timer = null;
    const armTimer = () => {
      if (timer) clearTimeout(timer);
      if (timeoutMs > 0) {
        timer = setTimeout(() => {
          finish(new HttpError(408, 'Request body read timed out'));
          try { req.destroy(); } catch {}
        }, timeoutMs);
      }
    };
    const finish = (err, value) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      if (err) reject(err);
      else resolve(value);
    };
    armTimer();
    req.on('data', d => {
      if (settled) return;
      armTimer();
      const buf = Buffer.isBuffer(d) ? d : Buffer.from(d);
      total += buf.length;
      if (total > maxBytes) {
        req.pause();
        finish(new HttpError(413, 'Request body too large'));
        return;
      }
      chunks.push(buf);
    });
    req.on('end', () => finish(null, Buffer.concat(chunks).toString('utf8')));
    req.on('error', err => finish(err));
    req.on('aborted', () => finish(new HttpError(400, 'Request aborted')));
  });
}

async function readJsonBody(req, maxBytes = 10_000_000) {
  const raw = await readBody(req, maxBytes);
  if (!raw || !raw.trim()) return {};
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch {
    throw new HttpError(400, 'Invalid JSON body');
  }
}

function createServer(options = {}) {
  const args = Array.isArray(options.argv) ? options.argv : [];
  const baseEnv = options.env || {};
  const env = {
    ...baseEnv,
    ...(options.tunnelMode !== undefined ? { RICOGATE_MCP_TUNNEL: options.tunnelMode } : {}),
    ...(options.noTunnel ? { RICOGATE_MCP_TUNNEL: 'none' } : {}),
    ...(options.cloudflareUrl !== undefined ? { RICOGATE_MCP_CLOUDFLARE_URL: options.cloudflareUrl } : {}),
    ...(options.funnelUrl !== undefined ? { RICOGATE_MCP_FUNNEL_URL: options.funnelUrl } : {}),
    ...(options.publicUrl !== undefined ? { RICOGATE_MCP_PUBLIC_URL: options.publicUrl } : {})
  };
  const interceptConsole = !!options.interceptConsole;
  const registerSignalHandlers = !!options.registerSignalHandlers;
  const shouldWritePidFile = !!options.writePidFile;
  const scrubBootstrapEnv = !!options.scrubBootstrapEnv;

  const isHeadless = options.headless !== undefined
    ? !!options.headless
    : (args.includes('--headless') || env.RICOGATE_MCP_HEADLESS === '1');
  const isSupervised = options.supervised !== undefined
    ? !!options.supervised
    : (env.RICOGATE_MCP_SUPERVISED === '1');
  const supervisorPid = Number.isInteger(Number(env.RICOGATE_MCP_SUPERVISOR_PID)) && Number(env.RICOGATE_MCP_SUPERVISOR_PID) > 0
    ? Number(env.RICOGATE_MCP_SUPERVISOR_PID)
    : null;
  const headlessGraceMs = Number.isFinite(options.headlessGraceMs) && options.headlessGraceMs >= 0
    ? options.headlessGraceMs
    : 4500;

  let shuttingDown = false;
  let adminRouter = null;

  function scheduleDashboardPush(reason = 'state') {
    if (adminRouter) adminRouter.scheduleDashboardPush(reason);
  }

  const logger = createServerLogger({ interceptConsole, scheduleDashboardPush });
  const {
    serverLogs,
    transportErrors,
    origConsoleLog,
    origConsoleWarn,
    origConsoleError,
    registerRedactSecret,
    redactLogSecrets,
    pushServerLog,
    recordTransportError
  } = logger;

  // CLI flags & port
  function argValue(name, fallback) {
    const i = args.indexOf(name);
    if (i >= 0 && i + 1 < args.length && !args[i + 1].startsWith('--')) return args[i + 1];
    return fallback;
  }
  function findPositionalArg(argv) {
    for (let i = 0; i < argv.length; i++) {
      const a = argv[i];
      if (VALUE_FLAGS.has(a)) {
        if (i + 1 < argv.length && !argv[i + 1].startsWith('--')) i++;
        continue;
      }
      if (a.startsWith('--')) continue;
      return a;
    }
    return '';
  }

  const rawPort = options.port !== undefined ? String(options.port) : (env.RICOGATE_MCP_PORT || argValue('--port', '2107'));
  const PORT = Number(rawPort);
  let boundPort = PORT;
  if (!Number.isInteger(PORT) || PORT < 0 || PORT > 65535) {
    const err = new Error(`Invalid port: ${rawPort}`);
    err.code = 'INVALID_PORT';
    if (registerSignalHandlers) {
      console.error(err.message);
      process.exit(1);
    }
    throw err;
  }

  const ricogateMcpHome = options.ricogateMcpHome || env.RICOGATE_MCP_HOME || path.join(os.homedir(), '.ricogate-mcp');
  const pidFile = path.join(ricogateMcpHome, 'server.pid');
  const recentFile = path.join(ricogateMcpHome, 'recent-projects.json');

  const keyStore = createKeyStore({
    ricogateMcpHome,
    explicitOverride: options.tokenExplicit !== undefined
      ? !!options.tokenExplicit
      : (options.token !== undefined ? true : (env.RICOGATE_MCP_TOKEN_EXPLICIT === '1' || !!argValue('--token', ''))),
    initialToken: options.token !== undefined ? String(options.token) : (env.RICOGATE_MCP_TOKEN || argValue('--token', '')),
    registerRedactSecret
  });

  if (scrubBootstrapEnv) {
    delete process.env.RICOGATE_MCP_TOKEN;
    delete process.env.RICOGATE_MCP_TOKEN_EXPLICIT;
  }

  const ADMIN_SECRET = crypto.randomBytes(32).toString('hex');
  registerRedactSecret(ADMIN_SECRET);

  // Initial startup seed values (runtime state lives on workspaceManager)
  const HAS_READ_ONLY_OVERRIDE = options.readOnly !== undefined || args.includes('--read-only') || env.RICOGATE_MCP_READ_ONLY !== undefined;
  const HAS_PROTECT_SECRETS_OVERRIDE = options.allowSecrets !== undefined || args.includes('--allow-secrets') || env.RICOGATE_MCP_PROTECT_SECRETS !== undefined;
  const INITIAL_DISABLE_SHELL = options.enableShell !== undefined
    ? !options.enableShell
    : (!args.includes('--enable-shell') && env.RICOGATE_MCP_ENABLE_SHELL !== '1');
  const INITIAL_READ_ONLY = options.readOnly !== undefined
    ? !!options.readOnly
    : (args.includes('--read-only') || env.RICOGATE_MCP_READ_ONLY === '1');
  const INITIAL_SKIP_JAIL = options.skipJail !== undefined
    ? !!options.skipJail
    : (args.includes('--dangerously-skip-jail') || env.RICOGATE_MCP_SKIP_JAIL === '1');
  const INITIAL_PROTECT_SECRETS = options.allowSecrets !== undefined
    ? !options.allowSecrets
    : (!args.includes('--allow-secrets') && env.RICOGATE_MCP_PROTECT_SECRETS !== '0');
  const HAS_EXPLICIT_PROJECT_ROOT = Boolean(
    options.projectRoot !== undefined
    || env.RICOGATE_MCP_PROJECT_EXPLICIT === '1'
    || (Boolean(env.RICOGATE_MCP_PROJECT) && env.RICOGATE_MCP_PROJECT_EXPLICIT !== '0')
    || findPositionalArg(args)
  );
  const INITIAL_PROJECT_ROOT = options.projectRoot !== undefined
    ? (options.projectRoot ? path.resolve(options.projectRoot) : '')
    : path.resolve(env.RICOGATE_MCP_PROJECT || findPositionalArg(args) || process.cwd());

  let callSeq = 0;
  let oauth = null;
  let workspaceManager = null;
  let server = null;

  const configStore = createConfigStore({ ricogateMcpHome });
  const initialConfig = configStore.loadConfig();

  const presets = createPresetStore({
    ricogateMcpHome,
    configStore,
    getDefaultProjectRoot: () => (workspaceManager ? workspaceManager.getDefaultWorkspace().projectRoot : INITIAL_PROJECT_ROOT),
    getWorkspaceManager: () => workspaceManager,
    pushServerLog,
    scheduleDashboardPush
  });

  const INITIAL_INCLUDE_TOKEN_IN_LINK = initialConfig.includeTokenInLink === true;
  const rawDisabled = initialConfig.disabledTools;
  const initialDisabledTools = new Set(Array.isArray(rawDisabled) ? rawDisabled.filter(x => typeof x === 'string' && x.length > 0) : []);

  let legacyRecentFolders = [];
  try {
    const list = JSON.parse(fs.readFileSync(recentFile, 'utf8'));
    if (Array.isArray(list)) legacyRecentFolders = list.filter(x => typeof x === 'string');
  } catch {}

  const cliNoTunnel = !!options.noTunnel || args.includes('--no-tunnel');
  const cliTunnelMode = cliNoTunnel
    ? 'none'
    : (args.includes('--funnel') ? 'funnel' : (args.includes('--cloudflare') ? 'cloudflare' : ''));
  const hasTunnelModeOverride = options.tunnelMode !== undefined
    || cliNoTunnel
    || args.includes('--funnel')
    || args.includes('--cloudflare')
    || env.RICOGATE_MCP_TUNNEL_EXPLICIT === '1'
    || (typeof env.RICOGATE_MCP_TUNNEL === 'string' && env.RICOGATE_MCP_TUNNEL !== '');
  const noTunnelBoot = cliNoTunnel || env.RICOGATE_MCP_TUNNEL === 'none';

  const initialTunnelModeSeed = (() => {
    const raw = cliTunnelMode || env.RICOGATE_MCP_TUNNEL || initialConfig.tunnel || 'cloudflare';
    return ['cloudflare', 'funnel', 'none'].includes(raw) ? raw : 'cloudflare';
  })();

  function notifyWorkspacesOfProfileChange(profileId, { prevProfile = null, nextProfile = null, mode = 'updated' } = {}) {
    const targetId = String(profileId || '').trim().toLowerCase();
    for (const w of workspaceManager.listWorkspaces()) {
      const wProfId = String(w.profileId || 'default').trim().toLowerCase();
      if (mode === 'deleted') {
        if (wProfId === targetId) {
          w.profileId = 'default';
          w.stopActiveReplSessions('profile-deleted');
          w.broadcastToolsListChanged();
        }
      } else if (wProfId === targetId) {
        if (w.toolRegistry && w.toolRegistry.cliRunner) {
          w.toolRegistry.cliRunner.stopAffectedReplSessions(targetId, prevProfile, nextProfile, 'profile-updated');
        }
        w.broadcastToolsListChanged();
      }
    }
    if (mode === 'deleted') workspaceManager.save();
    scheduleDashboardPush('profiles');
  }

  const profileManager = createProfileManager({
    ricogateMcpHome,
    projectKeyOf: (dir) => canonicalProjectKey(dir || (workspaceManager ? workspaceManager.getDefaultWorkspace().projectRoot : INITIAL_PROJECT_ROOT), realpathOrAncestor),
    onLog: (level, text) => pushServerLog(level || 'info', 'server', text)
  });

  const backendStore = createBackendStore({
    ricogateMcpHome,
    registerRedactSecret,
    scheduleDashboardPush
  });

  const { createRtkInstaller } = require('./backends/rtk');
  const rtkInstaller = createRtkInstaller({
    ricogateMcpHome,
    onLog: (level, text) => pushServerLog(level || 'info', 'server', text),
    scheduleDashboardPush
  });

  const lspManager = createLspManager({
    ricogateMcpHome,
    backendStore,
    onLog: (level, text) => pushServerLog(level || 'info', 'server', text),
    scheduleDashboardPush
  });

  workspaceManager = createWorkspaceManager({
    ricogateMcpHome,
    initialProjectRoot: INITIAL_PROJECT_ROOT,
    hasExplicitProjectRoot: HAS_EXPLICIT_PROJECT_ROOT,
    initialReadOnly: INITIAL_READ_ONLY,
    initialDisableShell: INITIAL_DISABLE_SHELL,
    initialSkipJail: INITIAL_SKIP_JAIL,
    initialProtectSecrets: INITIAL_PROTECT_SECRETS,
    hasReadOnlyOverride: HAS_READ_ONLY_OVERRIDE,
    hasProtectSecretsOverride: HAS_PROTECT_SECRETS_OVERRIDE,
    initialDisabledTools,
    initialTunnelMode: initialTunnelModeSeed,
    hasTunnelModeOverride,
    initialIncludeTokenInLink: INITIAL_INCLUDE_TOKEN_IN_LINK,
    legacyRecentProjects: legacyRecentFolders,
    profileManager,
    backendStore,
    lspManager,
    loadPresetsDetailedForRoot: presets.loadPresetsDetailed,
    registerRedactSecret,
    redactLogSecrets,
    pushServerLog,
    scheduleDashboardPush,
    nextCallId: () => ++callSeq
  });

  presets.migrateLegacyProjectPresetsOnce();

  function rotateMasterToken({ revokeOAuthAndSessions = true } = {}) {
    return keyStore.rotateMasterToken({
      revokeOAuthAndSessions,
      onRevoke: () => {
        let closedSessions = 0;
        for (const w of workspaceManager.listWorkspaces()) {
          closedSessions += w.clearTrackedSessions();
        }
        const { revokedClients = 0, revokedTokens = 0 } = oauth ? oauth.revokeAllOAuthState() : {};
        return { closedSessions, revokedClients, revokedTokens };
      },
      onRotated: () => scheduleDashboardPush('security')
    });
  }

  const osNotifier = createOsNotifier({
    enabled: !!(registerSignalHandlers && options.enableOsNotifications !== false),
    hasActiveDashboardClient: () => !!(adminRouter && typeof adminRouter.getDashboardClientCount === 'function' && adminRouter.getDashboardClientCount() > 0)
  });

  const tunnel = createTunnelManager({
    ricogateMcpHome,
    pidFile,
    port: PORT,
    getBoundPort: () => boundPort,
    supervisorPid,
    headless: isHeadless,
    loadConfig: configStore.loadConfig,
    saveConfig: configStore.saveConfig,
    getProjectRoot: () => workspaceManager.getDefaultWorkspace().projectRoot,
    realpathOrAncestor,
    getToken: () => workspaceManager.getDefaultWorkspace().instantToken || keyStore.getToken(),
    getIncludeTokenInLink: () => !!workspaceManager.getDefaultWorkspace().includeTokenInLink,
    pushServerLog,
    origConsoleWarn,
    origConsoleError,
    onStateChanged: () => {
      scheduleDashboardPush('tunnel');
      if (osNotifier) {
        const fSt = tunnel.getProviderState('funnel');
        if (fSt && fSt.snatched && fSt.snatched.id) {
          osNotifier.notifyIfDashboardClosed({
            key: `funnel-snatch:${fSt.snatched.id}`,
            title: 'Ricogate MCP — Tailscale Funnel Interrupted',
            body: fSt.error || `Tailscale Funnel on port ${fSt.snatched.port} was disconnected.`
          });
        }
        const cSt = tunnel.getProviderState('cloudflare');
        if (cSt && !cSt.active && cSt.error && /dropped/i.test(cSt.error)) {
          osNotifier.notifyIfDashboardClosed({
            key: `cf-drop:${cSt.error}`,
            title: 'Ricogate MCP — Cloudflare Tunnel Dropped',
            body: cSt.error
          });
        }
      }
    },
    tailscaleBinFn: typeof options.tailscaleBinFn === 'function' ? options.tailscaleBinFn : null,
    env
  });

  const enabledTunnelProviders = new Set();
  (() => {
    if (noTunnelBoot) return;
    if (hasTunnelModeOverride) {
      const rawOverride = cliTunnelMode || env.RICOGATE_MCP_TUNNEL || '';
      if (rawOverride === 'both') {
        enabledTunnelProviders.add('cloudflare');
        enabledTunnelProviders.add('funnel');
      } else if (rawOverride === 'cloudflare' || rawOverride === 'funnel') {
        enabledTunnelProviders.add(rawOverride);
      }
      return;
    }
    if (Array.isArray(initialConfig.enabledTunnels)) {
      for (const p of initialConfig.enabledTunnels) {
        if (p === 'cloudflare' || p === 'funnel') enabledTunnelProviders.add(p);
      }
      return;
    }
    if (Array.isArray(initialConfig.activeTunnels)) {
      for (const p of initialConfig.activeTunnels) {
        if (p === 'cloudflare' || p === 'funnel') enabledTunnelProviders.add(p);
      }
      return;
    }
    // Upgrade fallback: derive initial global providers from configured workspaces or legacy tunnel setting
    for (const w of workspaceManager.listWorkspaces()) {
      if (w.tunnelMode === 'cloudflare' || w.tunnelMode === 'funnel') {
        enabledTunnelProviders.add(w.tunnelMode);
      }
    }
    if (enabledTunnelProviders.size === 0 && (initialTunnelModeSeed === 'cloudflare' || initialTunnelModeSeed === 'funnel')) {
      enabledTunnelProviders.add(initialTunnelModeSeed);
    }
  })();

  function persistEnabledTunnels() {
    const list = [...enabledTunnelProviders];
    const mode = list.length === 2 ? 'both' : (list.length === 1 ? list[0] : 'none');
    try {
      configStore.saveConfig({
        enabledTunnels: list,
        activeTunnels: list,
        tunnel: mode === 'both' ? 'cloudflare' : mode
      });
    } catch (err) {
      pushServerLog('warn', 'tunnel', `Could not persist enabledTunnels: ${err?.message || err}`);
    }
  }

  function getEnabledTunnelProviders() {
    return new Set(enabledTunnelProviders);
  }

  const VALID_DASHBOARD_THEMES = new Set(['original', 'olive', 'purple', 'blue', 'yellow']);
  function normalizeDashboardTheme(raw) {
    const norm = typeof raw === 'string' ? raw.trim().toLowerCase() : '';
    return VALID_DASHBOARD_THEMES.has(norm) ? norm : 'original';
  }
  let dashboardThemeSaved = typeof initialConfig.dashboardTheme === 'string'
    && VALID_DASHBOARD_THEMES.has(initialConfig.dashboardTheme.trim().toLowerCase());
  let dashboardTheme = normalizeDashboardTheme(initialConfig.dashboardTheme);

  function getDashboardTheme() {
    return dashboardTheme;
  }

  function hasSavedDashboardTheme() {
    return dashboardThemeSaved;
  }

  function setDashboardTheme(raw) {
    const norm = typeof raw === 'string' ? raw.trim().toLowerCase() : '';
    if (!VALID_DASHBOARD_THEMES.has(norm)) {
      throw new HttpError(400, 'theme must be one of: original, olive, purple, blue, yellow');
    }
    configStore.saveConfig({ dashboardTheme: norm });
    dashboardTheme = norm;
    dashboardThemeSaved = true;
    scheduleDashboardPush('theme');
    return { theme: dashboardTheme };
  }

  function getDesiredTunnelProviders() {
    return new Set(enabledTunnelProviders);
  }

  async function syncActiveTunnels() {
    await tunnel.syncProviders(getDesiredTunnelProviders());
  }

  async function setGlobalTunnelProvider(provider, enabled, opts = {}) {
    if (provider !== 'cloudflare' && provider !== 'funnel') {
      throw new HttpError(400, 'Unknown tunnel provider: ' + provider);
    }
    if (enabled && provider === 'funnel' && !tunnel.isTailscaleAvailable().available) {
      return {
        success: false,
        code: 'TAILSCALE_NOT_INSTALLED',
        tailscaleInstalled: false,
        error: 'Tailscale is not installed on this machine. Install it from https://tailscale.com/download.'
      };
    }
    if (!enabled) {
      enabledTunnelProviders.delete(provider);
      persistEnabledTunnels();
      await syncActiveTunnels();
      scheduleDashboardPush('tunnel');
      const st = tunnel.getProviderState(provider);
      return {
        success: true,
        provider,
        enabled: false,
        state: st,
        error: null
      };
    }
    if (provider === 'funnel') {
      const startRes = await tunnel.startProvider('funnel', {
        forcePort: opts.forcePort || null,
        allowInterrupt: !!opts.allowInterrupt
      });
      const st = tunnel.getProviderState('funnel');
      if (startRes && startRes.ok === false && (startRes.code === 'FUNNEL_ALL_PORTS_OCCUPIED' || startRes.code === 'FUNNEL_PORT_OCCUPIED')) {
        enabledTunnelProviders.delete('funnel');
        persistEnabledTunnels();
        scheduleDashboardPush('tunnel');
        return {
          success: false,
          code: startRes.code,
          provider: 'funnel',
          enabled: false,
          port: startRes.port || null,
          target: startRes.target || '',
          ports: startRes.ports || st.ports || [],
          state: st,
          error: startRes.error || st.error || null
        };
      }
      enabledTunnelProviders.add('funnel');
      persistEnabledTunnels();
      scheduleDashboardPush('tunnel');
      return {
        success: !st.error,
        code: st.errorCode || undefined,
        provider: 'funnel',
        enabled: true,
        state: st,
        error: st.error || null
      };
    }
    enabledTunnelProviders.add(provider);
    persistEnabledTunnels();
    await syncActiveTunnels();
    scheduleDashboardPush('tunnel');
    const st = tunnel.getProviderState(provider);
    return {
      success: !st.error,
      provider,
      enabled: enabledTunnelProviders.has(provider),
      state: st,
      error: st.error || null
    };
  }

  async function refreshGlobalTunnelProvider(provider, { probeOnly = false, forcePort = null, allowInterrupt = false } = {}) {
    if (provider !== 'cloudflare' && provider !== 'funnel') {
      throw new HttpError(400, 'Unknown tunnel provider: ' + provider);
    }
    if (provider === 'funnel') {
      const avail = tunnel.isTailscaleAvailable();
      if (!avail.available) {
        if (!probeOnly) {
          enabledTunnelProviders.delete('funnel');
          persistEnabledTunnels();
        }
        scheduleDashboardPush('tunnel');
        return {
          success: false,
          code: 'TAILSCALE_NOT_INSTALLED',
          tailscaleInstalled: false,
          probed: true,
          error: 'Tailscale not installed.'
        };
      }
      const res = await tunnel.reconnectProvider('funnel', { forcePort, allowInterrupt });
      const st = tunnel.getProviderState('funnel');
      if (res && res.ok === false && (res.code === 'FUNNEL_ALL_PORTS_OCCUPIED' || res.code === 'FUNNEL_PORT_OCCUPIED')) {
        enabledTunnelProviders.delete('funnel');
        persistEnabledTunnels();
        scheduleDashboardPush('tunnel');
        return {
          success: false,
          code: res.code,
          provider: 'funnel',
          tailscaleInstalled: true,
          enabled: false,
          port: res.port || null,
          target: res.target || '',
          ports: res.ports || st.ports || [],
          state: st,
          error: res.error || st.error || null
        };
      }
      enabledTunnelProviders.add('funnel');
      persistEnabledTunnels();
      scheduleDashboardPush('tunnel');
      return {
        success: !st.error,
        code: st.errorCode || undefined,
        provider: 'funnel',
        tailscaleInstalled: true,
        enabled: true,
        state: st,
        error: st.error || null
      };
    }
    // cloudflare
    enabledTunnelProviders.add('cloudflare');
    persistEnabledTunnels();
    await tunnel.reconnectProvider('cloudflare');
    scheduleDashboardPush('tunnel');
    const st = tunnel.getProviderState('cloudflare');
    return {
      success: !st.error,
      provider: 'cloudflare',
      enabled: true,
      state: st,
      error: st.error || null
    };
  }

  async function setCloudflareProtocolGlobal(proto) {
    await tunnel.setCloudflareProtocol(proto);
    scheduleDashboardPush('tunnel');
    return {
      success: true,
      cloudflareProtocol: tunnel.getCloudflareProtocol(),
      state: tunnel.getProviderState('cloudflare')
    };
  }

  async function setTailscaleFunnelPortGlobal(portPref, { allowInterrupt = false, activateIfNeeded = false } = {}) {
    const res = await tunnel.setTailscaleFunnelPort(portPref, { allowInterrupt, activateIfNeeded });
    const st = tunnel.getProviderState('funnel');
    if (res && res.ok === false) {
      scheduleDashboardPush('tunnel');
      return {
        success: false,
        code: res.code || 'FUNNEL_PORT_OCCUPIED',
        port: res.port || null,
        target: res.target || '',
        ports: res.ports || st.ports || [],
        tailscaleFunnelPort: tunnel.getTailscaleFunnelPort(),
        state: st,
        error: res.error || st.error || 'Failed to switch Tailscale Funnel port.'
      };
    }
    if (activateIfNeeded && st.active) {
      enabledTunnelProviders.add('funnel');
      persistEnabledTunnels();
    }
    scheduleDashboardPush('tunnel');
    return {
      success: true,
      tailscaleFunnelPort: tunnel.getTailscaleFunnelPort(),
      activeFunnelPort: tunnel.getActiveFunnelPort(),
      state: st
    };
  }

  function getPublicUrlForRequest(req, wsId = 'default') {
    const matched = tunnel.matchRequestProvider(req);
    if (matched) {
      const matchedUrl = tunnel.getPublicUrl(matched);
      if (matchedUrl) return matchedUrl;
    }
    const ws = workspaceManager.getWorkspace(wsId);
    if (ws && (ws.tunnelMode === 'cloudflare' || ws.tunnelMode === 'funnel')) {
      const st = tunnel.getProviderState(ws.tunnelMode);
      if (st.active && st.url) return st.url;
    }
    return tunnel.getPublicUrl() || '';
  }

  oauth = createOAuthManager({
    ricogateMcpHome,
    version: VERSION,
    port: PORT,
    getPort: () => boundPort,
    getMasterToken: (wsId = 'default') => {
      const w = workspaceManager.getWorkspace(wsId);
      return (w && w.instantToken) ? w.instantToken : ((!w || w.isDefault) ? keyStore.getToken() : '');
    },
    getFallbackTokens: (wsId = 'default') => {
      const w = workspaceManager.getWorkspace(wsId);
      if (!w) return [];
      const out = [];
      if (w.instantToken) out.push(w.instantToken);
      if (w.isDefault) {
        const mt = keyStore.getToken();
        if (mt && !out.includes(mt)) out.push(mt);
      }
      return out;
    },
    hasWorkspace: (wsId) => workspaceManager.hasWorkspace(wsId),
    getWorkspaceInfo: (wsId) => {
      const w = workspaceManager.getWorkspace(wsId);
      return w ? { id: w.id, name: w.name, projectRoot: w.projectRoot } : null;
    },
    getPublicUrl: () => tunnel.getPublicUrl(),
    getPublicUrlForRequest,
    getDashboardTheme,
    sendJson,
    readBody,
    pushServerLog,
    onStateChanged: () => scheduleDashboardPush('oauth'),
    onPendingCreated: (info) => {
      if (osNotifier && info) {
        osNotifier.notifyIfDashboardClosed({
          key: `oauth:${info.reqId}`,
          title: 'Ricogate MCP — Approval Required',
          body: `${info.clientName || 'MCP Client'} requested access to ${info.workspaceName || 'workspace'} (code ${info.verifyCode}).`
        });
      }
    },
    onOAuthRevoked: ({ scope, workspaceId, clientId } = {}) => {
      if (scope === 'all') {
        for (const w of workspaceManager.listWorkspaces()) {
          w.revokeOAuthSessions(null);
        }
        return;
      }
      const w = workspaceManager.getWorkspace(workspaceId || 'default');
      if (w) w.revokeOAuthSessions(clientId || null);
    }
  });

  const lifecycle = createLifecycleController({
    getWorkspaceManager: () => workspaceManager,
    getTunnel: () => tunnel,
    getOAuth: () => oauth,
    getAdminRouter: () => adminRouter,
    getServer: () => server,
    getBoundPort: () => boundPort,
    defaultPort: PORT,
    isExplicitTokenOverride: () => keyStore.isExplicitOverride(),
    getToken: () => keyStore.getToken(),
    getDesiredTunnelProviders,
    getAdminSecret: () => ADMIN_SECRET,
    ricogateMcpHome,
    version: VERSION,
    canSpawnStandby: () => registerSignalHandlers,
    isHeadless: () => isHeadless,
    isSupervised: () => isSupervised,
    closeServer: (opts = {}) => close({ ...opts, exitProcess: registerSignalHandlers && opts.exitProcess !== false }),
    resetObservability: () => logger.resetAll(),
    scheduleDashboardPush
  });

  adminRouter = createAdminRouter({
    version: VERSION,
    port: PORT,
    getBoundPort: () => boundPort,
    adminSecret: ADMIN_SECRET,
    getMasterToken: () => keyStore.getToken(),
    getTokenMeta: () => keyStore.getTokenMeta(),
    getWorkspaceManager: () => workspaceManager,
    getProfileManager: () => profileManager,
    getBackendStore: () => backendStore,
    getLspManager: () => lspManager,
    getRtkInstaller: () => rtkInstaller,
    ricogateMcpHome,
    getOAuth: () => oauth,
    getTunnel: () => tunnel,
    presets,
    serverLogs,
    transportErrors,
    isShuttingDown: () => shuttingDown,
    isNoTunnelBoot: () => noTunnelBoot,
    isHeadless: () => isHeadless,
    headlessGraceMs,
    redactLogSecrets,
    pushServerLog,
    syncActiveTunnels,
    getEnabledTunnelProviders,
    setGlobalTunnelProvider,
    refreshGlobalTunnelProvider,
    setCloudflareProtocolGlobal,
    setTailscaleFunnelPortGlobal,
    getDashboardTheme,
    hasSavedDashboardTheme,
    setDashboardTheme,
    notifyWorkspacesOfProfileChange,
    rotateMasterToken,
    softRestart: lifecycle.softRestart,
    softRestartAll: lifecycle.softRestartAll,
    scheduleFullRestart: lifecycle.scheduleFullRestart,
    scheduleShutdown: lifecycle.scheduleShutdown,
    sendJson,
    readJsonBody
  });

  const mcpRouter = createMcpRouter({
    version: VERSION,
    getWorkspaceManager: () => workspaceManager,
    getOAuth: () => oauth,
    getTunnel: () => tunnel,
    getMasterToken: () => keyStore.getToken(),
    loadPresetsDetailed: presets.loadPresetsDetailed,
    getPublicUrlForRequest,
    sendJson,
    readBody,
    readJsonBody,
    pushServerLog,
    recordTransportError,
    redactSecrets: redactLogSecrets
  });

  server = http.createServer(async (req, res) => {
    try {
      let url;
      try {
        url = new URL(req.url, 'http://127.0.0.1');
      } catch {
        throw new HttpError(400, 'Malformed request URL');
      }

      const transportRoute = parseTransportRoute(url.pathname);
      if (transportRoute && transportRoute.pathToken) {
        req._pathToken = transportRoute.pathToken;
      }
      const canonicalPath = transportRoute ? transportRoute.canonicalPath : url.pathname;
      const activeWs = transportRoute ? workspaceManager.getWorkspace(transportRoute.wsId) : null;

      const activePublicUrls = tunnel.getActivePublicUrls();
      const listenPort = server.address()?.port || PORT;

      // Browser-to-localhost hardening
      if (req.headers['access-control-request-private-network'] === 'true') { res.writeHead(403); return res.end(); }
      if (!hostAllowed(req, listenPort, activePublicUrls.list)) { res.writeHead(403); return res.end(); }
      if (isLoopbackHost(req.headers.host, listenPort) && req.method !== 'GET' && req.method !== 'HEAD' && req.headers['sec-fetch-site'] === 'cross-site') {
        res.writeHead(403);
        return res.end();
      }

      const corsPath = (transportRoute && (canonicalPath === '/mcp' || canonicalPath === '/sse' || canonicalPath === '/messages'))
        || url.pathname.startsWith('/.well-known/')
        || /^\/w\/[^/]+\/\.well-known\//.test(url.pathname)
        || url.pathname.startsWith('/oauth/')
        || /^\/w\/[^/]+\/oauth\//.test(url.pathname);
      if (corsPath) {
        res.setHeader('Access-Control-Allow-Origin', '*');
        res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS, DELETE, HEAD');
        res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization, Mcp-Session-Id, x-ricogate-mcp-token, mcp-protocol-version, MCP-Protocol-Version, mcp-method, mcp-name, *');
        res.setHeader('Access-Control-Expose-Headers', 'Mcp-Session-Id, WWW-Authenticate, MCP-Protocol-Version, *');
        res.setHeader('Access-Control-Max-Age', '86400');
      }
      if (req.method === 'OPTIONS') {
        res.writeHead(204);
        return res.end();
      }

      const iconMatch = (req.method === 'GET' || req.method === 'HEAD') ? PUBLIC_ICON_PATH_RE.exec(url.pathname) : null;
      if (iconMatch) {
        const file = iconMatch[1];
        res.setHeader('Access-Control-Allow-Origin', '*');
        res.setHeader('Cache-Control', 'public, max-age=86400');
        res.setHeader('X-Content-Type-Options', 'nosniff');
        let contentType = 'image/png';
        let payload;
        if (file === 'icon.svg' || file === 'ricogate-icon.svg') {
          contentType = 'image/svg+xml; charset=utf-8';
          payload = Buffer.from(buildRicogateIconSvg(), 'utf8');
        } else if (file === 'favicon.ico') {
          contentType = 'image/x-icon';
          payload = buildRicogateIcoBuffer();
        } else {
          contentType = 'image/png';
          payload = buildRicogateIconPng(128);
        }
        res.writeHead(200, { 'Content-Type': contentType, 'Content-Length': payload.length });
        if (req.method === 'HEAD') return res.end();
        return res.end(payload);
      }

      const isAdminRoute = isAdminRoutePath(url.pathname);
      if (isAdminRoute) {
        if (!isLocalAdminRequest(req, listenPort)) return sendJson(res, 404, { error: 'Not found' });
        if (url.pathname.startsWith('/api/') && !safeEqual(req.headers['x-ricogate-mcp-admin'] || '', ADMIN_SECRET)) {
          return sendJson(res, 401, { error: 'Unauthorized' });
        }
        if (await adminRouter.handleAdminRoute(req, res, url)) return;
        return sendJson(res, 404, { error: 'Not found' });
      }

      const isPublic = isOAuthPublicPath(url.pathname);
      if (!isPublic) {
        if (!mcpRouter.authenticateTransportRequest(req, res, url, transportRoute, activeWs, listenPort)) return;
      } else if (!isLocalAdminRequest(req, listenPort)) {
        const oauthWsId = extractOAuthWorkspaceId(url.pathname);
        const oauthWs = workspaceManager.getWorkspace(oauthWsId);
        if (oauthWs && !mcpRouter.isWorkspaceExposedOnRequest(oauthWs, req, listenPort)) {
          return sendJson(res, 403, { error: 'Workspace is not exposed on the active tunnel' });
        }
      }

      if (await oauth.handleOAuthRoute(req, res, url)) return;
      if (await mcpRouter.handleMcpRoute(req, res, url, transportRoute, activeWs, listenPort)) return;

      return sendJson(res, 404, { error: 'Not found' });
    } catch (err) {
      const code = err instanceof HttpError ? err.statusCode : 500;
      const rawUrl = String(req?.url || '');
      if (/^(?:\/w\/[^/]+)?\/(mcp|sse|messages|call)(\/|\?|$)/.test(rawUrl)) {
        recordTransportError(req, code, err.message);
      }
      if (res.headersSent) {
        try {
          if (!res.writableEnded && !res.destroyed) {
            if (req._streamedSse) {
              const errPayload = { jsonrpc: '2.0', id: null, error: { code: -32603, message: err?.message || 'Internal error' } };
              res.write(`event: message\ndata: ${JSON.stringify(errPayload)}\n\n`);
            }
            res.end();
          }
        } catch {}
        return;
      }
      if (code === 413) {
        res.setHeader('Connection', 'close');
        sendJson(res, code, { error: err.message });
        res.once('finish', () => { try { req.destroy(); } catch {} });
        return;
      }
      return sendJson(res, code, { error: err.message });
    }
  });

  const cleanupTimer = setInterval(() => {
    workspaceManager.pruneAllIdleSessions();
    oauth.pruneOAuthTokens();
    oauth.prunePendingOAuthRequests();
    oauth.pruneRateLimiters();
    mcpRouter.pruneRateLimiters();
  }, 60000);
  cleanupTimer.unref();

  let sigintHandler = null;
  let sigtermHandler = null;
  let ipcMessageHandler = null;

  async function close({ exitProcess = false, signal = '' } = {}) {
    if (shuttingDown) return;
    shuttingDown = true;
    if (signal) origConsoleLog(`Ricogate MCP shutting down (${signal})…`);
    clearInterval(cleanupTimer);
    if (sigintHandler) { process.removeListener('SIGINT', sigintHandler); sigintHandler = null; }
    if (sigtermHandler) { process.removeListener('SIGTERM', sigtermHandler); sigtermHandler = null; }
    if (ipcMessageHandler) { process.removeListener('message', ipcMessageHandler); ipcMessageHandler = null; }
    logger.restoreConsole();
    try { tunnel.stopTunnel(); } catch {}
    if (shouldWritePidFile) tunnel.clearPidFile();
    try { lspManager.stopAll(); } catch {}
    workspaceManager.stopAll();
    adminRouter.closeAllDashboardSse();
    oauth.saveOAuthSync();
    await new Promise((resolve) => {
      const forceTimer = setTimeout(() => {
        if (exitProcess) process.exit(0);
        resolve();
      }, 1000);
      forceTimer.unref();
      try {
        server.close(() => {
          clearTimeout(forceTimer);
          if (exitProcess) process.exit(0);
          resolve();
        });
        if (typeof server.closeAllConnections === 'function') server.closeAllConnections();
      } catch {
        clearTimeout(forceTimer);
        if (exitProcess) process.exit(0);
        resolve();
      }
    });
  }

  function shutdown(signal) {
    close({ exitProcess: true, signal });
  }

  if (registerSignalHandlers) {
    sigintHandler = () => shutdown('SIGINT');
    sigtermHandler = () => shutdown('SIGTERM');
    ipcMessageHandler = (msg) => {
      if (msg && typeof msg === 'object' && msg.type === 'shutdown') {
        shutdown('IPC_SHUTDOWN');
      }
    };
    process.on('SIGINT', sigintHandler);
    process.on('SIGTERM', sigtermHandler);
    process.on('message', ipcMessageHandler);
  }

  server.requestTimeout = 0;
  server.keepAliveTimeout = 65000;
  server.headersTimeout = 66000;

  function start() {
    return new Promise((resolve, reject) => {
      const onError = (err) => {
        if (registerSignalHandlers && err.code === 'EADDRINUSE') {
          console.error(`Port ${PORT} is already in use — Ricogate MCP may already be running. Stop the old instance or use --port <n>.`);
          process.exit(1);
        }
        reject(err);
      };
      server.once('error', onError);
      server.listen(PORT, '127.0.0.1', () => {
        server.removeListener('error', onError);
        const actualPort = server.address()?.port || PORT;
        boundPort = actualPort;
        if (shouldWritePidFile) tunnel.writePidFile();
        const baseUrl = `http://127.0.0.1:${actualPort}`;
        if (interceptConsole || registerSignalHandlers) {
          console.log(`Ricogate MCP server on ${baseUrl} — project: ${workspaceManager.getDefaultWorkspace().projectRoot || '(no active folder)'}`);
        }
        // Prewarm PATH binary resolution & workspace filename indexes in the background
        const defRoot = workspaceManager.getDefaultWorkspace().projectRoot || '';
        prewarmSystemBinariesAsync(['rg', 'fd', 'fdfind', 'git'], defRoot).catch(() => {});
        for (const w of workspaceManager.listWorkspaces()) {
          if (w.projectRoot && w.toolRegistry && typeof w.toolRegistry.prewarmFilenameIndex === 'function') {
            w.toolRegistry.prewarmFilenameIndex();
          }
        }
        if (noTunnelBoot) {
          pushServerLog('info', 'tunnel', 'Tunnel disabled at startup (--no-tunnel / local only)');
        } else {
          syncActiveTunnels().catch(err => {
            origConsoleError(`Tunnel startup failed: ${err.message}`);
          });
        }
        if ((interceptConsole || registerSignalHandlers) && workspaceManager.getDefaultWorkspace().skipJail) {
          console.log('WARNING: --dangerously-skip-jail is ON. The AI can access the whole machine.');
        }
        resolve({ port: actualPort, baseUrl });
      });
    });
  }

  return {
    server,
    start,
    close,
    getPort: () => boundPort,
    getBaseUrl: () => `http://127.0.0.1:${boundPort}`,
    getAdminSecret: () => ADMIN_SECRET,
    getMasterToken: () => keyStore.getToken(),
    workspaceManager,
    profileManager,
    oauth,
    tunnel
  };
}

function startFromCli() {
  const instance = createServer({
    argv: process.argv.slice(2),
    env: process.env,
    interceptConsole: true,
    registerSignalHandlers: true,
    writePidFile: true,
    scrubBootstrapEnv: true
  });
  instance.start().catch((err) => {
    console.error(err && err.message ? err.message : String(err));
    process.exit(1);
  });
  return instance;
}

if (require.main === module) {
  startFromCli();
}

module.exports = {
  createServer,
  startFromCli
};
