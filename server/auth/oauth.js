'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const {
  sha256hex,
  safeEqual,
  getClientRateKey,
  createRateLimiter
} = require('../security');
const {
  writePrivateFileAtomic,
  writePrivateFileAtomicAsync
} = require('../storage/atomic-file');
const { buildRicogateIconDataUri } = require('../shared/icon');
const {
  SUPPORTED_SCOPES,
  SUPPORTED_SCOPE_SET,
  parseScopes,
  expandCapabilities,
  scopeAllowsRead,
  scopeAllowsWrite,
  scopeAllowsShell,
  isScopeSubset
} = require('./scopes');

const ROOT_OAUTH_PATHS = new Set([
  '/.well-known/oauth-authorization-server',
  '/.well-known/openid-configuration',
  '/oauth/register',
  '/oauth/authorize',
  '/oauth/authorize/status',
  '/oauth/authorize/complete',
  '/oauth/token'
]);
const WS_OAUTH_PREFIX_RE = /^\/w\/(ws_default|ws_[a-f0-9]{6,12})(\/(?:\.well-known\/(?:oauth-authorization-server|openid-configuration)|oauth\/(?:register|authorize(?:\/status|\/complete)?|token)))$/;
const WS_DISCOVERY_INSERTION_RE = /^\/\.well-known\/(?:oauth-authorization-server|openid-configuration)\/w\/(ws_default|ws_[a-f0-9]{6,12})(?:\/(?:mcp|sse))?$/;
const ROOT_DISCOVERY_SUFFIX_RE = /^\/\.well-known\/(?:oauth-authorization-server|openid-configuration)\/(?:mcp|sse)$/;
const WS_PROTECTED_RESOURCE_SUFFIX_RE = /^\/w\/(ws_default|ws_[a-f0-9]{6,12})(?:\/.*)?$/;

function normWs(id) {
  const clean = typeof id === 'string' && id.trim() ? id.trim() : 'default';
  return clean === 'ws_default' ? 'default' : clean;
}

function routeSegForWs(id) {
  const n = normWs(id);
  return n === 'default' ? 'ws_default' : n;
}

function isOAuthPublicPath(pathname) {
  if (typeof pathname !== 'string') return false;
  if (ROOT_OAUTH_PATHS.has(pathname)) return true;
  if (pathname === '/.well-known/oauth-protected-resource' || pathname.startsWith('/.well-known/oauth-protected-resource/')) {
    return true;
  }
  if (WS_OAUTH_PREFIX_RE.test(pathname)) return true;
  if (WS_DISCOVERY_INSERTION_RE.test(pathname)) return true;
  if (ROOT_DISCOVERY_SUFFIX_RE.test(pathname)) return true;
  return false;
}

function escapeHtml(s) {
  return String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

function isLoopbackRedirectHost(hostname) {
  return ['127.0.0.1', 'localhost', '[::1]'].includes(String(hostname || '').toLowerCase());
}

function validRedirectUri(u) {
  try {
    const x = new URL(String(u));
    if (x.hash || x.username || x.password) return false;
    if (x.protocol === 'https:') return true;
    return x.protocol === 'http:' && isLoopbackRedirectHost(x.hostname);
  } catch { return false; }
}

/**
 * OAuth 2.1 / RFC 8252 redirect URI matching: exact match for https URIs,
 * and exact match modulo dynamic port for native loopback http URIs.
 */
function redirectUriMatches(registered, candidate) {
  if (registered === candidate) return true;
  try {
    const a = new URL(registered);
    const b = new URL(candidate);
    if (a.protocol !== 'http:' || b.protocol !== 'http:') return false;
    if (!isLoopbackRedirectHost(a.hostname) || a.hostname.toLowerCase() !== b.hostname.toLowerCase()) return false;
    return a.pathname === b.pathname && a.search === b.search && !b.hash && !b.username && !b.password;
  } catch { return false; }
}

function generateVerifyCode() {
  const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  const bytes = crypto.randomBytes(6);
  let raw = '';
  for (let i = 0; i < 6; i++) raw += alphabet[bytes[i] % alphabet.length];
  return raw.slice(0, 3) + '-' + raw.slice(3, 6);
}

function createOAuthManager({
  ricogateMcpHome,
  port,
  getPort,
  getMasterToken,
  getFallbackTokens = null,
  getPublicUrl,
  getPublicUrlForRequest = null,
  version = '',
  sendJson,
  readBody,
  pushServerLog,
  onStateChanged = () => {},
  onPendingCreated = null,
  onOAuthRevoked = () => {},
  hasWorkspace = (id) => id === 'default',
  getWorkspaceInfo = () => null,
  getDashboardTheme = () => 'original'
}) {
  const OAUTH_THEME_SWATCHES = {
    original: '#f59e0b',
    olive: '#a3b856',
    purple: '#b682ff',
    blue: '#4da6ff',
    yellow: '#f7cf1d'
  };
  const resolveOAuthTheme = () => {
    const raw = typeof getDashboardTheme === 'function' ? String(getDashboardTheme() || '').trim().toLowerCase() : '';
    return Object.prototype.hasOwnProperty.call(OAUTH_THEME_SWATCHES, raw) ? raw : 'original';
  };
  const resolvePort = () => (typeof getPort === 'function' ? getPort() : port);
  const resolvePublicUrl = (req, wsId = 'default') => {
    if (typeof getPublicUrlForRequest === 'function') {
      const matched = getPublicUrlForRequest(req, wsId);
      if (matched) return matched;
    }
    return typeof getPublicUrl === 'function' ? (getPublicUrl() || '') : '';
  };
  const oauthClientsFile = path.join(ricogateMcpHome, 'oauth-clients.json');
  const oauthTokensFile = path.join(ricogateMcpHome, 'oauth-tokens.json');

  function loadOAuthStore(file) {
    try { return new Map(Object.entries(JSON.parse(fs.readFileSync(file, 'utf8')))); }
    catch { return new Map(); }
  }

  const oauthClients = loadOAuthStore(oauthClientsFile);
  const oauthTokens = loadOAuthStore(oauthTokensFile);
  const oauthCodes = new Map(); // code -> { exp, challenge, method, clientId, redirectUri, scope }
  const pendingOAuthRequests = new Map(); // reqId -> { ... scope }

  const registerLimiter = createRateLimiter({ windowMs: 60000, maxPerKey: 20, maxGlobal: 20 });
  const authorizeGetLimiter = createRateLimiter({ windowMs: 60000, maxPerKey: 20, maxGlobal: 60 });
  const authorizeFailLimiter = createRateLimiter({ windowMs: 60000, maxPerKey: 10, maxGlobal: 10 });
  const tokenRequestLimiter = createRateLimiter({ windowMs: 60000, maxPerKey: 30, maxGlobal: 60 });
  const tokenFailLimiter = createRateLimiter({ windowMs: 60000, maxPerKey: 15, maxGlobal: 30 });

  const EXPIRED_ACCESS_GRACE_MS = 10 * 60 * 1000;

  function pruneOAuthTokens() {
    const now = Date.now();
    for (const [hash, rec] of oauthTokens) {
      if (!rec || !rec.exp) continue;
      if (rec.type === 'access') {
        if (rec.exp + EXPIRED_ACCESS_GRACE_MS <= now) oauthTokens.delete(hash);
      } else if (rec.exp <= now) {
        oauthTokens.delete(hash);
      }
    }
  }
  pruneOAuthTokens();

  function prunePendingOAuthRequests() {
    const now = Date.now();
    for (const [k, v] of pendingOAuthRequests) {
      if (!v || v.exp <= now) pendingOAuthRequests.delete(k);
    }
  }

  function pruneRateLimiters() {
    registerLimiter.prune();
    authorizeGetLimiter.prune();
    authorizeFailLimiter.prune();
    tokenRequestLimiter.prune();
    tokenFailLimiter.prune();
  }

  function serializeActiveTokens() {
    const now = Date.now();
    const out = {};
    for (const [hash, rec] of oauthTokens.entries()) {
      if (!rec || (rec.exp && rec.exp <= now)) continue;
      out[hash] = rec;
    }
    return JSON.stringify(out);
  }

  let oauthSaveQueued = false;
  let oauthSaveInFlight = false;
  async function flushOAuthWrites() {
    if (oauthSaveInFlight) { oauthSaveQueued = true; return; }
    oauthSaveInFlight = true;
    try {
      do {
        oauthSaveQueued = false;
        pruneOAuthTokens();
        const clientsSnap = JSON.stringify(Object.fromEntries(oauthClients));
        const tokensSnap = serializeActiveTokens();
        for (const [file, data] of [[oauthClientsFile, clientsSnap], [oauthTokensFile, tokensSnap]]) {
          await writePrivateFileAtomicAsync(file, data);
        }
      } while (oauthSaveQueued);
    } catch {} finally {
      oauthSaveInFlight = false;
    }
  }

  function saveOAuth() {
    pruneOAuthTokens();
    flushOAuthWrites();
  }

  function saveOAuthSync() {
    pruneOAuthTokens();
    try {
      for (const [file, data] of [
        [oauthClientsFile, JSON.stringify(Object.fromEntries(oauthClients))],
        [oauthTokensFile, serializeActiveTokens()]
      ]) {
        writePrivateFileAtomic(file, data);
      }
    } catch {}
  }

  function pruneOAuthClients() {
    if (oauthClients.size <= 100) return;
    const activeClientIds = new Set();
    const now = Date.now();
    for (const rec of oauthTokens.values()) {
      if (rec && rec.clientId && (!rec.exp || rec.exp > now)) activeClientIds.add(rec.clientId);
    }
    const unauthorized = [];
    const authorizedList = [];
    for (const entry of oauthClients.entries()) {
      const [id, c] = entry;
      if (c.authorizedAt || activeClientIds.has(id)) authorizedList.push(entry);
      else unauthorized.push(entry);
    }
    unauthorized.sort((a, b) => (a[1].createdAt || 0) - (b[1].createdAt || 0));
    authorizedList.sort((a, b) => (a[1].createdAt || 0) - (b[1].createdAt || 0));
    const excess = oauthClients.size - 100;
    const toDelete = [...unauthorized, ...authorizedList].slice(0, excess);
    for (const [id] of toDelete) oauthClients.delete(id);
  }

  function verifyFallbackToken(submittedToken, wsId = 'default') {
    if (!submittedToken) return false;
    if (typeof getFallbackTokens === 'function') {
      const candidates = getFallbackTokens(wsId);
      if (Array.isArray(candidates)) {
        return candidates.some(tok => typeof tok === 'string' && tok.length > 0 && safeEqual(submittedToken, tok));
      }
    }
    const expected = typeof getMasterToken === 'function' ? getMasterToken(wsId) : '';
    return !!(expected && safeEqual(submittedToken, expected));
  }

  function buildOAuthRedirectUrl(pending, req, { code, error }) {
    const wsId = normWs(pending && pending.workspaceId);
    const publicUrl = (pending && pending.originBase) || resolvePublicUrl(req, wsId);
    const base = publicUrl || `http://${req.headers.host || '127.0.0.1:' + resolvePort()}`;
    const prefix = (pending && typeof pending.oauthPrefix === 'string')
      ? pending.oauthPrefix
      : (wsId === 'default' ? '' : `/w/${routeSegForWs(wsId)}`);
    const issBase = prefix ? `${base}${prefix}` : base;
    const target = new URL(pending.redirectUri);
    if (pending.state) target.searchParams.set('state', pending.state);
    target.searchParams.set('iss', issBase);
    if (code) target.searchParams.set('code', code);
    else if (error) target.searchParams.set('error', error);
    return target.toString();
  }

  function renderAuthorizePage(res, statusCode, { reqId, verifyCode, clientId, clientName, clientUri, redirectUri, scope, error, showFallbackOpen, oauthPrefix = '', workspaceName = '' }) {
    const parsed = new URL(redirectUri);
    const isLoopback = parsed.protocol === 'http:' && isLoopbackRedirectHost(parsed.hostname);
    const displayName = clientName || parsed.host || 'Unnamed MCP Client';
    const isWorkspaceScoped = !!oauthPrefix;
    const tokenLabel = isWorkspaceScoped ? 'Workspace Token' : 'Master Token';
    const tokenHelpHtml = isWorkspaceScoped
      ? 'Paste this workspace\'s instant token (from the <strong>Copy Workspace Token</strong> button in your Ricogate MCP dashboard):'
      : 'Paste your Ricogate MCP master token (from the Security sidepanel or <code>~/.ricogate-mcp/token</code>):';
    const tokenPlaceholder = isWorkspaceScoped ? 'Paste workspace token' : 'Paste Ricogate MCP master token';
    const nonce = crypto.randomBytes(16).toString('base64');
    const activeTheme = resolveOAuthTheme();
    const swatchHex = OAUTH_THEME_SWATCHES[activeTheme] || '#f59e0b';
    const faviconUri = buildRicogateIconDataUri(swatchHex);
    const html = `<!DOCTYPE html><html lang="en" data-theme="${activeTheme}"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Authorize Ricogate MCP</title><link id="oauthFavicon" rel="icon" type="image/svg+xml" href="${faviconUri}">
<style>:root{color-scheme:dark;--bg:#0d0c0a;--card:#151311;--inner:#100f0d;--border:#29241f;--text:#f5f0eb;--muted:#96897b;--meta:#d6cdc2;--accent:#f59e0b;--accent-rgb:245,158,11;--accent-soft:#fcd34d;--warn-text:#fde68a;--err-text:#fca5a5;--btn-bg:linear-gradient(135deg,#f59e0b,#d9480f);--btn-border:#d9480f;--btn-text:#fff;--no-bg:#1a1715;--box-shadow:0 12px 36px rgba(0,0,0,.45);--radius:14px;--radius-sm:8px}
:root[data-theme="original"]{color-scheme:dark light;--bg:#0d0c0a;--card:#151311;--inner:#100f0d;--border:#29241f;--text:#f5f0eb;--muted:#96897b;--meta:#d6cdc2;--no-bg:#1a1715;--radius:14px;--radius-sm:8px}
@media (prefers-color-scheme: light){:root:not([data-theme]),:root[data-theme="original"]{--bg:#faf7f2;--card:#ffffff;--inner:#f5f0e8;--border:#e8e0d5;--text:#1d1916;--muted:#6f6254;--meta:#3d352e;--accent-soft:#b45309;--warn-text:#92400e;--err-text:#b91c1c;--no-bg:#f5f0e8;--box-shadow:0 10px 28px rgba(29,25,22,.1)}}
:root[data-theme="olive"]{color-scheme:dark;--bg:#090a09;--card:#111311;--inner:#0c0e0c;--border:#242922;--text:#f1f3ee;--muted:#8b9386;--meta:#d2d8cc;--accent:#a3b856;--accent-rgb:163,184,86;--accent-soft:#d7e69b;--warn-text:#e8f2be;--btn-bg:linear-gradient(135deg,#a6bc56,#7a8f31);--btn-border:#7a8f31;--btn-text:#0a0c08;--no-bg:#181b17;--radius:10px;--radius-sm:6px}
:root[data-theme="purple"]{color-scheme:dark;--bg:#09080c;--card:#111016;--inner:#0c0b10;--border:#252230;--text:#f5f3fa;--muted:#8f8aa0;--meta:#d6d2e2;--accent:#b682ff;--accent-rgb:182,130,255;--accent-soft:#dfc7ff;--warn-text:#eee0ff;--btn-bg:linear-gradient(135deg,#9b5cff,#6d28d9);--btn-border:#7c3aed;--btn-text:#fff;--no-bg:#181620;--radius:14px;--radius-sm:8px}
:root[data-theme="blue"]{color-scheme:dark;--bg:#080a0e;--card:#101319;--inner:#0b0e14;--border:#212835;--text:#f0f4f8;--muted:#8492a6;--meta:#cdd6e2;--accent:#4da6ff;--accent-rgb:77,166,255;--accent-soft:#bfdeff;--warn-text:#dbeeff;--btn-bg:linear-gradient(135deg,#3b82f6,#1d4ed8);--btn-border:#2563eb;--btn-text:#fff;--no-bg:#161b24;--radius:12px;--radius-sm:7px}
:root[data-theme="yellow"]{color-scheme:dark;--bg:#09090b;--card:#121215;--inner:#0c0c0f;--border:#26262d;--text:#f6f6f3;--muted:#90909c;--meta:#dadad4;--accent:#f7cf1d;--accent-rgb:247,207,29;--accent-soft:#fef08a;--warn-text:#fef9c3;--btn-bg:linear-gradient(135deg,#f7cf1d,#e0ac06);--btn-border:#d4a106;--btn-text:#09090b;--no-bg:#1a1a1f;--radius:8px;--radius-sm:5px}
body{font-family:system-ui,-apple-system,sans-serif;background:var(--bg);color:var(--text);display:flex;align-items:center;justify-content:center;min-height:100vh;margin:0;padding:16px;background-image:radial-gradient(ellipse 60% 40% at 50% -10%,rgba(var(--accent-rgb),.15),transparent 70%)}
:root[data-theme="olive"] body{background-image:radial-gradient(ellipse 62% 38% at 50% -10%,rgba(163,184,86,.14),transparent 68%),radial-gradient(circle at 16% 18%,rgba(106,125,43,.06),transparent 44%),repeating-linear-gradient(0deg,rgba(255,255,255,.01) 0 1px,transparent 1px 5px)}
:root[data-theme="purple"] body{background-image:radial-gradient(ellipse 60% 38% at 50% -10%,rgba(139,92,246,.18),transparent 68%),radial-gradient(circle at 84% 16%,rgba(182,130,255,.055),transparent 44%)}
:root[data-theme="blue"] body{background-image:radial-gradient(ellipse 62% 38% at 50% -10%,rgba(37,99,235,.18),transparent 68%),radial-gradient(circle at 14% 20%,rgba(77,166,255,.055),transparent 44%)}
:root[data-theme="yellow"] body{background-image:radial-gradient(ellipse 62% 38% at 50% -10%,rgba(247,207,29,.14),transparent 68%),radial-gradient(circle at 86% 18%,rgba(247,207,29,.05),transparent 44%),repeating-linear-gradient(-45deg,rgba(255,255,255,.014) 0 1px,transparent 1px 11px)}
.box{max-width:480px;width:100%;background:var(--card);border:1px solid var(--border);border-radius:var(--radius);padding:24px;box-sizing:border-box;box-shadow:var(--box-shadow)}
h1{font-size:18px;margin:0 0 12px}p{font-size:13px;color:var(--muted);line-height:1.5;margin:0 0 12px}code{color:var(--accent);word-break:break-all;font-family:monospace}
.ws-badge{display:inline-block;background:rgba(var(--accent-rgb),.14);border:1px solid rgba(var(--accent-rgb),.4);color:var(--accent-soft);border-radius:var(--radius-sm);padding:3px 9px;font-size:11px;font-weight:600;margin:0 0 12px}
.meta{background:var(--inner);border:1px solid var(--border);border-radius:var(--radius-sm);padding:10px 12px;margin:0 0 14px;font-size:12px;color:var(--meta);word-break:break-all}
.meta div+div{margin-top:6px}.warn{background:rgba(245,158,11,.12);border:1px solid rgba(245,158,11,.45);color:var(--warn-text);border-radius:var(--radius-sm);padding:9px 11px;font-size:12px;margin:0 0 14px;line-height:1.45}
.err{background:rgba(239,68,68,.12);border:1px solid #ef4444;color:var(--err-text);border-radius:var(--radius-sm);padding:9px 11px;font-size:12px;margin:0 0 14px;line-height:1.45}
.dash-wait{background:rgba(var(--accent-rgb),.08);border:1px solid rgba(var(--accent-rgb),.35);border-radius:calc(var(--radius) - 2px);padding:14px;margin:0 0 14px;text-align:center}
.dash-wait-title{font-size:13px;font-weight:700;color:var(--text);margin-bottom:6px}
.verify-code{display:inline-block;font-family:monospace;font-size:24px;font-weight:800;letter-spacing:.18em;color:var(--accent);background:var(--inner);border:1px solid rgba(var(--accent-rgb),.45);border-radius:var(--radius-sm);padding:8px 16px;margin:8px 0}
.dash-status{font-size:12px;color:var(--meta);margin-top:6px}
details{margin-top:12px;border-top:1px solid var(--border);padding-top:12px}
summary{cursor:pointer;font-size:12px;color:var(--muted);user-select:none}summary:hover{color:var(--accent)}
input[type=password]{width:100%;box-sizing:border-box;padding:10px 12px;border-radius:var(--radius-sm);border:1px solid var(--border);background:var(--inner);color:var(--text);font-family:monospace;font-size:13px;margin:8px 0 12px}
.row{display:flex;gap:10px}button{flex:1;padding:10px;border-radius:var(--radius-sm);border:1px solid var(--border);cursor:pointer;font-weight:600;font-size:13px}
.ok{background:var(--btn-bg);border-color:var(--btn-border);color:var(--btn-text)}.no{background:var(--no-bg);color:var(--text)}</style></head>
<body><div class="box">
<h1>Authorize MCP Client</h1>
${workspaceName ? `<div class="ws-badge">Workspace: ${escapeHtml(workspaceName)}</div>` : ''}
<p><strong>${escapeHtml(displayName)}</strong> is requesting access to your Ricogate MCP server. Verify the destination and scope below before approving:</p>
<div class="meta">
<div><strong>Client Name:</strong> <code>${escapeHtml(displayName)}</code></div>
<div><strong>Client ID:</strong> <code>${escapeHtml(clientId)}</code></div>
${clientUri ? `<div><strong>Client URI:</strong> <code>${escapeHtml(clientUri)}</code></div>` : ''}
<div><strong>Requested Scope:</strong> <code>${escapeHtml(scope || 'mcp')}</code></div>
<div><strong>Redirect Host:</strong> <code>${escapeHtml(parsed.host)}</code></div>
<div><strong>Callback URI:</strong> <code>${escapeHtml(redirectUri)}</code></div>
</div>
${isLoopback ? '<div class="warn"><strong>Localhost callback:</strong> This client redirects to a local loopback address. Only approve if you just started this authorization yourself on this machine.</div>' : ''}
${error ? `<div class="err">${escapeHtml(error)}</div>` : ''}
<div class="dash-wait">
<div class="dash-wait-title">Confirm in your local Ricogate MCP Dashboard</div>
<p style="margin:0 0 4px;">Match this verification code in the popup on <code>http://127.0.0.1:${resolvePort()}/</code> and click <strong>Yes</strong>:</p>
<div class="verify-code">${escapeHtml(verifyCode || '------')}</div>
<div class="dash-status" id="authStatus">Waiting for Yes / No confirmation in your Ricogate MCP dashboard…</div>
<noscript><p class="warn" style="margin-top:10px;">JavaScript is disabled. After confirming in the dashboard, <a style="color:var(--accent)" href="${oauthPrefix}/oauth/authorize/complete?req_id=${encodeURIComponent(reqId)}">click here to continue</a>.</p></noscript>
</div>
<details${showFallbackOpen ? ' open' : ''}>
<summary>Can't access local dashboard? Approve with ${tokenLabel} instead</summary>
<p style="margin-top:10px;">${tokenHelpHtml}</p>
<form method="POST" action="${oauthPrefix}/oauth/authorize">
<input type="hidden" name="req_id" value="${escapeHtml(reqId)}">
<input type="password" name="token" placeholder="${tokenPlaceholder}" autocomplete="off" required>
<div class="row">
<button type="submit" name="decision" value="deny" class="no" formnovalidate>Deny</button>
<button type="submit" name="decision" value="approve" class="ok">Approve Access</button>
</div></form></details>
<script nonce="${nonce}">
(function(){
  var swatches = { original: '#f59e0b', olive: '#a3b856', purple: '#b682ff', blue: '#4da6ff', yellow: '#f7cf1d' };
  function applyOAuthTheme(t){
    if (!t || !swatches[t]) return;
    if (document.documentElement.getAttribute('data-theme') === t) return;
    document.documentElement.setAttribute('data-theme', t);
    var fav = document.getElementById('oauthFavicon');
    if (fav) {
      var enc = encodeURIComponent(swatches[t]);
      fav.setAttribute('href', "data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 64 64' width='64' height='64'%3E%3Crect width='64' height='64' rx='15' fill='%230c0c0f'/%3E%3Crect x='2.5' y='2.5' width='59' height='59' rx='12.5' fill='none' stroke='" + enc + "' stroke-opacity='0.32' stroke-width='2'/%3E%3Cpath d='M13 51V31a19 19 0 0 1 38 0v20' fill='none' stroke='" + enc + "' stroke-opacity='0.48' stroke-width='3.6' stroke-linecap='round'/%3E%3Ccircle cx='32' cy='12' r='3.4' fill='" + enc + "'/%3E%3Cpath d='M23 23h11.2c5.4 0 8.8 3 8.8 7.6 0 3.3-1.9 5.8-5.1 6.8L43.5 47h-6.1l-4.9-8.3H28.4V47H23V23zm5.4 4.6v6.5h5.3c2.5 0 4-1.2 4-3.25s-1.5-3.25-4-3.25h-5.3z' fill='" + enc + "'/%3E%3C/svg%3E");
    }
  }
  var reqId = ${JSON.stringify(reqId)};
  var oauthPrefix = ${JSON.stringify(oauthPrefix)};
  var statusEl = document.getElementById('authStatus');
  var timer = setInterval(function(){
    fetch(oauthPrefix + '/oauth/authorize/status?req_id=' + encodeURIComponent(reqId), { cache: 'no-store' })
      .then(function(r){ return r.json(); })
      .then(function(d){
        if (d && d.theme) applyOAuthTheme(d.theme);
        if (!d || d.status === 'pending') return;
        clearInterval(timer);
        if (d.status === 'approved' || d.status === 'denied') {
          if (statusEl) statusEl.textContent = d.status === 'approved' ? 'Approved — redirecting back to client…' : 'Denied — redirecting back to client…';
          window.location.replace(oauthPrefix + '/oauth/authorize/complete?req_id=' + encodeURIComponent(reqId));
        } else if (d.status === 'expired') {
          if (statusEl) statusEl.textContent = 'Authorization request expired. Please restart from your AI client.';
        }
      })
      .catch(function(){});
  }, 1500);
})();
</script>
</div></body></html>`;
    res.writeHead(statusCode, {
      'Content-Type': 'text/html; charset=utf-8',
      'Cache-Control': 'no-store',
      'Pragma': 'no-cache',
      'X-Frame-Options': 'DENY',
      'Content-Security-Policy': `default-src 'none'; style-src 'unsafe-inline'; img-src data:; script-src 'nonce-${nonce}'; connect-src 'self'; frame-ancestors 'none'`
    });
    return res.end(html);
  }

  function sendRateLimited(res, retryAfterSec, msg) {
    res.setHeader('Retry-After', String(retryAfterSec || 60));
    return sendJson(res, 429, { error: 'rate_limited', error_description: msg });
  }

  function isExpiredOAuthToken(token, expectedWorkspaceId = 'default') {
    if (!token) return false;
    const rec = oauthTokens.get(sha256hex(token));
    return !!(
      rec &&
      rec.type === 'access' &&
      normWs(rec.workspaceId) === normWs(expectedWorkspaceId) &&
      rec.exp &&
      rec.exp <= Date.now()
    );
  }

  function verifyOAuthBearer(token, expectedWorkspaceId = 'default') {
    if (!token) return null;
    const rec = oauthTokens.get(sha256hex(token));
    if (!rec || rec.type !== 'access' || (rec.exp && rec.exp <= Date.now())) return null;
    const recWsId = normWs(rec.workspaceId);
    if (recWsId !== normWs(expectedWorkspaceId)) return null;
    const now = Date.now();
    if (!rec.lastUsedAt || now - rec.lastUsedAt > 60000) {
      rec.lastUsedAt = now;
      const client = rec.clientId ? oauthClients.get(rec.clientId) : null;
      if (client) client.lastUsedAt = now;
      saveOAuth();
    }
    const parsed = parseScopes(rec.scope || 'mcp');
    const scope = parsed.ok ? parsed.scope : 'mcp';
    return {
      ok: true,
      kind: 'oauth',
      workspaceId: recWsId,
      clientId: rec.clientId || null,
      scope,
      scopes: new Set(scope.split(' '))
    };
  }

  function revokeWorkspaceOAuthState(workspaceId) {
    const wsId = normWs(workspaceId);
    let revokedClients = 0;
    let revokedTokens = 0;
    for (const [id, c] of oauthClients.entries()) {
      if (normWs(c && c.workspaceId) === wsId) {
        oauthClients.delete(id);
        revokedClients++;
      }
    }
    for (const [hash, rec] of oauthTokens.entries()) {
      if (normWs(rec && rec.workspaceId) === wsId) {
        oauthTokens.delete(hash);
        revokedTokens++;
      }
    }
    for (const [code, rec] of oauthCodes.entries()) {
      if (normWs(rec && rec.workspaceId) === wsId) {
        oauthCodes.delete(code);
      }
    }
    for (const [rid, rec] of pendingOAuthRequests.entries()) {
      if (normWs(rec && rec.workspaceId) === wsId) {
        pendingOAuthRequests.delete(rid);
      }
    }
    saveOAuth();
    try { onOAuthRevoked({ scope: 'workspace', workspaceId: wsId, clientId: null }); } catch {}
    try { onStateChanged('oauth'); } catch {}
    return { workspaceId: wsId, revokedClients, revokedTokens };
  }

  function revokeAllOAuthState() {
    const revokedTokens = oauthTokens.size;
    const revokedClients = oauthClients.size;
    oauthTokens.clear();
    oauthClients.clear();
    oauthCodes.clear();
    pendingOAuthRequests.clear();
    saveOAuth();
    try { onOAuthRevoked({ scope: 'all', workspaceId: null, clientId: null }); } catch {}
    try { onStateChanged('oauth'); } catch {}
    return { revokedClients, revokedTokens };
  }

  function revokeOAuthClient(clientId, expectedWorkspaceId = null) {
    const client = oauthClients.get(clientId);
    if (!client) return null;
    if (expectedWorkspaceId !== null && expectedWorkspaceId !== undefined && normWs(client.workspaceId) !== normWs(expectedWorkspaceId)) {
      return null;
    }
    oauthClients.delete(clientId);
    let revokedTokens = 0;
    for (const [hash, rec] of oauthTokens.entries()) {
      if (rec && rec.clientId === clientId) {
        oauthTokens.delete(hash);
        revokedTokens++;
      }
    }
    for (const [code, rec] of oauthCodes.entries()) {
      if (rec && rec.clientId === clientId) oauthCodes.delete(code);
    }
    for (const [rid, rec] of pendingOAuthRequests.entries()) {
      if (rec && rec.clientId === clientId) pendingOAuthRequests.delete(rid);
    }
    saveOAuth();
    try { onOAuthRevoked({ scope: 'client', workspaceId: normWs(client.workspaceId), clientId }); } catch {}
    try { onStateChanged('oauth'); } catch {}
    return { client, revokedTokens };
  }

  function decidePendingRequest(reqId, decision) {
    prunePendingOAuthRequests();
    const pending = pendingOAuthRequests.get(reqId);
    if (!pending || pending.exp <= Date.now() || pending.status !== 'pending') {
      if (pending && pending.exp <= Date.now()) pendingOAuthRequests.delete(reqId);
      return { ok: false, status: 404, error: 'Authorization request expired or already handled' };
    }
    if (decision === 'deny') {
      pending.status = 'denied';
      pending.exp = Date.now() + 60000;
      try { onStateChanged('oauth'); } catch {}
      return { ok: true, status: 'denied', pending };
    }
    const pendingWsId = normWs(pending.workspaceId);
    const client = oauthClients.get(pending.clientId);
    if (!client || normWs(client.workspaceId) !== pendingWsId) {
      pendingOAuthRequests.delete(reqId);
      return { ok: false, status: 400, error: 'Client registration no longer exists' };
    }
    client.authorizedAt = Date.now();
    client.grantedScope = pending.scope || client.scope || 'mcp';
    const code = crypto.randomBytes(32).toString('hex');
    oauthCodes.set(code, {
      exp: Date.now() + 60000,
      challenge: pending.challenge,
      method: 'S256',
      clientId: pending.clientId,
      workspaceId: pendingWsId,
      redirectUri: pending.redirectUri,
      scope: pending.scope || 'mcp'
    });
    if (oauthCodes.size > 100) {
      for (const [k, v] of oauthCodes) {
        if (v.exp < Date.now()) oauthCodes.delete(k);
      }
    }
    pending.status = 'approved';
    pending.code = code;
    pending.exp = Date.now() + 60000;
    saveOAuth();
    try { onStateChanged('oauth'); } catch {}
    return { ok: true, status: 'approved', pending, client };
  }

  function getDashboardOAuthState(workspaceId = null) {
    pruneOAuthTokens();
    prunePendingOAuthRequests();
    const filterWs = workspaceId !== null && workspaceId !== undefined ? normWs(workspaceId) : null;
    const now = Date.now();
    let oauthActiveAccessTokens = 0;
    let oauthActiveRefreshTokens = 0;
    const clientAccessExp = new Map();
    const clientHasRefresh = new Set();
    for (const rec of oauthTokens.values()) {
      if (!rec || (rec.exp && rec.exp <= now)) continue;
      if (filterWs !== null && normWs(rec.workspaceId) !== filterWs) continue;
      if (rec.type === 'access') {
        oauthActiveAccessTokens++;
        if (rec.clientId && rec.exp) {
          const prev = clientAccessExp.get(rec.clientId) || 0;
          if (rec.exp > prev) clientAccessExp.set(rec.clientId, rec.exp);
        }
      } else if (rec.type === 'refresh') {
        oauthActiveRefreshTokens++;
        if (rec.clientId) clientHasRefresh.add(rec.clientId);
      }
    }
    const approvedClients = [...oauthClients.entries()]
      .filter(([, c]) => c && c.authorizedAt && (filterWs === null || normWs(c.workspaceId) === filterWs))
      .map(([id, c]) => {
        const cWsId = normWs(c.workspaceId);
        const wsInfo = typeof getWorkspaceInfo === 'function' ? getWorkspaceInfo(cWsId) : null;
        return {
          id,
          workspaceId: cWsId,
          workspaceName: (wsInfo && wsInfo.name) ? String(wsInfo.name) : (cWsId === 'default' ? 'Default Workspace' : cWsId),
          name: c.name || (Array.isArray(c.redirectHosts) && c.redirectHosts[0]) || 'Unnamed MCP Client',
          clientUri: c.clientUri || '',
          redirectHosts: Array.isArray(c.redirectHosts) ? c.redirectHosts : [],
          scope: c.grantedScope || c.scope || 'mcp',
          authorizedAt: new Date(c.authorizedAt).toISOString(),
          lastUsedAt: c.lastUsedAt ? new Date(c.lastUsedAt).toISOString() : null,
          accessTokenExpiresAt: clientAccessExp.has(id) ? new Date(clientAccessExp.get(id)).toISOString() : null,
          hasRefreshToken: clientHasRefresh.has(id)
        };
      })
      .sort((a, b) => new Date(b.authorizedAt).getTime() - new Date(a.authorizedAt).getTime());

    const mapPending = ([reqId, p]) => {
      const wsId = normWs(p.workspaceId);
      const wsInfo = typeof getWorkspaceInfo === 'function' ? getWorkspaceInfo(wsId) : null;
      return {
        reqId,
        verifyCode: p.verifyCode,
        workspaceId: wsId,
        workspaceName: (wsInfo && wsInfo.name) ? String(wsInfo.name) : (p.workspaceName || ''),
        workspaceRoot: (wsInfo && wsInfo.projectRoot) ? String(wsInfo.projectRoot) : (p.workspaceRoot || ''),
        clientId: p.clientId,
        clientName: p.clientName || p.redirectHost || 'Unnamed MCP Client',
        clientUri: p.clientUri || '',
        redirectHost: p.redirectHost || '',
        redirectUri: p.redirectUri,
        scope: p.scope || 'mcp',
        isLoopback: !!p.isLoopback,
        createdAt: new Date(p.createdAt || now).toISOString(),
        expiresAt: new Date(p.exp).toISOString()
      };
    };

    const allPendingApprovals = [...pendingOAuthRequests.entries()]
      .filter(([, p]) => p && p.status === 'pending' && p.exp > now)
      .map(mapPending)
      .sort((a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime());

    const pendingCountsByWorkspace = {};
    for (const p of allPendingApprovals) {
      pendingCountsByWorkspace[p.workspaceId] = (pendingCountsByWorkspace[p.workspaceId] || 0) + 1;
    }

    const pendingApprovals = filterWs === null
      ? allPendingApprovals
      : allPendingApprovals.filter(p => p.workspaceId === filterWs);

    return {
      approvedClients,
      pendingApprovals,
      allPendingApprovals,
      pendingCountsByWorkspace,
      oauthActiveAccessTokens,
      oauthActiveRefreshTokens
    };
  }

  /**
   * Handle public OAuth discovery, registration, authorization, and token routes.
   * Returns true if handled, false if path is not an OAuth route.
   */
  async function handleOAuthRoute(req, res, url) {
    const baseFor = (wsId = 'default') => {
      const publicUrl = resolvePublicUrl(req, wsId);
      return publicUrl || `http://${req.headers.host || '127.0.0.1:' + resolvePort()}`;
    };
    const baseResourceName = version ? `Ricogate MCP v${version}` : 'Ricogate MCP';

    const sendAuthServerMeta = (base, issuerBase, oauthPrefix) => {
      sendJson(res, 200, {
        issuer: issuerBase,
        authorization_endpoint: `${base}${oauthPrefix}/oauth/authorize`,
        token_endpoint: `${base}${oauthPrefix}/oauth/token`,
        registration_endpoint: `${base}${oauthPrefix}/oauth/register`,
        scopes_supported: SUPPORTED_SCOPES,
        response_types_supported: ['code'],
        grant_types_supported: ['authorization_code', 'refresh_token'],
        code_challenge_methods_supported: ['S256'],
        token_endpoint_auth_methods_supported: ['client_secret_post', 'client_secret_basic', 'none'],
        authorization_response_iss_parameter_supported: true
      });
    };

    if (url.pathname === '/.well-known/oauth-protected-resource' || url.pathname.startsWith('/.well-known/oauth-protected-resource/')) {
      const suffix = url.pathname.slice('/.well-known/oauth-protected-resource'.length) || '/mcp';
      const wsMatch = WS_PROTECTED_RESOURCE_SUFFIX_RE.exec(suffix);
      if (wsMatch) {
        const prRouteSeg = wsMatch[1];
        const prWsId = normWs(prRouteSeg);
        if (!hasWorkspace(prWsId)) {
          sendJson(res, 404, { error: 'not_found', error_description: 'Workspace not found' });
          return true;
        }
        const base = baseFor(prWsId);
        const wsInfo = typeof getWorkspaceInfo === 'function' ? getWorkspaceInfo(prWsId) : null;
        const resourceName = wsInfo && wsInfo.name ? `${baseResourceName} (${wsInfo.name})` : baseResourceName;
        sendJson(res, 200, {
          resource: `${base}${suffix}`,
          resource_name: resourceName,
          authorization_servers: [`${base}/w/${prRouteSeg}`],
          bearer_methods_supported: ['header'],
          scopes_supported: SUPPORTED_SCOPES
        });
        return true;
      }
      const base = baseFor('default');
      sendJson(res, 200, {
        resource: `${base}${suffix}`,
        resource_name: baseResourceName,
        authorization_servers: [base],
        bearer_methods_supported: ['header'],
        scopes_supported: SUPPORTED_SCOPES
      });
      return true;
    }

    if (ROOT_DISCOVERY_SUFFIX_RE.test(url.pathname)) {
      const base = baseFor('default');
      sendAuthServerMeta(base, base, '');
      return true;
    }

    const insertionMatch = WS_DISCOVERY_INSERTION_RE.exec(url.pathname);
    if (insertionMatch) {
      const routeSeg = insertionMatch[1];
      const wsId = normWs(routeSeg);
      if (!hasWorkspace(wsId)) {
        sendJson(res, 404, { error: 'not_found', error_description: 'Workspace not found' });
        return true;
      }
      const base = baseFor(wsId);
      sendAuthServerMeta(base, `${base}/w/${routeSeg}`, `/w/${routeSeg}`);
      return true;
    }

    let wsId = 'default';
    let routePath = url.pathname;
    let oauthPrefix = '';
    const wsPrefixMatch = WS_OAUTH_PREFIX_RE.exec(url.pathname);
    if (wsPrefixMatch) {
      const routeSeg = wsPrefixMatch[1];
      wsId = normWs(routeSeg);
      routePath = wsPrefixMatch[2];
      oauthPrefix = `/w/${routeSeg}`;
      if (!hasWorkspace(wsId)) {
        sendJson(res, 404, { error: 'not_found', error_description: 'Workspace not found' });
        return true;
      }
    }

    if (routePath === '/.well-known/oauth-authorization-server' || routePath === '/.well-known/openid-configuration') {
      const base = baseFor(wsId);
      const issuerBase = oauthPrefix ? `${base}${oauthPrefix}` : base;
      sendAuthServerMeta(base, issuerBase, oauthPrefix);
      return true;
    }

    if (routePath === '/oauth/register' && req.method === 'POST') {
      const rateKey = getClientRateKey(req);
      const regLimit = registerLimiter.consume(rateKey);
      if (!regLimit.allowed) {
        sendRateLimited(res, regLimit.retryAfterSec, 'Too many registrations, try again in a minute');
        return true;
      }
      let meta = {};
      try { meta = JSON.parse(await readBody(req, 65536) || '{}'); } catch {}
      const rawUris = Array.isArray(meta.redirect_uris) ? meta.redirect_uris : [];
      const redirectUris = rawUris.filter(u => validRedirectUri(u));
      if (!rawUris.length || redirectUris.length !== rawUris.length) {
        sendJson(res, 400, { error: 'invalid_redirect_uri', error_description: 'At least one valid https (or http loopback) redirect_uri is required' });
        return true;
      }
      const scopeParsed = parseScopes(meta.scope);
      if (!scopeParsed.ok) {
        sendJson(res, 400, { error: 'invalid_scope', error_description: `Supported scopes: ${SUPPORTED_SCOPES.join(', ')}` });
        return true;
      }
      const authMethod = ['none', 'client_secret_post', 'client_secret_basic'].includes(meta.token_endpoint_auth_method) ? meta.token_endpoint_auth_method : 'client_secret_post';
      const clientName = String(meta.client_name || '').trim().slice(0, 120);
      const clientUri = String(meta.client_uri || '').trim().slice(0, 300);
      const redirectHosts = [...new Set(redirectUris.map(u => { try { return new URL(u).host; } catch { return ''; } }).filter(Boolean))];
      const clientId = 'mcp_' + crypto.randomBytes(16).toString('hex');
      const clientSecret = authMethod === 'none' ? '' : crypto.randomBytes(32).toString('hex');
      oauthClients.set(clientId, {
        workspaceId: wsId,
        name: clientName || redirectHosts[0] || 'Unnamed MCP Client',
        clientUri,
        redirectHosts,
        secretHash: clientSecret ? sha256hex(clientSecret) : '',
        redirect_uris: redirectUris,
        authMethod,
        scope: scopeParsed.scope,
        createdAt: Date.now()
      });
      pruneOAuthClients();
      saveOAuth();
      const out = {
        client_id: clientId,
        client_id_issued_at: Math.floor(Date.now() / 1000),
        client_secret_expires_at: 0,
        redirect_uris: redirectUris,
        grant_types: ['authorization_code', 'refresh_token'],
        response_types: ['code'],
        token_endpoint_auth_method: authMethod,
        scope: scopeParsed.scope
      };
      if (clientName) out.client_name = clientName;
      if (clientUri) out.client_uri = clientUri;
      if (clientSecret) out.client_secret = clientSecret;
      sendJson(res, 201, out);
      return true;
    }

    if (routePath === '/oauth/authorize') {
      if (req.method === 'GET') {
        const redirectUri = url.searchParams.get('redirect_uri') || '';
        const state = url.searchParams.get('state') || '';
        const clientId = url.searchParams.get('client_id') || '';
        const challenge = url.searchParams.get('code_challenge') || '';
        const method = url.searchParams.get('code_challenge_method') || '';

        const authGetKey = getClientRateKey(req);
        const rl = authorizeGetLimiter.consume(authGetKey);
        if (!rl.allowed) {
          res.setHeader('Retry-After', String(rl.retryAfterSec));
          sendJson(res, 429, { error: 'too_many_requests', error_description: 'Too many authorization requests — try again shortly' });
          return true;
        }

        const client = oauthClients.get(clientId);

        if (!client || normWs(client.workspaceId) !== wsId) { sendJson(res, 400, { error: 'invalid_client', error_description: 'Unknown client_id — register first' }); return true; }
        if (url.searchParams.get('response_type') !== 'code') { sendJson(res, 400, { error: 'unsupported_response_type' }); return true; }
        const uriOk = !!redirectUri && Array.isArray(client.redirect_uris) && client.redirect_uris.some(u => redirectUriMatches(u, redirectUri));
        if (!uriOk) { sendJson(res, 400, { error: 'invalid_redirect_uri' }); return true; }
        if (!challenge || method !== 'S256') {
          sendJson(res, 400, { error: 'invalid_request', error_description: 'PKCE with code_challenge_method=S256 is required' });
          return true;
        }
        const rawScopeParam = url.searchParams.has('scope') && url.searchParams.get('scope').trim() !== ''
          ? url.searchParams.get('scope')
          : (client.scope || 'mcp');
        const scopeParsed = parseScopes(rawScopeParam);
        if (!scopeParsed.ok) {
          sendJson(res, 400, { error: 'invalid_scope', error_description: `Supported scopes: ${SUPPORTED_SCOPES.join(', ')}` });
          return true;
        }

        const now = Date.now();
        prunePendingOAuthRequests();
        while (pendingOAuthRequests.size >= 100) {
          const oldestKey = pendingOAuthRequests.keys().next().value;
          pendingOAuthRequests.delete(oldestKey);
        }

        const wsInfo = typeof getWorkspaceInfo === 'function' ? getWorkspaceInfo(wsId) : null;
        const workspaceName = wsInfo && wsInfo.name ? String(wsInfo.name) : '';
        const workspaceRoot = wsInfo && wsInfo.projectRoot ? String(wsInfo.projectRoot) : '';

        const parsedRedirect = new URL(redirectUri);
        const reqId = crypto.randomBytes(24).toString('hex');
        const verifyCode = generateVerifyCode();
        pendingOAuthRequests.set(reqId, {
          verifyCode,
          workspaceId: wsId,
          workspaceName,
          workspaceRoot,
          oauthPrefix,
          originBase: baseFor(wsId),
          clientId,
          clientName: client.name || '',
          clientUri: client.clientUri || '',
          redirectUri,
          redirectHost: parsedRedirect.host,
          isLoopback: parsedRedirect.protocol === 'http:' && isLoopbackRedirectHost(parsedRedirect.hostname),
          state,
          challenge,
          method: 'S256',
          scope: scopeParsed.scope,
          status: 'pending',
          code: null,
          createdAt: now,
          exp: now + 300000
        });
        pushServerLog('info', 'server', `OAuth approval requested by ${client.name || parsedRedirect.host} (scope: ${scopeParsed.scope}, code ${verifyCode})`);
        try { onStateChanged('oauth'); } catch {}
        if (typeof onPendingCreated === 'function') {
          try {
            onPendingCreated({
              reqId,
              verifyCode,
              workspaceId: wsId,
              workspaceName: workspaceName || wsId,
              clientName: client.name || parsedRedirect.host,
              scope: scopeParsed.scope
            });
          } catch {}
        }
        renderAuthorizePage(res, 200, {
          reqId,
          verifyCode,
          clientId,
          clientName: client.name || '',
          clientUri: client.clientUri || '',
          redirectUri,
          scope: scopeParsed.scope,
          error: '',
          showFallbackOpen: false,
          oauthPrefix,
          workspaceName
        });
        return true;
      }

      if (req.method === 'POST') {
        const rateKey = getClientRateKey(req);
        const preAuth = authorizeFailLimiter.check(rateKey);
        if (!preAuth.allowed) {
          sendRateLimited(res, preAuth.retryAfterSec, 'Too many failed authorization attempts, try again in a minute');
          return true;
        }
        const form = new URLSearchParams(await readBody(req, 16384));
        const reqId = form.get('req_id') || '';
        const decision = form.get('decision') || '';
        const submittedToken = (form.get('token') || '').trim();

        const pending = pendingOAuthRequests.get(reqId);
        if (!pending || pending.exp < Date.now() || pending.status !== 'pending' || normWs(pending.workspaceId) !== wsId) {
          if (pending && normWs(pending.workspaceId) === wsId) pendingOAuthRequests.delete(reqId);
          sendJson(res, 400, { error: 'invalid_request', error_description: 'Authorization session expired; please restart from your AI client' });
          return true;
        }

        if (decision !== 'approve') {
          pendingOAuthRequests.delete(reqId);
          try { onStateChanged('oauth'); } catch {}
          res.writeHead(302, { Location: buildOAuthRedirectUrl(pending, req, { error: 'access_denied' }), 'Cache-Control': 'no-store' });
          res.end();
          return true;
        }

        if (!verifyFallbackToken(submittedToken, wsId)) {
          const failRes = authorizeFailLimiter.record(rateKey);
          if (!failRes.allowed) {
            pendingOAuthRequests.delete(reqId);
            try { onStateChanged('oauth'); } catch {}
            sendRateLimited(res, failRes.retryAfterSec, 'Too many failed authorization attempts, try again in a minute');
            return true;
          }
          const wsInfo = typeof getWorkspaceInfo === 'function' ? getWorkspaceInfo(wsId) : null;
          renderAuthorizePage(res, 403, {
            reqId,
            verifyCode: pending.verifyCode,
            clientId: pending.clientId,
            clientName: pending.clientName || oauthClients.get(pending.clientId)?.name || '',
            clientUri: pending.clientUri || oauthClients.get(pending.clientId)?.clientUri || '',
            redirectUri: pending.redirectUri,
            scope: pending.scope || 'mcp',
            error: oauthPrefix
              ? 'Invalid workspace token. Copy the workspace token from your Ricogate MCP dashboard and try again.'
              : 'Invalid Ricogate MCP token. Copy the master token from the Security sidepanel and try again.',
            showFallbackOpen: true,
            oauthPrefix,
            workspaceName: (wsInfo && wsInfo.name) ? String(wsInfo.name) : (pending.workspaceName || '')
          });
          return true;
        }

        pendingOAuthRequests.delete(reqId);
        const client = oauthClients.get(pending.clientId);
        if (!client || normWs(client.workspaceId) !== wsId) {
          try { onStateChanged('oauth'); } catch {}
          sendJson(res, 400, { error: 'invalid_client', error_description: 'Client registration no longer exists' });
          return true;
        }
        client.authorizedAt = Date.now();
        client.grantedScope = pending.scope || client.scope || 'mcp';
        saveOAuth();

        const code = crypto.randomBytes(32).toString('hex');
        oauthCodes.set(code, {
          exp: Date.now() + 60000,
          challenge: pending.challenge,
          method: 'S256',
          clientId: pending.clientId,
          workspaceId: wsId,
          redirectUri: pending.redirectUri,
          scope: pending.scope || 'mcp'
        });
        if (oauthCodes.size > 100) {
          for (const [k, v] of oauthCodes) { if (v.exp < Date.now()) oauthCodes.delete(k); }
        }
        try { onStateChanged('oauth'); } catch {}

        res.writeHead(302, { Location: buildOAuthRedirectUrl(pending, req, { code }), 'Cache-Control': 'no-store' });
        res.end();
        return true;
      }

      sendJson(res, 405, { error: 'method_not_allowed' });
      return true;
    }

    if (routePath === '/oauth/authorize/status' && req.method === 'GET') {
      res.setHeader('Cache-Control', 'no-store');
      const reqId = url.searchParams.get('req_id') || '';
      const pending = pendingOAuthRequests.get(reqId);
      const theme = resolveOAuthTheme();
      if (!pending || pending.exp <= Date.now() || normWs(pending.workspaceId) !== wsId) {
        if (pending && pending.exp <= Date.now() && normWs(pending.workspaceId) === wsId) pendingOAuthRequests.delete(reqId);
        sendJson(res, 200, { status: 'expired', theme });
        return true;
      }
      sendJson(res, 200, { status: pending.status, theme });
      return true;
    }

    if (routePath === '/oauth/authorize/complete' && req.method === 'GET') {
      const reqId = url.searchParams.get('req_id') || '';
      const pending = pendingOAuthRequests.get(reqId);
      if (!pending || pending.exp <= Date.now() || normWs(pending.workspaceId) !== wsId) {
        if (pending && pending.exp <= Date.now() && normWs(pending.workspaceId) === wsId) pendingOAuthRequests.delete(reqId);
        sendJson(res, 400, { error: 'invalid_request', error_description: 'Authorization request expired or already completed' });
        return true;
      }
      if (pending.status === 'pending') {
        sendJson(res, 409, { error: 'authorization_pending', error_description: 'Still waiting for dashboard approval' });
        return true;
      }
      pendingOAuthRequests.delete(reqId);
      const loc = pending.status === 'approved' && pending.code
        ? buildOAuthRedirectUrl(pending, req, { code: pending.code })
        : buildOAuthRedirectUrl(pending, req, { error: 'access_denied' });
      res.writeHead(302, { Location: loc, 'Cache-Control': 'no-store' });
      res.end();
      return true;
    }

    if (routePath === '/oauth/token' && req.method === 'POST') {
      res.setHeader('Cache-Control', 'no-store');
      res.setHeader('Pragma', 'no-cache');
      const rateKey = getClientRateKey(req);
      const failCheck = tokenFailLimiter.check(rateKey);
      if (!failCheck.allowed) {
        sendRateLimited(res, failCheck.retryAfterSec, 'Too many failed token attempts, try again in a minute');
        return true;
      }
      const reqCheck = tokenRequestLimiter.consume(rateKey);
      if (!reqCheck.allowed) {
        sendRateLimited(res, reqCheck.retryAfterSec, 'Too many token requests, try again in a minute');
        return true;
      }

      const failToken = (statusCode, error, errorDescription) => {
        const failRes = tokenFailLimiter.record(rateKey);
        if (!failRes.allowed) {
          sendRateLimited(res, failRes.retryAfterSec, 'Too many failed token attempts, try again in a minute');
          return true;
        }
        sendJson(res, statusCode, { error, error_description: errorDescription });
        return true;
      };

      const raw = await readBody(req, 65536);
      const form = new URLSearchParams(raw);
      let secret = form.get('client_secret') || '';
      let clientId = form.get('client_id') || '';
      const basic = req.headers.authorization || '';
      if (basic.startsWith('Basic ')) {
        try {
          const decoded = Buffer.from(basic.slice(6), 'base64').toString();
          const sepIdx = decoded.indexOf(':');
          const rawId = sepIdx >= 0 ? decoded.slice(0, sepIdx) : decoded;
          const rawSec = sepIdx >= 0 ? decoded.slice(sepIdx + 1) : '';
          const dec = (s) => { try { return decodeURIComponent(s.replace(/\+/g, '%20')); } catch { return s; } };
          if (!clientId) clientId = dec(rawId);
          if (!secret) secret = dec(rawSec);
        } catch {}
      }
      const grantType = form.get('grant_type') || 'authorization_code';

      const mintTokens = (cid, keepRefresh, tokenScope, tokenWsId = wsId) => {
        const effWs = normWs(tokenWsId);
        const effectiveParsed = parseScopes(tokenScope);
        const effectiveScope = effectiveParsed.ok ? effectiveParsed.scope : 'mcp';
        const priorAccess = [];
        for (const [h, rec] of oauthTokens.entries()) {
          if (rec && rec.type === 'access' && rec.clientId === cid && normWs(rec.workspaceId) === effWs) {
            priorAccess.push([h, rec.createdAt || 0]);
          }
        }
        if (priorAccess.length > 1) {
          priorAccess.sort((a, b) => a[1] - b[1]);
          for (const [h] of priorAccess.slice(0, priorAccess.length - 1)) oauthTokens.delete(h);
        }
        const access = 'rgmcp_at_' + crypto.randomBytes(32).toString('hex');
        oauthTokens.set(sha256hex(access), {
          type: 'access',
          workspaceId: effWs,
          clientId: cid,
          scope: effectiveScope,
          exp: Date.now() + 86400000,
          createdAt: Date.now()
        });
        let refresh = keepRefresh;
        if (!refresh) {
          refresh = 'rgmcp_rt_' + crypto.randomBytes(32).toString('hex');
          oauthTokens.set(sha256hex(refresh), {
            type: 'refresh',
            workspaceId: effWs,
            clientId: cid,
            scope: effectiveScope,
            exp: 0,
            createdAt: Date.now()
          });
        }
        saveOAuth();
        return { access_token: access, token_type: 'Bearer', expires_in: 86400, refresh_token: refresh, scope: effectiveScope };
      };

      if (grantType === 'refresh_token') {
        const rt = form.get('refresh_token') || '';
        const rtHash = rt ? sha256hex(rt) : '';
        const rec = rtHash ? oauthTokens.get(rtHash) : null;
        if (!rec || rec.type !== 'refresh' || normWs(rec.workspaceId) !== wsId) {
          return failToken(401, 'invalid_grant', 'Unknown refresh token');
        }
        if (clientId && clientId !== rec.clientId) {
          return failToken(401, 'invalid_grant', 'Refresh token was issued to another client');
        }
        const client = oauthClients.get(rec.clientId);
        if (!client || normWs(client.workspaceId) !== wsId) {
          return failToken(401, 'invalid_client', 'Unknown client');
        }
        if (client.authMethod !== 'none' && (!secret || !safeEqual(sha256hex(secret), client.secretHash))) {
          return failToken(401, 'invalid_client', 'Client secret mismatch');
        }
        const grantedParsed = parseScopes(rec.scope || 'mcp');
        const grantedScope = grantedParsed.ok ? grantedParsed.scope : 'mcp';
        let effectiveScope = grantedScope;
        if (form.has('scope') && String(form.get('scope') || '').trim() !== '') {
          const reqParsed = parseScopes(form.get('scope'));
          if (!reqParsed.ok || !isScopeSubset(reqParsed.scopes, grantedParsed.scopes)) {
            sendJson(res, 400, {
              error: 'invalid_scope',
              error_description: `Requested scope is invalid or exceeds granted scope (${grantedScope})`
            });
            return true;
          }
          effectiveScope = reqParsed.scope;
        }
        if (client.authMethod === 'none') {
          oauthTokens.delete(rtHash);
          sendJson(res, 200, mintTokens(rec.clientId, '', effectiveScope, wsId));
          return true;
        }
        sendJson(res, 200, mintTokens(rec.clientId, rt, effectiveScope, wsId));
        return true;
      }

      if (grantType !== 'authorization_code') {
        sendJson(res, 400, { error: 'unsupported_grant_type' });
        return true;
      }
      const code = form.get('code') || '';
      const rec = oauthCodes.get(code);
      if (rec && normWs(rec.workspaceId) !== wsId) {
        return failToken(401, 'invalid_grant', 'Unknown or expired code');
      }
      if (code) oauthCodes.delete(code); // single-use
      if (!rec || rec.exp < Date.now()) {
        return failToken(401, 'invalid_grant', 'Unknown or expired code');
      }
      if (!clientId || rec.clientId !== clientId) {
        return failToken(401, 'invalid_grant', 'client_id missing or mismatch');
      }
      const redirectUri = form.get('redirect_uri') || '';
      if (!redirectUri || redirectUri !== rec.redirectUri) {
        return failToken(401, 'invalid_grant', 'redirect_uri missing or mismatch');
      }
      const verifier = form.get('code_verifier') || '';
      const computedChallenge = verifier ? crypto.createHash('sha256').update(verifier).digest('base64url') : '';
      const pkceOk = !!verifier && safeEqual(computedChallenge, rec.challenge);
      const client = oauthClients.get(rec.clientId);
      if (!client || normWs(client.workspaceId) !== wsId) {
        return failToken(401, 'invalid_client', 'Unknown client');
      }
      const secretOk = client.authMethod === 'none'
        ? true
        : (!!secret && safeEqual(sha256hex(secret), client.secretHash));
      if (!pkceOk || !secretOk) {
        return failToken(401, 'invalid_client', 'PKCE verifier or client secret mismatch');
      }
      sendJson(res, 200, mintTokens(rec.clientId, '', rec.scope || 'mcp', wsId));
      return true;
    }

    return false;
  }

  function getClientSummary(clientId) {
    if (!clientId) return null;
    const c = oauthClients.get(clientId);
    if (!c) return null;
    return {
      id: clientId,
      name: c.name || '',
      redirectHosts: Array.isArray(c.redirectHosts) ? c.redirectHosts : [],
      clientUri: c.clientUri || ''
    };
  }

  return {
    oauthClients,
    oauthTokens,
    oauthCodes,
    pendingOAuthRequests,
    pruneOAuthTokens,
    prunePendingOAuthRequests,
    pruneRateLimiters,
    saveOAuth,
    saveOAuthSync,
    verifyOAuthBearer,
    isExpiredOAuthToken,
    revokeAllOAuthState,
    revokeWorkspaceOAuthState,
    revokeOAuthClient,
    decidePendingRequest,
    getClientSummary,
    getDashboardOAuthState,
    handleOAuthRoute
  };
}

module.exports = {
  SUPPORTED_SCOPES,
  SUPPORTED_SCOPE_SET,
  parseScopes,
  expandCapabilities,
  scopeAllowsRead,
  scopeAllowsWrite,
  scopeAllowsShell,
  isScopeSubset,
  isOAuthPublicPath,
  createOAuthManager
};
