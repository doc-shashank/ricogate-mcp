// Backend Tab: Configurable Backend Services (Tier-1 Binaries + Tier-2 Providers), Optional LSP Support, & Token Optimizer

let backendSection = 'services'; // 'services' | 'lsp' | 'optimizer'
let backendServicesScope = 'global'; // 'global' | 'workspace'
let backendOptimizerScope = 'global'; // 'global' | 'workspace'
let backendLspFilter = 'auto'; // 'auto' | 'detected' | 'active' | 'all'
let openBackendPopover = ''; // '' | 'bin:<id>' | 'lsp:<id>' | 'lsp:limits' | 'opt:rtk'
let backendOptRulesOpen = false;
let backendStatusCache = null;
let backendStatusInFlight = false;
let prevBackendServicesKey = '';
let prevBackendLspKey = '';
let prevBackendOptimizerKey = '';

const BACKEND_ICONS = {
  gear: '<svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2.1" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="12" r="3"/><path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 0 1-4 0v-.09A1.65 1.65 0 0 0 9 19.4a1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 1 1-2.83-2.83l-.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 0 1 0-4h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06a1.65 1.65 0 0 0 1.82.33H9a1.65 1.65 0 0 0 1-1.51V3a2 2 0 0 1 4 0v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82V9c.26.604.852.997 1.51 1H21a2 2 0 0 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1z"/></svg>',
  refresh: '<svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2.1" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><polyline points="23 4 23 10 17 10"/><path d="M20.49 15a9 9 0 1 1-2.12-9.36L23 10"/></svg>',
  probe: '<svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2.1" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><polyline points="22 12 18 12 15 21 9 3 6 12 2 12"/></svg>',
  play: '<svg viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><polygon points="6 4 20 12 6 20 6 4"/></svg>',
  stop: '<svg viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="6" y="6" width="12" height="12" rx="1.5"/></svg>',
  sliders: '<svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2.1" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><line x1="4" y1="21" x2="4" y2="14"/><line x1="4" y1="10" x2="4" y2="3"/><line x1="12" y1="21" x2="12" y2="12"/><line x1="12" y1="8" x2="12" y2="3"/><line x1="20" y1="21" x2="20" y2="16"/><line x1="20" y1="12" x2="20" y2="3"/><line x1="1" y1="14" x2="7" y2="14"/><line x1="9" y1="8" x2="15" y2="8"/><line x1="17" y1="16" x2="23" y2="16"/></svg>',
  info: '<svg viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" stroke-width="2.1" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="12" r="10"/><line x1="12" y1="16" x2="12" y2="12"/><line x1="12" y1="8" x2="12.01" y2="8"/></svg>',
  trash: '<svg viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" stroke-width="2.1" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><polyline points="3 6 5 6 21 6"/><path d="M19 6l-1 14a2 2 0 0 1-2 2H8a2 2 0 0 1-2-2L5 6"/><path d="M10 11v6"/><path d="M14 11v6"/><path d="M9 6V4a1 1 0 0 1 1-1h4a1 1 0 0 1 1 1v2"/></svg>'
};

function isBackendBodyEditing(el){
  if (typeof document === 'undefined' || !el) return false;
  const active = document.activeElement;
  if (active && typeof el.contains === 'function' && el.contains(active)) {
    const tag = String(active.tagName || '').toUpperCase();
    if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return true;
  }
  if (typeof el.querySelector === 'function' && el.querySelector('.app-dropdown.is-open')) {
    return true;
  }
  return false;
}

function positionOpenBackendPopover(){
  if (typeof document === 'undefined' || typeof window === 'undefined') return;
  const menu = document.querySelector('#pageBackend .backend-popover-menu');
  if (!menu || typeof menu.getBoundingClientRect !== 'function') return;
  const anchor = menu.closest ? menu.closest('.backend-popover-anchor') : null;
  const anchorRect = anchor && typeof anchor.getBoundingClientRect === 'function'
    ? anchor.getBoundingClientRect()
    : null;
  if (!anchorRect || !window.innerHeight) return;
  const spaceBelow = window.innerHeight - anchorRect.bottom;
  const menuHeight = menu.offsetHeight || 220;
  menu.classList.toggle('is-drop-up', spaceBelow < menuHeight + 20 && anchorRect.top > spaceBelow);
}

function renderActiveBackendPanel(force){
  if (!backendStatusCache) return;
  const opts = { force: !!force };
  if (backendSection === 'lsp') renderBackendLspPanel(backendStatusCache, opts);
  else if (backendSection === 'optimizer') renderBackendOptimizerPanel(backendStatusCache, opts);
  else renderBackendServicesPanel(backendStatusCache, opts);
}

function toggleBackendPopover(key, ev){
  if (ev && typeof ev.stopPropagation === 'function') ev.stopPropagation();
  const next = String(key || '');
  openBackendPopover = (openBackendPopover === next) ? '' : next;
  if (backendStatusCache) {
    renderActiveBackendPanel(true);
    positionOpenBackendPopover();
  }
}

function closeBackendPopover(){
  if (!openBackendPopover) return;
  openBackendPopover = '';
  if (backendStatusCache) {
    renderActiveBackendPanel(true);
  }
}

function resetBackendUiTransientState(){
  openBackendPopover = '';
  backendLspFilter = 'auto';
  prevBackendServicesKey = '';
  prevBackendLspKey = '';
  prevBackendOptimizerKey = '';
}

function setBackendSection(sec){
  const next = sec === 'lsp' ? 'lsp' : (sec === 'optimizer' ? 'optimizer' : 'services');
  backendSection = next;
  openBackendPopover = '';
  if (typeof document === 'undefined') return;
  const pairs = [
    ['services', 'backendRailServices', 'backendPanelServices'],
    ['lsp', 'backendRailLsp', 'backendPanelLsp'],
    ['optimizer', 'backendRailOptimizer', 'backendPanelOptimizer']
  ];
  for (const [k, btnId, panelId] of pairs) {
    const isAct = k === next;
    const btn = document.getElementById(btnId);
    if (btn) {
      btn.classList.toggle('is-active', isAct);
      btn.setAttribute('aria-selected', isAct ? 'true' : 'false');
    }
    const panel = document.getElementById(panelId);
    if (panel) {
      panel.classList.toggle('is-active', isAct);
      panel.hidden = !isAct;
    }
  }
  if (backendStatusCache) {
    renderBackendStatus(backendStatusCache, { force: true });
  } else {
    refreshBackendStatus({ force: true });
  }
}

function setBackendServicesScope(scope){
  backendServicesScope = scope === 'workspace' ? 'workspace' : 'global';
  openBackendPopover = '';
  if (backendStatusCache) renderBackendServicesPanel(backendStatusCache, { force: true });
}

function setBackendOptimizerScope(scope){
  backendOptimizerScope = scope === 'workspace' ? 'workspace' : 'global';
  openBackendPopover = '';
  if (backendStatusCache) renderBackendOptimizerPanel(backendStatusCache, { force: true });
}

function setBackendLspFilter(filter){
  const valid = new Set(['detected', 'active', 'all']);
  backendLspFilter = valid.has(filter) ? filter : 'all';
  openBackendPopover = '';
  if (backendStatusCache) renderBackendLspPanel(backendStatusCache, { force: true });
}

async function refreshBackendStatus(opts){
  if (typeof document === 'undefined') return null;
  const force = !!(opts && opts.force);
  if (backendStatusInFlight && !force) return backendStatusCache;
  backendStatusInFlight = true;
  try {
    const res = await apiFetch(withWsQuery('/api/backends/status'));
    if (!res.ok) throw new Error('HTTP ' + res.status);
    const data = await res.json();
    if (!data.success) throw new Error(data.error || 'Failed to load backend status');
    backendStatusCache = data;
    renderBackendStatus(data, { force });
    return data;
  } catch (e) {
    const sv = document.getElementById('backendServicesBody');
    const lp = document.getElementById('backendLspBody');
    const op = document.getElementById('backendOptimizerBody');
    if (sv && !backendStatusCache) sv.innerHTML = '<div class="muted" style="padding:18px;">Could not load backend status: ' + esc(e.message) + '</div>';
    if (lp && !backendStatusCache) lp.innerHTML = '<div class="muted" style="padding:18px;">Could not load LSP status: ' + esc(e.message) + '</div>';
    if (op && !backendStatusCache) op.innerHTML = '<div class="muted" style="padding:18px;">Could not load optimizer status: ' + esc(e.message) + '</div>';
    return null;
  } finally {
    backendStatusInFlight = false;
  }
}

function renderBackendStatus(data, opts){
  if (typeof document === 'undefined' || !data) return;
  renderBackendServicesPanel(data, opts);
  renderBackendLspPanel(data, opts);
  renderBackendOptimizerPanel(data, opts);
  if (openBackendPopover) positionOpenBackendPopover();
}

function formatBackendBinaryBadge(b){
  if (!b.enabled) return '<span class="pill info">Disabled</span>';
  if (b.available && b.source === 'custom') return '<span class="pill ok">Custom · Ready</span>';
  if (b.available) return '<span class="pill ok">PATH · Ready</span>';
  if (b.source === 'custom-missing') return '<span class="pill err">Custom Missing</span>';
  return '<span class="pill warn">Not Found</span>';
}

// ---------------------------------------------------------------------------
// Backend -> Services (Tier-1 Native Binaries + Tier-2 Web Fetch Provider)
// ---------------------------------------------------------------------------

function renderBackendServicesPanel(data, opts){
  if (typeof document === 'undefined' || !data) return;
  const body = document.getElementById('backendServicesBody');
  if (!body) return;
  const force = !!(opts && opts.force);
  if (!force && isBackendBodyEditing(body)) return;

  const isWsScope = backendServicesScope === 'workspace';
  const bins = Array.isArray(data.services?.binaries) ? data.services.binaries : [];
  const globalBins = data.global?.services?.binaries || {};
  const wsBinOverrides = data.workspaceOverrides?.binaries || {};
  const wp = data.services?.webProvider || {};

  const renderKey = JSON.stringify([backendServicesScope, openBackendPopover, bins, globalBins, wsBinOverrides, wp, data.services?.cloudflared || null]);
  if (!force && renderKey === prevBackendServicesKey) return;
  prevBackendServicesKey = renderKey;

  const readyCount = bins.filter(b => b.enabled && b.available).length;
  const headTip = 'Optional accelerators and external providers. Core stays zero-dependency with graceful fallback, and always enforces Path Jail, Secret Guard, SSRF checks, Read-Only mode, and output redaction.';

  const headHtml =
    '<div class="backend-head-bar">' +
      '<div class="backend-head-title-wrap">' +
        '<h3>Backend Services</h3>' +
        '<span class="backend-info-tip" tabindex="0" aria-label="About Backend Services" data-tip="' + esc(headTip) + '">' + BACKEND_ICONS.info + '</span>' +
      '</div>' +
      '<div class="tun-group backend-scope-switch" role="tablist" aria-label="Services Configuration Scope">' +
        '<button type="button" role="tab" class="tun-btn' + (!isWsScope ? ' active' : '') + '" aria-selected="' + (!isWsScope ? 'true' : 'false') + '" onclick="setBackendServicesScope(\'global\')">Global Defaults</button>' +
        '<button type="button" role="tab" class="tun-btn' + (isWsScope ? ' active' : '') + '" aria-selected="' + (isWsScope ? 'true' : 'false') + '" onclick="setBackendServicesScope(\'workspace\')">This Workspace</button>' +
      '</div>' +
    '</div>';

  const binRowsHtml = bins.map(b => {
    const gEntry = globalBins[b.id] || { enabled: true, customPath: '' };
    const wEntry = wsBinOverrides[b.id] || null;
    const isChecked = isWsScope
      ? (wEntry && typeof wEntry.enabled === 'boolean' ? wEntry.enabled : gEntry.enabled !== false)
      : gEntry.enabled !== false;
    const shownCustomPath = isWsScope
      ? (wEntry && wEntry.customPath ? wEntry.customPath : '')
      : (gEntry.customPath || '');
    const hasCustom = !!(shownCustomPath || b.source === 'custom' || b.source === 'custom-missing');
    const popKey = 'bin:' + b.id;
    const isPopOpen = openBackendPopover === popKey;
    const overridePill = b.overrideScope === 'workspace' ? '<span class="pill info">Override</span>' : '';
    const metaText = b.available
      ? (b.version || b.path)
      : (b.error || 'Falls back gracefully to built-in tier');

    const popoverHtml = isPopOpen
      ? ('<div class="backend-popover-menu" role="dialog" aria-label="' + esc(b.label) + ' settings" onclick="event.stopPropagation()">' +
          '<div class="tunnel-dd-head">' + esc(b.label) + ' · ' + (isWsScope ? 'Workspace' : 'Global') + '</div>' +
          (b.path ? '<div class="backend-pop-resolved mono" title="' + esc(b.path) + '">' + esc(b.path) + '</div>' : '') +
          '<div class="backend-pop-field">' +
            '<label class="profile-field-label" for="backendBinPath_' + esc(b.id) + '">Custom Executable Path</label>' +
            '<div class="input-row">' +
              '<input type="text" class="input-text mono" id="backendBinPath_' + esc(b.id) + '" value="' + esc(shownCustomPath) + '" placeholder="' + esc(isWsScope ? 'Inherit global or enter path…' : 'Auto-detect on PATH…') + '">' +
              '<button type="button" class="btn" style="padding:5px 9px;font-size:11px;" onclick="pickBackendBinaryPath(\'backendBinPath_' + esc(b.id) + '\')">Browse</button>' +
            '</div>' +
          '</div>' +
          '<div class="backend-pop-foot">' +
            (isWsScope && wEntry
              ? '<button type="button" class="btn" style="padding:5px 9px;font-size:11px;" onclick="resetWorkspaceServiceBinary(\'' + esc(b.id) + '\')">Inherit Global</button>'
              : '<span></span>') +
            '<button type="button" class="btn btn-primary" style="padding:5px 11px;font-size:11px;" onclick="saveBackendBinaryPath(\'' + esc(b.id) + '\', this)">Save Path</button>' +
          '</div>' +
        '</div>')
      : '';

    return '<div class="backend-row' + (isChecked && b.available ? ' is-ready' : '') + '" data-service-bin="' + esc(b.id) + '">' +
      '<div class="backend-row-main">' +
        '<div class="backend-row-title">' +
          '<strong>' + esc(b.label) + '</strong>' +
          formatBackendBinaryBadge(b) +
          overridePill +
        '</div>' +
        '<div class="backend-row-sub" title="' + esc(b.path || metaText) + '">' +
          '<span>' + esc(b.description) + '</span>' +
          '<span class="backend-sub-sep">·</span>' +
          '<span class="' + (b.available ? 'mono' : '') + '">' + esc(metaText) + '</span>' +
        '</div>' +
      '</div>' +
      '<div class="backend-row-actions">' +
        '<button type="button" class="btn btn-icon-sm" title="Probe ' + esc(b.label) + '" aria-label="Test ' + esc(b.label) + '" onclick="probeBackendBinary(\'' + esc(b.id) + '\', this)">' + BACKEND_ICONS.probe + '</button>' +
        '<div class="backend-popover-anchor">' +
          '<button type="button" class="btn btn-icon-sm' + (isPopOpen ? ' is-open' : '') + (hasCustom ? ' has-config' : '') + '" title="Configure custom binary path" aria-label="Configure ' + esc(b.label) + '" aria-haspopup="dialog" aria-expanded="' + (isPopOpen ? 'true' : 'false') + '" onclick="toggleBackendPopover(\'' + esc(popKey) + '\', event)">' + BACKEND_ICONS.gear + '</button>' +
          popoverHtml +
        '</div>' +
        '<label class="switch" title="Enable ' + esc(b.label) + '">' +
          '<input type="checkbox"' + (isChecked ? ' checked' : '') + ' onchange="toggleBackendBinary(\'' + esc(b.id) + '\', this.checked)">' +
          '<span class="slider"></span>' +
        '</label>' +
      '</div>' +
    '</div>';
  }).join('');

  const wpSelValue = isWsScope ? (wp.workspaceProvider || 'inherit') : (wp.provider || 'builtin');
  const wpOptions = (isWsScope ? [{ value: 'inherit', label: 'Inherit Global (' + (wp.provider || 'builtin') + ')' }] : []).concat([
    { value: 'builtin', label: 'Built-in (Zero-dependency HTTPS)' },
    { value: 'jina', label: 'Jina Reader (r.jina.ai)' },
    { value: 'firecrawl', label: 'Firecrawl API' },
    { value: 'tavily', label: 'Tavily Extract API' },
    { value: 'custom', label: 'Custom HTTP Endpoint' }
  ]);
  const showProviderCreds = !isWsScope && wpSelValue !== 'builtin';
  const showCustomEndpoint = !isWsScope && wpSelValue === 'custom';
  const webTip = 'Secrets are stored with 0o600 permissions in ~/.ricogate-mcp/backends.json and redacted from logs and tool output. Target URLs always pass SSRF validation before contacting any external provider.';

  const webDetailsHtml = showProviderCreds
    ? ('<div class="backend-web-details">' +
        '<div class="backend-web-grid">' +
          '<div class="backend-field">' +
            '<label class="profile-field-label" for="backendWebApiKey">API Key ' + (wp.hasApiKey ? '<span class="pill ok" style="margin-left:6px;">Saved ' + esc(wp.apiKeyHint || '') + '</span>' : '<span class="muted">(optional for Jina)</span>') + '</label>' +
            '<div class="input-row">' +
              '<input type="password" class="input-text mono" id="backendWebApiKey" autocomplete="off" placeholder="' + (wp.hasApiKey ? 'Enter new key to replace…' : 'Enter provider API key…') + '">' +
              (wp.hasApiKey ? '<button type="button" class="btn btn-danger-ghost" style="padding:5px 9px;font-size:11px;" onclick="clearBackendWebApiKey(this)">Clear</button>' : '') +
            '</div>' +
          '</div>' +
          (showCustomEndpoint
            ? ('<div class="backend-field is-wide">' +
                '<label class="profile-field-label" for="backendWebEndpoint">Custom Endpoint URL (JSON POST <code>{"url"}</code> or GET with <code>{{url}}</code>)</label>' +
                '<input type="text" class="input-text mono" id="backendWebEndpoint" value="' + esc(wp.endpointUrl || '') + '" placeholder="https://reader.example.com/extract or http://127.0.0.1:8080/read?url={{url}}">' +
              '</div>' +
              '<div class="backend-field is-wide">' +
                '<label class="profile-field-label" for="backendWebAuthHdr">Optional Custom Auth Header ' + (wp.hasAuthHeader ? '<span class="pill ok" style="margin-left:6px;">Saved (' + esc(wp.authHeaderHint || 'Header') + ')</span>' : '') + '</label>' +
                '<input type="password" class="input-text mono" id="backendWebAuthHdr" autocomplete="off" placeholder="X-API-Key: your-secret-value">' +
              '</div>' +
              '<label class="check-pill" style="font-size:11.5px;">' +
                '<input type="checkbox" id="backendWebAllowLoopback"' + (wp.allowLoopbackEndpoint ? ' checked' : '') + '>' +
                '<span>Allow local loopback <code>http://127.0.0.1</code> reader sidecar</span>' +
              '</label>')
            : '') +
          '<div class="backend-web-foot">' +
            '<label class="check-pill" style="font-size:11.5px;">' +
              '<input type="checkbox" id="backendWebFallback"' + (wp.fallbackToBuiltin !== false ? ' checked' : '') + '>' +
              '<span>Fall back gracefully to built-in <code>fetch_url</code> if provider fails</span>' +
            '</label>' +
            '<button type="button" class="btn btn-primary" style="padding:5px 12px;font-size:11.5px;" onclick="saveBackendWebProviderSettings(this)">Save Web Provider</button>' +
          '</div>' +
        '</div>' +
      '</div>')
    : '';

  const webCardHtml =
    '<div class="card backend-section-card">' +
      '<div class="card-header">' +
        '<div class="card-title">External Web Provider <code style="font-size:11px;margin-left:4px;">fetch_url</code></div>' +
        '<span class="pill info">Effective: ' + esc(wp.effectiveProvider || 'builtin') + '</span>' +
      '</div>' +
      '<div class="toggle-item" style="padding:0;border-bottom:none;" data-tip="' + esc(webTip) + '">' +
        '<div class="toggle-meta">' +
          '<div class="t-title">Provider (' + (isWsScope ? 'Workspace Override' : 'Global Default') + ')</div>' +
          '<div class="t-desc">Built-in HTTPS reader requires no keys; external providers enhance JS-heavy pages.</div>' +
        '</div>' +
        '<div style="margin-left:14px;flex-shrink:0;">' +
          renderAppDropdownHtml({
            id: 'backendWebProviderSel',
            value: wpSelValue,
            options: wpOptions,
            ariaLabel: 'Web Fetch Provider',
            compact: true,
            alignRight: true,
            block: false,
            onchange: 'saveBackendWebProviderSelect(this.value)'
          }) +
        '</div>' +
      '</div>' +
      webDetailsHtml +
    '</div>';

  const cfManaged = data.services && data.services.cloudflared ? data.services.cloudflared : null;
  const cfSizeMb = cfManaged && cfManaged.sizeBytes > 0 ? ((cfManaged.sizeBytes / (1024 * 1024)).toFixed(1) + ' MB') : '';
  const managedTunnelCardHtml = (cfManaged && cfManaged.managedInstalled)
    ? ('<div class="card backend-section-card">' +
        '<div class="card-header">' +
          '<div class="card-title">Managed Tunnel Binary</div>' +
          '<span class="pill ' + (cfManaged.active ? 'ok' : 'info') + '">' + (cfManaged.active ? 'Active' : 'Installed') + '</span>' +
        '</div>' +
        '<div class="backend-row-list">' +
          '<div class="backend-row" data-managed-cloudflared="1">' +
            '<div class="backend-row-main">' +
              '<div class="backend-row-title"><strong>cloudflared</strong>' + (cfSizeMb ? '<span class="pill info">' + esc(cfSizeMb) + '</span>' : '') + '</div>' +
              '<div class="backend-row-sub mono" title="' + esc(cfManaged.path || '') + '">' + esc(cfManaged.path || 'Managed install') + '</div>' +
            '</div>' +
            '<div class="backend-row-actions">' +
              '<button type="button" class="btn btn-danger-ghost" style="padding:5px 10px;font-size:11px;" onclick="uninstallManagedCloudflared(this)">Remove Managed</button>' +
            '</div>' +
          '</div>' +
        '</div>' +
      '</div>')
    : '';

  body.innerHTML =
    headHtml +
    '<div class="card backend-section-card">' +
      '<div class="card-header">' +
        '<div class="card-title">Tier-1 Native Binaries</div>' +
        '<span class="pill ' + (readyCount > 0 ? 'ok' : 'info') + '">' + esc(readyCount) + ' / ' + esc(bins.length) + ' ready</span>' +
      '</div>' +
      '<div class="backend-row-list">' + (binRowsHtml || '<div class="muted" style="font-size:12px;">No native binaries configured.</div>') + '</div>' +
    '</div>' +
    managedTunnelCardHtml +
    webCardHtml;
}

// ---------------------------------------------------------------------------
// Backend -> Language Servers (LSP)
// ---------------------------------------------------------------------------

function sortLspServersForDisplay(servers){
  return [...servers].sort((a, b) => {
    const rank = (s) => {
      if (s.runtime && s.runtime.status === 'running') return 0;
      if (s.enabled) return 1;
      if (s.detected) return 2;
      if (s.custom) return 3;
      if (s.binaryPath) return 4;
      return 5;
    };
    return rank(a) - rank(b);
  });
}

function renderBackendLspPanel(data, opts){
  if (typeof document === 'undefined' || !data) return;
  const body = document.getElementById('backendLspBody');
  if (!body) return;
  const force = !!(opts && opts.force);
  if (!force && isBackendBodyEditing(body)) return;

  const lsp = data.lsp || {};
  const wsCfg = lsp.workspaceConfig || { enabledServers: [], postEditDiagnostics: true, includeWarnings: false };
  const limits = lsp.limits || { idleTimeoutMs: 900_000, maxPerWorkspace: 2, maxGlobal: 4, maxRssMb: 0, autoRestartOnRss: false };
  const servers = Array.isArray(lsp.servers) ? lsp.servers : [];

  const renderKey = JSON.stringify([backendLspFilter, openBackendPopover, lsp.activeGlobalCount || 0, wsCfg, limits, servers]);
  if (!force && renderKey === prevBackendLspKey) return;
  prevBackendLspKey = renderKey;

  const detectedSet = servers.filter(s => s.detected || s.enabled || s.custom);
  const activeSet = servers.filter(s => s.enabled || (s.runtime && s.runtime.status === 'running'));
  const effectiveFilter = backendLspFilter === 'auto'
    ? (detectedSet.length > 0 ? 'detected' : 'all')
    : backendLspFilter;

  const sortedServers = sortLspServersForDisplay(servers);
  const visibleServers = effectiveFilter === 'detected'
    ? sortedServers.filter(s => s.detected || s.enabled || s.custom)
    : (effectiveFilter === 'active'
      ? sortedServers.filter(s => s.enabled || (s.runtime && s.runtime.status === 'running'))
      : sortedServers);

  const limitsOpen = openBackendPopover === 'lsp:limits';
  const limitsPopoverHtml = limitsOpen
    ? ('<div class="backend-popover-menu backend-popover-wide" role="dialog" aria-label="Global LSP Lifecycle and RAM Limits" onclick="event.stopPropagation()">' +
        '<div class="tunnel-dd-head">Global Lifecycle &amp; RAM Limits</div>' +
        '<div class="backend-limits-grid">' +
          '<label class="backend-limit-field"><span>Idle stop (min)</span><input type="number" id="lspLimitIdleMin" class="input-text mono" min="1" max="120" value="' + esc(Math.round((limits.idleTimeoutMs || 900_000) / 60000)) + '"></label>' +
          '<label class="backend-limit-field"><span>Max / workspace</span><input type="number" id="lspLimitMaxWs" class="input-text mono" min="1" max="6" value="' + esc(limits.maxPerWorkspace || 2) + '"></label>' +
          '<label class="backend-limit-field"><span>Max global</span><input type="number" id="lspLimitMaxGlobal" class="input-text mono" min="1" max="16" value="' + esc(limits.maxGlobal || 4) + '"></label>' +
          '<label class="backend-limit-field"><span>RAM cap MB (0=off)</span><input type="number" id="lspLimitMaxRss" class="input-text mono" min="0" max="32768" value="' + esc(limits.maxRssMb || 0) + '"></label>' +
        '</div>' +
        '<label class="check-pill" style="font-size:11.5px;">' +
          '<input type="checkbox" id="lspLimitAutoRestart"' + (limits.autoRestartOnRss ? ' checked' : '') + '>' +
          '<span>Auto-restart server when RAM cap is exceeded</span>' +
        '</label>' +
        '<div class="backend-pop-foot">' +
          '<span class="muted" style="font-size:11px;">Applies across all workspaces</span>' +
          '<button type="button" class="btn btn-primary" style="padding:5px 11px;font-size:11px;" onclick="saveLspLifecycleLimits(this)">Save Limits</button>' +
        '</div>' +
      '</div>')
    : '';

  const lspTip = 'Optional semantic diagnostics, definitions, references, hover, and symbols via the read-only lsp tool (hidden from tools/list until at least one server is enabled for this workspace).';

  const headerHtml =
    '<div class="backend-head-bar">' +
      '<div class="backend-head-title-wrap">' +
        '<h3>Language Servers (LSP)</h3>' +
        '<span class="backend-info-tip" tabindex="0" aria-label="About Language Servers" data-tip="' + esc(lspTip) + '">' + BACKEND_ICONS.info + '</span>' +
      '</div>' +
      '<div class="backend-head-actions">' +
        '<span class="pill info" title="Running LSP processes across all workspaces">' + esc(lsp.activeGlobalCount || 0) + ' / ' + esc(limits.maxGlobal || 4) + ' running</span>' +
        '<button type="button" class="btn btn-icon-sm" title="Refresh LSP status" aria-label="Refresh LSP status" onclick="refreshBackendStatus({ force: true })">' + BACKEND_ICONS.refresh + '</button>' +
        '<div class="backend-popover-anchor">' +
          '<button type="button" class="btn btn-icon-sm' + (limitsOpen ? ' is-open' : '') + '" title="Global lifecycle &amp; RAM limits" aria-label="Global lifecycle and RAM limits" aria-haspopup="dialog" aria-expanded="' + (limitsOpen ? 'true' : 'false') + '" onclick="toggleBackendPopover(\'lsp:limits\', event)">' + BACKEND_ICONS.sliders + '</button>' +
          limitsPopoverHtml +
        '</div>' +
        '<button type="button" class="btn btn-primary" style="padding:5px 11px;font-size:11.5px;" onclick="openCustomLspDrawer()">+ Custom LSP</button>' +
      '</div>' +
    '</div>';

  const serverRowsHtml = visibleServers.map(s => {
    const rt = s.runtime || {};
    const inst = s.installState || {};
    const isRunning = rt.status === 'running';
    const popKey = 'lsp:' + s.id;
    const isPopOpen = openBackendPopover === popKey;
    const hasCustomPath = !!s.customPath;

    const primaryPill = isRunning
      ? '<span class="pill ok">Running</span>'
      : (rt.status === 'starting'
        ? '<span class="pill run">Starting…</span>'
        : (rt.status === 'error'
          ? '<span class="pill err">Error</span>'
          : (s.binarySource === 'managed'
            ? '<span class="pill ok">Managed</span>'
            : (s.binarySource === 'custom'
              ? '<span class="pill ok">Custom</span>'
              : (s.binarySource === 'path'
                ? '<span class="pill ok">PATH</span>'
                : '<span class="pill warn">Not Installed</span>')))));
    const secondaryPill = s.detected
      ? '<span class="pill info">Detected</span>'
      : (s.custom ? '<span class="pill custom">Custom</span>' : '');

    let subHtml = '';
    if (inst.installing) {
      subHtml = '<div class="backend-install-progress mono">' + spinnerIconSvg() + '<span>' + esc(inst.progress || 'Installing…') + '</span></div>';
    } else if (inst.error) {
      subHtml = '<div class="backend-install-err">' + esc(inst.error) + '</div>';
    } else if (rt.error) {
      subHtml = '<div class="backend-install-err">' + esc(rt.error) + '</div>';
    } else if (isRunning) {
      subHtml = '<div class="backend-row-sub mono">' +
        '<span>PID ' + esc(rt.pid || '—') + '</span>' +
        '<span class="backend-sub-sep">·</span>' +
        '<span' + (rt.rssWarning ? ' style="color:var(--err-text);font-weight:700;"' : '') + '>RAM ' + esc(rt.rssMb != null ? (rt.rssMb + ' MB') : '—') + '</span>' +
        '<span class="backend-sub-sep">·</span>' +
        '<span>Up ' + esc(typeof fmtUptime === 'function' ? fmtUptime(Math.floor((rt.uptimeMs || 0) / 1000)) : '0s') + '</span>' +
        '<span class="backend-sub-sep">·</span>' +
        '<span>' + esc(rt.diagnosticsCount || 0) + ' diag</span>' +
      '</div>';
    } else {
      const exts = (s.extensions || []).slice(0, 6).join(', ');
      subHtml = '<div class="backend-row-sub" title="' + esc(s.binaryPath || s.description) + '">' +
        (exts ? '<span class="mono">' + esc(exts) + '</span><span class="backend-sub-sep">·</span>' : '') +
        '<span>' + esc(s.description) + '</span>' +
      '</div>';
    }

    const canStart = !!s.binaryPath;
    const hasManagedLsp = !!(s.managedInstalled || s.binarySource === 'managed');
    let primaryActionHtml = '';
    if (isRunning) {
      primaryActionHtml =
        '<button type="button" class="btn btn-icon-sm" title="Restart ' + esc(s.name) + '" aria-label="Restart ' + esc(s.name) + '" onclick="lspLifecycleAction(\'' + esc(s.id) + '\', \'restart\', this)">' + BACKEND_ICONS.refresh + '</button>' +
        '<button type="button" class="btn btn-icon-sm btn-danger-ghost" title="Stop ' + esc(s.name) + '" aria-label="Stop ' + esc(s.name) + '" onclick="lspLifecycleAction(\'' + esc(s.id) + '\', \'stop\', this)">' + BACKEND_ICONS.stop + '</button>';
    } else if (canStart && s.enabled) {
      primaryActionHtml = '<button type="button" class="btn btn-icon-sm" title="Start ' + esc(s.name) + '" aria-label="Start ' + esc(s.name) + '" onclick="lspLifecycleAction(\'' + esc(s.id) + '\', \'start\', this)">' + BACKEND_ICONS.play + '</button>';
    } else if (s.canInstall && !s.binaryPath) {
      primaryActionHtml = '<button type="button" class="btn" style="padding:4px 9px;font-size:11px;"' + (inst.installing ? ' disabled' : '') + ' onclick="installManagedLsp(\'' + esc(s.id) + '\', this)">' + (inst.installing ? 'Installing…' : 'Download') + '</button>';
    }
    if (hasManagedLsp && !isRunning) {
      primaryActionHtml += '<button type="button" class="btn btn-icon-sm btn-danger-ghost" title="Remove managed ' + esc(s.name) + ' files" aria-label="Remove managed ' + esc(s.name) + '" onclick="uninstallManagedLsp(\'' + esc(s.id) + '\', this)">' + BACKEND_ICONS.trash + '</button>';
    }

    const sourceLabel = s.binarySource === 'managed'
      ? 'Managed install'
      : (s.binarySource === 'custom'
        ? 'Custom path'
        : (s.binarySource === 'path' ? 'System PATH' : 'Not installed'));

    const popoverHtml = isPopOpen
      ? ('<div class="backend-popover-menu" role="dialog" aria-label="' + esc(s.name) + ' binary settings" onclick="event.stopPropagation()">' +
          '<div class="tunnel-dd-head">' + esc(s.name) + ' · ' + esc(sourceLabel) + '</div>' +
          (s.binaryPath ? '<div class="backend-pop-resolved mono" title="' + esc(s.binaryPath) + '">' + esc(s.binaryPath) + '</div>' : '') +
          '<div class="backend-pop-field">' +
            '<label class="profile-field-label" for="lspCustomPath_' + esc(s.id) + '">Custom LSP Executable Path (Global)</label>' +
            '<div class="input-row">' +
              '<input type="text" class="input-text mono" id="lspCustomPath_' + esc(s.id) + '" value="' + esc(s.customPath || '') + '" placeholder="Attach custom LSP binary…">' +
              '<button type="button" class="btn" style="padding:5px 9px;font-size:11px;" onclick="pickBackendBinaryPath(\'lspCustomPath_' + esc(s.id) + '\')">Browse</button>' +
            '</div>' +
          '</div>' +
          '<div class="backend-pop-foot">' +
            '<div style="display:flex;gap:6px;flex-wrap:wrap;">' +
              (s.canInstall
                ? (hasManagedLsp
                  ? '<button type="button" class="btn btn-danger-ghost" style="padding:5px 9px;font-size:11px;" onclick="uninstallManagedLsp(\'' + esc(s.id) + '\', this)">Remove Managed</button>'
                  : '<button type="button" class="btn" style="padding:5px 9px;font-size:11px;"' + (inst.installing ? ' disabled' : '') + ' onclick="installManagedLsp(\'' + esc(s.id) + '\', this)">' + (inst.installing ? 'Installing…' : 'Download') + '</button>')
                : '') +
              (s.custom ? '<button type="button" class="btn btn-danger-ghost" style="padding:5px 9px;font-size:11px;" onclick="deleteCustomLspServer(\'' + esc(s.id) + '\', this)">Delete</button>' : '') +
            '</div>' +
            '<button type="button" class="btn btn-primary" style="padding:5px 11px;font-size:11px;" onclick="saveLspCustomPath(\'' + esc(s.id) + '\', this)">Attach</button>' +
          '</div>' +
        '</div>')
      : '';

    return '<div class="backend-row' + (s.enabled ? ' is-enabled' : '') + '" data-lsp-card="' + esc(s.id) + '">' +
      '<div class="backend-row-main">' +
        '<div class="backend-row-title">' +
          '<strong>' + esc(s.name) + '</strong>' +
          primaryPill +
          secondaryPill +
        '</div>' +
        subHtml +
      '</div>' +
      '<div class="backend-row-actions">' +
        primaryActionHtml +
        '<div class="backend-popover-anchor">' +
          '<button type="button" class="btn btn-icon-sm' + (isPopOpen ? ' is-open' : '') + (hasCustomPath ? ' has-config' : '') + '" title="Binary path &amp; install options" aria-label="Configure ' + esc(s.name) + '" aria-haspopup="dialog" aria-expanded="' + (isPopOpen ? 'true' : 'false') + '" onclick="toggleBackendPopover(\'' + esc(popKey) + '\', event)">' + BACKEND_ICONS.gear + '</button>' +
          popoverHtml +
        '</div>' +
        '<label class="switch" title="Activate ' + esc(s.name) + ' for this workspace">' +
          '<input type="checkbox"' + (s.enabled ? ' checked' : '') + ' onchange="toggleWorkspaceLspServer(\'' + esc(s.id) + '\', this.checked)">' +
          '<span class="slider"></span>' +
        '</label>' +
      '</div>' +
    '</div>';
  }).join('');

  const emptyListHtml = '<div class="backend-empty-row muted">' +
    (effectiveFilter === 'active'
      ? 'No language servers enabled for this workspace yet. <button type="button" class="tool-link" onclick="setBackendLspFilter(\'all\')">Show all servers</button>'
      : (effectiveFilter === 'detected'
        ? 'No languages auto-detected in this workspace. <button type="button" class="tool-link" onclick="setBackendLspFilter(\'all\')">Browse all ' + esc(servers.length) + ' servers</button>'
        : 'No language servers registered.')) +
  '</div>';

  const wsOptionsBarHtml =
    '<div class="backend-lsp-ws-bar">' +
      '<span class="backend-ws-scope-tag">Workspace</span>' +
      '<label class="check-pill">' +
        '<input type="checkbox" id="lspPostEditCb"' + (wsCfg.postEditDiagnostics ? ' checked' : '') + ' onchange="saveWorkspaceLspOptions()">' +
        '<span>Post-edit diagnostics on <code>edit_files</code> / <code>write_files</code></span>' +
      '</label>' +
      '<label class="check-pill">' +
        '<input type="checkbox" id="lspIncludeWarnCb"' + (wsCfg.includeWarnings ? ' checked' : '') + ' onchange="saveWorkspaceLspOptions()">' +
        '<span>Include warnings</span>' +
      '</label>' +
    '</div>';

  const serversCardHtml =
    '<div class="card backend-section-card">' +
      '<div class="card-header backend-lsp-card-head">' +
        '<div class="card-title">Workspace Servers <span class="muted mono" style="font-size:11px;font-weight:500;">(' + esc(activeSet.length) + ' active)</span></div>' +
        '<div class="calls-filters" role="tablist" aria-label="Filter language servers">' +
          '<button type="button" role="tab" class="term-filter' + (effectiveFilter === 'detected' ? ' active' : '') + '" aria-selected="' + (effectiveFilter === 'detected' ? 'true' : 'false') + '" onclick="setBackendLspFilter(\'detected\')">Detected (' + esc(detectedSet.length) + ')</button>' +
          '<button type="button" role="tab" class="term-filter' + (effectiveFilter === 'active' ? ' active' : '') + '" aria-selected="' + (effectiveFilter === 'active' ? 'true' : 'false') + '" onclick="setBackendLspFilter(\'active\')">Active (' + esc(activeSet.length) + ')</button>' +
          '<button type="button" role="tab" class="term-filter' + (effectiveFilter === 'all' ? ' active' : '') + '" aria-selected="' + (effectiveFilter === 'all' ? 'true' : 'false') + '" onclick="setBackendLspFilter(\'all\')">All (' + esc(servers.length) + ')</button>' +
        '</div>' +
      '</div>' +
      wsOptionsBarHtml +
      '<div class="backend-row-list">' + (serverRowsHtml || emptyListHtml) + '</div>' +
    '</div>';

  body.innerHTML = headerHtml + serversCardHtml;
}

// ---------------------------------------------------------------------------
// Custom LSP Slide-Out Drawer
// ---------------------------------------------------------------------------

function openCustomLspDrawer(){
  if (typeof document === 'undefined') return;
  closeBackendPopover();
  for (const id of ['customLspId', 'customLspName', 'customLspCmd', 'customLspArgs', 'customLspExts']) {
    const el = document.getElementById(id);
    if (el) el.value = '';
  }
  const drawer = document.getElementById('customLspDrawer');
  const overlay = document.getElementById('customLspDrawerOverlay');
  if (drawer) {
    drawer.classList.add('open');
    drawer.setAttribute('aria-hidden', 'false');
  }
  if (overlay) overlay.style.display = 'block';
  if (typeof syncBodyScrollLock === 'function') syncBodyScrollLock();
  const idInp = document.getElementById('customLspId');
  if (idInp && typeof idInp.focus === 'function') setTimeout(() => idInp.focus(), 80);
}

function closeCustomLspDrawer(){
  if (typeof document === 'undefined') return;
  const drawer = document.getElementById('customLspDrawer');
  const overlay = document.getElementById('customLspDrawerOverlay');
  if (drawer) {
    drawer.classList.remove('open');
    drawer.setAttribute('aria-hidden', 'true');
  }
  if (overlay) overlay.style.display = 'none';
  if (typeof syncBodyScrollLock === 'function') syncBodyScrollLock();
}

function toggleAddCustomLspForm(forceVal){
  if (typeof document === 'undefined') return;
  const drawer = document.getElementById('customLspDrawer');
  const isOpen = !!(drawer && drawer.classList.contains('open'));
  const next = forceVal !== undefined ? !!forceVal : !isOpen;
  if (next) openCustomLspDrawer();
  else closeCustomLspDrawer();
}

// ---------------------------------------------------------------------------
// Services & LSP API Actions
// ---------------------------------------------------------------------------

async function pickBackendBinaryPath(inputId){
  const inp = typeof document !== 'undefined' ? document.getElementById(inputId) : null;
  try {
    const res = await apiFetch('/api/backends/pick-binary', { method: 'POST', json: {} });
    const d = await res.json();
    if (res.ok && d.success && !d.cancelled && d.path && inp) {
      inp.value = d.path;
    }
  } catch (e) {
    showToast('Could not open file picker: ' + e.message, 'err');
  }
}

async function toggleBackendBinary(serviceId, enabled){
  try {
    const res = await apiFetch('/api/backends/services', {
      method: 'POST',
      json: {
        scope: backendServicesScope,
        workspaceId: selectedWorkspaceId,
        binaries: { [serviceId]: { enabled: !!enabled } }
      }
    });
    const d = await res.json();
    if (!res.ok || !d.success) throw new Error(d.error || 'Failed to update');
    showToast((enabled ? 'Enabled ' : 'Disabled ') + serviceId, 'ok');
    await refreshBackendStatus({ force: true });
  } catch (e) {
    showToast(e.message, 'err');
    await refreshBackendStatus({ force: true });
  }
}

async function saveBackendBinaryPath(serviceId, btn){
  const inp = document.getElementById('backendBinPath_' + serviceId);
  const customPath = inp ? inp.value.trim() : '';
  if (btn) btn.disabled = true;
  try {
    const res = await apiFetch('/api/backends/services', {
      method: 'POST',
      json: {
        scope: backendServicesScope,
        workspaceId: selectedWorkspaceId,
        binaries: { [serviceId]: { customPath } }
      }
    });
    const d = await res.json();
    if (!res.ok || !d.success) throw new Error(d.error || 'Failed to save path');
    openBackendPopover = '';
    showToast('Saved ' + serviceId + ' binary path', 'ok');
    await refreshBackendStatus({ force: true });
  } catch (e) {
    showToast(e.message, 'err');
  } finally {
    if (btn) btn.disabled = false;
  }
}

async function resetWorkspaceServiceBinary(serviceId){
  try {
    const res = await apiFetch('/api/backends/services', {
      method: 'POST',
      json: { scope: 'workspace', workspaceId: selectedWorkspaceId, binaries: { [serviceId]: { reset: true } } }
    });
    const d = await res.json();
    if (!res.ok || !d.success) throw new Error(d.error || 'Reset failed');
    openBackendPopover = '';
    showToast('Reset ' + serviceId + ' to inherit global default', 'ok');
    await refreshBackendStatus({ force: true });
  } catch (e) {
    showToast(e.message, 'err');
  }
}

async function probeBackendBinary(serviceId, btn){
  if (btn) btn.disabled = true;
  try {
    const res = await apiFetch('/api/backends/services/probe', {
      method: 'POST',
      json: { workspaceId: selectedWorkspaceId, serviceId }
    });
    const d = await res.json();
    if (!res.ok || !d.success) throw new Error(d.error || 'Probe failed');
    const p = d.probe || {};
    showToast(p.available ? (p.label + ': ' + (p.version || 'OK')) : (p.label + ': ' + (p.error || 'Unavailable')), p.available ? 'ok' : 'warn');
    await refreshBackendStatus({ force: true });
  } catch (e) {
    showToast(e.message, 'err');
  } finally {
    if (btn) btn.disabled = false;
  }
}

async function saveBackendWebProviderSelect(providerVal){
  try {
    const body = backendServicesScope === 'workspace'
      ? { scope: 'workspace', workspaceId: selectedWorkspaceId, webProvider: providerVal }
      : { scope: 'global', webProvider: { provider: providerVal } };
    const res = await apiFetch('/api/backends/services', { method: 'POST', json: body });
    const d = await res.json();
    if (!res.ok || !d.success) throw new Error(d.error || 'Failed to update web provider');
    showToast('Web provider set to ' + providerVal, 'ok');
    await refreshBackendStatus({ force: true });
  } catch (e) {
    showToast(e.message, 'err');
  }
}

async function saveBackendWebProviderSettings(btn){
  if (btn) btn.disabled = true;
  try {
    const provider = document.getElementById('backendWebProviderSel')?.value || 'builtin';
    const apiKey = document.getElementById('backendWebApiKey')?.value?.trim() || '';
    const endpointUrl = document.getElementById('backendWebEndpoint')?.value?.trim();
    const authHeader = document.getElementById('backendWebAuthHdr')?.value?.trim() || '';
    const allowLoopbackEl = document.getElementById('backendWebAllowLoopback');
    const fallbackEl = document.getElementById('backendWebFallback');
    const payload = {
      provider,
      ...(apiKey ? { apiKey } : {}),
      ...(endpointUrl !== undefined ? { endpointUrl } : {}),
      ...(authHeader ? { authHeader } : {}),
      ...(allowLoopbackEl ? { allowLoopbackEndpoint: !!allowLoopbackEl.checked } : {}),
      ...(fallbackEl ? { fallbackToBuiltin: !!fallbackEl.checked } : {})
    };
    const res = await apiFetch('/api/backends/services', {
      method: 'POST',
      json: { scope: 'global', webProvider: payload }
    });
    const d = await res.json();
    if (!res.ok || !d.success) throw new Error(d.error || 'Save failed');
    showToast('Saved external web provider settings', 'ok');
    await refreshBackendStatus({ force: true });
  } catch (e) {
    showToast(e.message, 'err');
  } finally {
    if (btn) btn.disabled = false;
  }
}

async function clearBackendWebApiKey(btn){
  if (btn) btn.disabled = true;
  try {
    const res = await apiFetch('/api/backends/services', {
      method: 'POST',
      json: { scope: 'global', webProvider: { clearApiKey: true } }
    });
    const d = await res.json();
    if (!res.ok || !d.success) throw new Error(d.error || 'Clear failed');
    showToast('Cleared stored API key', 'ok');
    await refreshBackendStatus({ force: true });
  } catch (e) {
    showToast(e.message, 'err');
  } finally {
    if (btn) btn.disabled = false;
  }
}

async function toggleWorkspaceLspServer(langId, enabled){
  try {
    const res = await apiFetch('/api/backends/lsp/config', {
      method: 'POST',
      json: { workspaceId: selectedWorkspaceId, toggleServer: { langId, enabled: !!enabled } }
    });
    const d = await res.json();
    if (!res.ok || !d.success) throw new Error(d.error || 'Toggle failed');
    showToast((enabled ? 'Activated ' : 'Deactivated ') + langId + ' LSP', 'ok');
    await refreshBackendStatus({ force: true });
    if (typeof tick === 'function') tick();
  } catch (e) {
    showToast(e.message, 'err');
    await refreshBackendStatus({ force: true });
  }
}

async function saveWorkspaceLspOptions(){
  try {
    const postEditDiagnostics = !!document.getElementById('lspPostEditCb')?.checked;
    const includeWarnings = !!document.getElementById('lspIncludeWarnCb')?.checked;
    const res = await apiFetch('/api/backends/lsp/config', {
      method: 'POST',
      json: { workspaceId: selectedWorkspaceId, workspaceConfig: { postEditDiagnostics, includeWarnings } }
    });
    const d = await res.json();
    if (!res.ok || !d.success) throw new Error(d.error || 'Save failed');
    await refreshBackendStatus({ force: true });
  } catch (e) {
    showToast(e.message, 'err');
  }
}

async function saveLspLifecycleLimits(btn){
  if (btn) btn.disabled = true;
  try {
    const idleMin = Math.max(1, Number(document.getElementById('lspLimitIdleMin')?.value || 15));
    const maxPerWorkspace = Math.max(1, Number(document.getElementById('lspLimitMaxWs')?.value || 2));
    const maxGlobal = Math.max(1, Number(document.getElementById('lspLimitMaxGlobal')?.value || 4));
    const maxRssMb = Math.max(0, Number(document.getElementById('lspLimitMaxRss')?.value || 0));
    const autoRestartOnRss = !!document.getElementById('lspLimitAutoRestart')?.checked;
    const res = await apiFetch('/api/backends/lsp/config', {
      method: 'POST',
      json: {
        workspaceId: selectedWorkspaceId,
        limits: {
          idleTimeoutMs: Math.round(idleMin * 60000),
          maxPerWorkspace: Math.round(maxPerWorkspace),
          maxGlobal: Math.round(maxGlobal),
          maxRssMb: Math.round(maxRssMb),
          autoRestartOnRss
        }
      }
    });
    const d = await res.json();
    if (!res.ok || !d.success) throw new Error(d.error || 'Failed to save limits');
    openBackendPopover = '';
    showToast('Saved LSP lifecycle & RAM limits', 'ok');
    await refreshBackendStatus({ force: true });
  } catch (e) {
    showToast(e.message, 'err');
  } finally {
    if (btn) btn.disabled = false;
  }
}

async function saveLspCustomPath(langId, btn){
  const inp = document.getElementById('lspCustomPath_' + langId);
  const customPath = inp ? inp.value.trim() : '';
  if (btn) btn.disabled = true;
  try {
    const res = await apiFetch('/api/backends/lsp/config', {
      method: 'POST',
      json: { workspaceId: selectedWorkspaceId, serverOverride: { langId, customPath } }
    });
    const d = await res.json();
    if (!res.ok || !d.success) throw new Error(d.error || 'Attach failed');
    openBackendPopover = '';
    showToast(customPath ? ('Attached custom path for ' + langId) : ('Cleared custom path for ' + langId), 'ok');
    await refreshBackendStatus({ force: true });
  } catch (e) {
    showToast(e.message, 'err');
  } finally {
    if (btn) btn.disabled = false;
  }
}

async function installManagedLsp(langId, btn){
  if (btn) btn.disabled = true;
  showToast('Installing ' + langId + ' LSP…', 'info');
  try {
    const res = await apiFetch('/api/backends/lsp/install', {
      method: 'POST',
      json: { langId }
    });
    const d = await res.json();
    if (!res.ok || !d.success) throw new Error(d.error || 'Install failed');
    openBackendPopover = '';
    showToast('Installed ' + langId + ' LSP', 'ok');
    await refreshBackendStatus({ force: true });
  } catch (e) {
    showToast(e.message, 'err');
    await refreshBackendStatus({ force: true });
  } finally {
    if (btn) btn.disabled = false;
  }
}

async function uninstallManagedLsp(langId, btn){
  if (btn) btn.disabled = true;
  try {
    const res = await apiFetch('/api/backends/lsp/uninstall', {
      method: 'POST',
      json: { langId }
    });
    const d = await res.json();
    if (!res.ok || !d.success) throw new Error(d.error || 'Remove failed');
    openBackendPopover = '';
    showToast('Removed managed ' + langId + ' LSP', 'ok');
    await refreshBackendStatus({ force: true });
  } catch (e) {
    showToast(e.message, 'err');
  } finally {
    if (btn) btn.disabled = false;
  }
}

async function lspLifecycleAction(langId, action, btn){
  if (btn) btn.disabled = true;
  try {
    const res = await apiFetch('/api/backends/lsp/lifecycle', {
      method: 'POST',
      json: { workspaceId: selectedWorkspaceId, langId, action }
    });
    const d = await res.json();
    if (!res.ok || !d.success) throw new Error(d.error || 'Lifecycle action failed');
    showToast('LSP ' + langId + ': ' + action + ' complete', 'ok');
    await refreshBackendStatus({ force: true });
  } catch (e) {
    showToast(e.message, 'err');
  } finally {
    if (btn) btn.disabled = false;
  }
}

async function submitCustomLspServer(btn){
  if (btn) btn.disabled = true;
  try {
    const id = document.getElementById('customLspId')?.value?.trim() || '';
    const name = document.getElementById('customLspName')?.value?.trim() || id;
    const command = document.getElementById('customLspCmd')?.value?.trim() || '';
    const argsRaw = document.getElementById('customLspArgs')?.value?.trim() || '';
    const args = argsRaw ? argsRaw.split(/\s+/).filter(Boolean) : [];
    const extensions = (document.getElementById('customLspExts')?.value || '').split(/[,\s]+/).filter(Boolean);
    const res = await apiFetch('/api/backends/lsp/config', {
      method: 'POST',
      json: {
        workspaceId: selectedWorkspaceId,
        addCustomServer: { id, name, command, args, extensions, rootMarkers: [] }
      }
    });
    const d = await res.json();
    if (!res.ok || !d.success) throw new Error(d.error || 'Could not add custom LSP');
    closeCustomLspDrawer();
    showToast('Added custom LSP "' + name + '"', 'ok');
    await refreshBackendStatus({ force: true });
  } catch (e) {
    showToast(e.message, 'err');
  } finally {
    if (btn) btn.disabled = false;
  }
}

async function deleteCustomLspServer(langId, btn){
  if (btn) btn.disabled = true;
  try {
    const res = await apiFetch('/api/backends/lsp/config', {
      method: 'POST',
      json: { workspaceId: selectedWorkspaceId, deleteCustomServerId: langId }
    });
    const d = await res.json();
    if (!res.ok || !d.success) throw new Error(d.error || 'Could not delete custom LSP');
    openBackendPopover = '';
    showToast('Deleted custom LSP "' + langId + '"', 'ok');
    await refreshBackendStatus({ force: true });
  } catch (e) {
    showToast(e.message, 'err');
  } finally {
    if (btn) btn.disabled = false;
  }
}

// ---------------------------------------------------------------------------
// Backend -> Optimizer (Budget Presets, Tier-0 Compactor, Optional RTK Plugin)
// ---------------------------------------------------------------------------

function formatRtkStatusBadge(probe, install){
  if (install && install.installing) return '<span class="pill warn">Downloading…</span>';
  if (probe && probe.installed) {
    if (probe.source === 'custom') return '<span class="pill ok">Custom · Ready</span>';
    if (probe.source === 'managed') return '<span class="pill ok">Managed · Ready</span>';
    return '<span class="pill ok">PATH · Ready</span>';
  }
  if (probe && probe.source === 'custom-missing') return '<span class="pill err">Custom Missing</span>';
  return '<span class="pill info">Not Installed</span>';
}

function renderBackendOptimizerPanel(data, opts){
  if (typeof document === 'undefined' || !data) return;
  const body = document.getElementById('backendOptimizerBody');
  if (!body) return;
  const force = !!(opts && opts.force);
  if (!force && isBackendBodyEditing(body)) return;

  const opt = data.optimizer || {};
  const g = opt.global || { budgetMode: 'balanced', builtinCompactor: { enabled: true }, rtk: { enabled: false, scope: 'shell_and_presets', customPath: '' } };
  const w = opt.workspace || { budgetMode: 'inherit', builtinCompactorEnabled: null, rtkEnabled: null, rtkScope: 'inherit', rtkCustomPath: '', rereadDedup: null };
  const eff = opt.effective || { budgetMode: 'balanced', builtinCompactor: { enabled: true }, rtk: { enabled: false, scope: 'shell_and_presets', customPath: '' }, rereadDedup: false };
  const probe = opt.rtkProbe || { installed: false, source: 'missing', path: '', version: '', error: '' };
  const install = opt.rtkInstall || { installing: false, progress: '', error: '' };
  const savings = opt.savings || { savedTokens: 0, savingsPct: 0, savingsBySource: {} };
  const isWsScope = backendOptimizerScope === 'workspace';

  const renderKey = JSON.stringify([backendOptimizerScope, openBackendPopover, backendOptRulesOpen, g, w, eff, probe, install, savings]);
  if (!force && renderKey === prevBackendOptimizerKey) return;
  prevBackendOptimizerKey = renderKey;

  const optTip = 'Reduce LLM token consumption across tool schemas, command logs, diffs, web pages, and repeated reads. Core Tier-0 compaction is zero-dependency; RTK is an optional Tier-1 plugin.';
  const topBarHtml =
    '<div class="backend-head-bar">' +
      '<div class="backend-head-title-wrap">' +
        '<h3>Token Optimizer</h3>' +
        '<span class="backend-info-tip" tabindex="0" aria-label="About Token Optimizer" data-tip="' + esc(optTip) + '">' + BACKEND_ICONS.info + '</span>' +
      '</div>' +
      '<div class="tun-group backend-scope-switch" role="tablist" aria-label="Optimizer Configuration Scope">' +
        '<button type="button" role="tab" class="tun-btn' + (!isWsScope ? ' active' : '') + '" aria-selected="' + (!isWsScope ? 'true' : 'false') + '" onclick="setBackendOptimizerScope(\'global\')">Global Defaults</button>' +
        '<button type="button" role="tab" class="tun-btn' + (isWsScope ? ' active' : '') + '" aria-selected="' + (isWsScope ? 'true' : 'false') + '" onclick="setBackendOptimizerScope(\'workspace\')">This Workspace</button>' +
      '</div>' +
    '</div>';

  // Compact Live Session Savings Bar
  const sourceLabels = {
    builtin: 'Built-in',
    rtk: 'RTK',
    webClean: 'Web Clean',
    gitCompact: 'Git',
    findGroup: 'Find',
    readFold: 'Read Fold',
    rereadDedup: 'Re-Read Dedup'
  };
  const srcObj = savings.savingsBySource || {};
  const srcPills = Object.keys(sourceLabels)
    .filter(k => Number(srcObj[k]) > 0)
    .map(k => '<span class="pill ok">' + esc(sourceLabels[k]) + ': ~' + esc(formatCompactTokens(srcObj[k])) + '</span>')
    .join('');
  const savedNum = Number(savings.savedTokens) || 0;
  const savingsBarHtml = savedNum > 0
    ? ('<div class="card opt-savings-bar">' +
        '<div class="opt-savings-main">' +
          '<span class="opt-savings-title">Live Savings</span>' +
          '<strong class="opt-savings-val">~' + esc(formatCompactTokens(savedNum)) + ' tokens</strong>' +
          (Number(savings.savingsPct) > 0 ? '<span class="pill ok">' + esc(savings.savingsPct) + '% saved</span>' : '') +
        '</div>' +
        (srcPills ? '<div class="opt-source-pills">' + srcPills + '</div>' : '') +
      '</div>')
    : ('<div class="card opt-savings-bar is-empty">' +
        '<span class="opt-savings-title">Live Savings</span>' +
        '<span class="muted" style="font-size:11.5px;">0 tokens saved yet — run commands, reads, or fetches to accumulate savings.</span>' +
      '</div>');

  // Unified Compaction & Budget Card
  const activeModeVal = isWsScope ? (w.budgetMode || 'inherit') : (g.budgetMode || 'balanced');
  const modeMeta = {
    economy: 'Aggressive caps (12 KB reads / 10 KB exec), compact tool schemas, grouped find_files, -U1 diffs, and session re-read dedup.',
    balanced: 'Default. Lossless CR collapse, repeat folding, passing-test compaction, HTML nav stripping, diffstat overflow, and RLE git blame.',
    full: 'Disables built-in compaction and HTML chrome stripping; returns full standard output caps (RTK stays opt-in).'
  };
  const modeButtons = (isWsScope ? [['inherit', 'Inherit (' + (g.budgetMode || 'balanced') + ')']] : [])
    .concat([['economy', 'Economy'], ['balanced', 'Balanced'], ['full', 'Full']])
    .map(([val, label]) =>
      '<button type="button" role="tab" class="pill-option' + (activeModeVal === val ? ' active' : '') + '" aria-selected="' + (activeModeVal === val ? 'true' : 'false') + '" onclick="saveOptimizerBudgetMode(\'' + val + '\')">' + esc(label) + '</button>'
    ).join('');

  const bGlobal = g.builtinCompactor || {};
  const bWsState = w.builtinCompactorEnabled;
  const builtinChecked = isWsScope ? (bWsState !== null ? bWsState : !!bGlobal.enabled) : !!bGlobal.enabled;
  const dedupVal = isWsScope ? w.rereadDedup : g.rereadDedup;
  const dedupChecked = eff.rereadDedup === true;

  const ruleDefs = [
    ['collapseCr', 'Collapse <code>\\r</code> progress bars &amp; spinners'],
    ['foldRepeats', 'Fold consecutive repeated lines'],
    ['compactTests', 'Failure-first test runner compaction (node, pytest, cargo, jest/vitest, go, dotnet)'],
    ['compactLintBuild', 'Compact Cargo crate lists &amp; repeated lint/compiler diagnostics'],
    ['stripWebChrome', 'Strip <code>&lt;nav&gt;/&lt;footer&gt;/&lt;aside&gt;</code> chrome in <code>fetch_url</code>']
  ];
  const activeRulesCount = ruleDefs.filter(([k]) => bGlobal[k] !== false).length;

  const rulesDisclosureHtml = !isWsScope
    ? ('<details class="opt-rules-details"' + (backendOptRulesOpen ? ' open' : '') + ' ontoggle="backendOptRulesOpen = this.open">' +
        '<summary>Tier-0 compaction rules <span class="mono muted">(' + esc(activeRulesCount) + '/' + esc(ruleDefs.length) + ' active)</span></summary>' +
        '<div class="opt-compactor-checks">' +
          ruleDefs.map(([field, labelHtml]) =>
            '<label class="opt-check"><input type="checkbox"' + (bGlobal[field] !== false ? ' checked' : '') + ' onchange="saveOptimizerBuiltinToggle(\'' + field + '\', this.checked)"> ' + labelHtml + '</label>'
          ).join('') +
        '</div>' +
      '</details>')
    : '<div class="muted" style="font-size:11.5px;margin-top:4px;">Granular Tier-0 rules inherit from Global Defaults.</div>';

  const compactionCardHtml =
    '<div class="card backend-section-card">' +
      '<div class="card-header">' +
        '<div class="card-title">Compaction &amp; Budget</div>' +
        '<div style="display:flex;gap:6px;align-items:center;">' +
          '<span class="pill info">Effective: ' + esc(eff.budgetMode || 'balanced') + '</span>' +
          '<span class="pill ' + (eff.builtinCompactor?.enabled ? 'ok' : 'info') + '">' + (eff.builtinCompactor?.enabled ? 'Tier-0 Active' : 'Tier-0 Off') + '</span>' +
        '</div>' +
      '</div>' +
      '<div class="backend-budget-block">' +
        '<div class="sec-control-row">' +
          '<span class="sec-control-label">Budget Mode</span>' +
          '<div class="pill-option-group" role="tablist" aria-label="Token Budget Mode">' + modeButtons + '</div>' +
        '</div>' +
        '<p class="muted" style="margin:6px 0 0;font-size:11.5px;line-height:1.4;">' + esc(modeMeta[eff.budgetMode] || modeMeta.balanced) + '</p>' +
      '</div>' +
      '<div class="sec-inline-divider" style="margin:4px 0;"></div>' +
      '<div class="toggle-group">' +
        '<div class="toggle-item" style="padding-top:0;flex-direction:column;align-items:stretch;gap:6px;">' +
          '<div style="display:flex;align-items:center;justify-content:space-between;gap:12px;">' +
            '<div class="toggle-meta">' +
              '<div class="t-title">Built-in Output Compactor (Tier-0)' + (isWsScope && bWsState !== null ? ' <button type="button" class="btn" style="padding:1px 6px;font-size:10.5px;margin-left:4px;" onclick="saveOptimizerBuiltinToggle(\'enabled\', null)">Inherit</button>' : '') + '</div>' +
              '<div class="t-desc">Zero-dependency output compaction before slicing; always bypassable via <code>raw_output: true</code>.</div>' +
            '</div>' +
            '<label class="switch">' +
              '<input type="checkbox" id="optBuiltinMasterCb"' + (builtinChecked ? ' checked' : '') + ' onchange="saveOptimizerBuiltinToggle(\'enabled\', this.checked)">' +
              '<span class="slider"></span>' +
            '</label>' +
          '</div>' +
          rulesDisclosureHtml +
        '</div>' +
        '<div class="toggle-item" style="border-bottom:none;padding-bottom:0;">' +
          '<div class="toggle-meta">' +
            '<div class="t-title">Session File Re-Read Deduplication' + (dedupVal !== null ? ' <button type="button" class="btn" style="padding:1px 6px;font-size:10.5px;margin-left:4px;" onclick="saveOptimizerRereadDedup(null)">Auto</button>' : '') + '</div>' +
            '<div class="t-desc">Returns a compact unchanged stub if the same file slice is re-read unchanged in one session (auto-ON in Economy; bypass via <code>force: true</code>).</div>' +
          '</div>' +
          '<label class="switch">' +
            '<input type="checkbox" id="optRereadDedupCb"' + (dedupChecked ? ' checked' : '') + ' onchange="saveOptimizerRereadDedup(this.checked)">' +
            '<span class="slider"></span>' +
          '</label>' +
        '</div>' +
      '</div>' +
    '</div>';

  // Optional RTK Tier-1 Plugin Card (Progressively Disclosed)
  const rtkEnabledVal = isWsScope ? (w.rtkEnabled !== null ? w.rtkEnabled : !!g.rtk?.enabled) : !!g.rtk?.enabled;
  const rtkScopeVal = isWsScope ? (w.rtkScope || 'inherit') : (g.rtk?.scope || 'shell_and_presets');
  const rtkPathVal = isWsScope ? (w.rtkCustomPath || '') : (g.rtk?.customPath || '');
  const rtkPopOpen = openBackendPopover === 'opt:rtk';
  const rtkExpanded = !!(rtkEnabledVal || probe.installed);
  const rtkTip = 'Privacy & Safety: Ricogate always spawns rtk with RTK_TELEMETRY_DISABLED=1, preserves shell: false on presets/profiles, and redacts secrets & host paths after execution.';

  const rtkScopeButtons = (isWsScope ? [['inherit', 'Inherit']] : [])
    .concat([['shell_and_presets', 'Shell + Presets & Profiles'], ['shell_only', 'Shell Only']])
    .map(([val, label]) =>
      '<button type="button" role="tab" class="pill-option' + (rtkScopeVal === val ? ' active' : '') + '" aria-selected="' + (rtkScopeVal === val ? 'true' : 'false') + '" onclick="saveOptimizerRtkScope(\'' + val + '\')">' + esc(label) + '</button>'
    ).join('');

  const rtkPopoverHtml = rtkPopOpen
    ? ('<div class="backend-popover-menu" role="dialog" aria-label="RTK Binary Configuration" onclick="event.stopPropagation()">' +
        '<div class="tunnel-dd-head">RTK Binary · ' + (isWsScope ? 'Workspace' : 'Global') + '</div>' +
        (probe.path ? '<div class="backend-pop-resolved mono" title="' + esc(probe.path) + '">' + esc(probe.path) + (probe.version ? ' · ' + esc(probe.version) : '') + '</div>' : '') +
        '<div class="backend-pop-field">' +
          '<label class="profile-field-label" for="optRtkCustomPathInput">Custom Binary Path (optional)</label>' +
          '<div class="input-row">' +
            '<input type="text" class="input-text mono" id="optRtkCustomPathInput" value="' + esc(rtkPathVal) + '" placeholder="Auto-detect managed or PATH">' +
            '<button type="button" class="btn" style="padding:5px 9px;font-size:11px;" onclick="browseRtkCustomPath()">Browse</button>' +
          '</div>' +
        '</div>' +
        '<div class="backend-pop-foot">' +
          '<div style="display:flex;gap:6px;flex-wrap:wrap;">' +
            '<button type="button" class="btn" id="optRtkProbeBtn" style="padding:5px 9px;font-size:11px;" onclick="probeRtkBackend(this)">Test</button>' +
            '<button type="button" class="btn" id="optRtkInstallPopBtn" style="padding:5px 9px;font-size:11px;"' + (install.installing ? ' disabled' : '') + ' onclick="installRtkBackend(this)">' + ((probe.managedInstalled || probe.source === 'managed') ? 'Re-Download' : 'Download RTK') + '</button>' +
            ((probe.managedInstalled || probe.source === 'managed') ? '<button type="button" class="btn btn-danger-ghost" id="optRtkUninstallBtn" style="padding:5px 9px;font-size:11px;" onclick="uninstallRtkBackend(this)">Remove</button>' : '') +
          '</div>' +
          '<button type="button" class="btn btn-primary" style="padding:5px 11px;font-size:11px;" onclick="saveOptimizerRtkCustomPath(this)">Save</button>' +
        '</div>' +
      '</div>')
    : '';

  const rtkDetailsHtml = (rtkExpanded || install.installing || install.error || probe.error)
    ? ('<div class="backend-rtk-details">' +
        (install.installing
          ? '<div class="backend-install-progress mono">' + spinnerIconSvg() + '<span>' + esc(install.progress || 'Downloading RTK…') + '</span></div>'
          : '') +
        (install.error
          ? '<div class="backend-install-err">Install error: ' + esc(install.error) + '</div>'
          : '') +
        (probe.error && !install.error
          ? '<div class="backend-install-err">' + esc(probe.error) + '</div>'
          : '') +
        (rtkExpanded
          ? ('<div class="sec-control-row">' +
              '<span class="sec-control-label">Wrapping</span>' +
              '<div class="pill-option-group" role="tablist" aria-label="RTK Wrapping Scope">' + rtkScopeButtons + '</div>' +
            '</div>' +
            '<div class="backend-runtime-strip mono">' +
              '<span class="backend-rtk-bin-text" title="' + esc(probe.path || '') + '">' + esc(probe.path || '(not detected)') + (probe.version ? ' · ' + esc(probe.version) : '') + '</span>' +
              '<button type="button" class="btn btn-icon-sm" title="Probe RTK binary" aria-label="Test RTK binary" onclick="probeRtkBackend(this)">' + BACKEND_ICONS.probe + '</button>' +
            '</div>')
          : '') +
      '</div>')
    : '';

  const rtkCardHtml =
    '<div class="card backend-section-card">' +
      '<div class="card-header">' +
        '<div class="card-title">RTK — Rust Token Killer <span class="muted" style="font-size:11px;font-weight:500;">(Optional Tier-1)</span></div>' +
        formatRtkStatusBadge(probe, install) +
      '</div>' +
      '<div class="toggle-item" style="padding:0;border-bottom:none;" data-tip="' + esc(rtkTip) + '">' +
        '<div class="toggle-meta">' +
          '<div class="t-title">Enable RTK Compression' + (isWsScope && w.rtkEnabled !== null ? ' <button type="button" class="btn" style="padding:1px 6px;font-size:10.5px;margin-left:4px;" onclick="saveOptimizerRtkToggle(null)">Inherit</button>' : '') + '</div>' +
          '<div class="t-desc">Routes eligible CLI commands through <code>rtk</code> for 60–90% output savings; falls back to Tier-0 if unsupported.</div>' +
        '</div>' +
        '<div class="backend-row-actions">' +
          (!probe.installed
            ? '<button type="button" class="btn btn-primary" id="optRtkInstallBtn" style="padding:5px 10px;font-size:11px;"' + (install.installing ? ' disabled' : '') + ' onclick="installRtkBackend(this)">' + (install.installing ? 'Downloading…' : 'Download RTK') + '</button>'
            : '') +
          ((probe.managedInstalled || probe.source === 'managed')
            ? '<button type="button" class="btn btn-icon-sm btn-danger-ghost" title="Remove managed RTK binary" aria-label="Remove managed RTK binary" onclick="uninstallRtkBackend(this)">' + BACKEND_ICONS.trash + '</button>'
            : '') +
          '<div class="backend-popover-anchor">' +
            '<button type="button" class="btn btn-icon-sm' + (rtkPopOpen ? ' is-open' : '') + (rtkPathVal ? ' has-config' : '') + '" title="RTK binary path &amp; actions" aria-label="Configure RTK binary" aria-haspopup="dialog" aria-expanded="' + (rtkPopOpen ? 'true' : 'false') + '" onclick="toggleBackendPopover(\'opt:rtk\', event)">' + BACKEND_ICONS.gear + '</button>' +
            rtkPopoverHtml +
          '</div>' +
          '<label class="switch" title="Enable RTK Compression">' +
            '<input type="checkbox" id="optRtkEnabledCb"' + (rtkEnabledVal ? ' checked' : '') + ' onchange="saveOptimizerRtkToggle(this.checked)">' +
            '<span class="slider"></span>' +
          '</label>' +
        '</div>' +
      '</div>' +
      rtkDetailsHtml +
    '</div>';

  body.innerHTML = topBarHtml + savingsBarHtml + compactionCardHtml + rtkCardHtml;
}

async function postOptimizerConfig(payload){
  const res = await apiFetch('/api/backends/optimizer', {
    method: 'POST',
    json: { scope: backendOptimizerScope, workspaceId: selectedWorkspaceId, ...payload }
  });
  const d = await res.json();
  if (!res.ok || !d.success) throw new Error(d.error || 'Could not update optimizer config');
  if (backendStatusCache && d.optimizer) {
    backendStatusCache.optimizer = d.optimizer;
    renderBackendOptimizerPanel(backendStatusCache, { force: true });
  } else {
    await refreshBackendStatus({ force: true });
  }
  return d;
}

async function saveOptimizerBudgetMode(mode){
  try {
    await postOptimizerConfig({ budgetMode: mode });
    showToast('Token budget mode updated to ' + mode, 'ok');
  } catch (e) {
    showToast(e.message, 'err');
  }
}

async function saveOptimizerBuiltinToggle(field, value){
  try {
    if (backendOptimizerScope === 'workspace') {
      await postOptimizerConfig({ builtinCompactorEnabled: value });
    } else {
      await postOptimizerConfig({ builtinCompactor: { [field]: !!value } });
    }
    showToast('Built-in compactor updated', 'ok');
  } catch (e) {
    showToast(e.message, 'err');
  }
}

async function saveOptimizerRereadDedup(value){
  try {
    await postOptimizerConfig({ rereadDedup: value });
    showToast('Re-read deduplication updated', 'ok');
  } catch (e) {
    showToast(e.message, 'err');
  }
}

async function saveOptimizerRtkToggle(enabled){
  try {
    if (backendOptimizerScope === 'workspace') {
      await postOptimizerConfig({ rtkEnabled: enabled });
    } else {
      await postOptimizerConfig({ rtk: { enabled: !!enabled } });
    }
    showToast('RTK setting saved', 'ok');
  } catch (e) {
    showToast(e.message, 'err');
  }
}

async function saveOptimizerRtkScope(scope){
  try {
    if (backendOptimizerScope === 'workspace') {
      await postOptimizerConfig({ rtkScope: scope });
    } else {
      await postOptimizerConfig({ rtk: { scope } });
    }
    showToast('RTK scope updated', 'ok');
  } catch (e) {
    showToast(e.message, 'err');
  }
}

async function saveOptimizerRtkCustomPath(btn){
  if (btn) btn.disabled = true;
  try {
    const val = document.getElementById('optRtkCustomPathInput')?.value?.trim() || '';
    if (backendOptimizerScope === 'workspace') {
      await postOptimizerConfig({ rtkCustomPath: val });
    } else {
      await postOptimizerConfig({ rtk: { customPath: val } });
    }
    openBackendPopover = '';
    if (backendStatusCache) renderBackendOptimizerPanel(backendStatusCache, { force: true });
    showToast('RTK binary path saved', 'ok');
  } catch (e) {
    showToast(e.message, 'err');
  } finally {
    if (btn) btn.disabled = false;
  }
}

async function browseRtkCustomPath(){
  try {
    const res = await apiFetch('/api/backends/pick-binary', {
      method: 'POST',
      json: { title: 'Select rtk executable' }
    });
    const d = await res.json();
    if (res.ok && d.success && d.path) {
      const inp = document.getElementById('optRtkCustomPathInput');
      if (inp) inp.value = d.path;
    }
  } catch (e) {
    showToast(e.message || 'Could not browse for binary', 'err');
  }
}

async function probeRtkBackend(btn){
  if (btn) btn.disabled = true;
  try {
    const customPath = document.getElementById('optRtkCustomPathInput')?.value?.trim();
    const res = await apiFetch('/api/backends/optimizer/rtk/probe', {
      method: 'POST',
      json: { workspaceId: selectedWorkspaceId, ...(customPath !== undefined ? { customPath } : {}) }
    });
    const d = await res.json();
    if (!res.ok || !d.success) throw new Error(d.error || 'Probe failed');
    if (d.probe?.installed) {
      showToast('RTK ready: ' + (d.probe.version || d.probe.path), 'ok');
    } else {
      showToast(d.probe?.error || 'RTK not found on PATH or managed folder', 'warn');
    }
    await refreshBackendStatus({ force: true });
  } catch (e) {
    showToast(e.message, 'err');
  } finally {
    if (btn) btn.disabled = false;
  }
}

async function installRtkBackend(btn){
  if (btn) btn.disabled = true;
  try {
    showToast('Downloading RTK release…', 'info');
    const res = await apiFetch('/api/backends/optimizer/rtk/install', {
      method: 'POST',
      json: { workspaceId: selectedWorkspaceId }
    });
    const d = await res.json();
    if (!res.ok || !d.success) throw new Error(d.error || 'RTK download failed');
    openBackendPopover = '';
    showToast('Installed RTK: ' + (d.probe?.version || 'ready'), 'ok');
    await refreshBackendStatus({ force: true });
  } catch (e) {
    showToast(e.message, 'err');
    await refreshBackendStatus({ force: true });
  } finally {
    if (btn) btn.disabled = false;
  }
}

async function uninstallRtkBackend(btn){
  if (btn) btn.disabled = true;
  try {
    const res = await apiFetch('/api/backends/optimizer/rtk/uninstall', {
      method: 'POST',
      json: { workspaceId: selectedWorkspaceId }
    });
    const d = await res.json();
    if (!res.ok || !d.success) throw new Error(d.error || 'Remove failed');
    openBackendPopover = '';
    showToast('Removed managed RTK binary', 'ok');
    await refreshBackendStatus({ force: true });
  } catch (e) {
    showToast(e.message, 'err');
  } finally {
    if (btn) btn.disabled = false;
  }
}

async function uninstallManagedCloudflared(btn){
  if (typeof openConfirmModal === 'function') {
    const ok = await openConfirmModal({
      title: 'Remove Managed cloudflared?',
      body: 'Stop any active Cloudflare tunnel and delete the managed cloudflared binary from disk?',
      warning: 'You can re-download it automatically whenever you re-enable Cloudflare Tunnel.',
      confirmLabel: 'Remove Binary',
      variant: 'danger'
    });
    if (!ok) return;
  }
  if (btn) btn.disabled = true;
  try {
    const res = await apiFetch('/api/backends/cloudflared/uninstall', {
      method: 'POST',
      json: { workspaceId: selectedWorkspaceId }
    });
    const d = await res.json();
    if (!res.ok || !d.success) throw new Error(d.error || 'Remove failed');
    openBackendPopover = '';
    showToast('Removed managed cloudflared binary', 'ok');
    await refreshBackendStatus({ force: true });
    if (typeof tick === 'function') tick();
  } catch (e) {
    showToast(e.message, 'err');
  } finally {
    if (btn) btn.disabled = false;
  }
}
