// Backend Tab: Configurable Backend Services (Tier-1 Binaries + Tier-2 Providers) & Optional LSP Support

let backendSection = 'services'; // 'services' | 'lsp' | 'optimizer'
let backendServicesScope = 'global'; // 'global' | 'workspace'
let backendOptimizerScope = 'global'; // 'global' | 'workspace'
let backendStatusCache = null;
let backendStatusInFlight = false;
let backendAddCustomLspOpen = false;

function setBackendSection(sec){
  const next = sec === 'lsp' ? 'lsp' : (sec === 'optimizer' ? 'optimizer' : 'services');
  backendSection = next;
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
    renderBackendStatus(backendStatusCache);
  } else {
    refreshBackendStatus();
  }
}

function setBackendServicesScope(scope){
  backendServicesScope = scope === 'workspace' ? 'workspace' : 'global';
  if (backendStatusCache) renderBackendServicesPanel(backendStatusCache);
}

function setBackendOptimizerScope(scope){
  backendOptimizerScope = scope === 'workspace' ? 'workspace' : 'global';
  if (backendStatusCache) renderBackendOptimizerPanel(backendStatusCache);
}

async function refreshBackendStatus(opts){
  if (typeof document === 'undefined') return null;
  if (backendStatusInFlight && !(opts && opts.force)) return backendStatusCache;
  backendStatusInFlight = true;
  try {
    const res = await apiFetch(withWsQuery('/api/backends/status'));
    if (!res.ok) throw new Error('HTTP ' + res.status);
    const data = await res.json();
    if (!data.success) throw new Error(data.error || 'Failed to load backend status');
    backendStatusCache = data;
    renderBackendStatus(data);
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

function renderBackendStatus(data){
  if (typeof document === 'undefined' || !data) return;
  renderBackendServicesPanel(data);
  renderBackendLspPanel(data);
  renderBackendOptimizerPanel(data);
}

function formatBackendBinaryBadge(b){
  if (!b.enabled) return '<span class="pill info">Disabled</span>';
  if (b.available && b.source === 'custom') return '<span class="pill ok">Custom · Ready</span>';
  if (b.available) return '<span class="pill ok">PATH · Ready</span>';
  if (b.source === 'custom-missing') return '<span class="pill err">Custom Missing</span>';
  return '<span class="pill warn">Not Found</span>';
}

function renderBackendServicesPanel(data){
  if (typeof document === 'undefined' || !data) return;
  const body = document.getElementById('backendServicesBody');
  if (!body) return;
  const isWsScope = backendServicesScope === 'workspace';
  const bins = Array.isArray(data.services?.binaries) ? data.services.binaries : [];
  const globalBins = data.global?.services?.binaries || {};
  const wsBinOverrides = data.workspaceOverrides?.binaries || {};
  const wp = data.services?.webProvider || {};

  const scopeSwitchHtml =
    '<div class="backend-top-bar">' +
      '<div class="backend-top-info">' +
        '<h3>Backend Services</h3>' +
        '<p class="muted">Optional accelerators and external providers. Core stays zero-dependency with graceful fallback, and always enforces Path Jail, Secret Guard, SSRF checks, Read-Only mode, and output redaction.</p>' +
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
    const scopeTag = b.overrideScope === 'workspace' ? '<span class="pill info">Workspace override</span>' : '';
    const detailLine = b.available
      ? ('<span class="mono">' + esc(b.version || b.path) + '</span>')
      : ('<span class="muted">' + esc(b.error || 'Will fall back gracefully to built-in tier') + '</span>');
    return '<div class="backend-item-card" data-service-bin="' + esc(b.id) + '">' +
      '<div class="backend-item-head">' +
        '<div class="backend-item-title-wrap">' +
          '<strong>' + esc(b.label) + '</strong>' +
          formatBackendBinaryBadge(b) +
          scopeTag +
        '</div>' +
        '<div class="backend-item-actions">' +
          '<button type="button" class="btn" style="padding:4px 9px;font-size:11px;" onclick="probeBackendBinary(\'' + esc(b.id) + '\', this)">Test</button>' +
          (isWsScope && wEntry ? '<button type="button" class="btn" style="padding:4px 9px;font-size:11px;" onclick="resetWorkspaceServiceBinary(\'' + esc(b.id) + '\')">Inherit</button>' : '') +
          '<label class="switch" title="Enable ' + esc(b.label) + '">' +
            '<input type="checkbox"' + (isChecked ? ' checked' : '') + ' onchange="toggleBackendBinary(\'' + esc(b.id) + '\', this.checked)">' +
            '<span class="slider"></span>' +
          '</label>' +
        '</div>' +
      '</div>' +
      '<div class="backend-item-desc muted">' + esc(b.description) + '</div>' +
      '<div class="backend-item-meta">' + detailLine + '</div>' +
      '<div class="backend-path-row">' +
        '<input type="text" class="input-text mono" id="backendBinPath_' + esc(b.id) + '" value="' + esc(shownCustomPath) + '" placeholder="' + esc(isWsScope ? 'Inherit global or enter workspace binary path…' : 'Auto-detect on PATH, or enter custom executable path…') + '">' +
        '<button type="button" class="btn" style="padding:5px 9px;font-size:11px;" onclick="pickBackendBinaryPath(\'backendBinPath_' + esc(b.id) + '\')">Browse</button>' +
        '<button type="button" class="btn btn-primary" style="padding:5px 10px;font-size:11px;" onclick="saveBackendBinaryPath(\'' + esc(b.id) + '\', this)">Save</button>' +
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

  const webCardHtml =
    '<div class="card backend-section-card">' +
      '<div class="card-header">' +
        '<div class="card-title">Tier-2 External Web Provider (<code>fetch_url</code>)</div>' +
        '<span class="pill info">Effective: ' + esc(wp.effectiveProvider || 'builtin') + '</span>' +
      '</div>' +
      '<div class="backend-web-grid">' +
        '<div class="backend-field">' +
          '<label class="profile-field-label" for="backendWebProviderSel">Provider (' + (isWsScope ? 'Workspace Override' : 'Global Default') + ')</label>' +
          renderAppDropdownHtml({
            id: 'backendWebProviderSel',
            value: wpSelValue,
            options: wpOptions,
            ariaLabel: 'Web Fetch Provider',
            block: true,
            onchange: 'saveBackendWebProviderSelect(this.value)'
          }) +
        '</div>' +
        (showProviderCreds
          ? ('<div class="backend-field">' +
              '<label class="profile-field-label" for="backendWebApiKey">API Key ' + (wp.hasApiKey ? '<span class="pill ok" style="margin-left:6px;">Saved ' + esc(wp.apiKeyHint || '') + '</span>' : '<span class="muted">(optional for Jina)</span>') + '</label>' +
              '<div class="input-row">' +
                '<input type="password" class="input-text mono" id="backendWebApiKey" autocomplete="off" placeholder="' + (wp.hasApiKey ? 'Enter new key to replace…' : 'Enter provider API key…') + '">' +
                (wp.hasApiKey ? '<button type="button" class="btn btn-danger-ghost" style="padding:5px 9px;font-size:11px;" onclick="clearBackendWebApiKey(this)">Clear</button>' : '') +
              '</div>' +
            '</div>')
          : '') +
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
        (!isWsScope
          ? ('<div class="backend-web-foot">' +
              '<label class="check-pill" style="font-size:11.5px;">' +
                '<input type="checkbox" id="backendWebFallback"' + (wp.fallbackToBuiltin !== false ? ' checked' : '') + '>' +
                '<span>Fall back gracefully to built-in <code>fetch_url</code> if provider fails</span>' +
              '</label>' +
              '<button type="button" class="btn btn-primary" style="padding:5px 12px;font-size:11.5px;" onclick="saveBackendWebProviderSettings(this)">Save Web Provider</button>' +
            '</div>')
          : '') +
      '</div>' +
      '<div class="backend-sec-note muted">Secrets are stored with <code>0o600</code> permissions in <code>~/.ricogate-mcp/backends.json</code> and automatically redacted from logs and tool output. Target URLs always pass SSRF validation before contacting any external provider.</div>' +
    '</div>';

  body.innerHTML =
    scopeSwitchHtml +
    '<div class="card backend-section-card">' +
      '<div class="card-header"><div class="card-title">Tier-1 Native Binaries</div></div>' +
      '<div class="backend-items-grid">' + binRowsHtml + '</div>' +
    '</div>' +
    webCardHtml;
}

function renderBackendLspPanel(data){
  if (typeof document === 'undefined' || !data) return;
  const body = document.getElementById('backendLspBody');
  if (!body) return;
  const lsp = data.lsp || {};
  const wsCfg = lsp.workspaceConfig || { enabledServers: [], postEditDiagnostics: true, includeWarnings: false };
  const limits = lsp.limits || { idleTimeoutMs: 900_000, maxPerWorkspace: 2, maxGlobal: 4, maxRssMb: 0, autoRestartOnRss: false };
  const servers = Array.isArray(lsp.servers) ? lsp.servers : [];

  const headerHtml =
    '<div class="backend-top-bar">' +
      '<div class="backend-top-info">' +
        '<h3>Language Servers (LSP)</h3>' +
        '<p class="muted">Optional semantic diagnostics, definitions, references, hover, and symbols via the read-only <code>lsp</code> tool (hidden from <code>tools/list</code> until at least one server is enabled for this workspace).</p>' +
      '</div>' +
      '<div class="backend-lsp-summary-pills">' +
        '<span class="pill info">' + esc(lsp.activeGlobalCount || 0) + ' / ' + esc(limits.maxGlobal || 4) + ' running globally</span>' +
        '<button type="button" class="btn" style="padding:5px 10px;font-size:11px;" onclick="refreshBackendStatus({ force: true })">Refresh</button>' +
        '<button type="button" class="btn btn-primary" style="padding:5px 10px;font-size:11px;" onclick="toggleAddCustomLspForm()">+ Custom LSP</button>' +
      '</div>' +
    '</div>';

  const wsOptionsHtml =
    '<div class="card backend-section-card backend-lsp-controls">' +
      '<div class="backend-lsp-toggles">' +
        '<label class="check-pill">' +
          '<input type="checkbox" id="lspPostEditCb"' + (wsCfg.postEditDiagnostics ? ' checked' : '') + ' onchange="saveWorkspaceLspOptions()">' +
          '<span>Append post-edit diagnostics to <code>edit_files</code> / <code>write_files</code></span>' +
        '</label>' +
        '<label class="check-pill">' +
          '<input type="checkbox" id="lspIncludeWarnCb"' + (wsCfg.includeWarnings ? ' checked' : '') + ' onchange="saveWorkspaceLspOptions()">' +
          '<span>Include warnings (errors only when off)</span>' +
        '</label>' +
      '</div>' +
      '<div class="backend-limits-row">' +
        '<label class="backend-limit-field"><span>Idle stop (min)</span><input type="number" id="lspLimitIdleMin" class="input-text mono" min="1" max="120" value="' + esc(Math.round((limits.idleTimeoutMs || 900_000) / 60000)) + '"></label>' +
        '<label class="backend-limit-field"><span>Max / workspace</span><input type="number" id="lspLimitMaxWs" class="input-text mono" min="1" max="6" value="' + esc(limits.maxPerWorkspace || 2) + '"></label>' +
        '<label class="backend-limit-field"><span>Max global</span><input type="number" id="lspLimitMaxGlobal" class="input-text mono" min="1" max="16" value="' + esc(limits.maxGlobal || 4) + '"></label>' +
        '<label class="backend-limit-field"><span>RAM cap MB (0=off)</span><input type="number" id="lspLimitMaxRss" class="input-text mono" min="0" max="32768" value="' + esc(limits.maxRssMb || 0) + '"></label>' +
        '<label class="check-pill" style="font-size:11px;align-self:flex-end;margin-bottom:4px;"><input type="checkbox" id="lspLimitAutoRestart"' + (limits.autoRestartOnRss ? ' checked' : '') + '><span>Auto-restart on cap</span></label>' +
        '<button type="button" class="btn" style="padding:5px 10px;font-size:11px;align-self:flex-end;" onclick="saveLspLifecycleLimits(this)">Save Limits</button>' +
      '</div>' +
    '</div>';

  const customFormHtml = backendAddCustomLspOpen
    ? ('<div class="card backend-section-card backend-custom-lsp-form">' +
        '<div class="card-header"><div class="card-title">Add Custom Language Server</div></div>' +
        '<div class="backend-web-grid">' +
          '<div class="backend-field"><label class="profile-field-label" for="customLspId">ID</label><input type="text" id="customLspId" class="input-text mono" placeholder="e.g. zig"></div>' +
          '<div class="backend-field"><label class="profile-field-label" for="customLspName">Display Name</label><input type="text" id="customLspName" class="input-text" placeholder="e.g. Zig (zls)"></div>' +
          '<div class="backend-field is-wide"><label class="profile-field-label" for="customLspCmd">Command / Executable Path</label><div class="input-row"><input type="text" id="customLspCmd" class="input-text mono" placeholder="zls or absolute path"><button type="button" class="btn" style="padding:5px 9px;font-size:11px;" onclick="pickBackendBinaryPath(\'customLspCmd\')">Browse</button></div></div>' +
          '<div class="backend-field"><label class="profile-field-label" for="customLspArgs">Args (space-separated)</label><input type="text" id="customLspArgs" class="input-text mono" placeholder="--stdio"></div>' +
          '<div class="backend-field"><label class="profile-field-label" for="customLspExts">Extensions (comma-separated)</label><input type="text" id="customLspExts" class="input-text mono" placeholder=".zig"></div>' +
        '</div>' +
        '<div style="display:flex;justify-content:flex-end;gap:8px;margin-top:10px;">' +
          '<button type="button" class="btn" onclick="toggleAddCustomLspForm(false)">Cancel</button>' +
          '<button type="button" class="btn btn-primary" onclick="submitCustomLspServer(this)">Save Custom LSP</button>' +
        '</div>' +
      '</div>')
    : '';

  const serverCardsHtml = servers.map(s => {
    const rt = s.runtime || {};
    const inst = s.installState || {};
    const isRunning = rt.status === 'running';
    const srcPill = s.binarySource === 'managed'
      ? '<span class="pill ok">Managed</span>'
      : (s.binarySource === 'custom'
        ? '<span class="pill ok">Custom Path</span>'
        : (s.binarySource === 'path'
          ? '<span class="pill ok">PATH</span>'
          : '<span class="pill warn">Not Installed</span>'));
    const detectedPill = s.detected ? '<span class="pill info">Detected</span>' : '';
    const runningPill = isRunning
      ? '<span class="pill ok">Running</span>'
      : (rt.status === 'starting'
        ? '<span class="pill run">Starting…</span>'
        : (rt.status === 'error' ? '<span class="pill err">Error</span>' : ''));
    const installNote = inst.installing
      ? '<div class="backend-install-progress mono">' + spinnerIconSvg() + '<span>' + esc(inst.progress || 'Installing…') + '</span></div>'
      : (inst.error ? '<div class="backend-install-err">' + esc(inst.error) + '</div>' : '');

    const runtimeStrip = isRunning
      ? ('<div class="backend-runtime-strip mono">' +
          '<span>PID ' + esc(rt.pid || '—') + '</span>' +
          '<span>·</span>' +
          '<span' + (rt.rssWarning ? ' style="color:var(--err-text);font-weight:700;"' : '') + '>RAM ' + esc(rt.rssMb != null ? (rt.rssMb + ' MB') : '—') + '</span>' +
          '<span>·</span>' +
          '<span>Up ' + esc(typeof fmtUptime === 'function' ? fmtUptime(Math.floor((rt.uptimeMs || 0) / 1000)) : '0s') + '</span>' +
          '<span>·</span>' +
          '<span>' + esc(rt.diagnosticsCount || 0) + ' diag</span>' +
        '</div>')
      : (rt.error ? '<div class="backend-install-err">' + esc(rt.error) + '</div>' : '');

    const canStart = !!s.binaryPath;
    const lifecycleBtns = isRunning
      ? ('<button type="button" class="btn" style="padding:4px 8px;font-size:11px;" onclick="lspLifecycleAction(\'' + esc(s.id) + '\', \'restart\', this)">Restart</button>' +
         '<button type="button" class="btn btn-danger-ghost" style="padding:4px 8px;font-size:11px;" onclick="lspLifecycleAction(\'' + esc(s.id) + '\', \'stop\', this)">Stop</button>')
      : (canStart && s.enabled
        ? '<button type="button" class="btn" style="padding:4px 8px;font-size:11px;" onclick="lspLifecycleAction(\'' + esc(s.id) + '\', \'start\', this)">Start</button>'
        : '');

    const installBtn = s.canInstall
      ? (s.binarySource === 'managed'
        ? '<button type="button" class="btn btn-danger-ghost" style="padding:4px 8px;font-size:11px;" onclick="uninstallManagedLsp(\'' + esc(s.id) + '\', this)">Remove</button>'
        : '<button type="button" class="btn" style="padding:4px 8px;font-size:11px;"' + (inst.installing ? ' disabled' : '') + ' onclick="installManagedLsp(\'' + esc(s.id) + '\', this)">' + (inst.installing ? 'Installing…' : 'Download') + '</button>')
      : '';

    const deleteCustomBtn = s.custom
      ? '<button type="button" class="btn btn-danger-ghost" style="padding:4px 8px;font-size:11px;" onclick="deleteCustomLspServer(\'' + esc(s.id) + '\', this)">Delete</button>'
      : '';

    return '<div class="backend-item-card' + (s.enabled ? ' is-enabled' : '') + '" data-lsp-card="' + esc(s.id) + '">' +
      '<div class="backend-item-head">' +
        '<div class="backend-item-title-wrap">' +
          '<strong>' + esc(s.name) + '</strong>' +
          detectedPill + srcPill + runningPill +
        '</div>' +
        '<div class="backend-item-actions">' +
          lifecycleBtns +
          installBtn +
          deleteCustomBtn +
          '<label class="switch" title="Activate ' + esc(s.name) + ' for this workspace">' +
            '<input type="checkbox"' + (s.enabled ? ' checked' : '') + ' onchange="toggleWorkspaceLspServer(\'' + esc(s.id) + '\', this.checked)">' +
            '<span class="slider"></span>' +
          '</label>' +
        '</div>' +
      '</div>' +
      '<div class="backend-item-desc muted">' + esc(s.description) + ' <span class="mono">(' + esc((s.extensions || []).join(', ')) + ')</span></div>' +
      (s.binaryPath ? '<div class="backend-item-meta mono muted" title="' + esc(s.binaryPath) + '">' + esc(s.binaryPath) + '</div>' : '') +
      installNote +
      runtimeStrip +
      '<div class="backend-path-row">' +
        '<input type="text" class="input-text mono" id="lspCustomPath_' + esc(s.id) + '" value="' + esc(s.customPath || '') + '" placeholder="Attach custom LSP executable path…">' +
        '<button type="button" class="btn" style="padding:5px 9px;font-size:11px;" onclick="pickBackendBinaryPath(\'lspCustomPath_' + esc(s.id) + '\')">Browse</button>' +
        '<button type="button" class="btn" style="padding:5px 10px;font-size:11px;" onclick="saveLspCustomPath(\'' + esc(s.id) + '\', this)">Attach</button>' +
      '</div>' +
    '</div>';
  }).join('');

  body.innerHTML =
    headerHtml +
    wsOptionsHtml +
    customFormHtml +
    '<div class="backend-items-grid">' + serverCardsHtml + '</div>';
}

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

function toggleAddCustomLspForm(forceVal){
  backendAddCustomLspOpen = forceVal !== undefined ? !!forceVal : !backendAddCustomLspOpen;
  if (backendStatusCache) renderBackendLspPanel(backendStatusCache);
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
    backendAddCustomLspOpen = false;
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

function renderBackendOptimizerPanel(data){
  if (typeof document === 'undefined' || !data) return;
  const body = document.getElementById('backendOptimizerBody');
  if (!body) return;
  const opt = data.optimizer || {};
  const g = opt.global || { budgetMode: 'balanced', builtinCompactor: { enabled: true }, rtk: { enabled: false, scope: 'shell_and_presets', customPath: '' } };
  const w = opt.workspace || { budgetMode: 'inherit', builtinCompactorEnabled: null, rtkEnabled: null, rtkScope: 'inherit', rtkCustomPath: '', rereadDedup: null };
  const eff = opt.effective || { budgetMode: 'balanced', builtinCompactor: { enabled: true }, rtk: { enabled: false, scope: 'shell_and_presets', customPath: '' }, rereadDedup: false };
  const probe = opt.rtkProbe || { installed: false, source: 'missing', path: '', version: '', error: '' };
  const install = opt.rtkInstall || { installing: false, progress: '', error: '' };
  const savings = opt.savings || { savedTokens: 0, savingsPct: 0, savingsBySource: {} };
  const isWsScope = backendOptimizerScope === 'workspace';

  const topBarHtml =
    '<div class="backend-top-bar">' +
      '<div class="backend-top-info">' +
        '<h3>Token Optimizer</h3>' +
        '<p class="muted">Reduce LLM token consumption across tool schemas, command logs, diffs, web pages, and repeated reads. Core Tier-0 compaction is zero-dependency; RTK is an optional Tier-1 plugin.</p>' +
      '</div>' +
      '<div class="tun-group backend-scope-switch" role="tablist" aria-label="Optimizer Configuration Scope">' +
        '<button type="button" role="tab" class="tun-btn' + (!isWsScope ? ' active' : '') + '" aria-selected="' + (!isWsScope ? 'true' : 'false') + '" onclick="setBackendOptimizerScope(\'global\')">Global Defaults</button>' +
        '<button type="button" role="tab" class="tun-btn' + (isWsScope ? ' active' : '') + '" aria-selected="' + (isWsScope ? 'true' : 'false') + '" onclick="setBackendOptimizerScope(\'workspace\')">This Workspace</button>' +
      '</div>' +
    '</div>';

  // Live Session Savings Strip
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
  const savingsStripHtml =
    '<div class="card opt-savings-strip">' +
      '<div class="opt-savings-main">' +
        '<span class="opt-savings-title">Live Workspace Savings</span>' +
        '<strong class="opt-savings-val">~' + esc(formatCompactTokens(savings.savedTokens || 0)) + ' tokens saved</strong>' +
        (Number(savings.savingsPct) > 0 ? '<span class="pill ok">' + esc(savings.savingsPct) + '% reduction</span>' : '<span class="muted" style="font-size:11.5px;">Run commands, reads, or fetches to accumulate live savings</span>') +
      '</div>' +
      (srcPills ? '<div class="opt-source-pills">' + srcPills + '</div>' : '') +
    '</div>';

  // Budget Mode Card
  const activeModeVal = isWsScope ? (w.budgetMode || 'inherit') : (g.budgetMode || 'balanced');
  const modeMeta = {
    economy: 'Aggressive caps (12 KB reads / 10 KB exec), compact tool schemas, grouped find_files, -U1 diffs, and session re-read dedup.',
    balanced: 'Default. Lossless CR collapse, repeat folding, passing-test compaction, HTML nav stripping, diffstat overflow, and RLE git blame.',
    full: 'Disables built-in compaction and HTML chrome stripping; returns full standard output caps (RTK stays opt-in).'
  };
  const modeButtons = (isWsScope ? [['inherit', 'Inherit (' + (g.budgetMode || 'balanced') + ')']] : [])
    .concat([['economy', 'Economy'], ['balanced', 'Balanced'], ['full', 'Full']])
    .map(([val, label]) =>
      '<button type="button" role="tab" class="tun-btn' + (activeModeVal === val ? ' active' : '') + '" aria-selected="' + (activeModeVal === val ? 'true' : 'false') + '" onclick="saveOptimizerBudgetMode(\'' + val + '\')">' + esc(label) + '</button>'
    ).join('');
  const budgetCardHtml =
    '<div class="card">' +
      '<div class="card-header">' +
        '<div class="card-title">Token Budget Mode</div>' +
        '<span class="pill info">Effective: ' + esc(eff.budgetMode || 'balanced') + '</span>' +
      '</div>' +
      '<div class="opt-budget-controls">' +
        '<div class="tun-group" role="tablist" aria-label="Token Budget Mode">' + modeButtons + '</div>' +
        '<p class="muted" style="margin:8px 0 0;font-size:12px;">' + esc(modeMeta[eff.budgetMode] || modeMeta.balanced) + '</p>' +
      '</div>' +
    '</div>';

  // Built-in Tier-0 Compactor Card
  const bGlobal = g.builtinCompactor || {};
  const bWsState = w.builtinCompactorEnabled;
  const builtinChecked = isWsScope ? (bWsState !== null ? bWsState : !!bGlobal.enabled) : !!bGlobal.enabled;
  const dedupVal = isWsScope ? w.rereadDedup : g.rereadDedup;
  const dedupChecked = eff.rereadDedup === true;
  const builtinCardHtml =
    '<div class="card">' +
      '<div class="card-header">' +
        '<div class="card-title">Built-in Compactor (Tier-0 · Zero Dependency)</div>' +
        '<span class="pill ' + (eff.builtinCompactor?.enabled ? 'ok' : 'info') + '">' + (eff.builtinCompactor?.enabled ? 'Active' : 'Off') + '</span>' +
      '</div>' +
      '<div class="toggle-item" style="padding-top:0;">' +
        '<div class="toggle-meta">' +
          '<div class="t-title">Enable Built-in Output Compaction</div>' +
          '<div class="t-desc">Applies lossless CR collapse, repeat folding, and failure-first test/build/web compaction before output slicing. Always bypassable via <code>raw_output: true</code>.</div>' +
        '</div>' +
        '<label class="switch">' +
          '<input type="checkbox" id="optBuiltinMasterCb"' + (builtinChecked ? ' checked' : '') + ' onchange="saveOptimizerBuiltinToggle(\'enabled\', this.checked)">' +
          '<span class="slider"></span>' +
        '</label>' +
      '</div>' +
      (!isWsScope
        ? '<div class="opt-compactor-checks">' +
            '<label class="opt-check"><input type="checkbox"' + (bGlobal.collapseCr !== false ? ' checked' : '') + ' onchange="saveOptimizerBuiltinToggle(\'collapseCr\', this.checked)"> Collapse <code>\\r</code> progress bars &amp; spinners</label>' +
            '<label class="opt-check"><input type="checkbox"' + (bGlobal.foldRepeats !== false ? ' checked' : '') + ' onchange="saveOptimizerBuiltinToggle(\'foldRepeats\', this.checked)"> Fold consecutive repeated lines</label>' +
            '<label class="opt-check"><input type="checkbox"' + (bGlobal.compactTests !== false ? ' checked' : '') + ' onchange="saveOptimizerBuiltinToggle(\'compactTests\', this.checked)"> Failure-first test runner compaction (node, pytest, cargo, jest/vitest, go, dotnet)</label>' +
            '<label class="opt-check"><input type="checkbox"' + (bGlobal.compactLintBuild !== false ? ' checked' : '') + ' onchange="saveOptimizerBuiltinToggle(\'compactLintBuild\', this.checked)"> Compact Cargo crate lists &amp; repeated lint/compiler diagnostics</label>' +
            '<label class="opt-check"><input type="checkbox"' + (bGlobal.stripWebChrome !== false ? ' checked' : '') + ' onchange="saveOptimizerBuiltinToggle(\'stripWebChrome\', this.checked)"> Strip <code>&lt;nav&gt;/&lt;footer&gt;/&lt;aside&gt;</code> chrome in <code>fetch_url</code></label>' +
          '</div>'
        : '<div class="muted" style="font-size:11.5px;margin-top:6px;">Granular Tier-0 rules inherit from Global Defaults. ' + (bWsState !== null ? '<button type="button" class="btn" style="padding:2px 7px;font-size:11px;margin-left:6px;" onclick="saveOptimizerBuiltinToggle(\'enabled\', null)">Reset to Inherit</button>' : '') + '</div>') +
      '<div class="toggle-item" style="border-bottom:none;padding-bottom:0;margin-top:6px;">' +
        '<div class="toggle-meta">' +
          '<div class="t-title">Session File Re-Read Deduplication</div>' +
          '<div class="t-desc">Returns a compact unchanged stub if the same file slice is re-read unchanged in the same session (auto-ON in Economy; bypass via <code>force: true</code>).' + (dedupVal !== null ? ' <button type="button" class="btn" style="padding:1px 6px;font-size:10.5px;margin-left:4px;" onclick="saveOptimizerRereadDedup(null)">Auto</button>' : '') + '</div>' +
        '</div>' +
        '<label class="switch">' +
          '<input type="checkbox" id="optRereadDedupCb"' + (dedupChecked ? ' checked' : '') + ' onchange="saveOptimizerRereadDedup(this.checked)">' +
          '<span class="slider"></span>' +
        '</label>' +
      '</div>' +
    '</div>';

  // Optional RTK Tier-1 Plugin Card
  const rtkEnabledVal = isWsScope ? (w.rtkEnabled !== null ? w.rtkEnabled : !!g.rtk?.enabled) : !!g.rtk?.enabled;
  const rtkScopeVal = isWsScope ? (w.rtkScope || 'inherit') : (g.rtk?.scope || 'shell_and_presets');
  const rtkPathVal = isWsScope ? (w.rtkCustomPath || '') : (g.rtk?.customPath || '');
  const rtkScopeButtons = (isWsScope ? [['inherit', 'Inherit']] : [])
    .concat([['shell_and_presets', 'Shell + Presets & Profiles'], ['shell_only', 'Shell Only']])
    .map(([val, label]) =>
      '<button type="button" role="tab" class="tun-btn' + (rtkScopeVal === val ? ' active' : '') + '" aria-selected="' + (rtkScopeVal === val ? 'true' : 'false') + '" onclick="saveOptimizerRtkScope(\'' + val + '\')">' + esc(label) + '</button>'
    ).join('');

  const rtkCardHtml =
    '<div class="card">' +
      '<div class="card-header">' +
        '<div class="card-title">RTK — Rust Token Killer (Optional Tier-1 Plugin)</div>' +
        formatRtkStatusBadge(probe, install) +
      '</div>' +
      '<div class="toggle-item" style="padding-top:0;">' +
        '<div class="toggle-meta">' +
          '<div class="t-title">Enable RTK Compression (Opt-In)</div>' +
          '<div class="t-desc">Routes eligible CLI commands through <code>rtk</code> for 60–90% output savings. Never wraps <code>git.js</code> before Secret Guard; silently falls back to Tier-0 if unsupported or on pipes/redirects.</div>' +
        '</div>' +
        '<label class="switch">' +
          '<input type="checkbox" id="optRtkEnabledCb"' + (rtkEnabledVal ? ' checked' : '') + ' onchange="saveOptimizerRtkToggle(this.checked)">' +
          '<span class="slider"></span>' +
        '</label>' +
      '</div>' +
      '<div class="backend-runtime-strip" style="margin:8px 0;">' +
        '<span>Binary: <code class="mono">' + esc(probe.path || '(not detected)') + '</code></span>' +
        (probe.version ? '<span class="muted">· ' + esc(probe.version) + '</span>' : '') +
        (probe.error ? '<span class="backend-install-err">· ' + esc(probe.error) + '</span>' : '') +
      '</div>' +
      (install.installing
        ? '<div class="backend-install-progress" style="margin-bottom:8px;"><span>' + esc(install.progress || 'Downloading RTK…') + '</span></div>'
        : '') +
      (install.error
        ? '<div class="backend-install-err" style="margin-bottom:8px;">Install error: ' + esc(install.error) + '</div>'
        : '') +
      '<div class="backend-card-actions" style="margin-bottom:10px;display:flex;gap:8px;flex-wrap:wrap;align-items:center;">' +
        '<button type="button" class="btn" id="optRtkProbeBtn" onclick="probeRtkBackend(this)">Test</button>' +
        '<button type="button" class="btn btn-primary" id="optRtkInstallBtn"' + (install.installing ? ' disabled' : '') + ' onclick="installRtkBackend(this)">' + (probe.source === 'managed' ? 'Re-Download Managed RTK' : 'Download RTK') + '</button>' +
        (probe.source === 'managed' ? '<button type="button" class="btn btn-danger-ghost" id="optRtkUninstallBtn" onclick="uninstallRtkBackend(this)">Remove Managed</button>' : '') +
        (isWsScope && w.rtkEnabled !== null ? '<button type="button" class="btn" onclick="saveOptimizerRtkToggle(null)">Reset Toggle to Inherit</button>' : '') +
      '</div>' +
      '<div style="margin-bottom:10px;">' +
        '<div class="profile-field-label" style="margin-bottom:4px;">Wrapping Scope</div>' +
        '<div class="tun-group" role="tablist" aria-label="RTK Wrapping Scope">' + rtkScopeButtons + '</div>' +
      '</div>' +
      '<div style="margin-bottom:8px;">' +
        '<label class="profile-field-label" for="optRtkCustomPathInput" style="margin-bottom:4px;">Custom Binary Path (optional)</label>' +
        '<div class="input-row">' +
          '<input type="text" class="input-text mono" id="optRtkCustomPathInput" value="' + esc(rtkPathVal) + '" placeholder="Auto-detect managed ~/.ricogate-mcp/bin/rtk or system PATH">' +
          '<button type="button" class="btn" onclick="browseRtkCustomPath()">Browse</button>' +
          '<button type="button" class="btn btn-primary" onclick="saveOptimizerRtkCustomPath(this)">Save</button>' +
        '</div>' +
      '</div>' +
      '<div class="backend-sec-note muted">Privacy &amp; Safety: Ricogate always spawns <code>rtk</code> with <code>RTK_TELEMETRY_DISABLED=1</code>, preserves <code>shell: false</code> on presets/profiles, and redacts secrets &amp; host paths after execution.</div>' +
    '</div>';

  body.innerHTML = topBarHtml + savingsStripHtml + budgetCardHtml + builtinCardHtml + rtkCardHtml;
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
    renderBackendOptimizerPanel(backendStatusCache);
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
    showToast('Removed managed RTK binary', 'ok');
    await refreshBackendStatus({ force: true });
  } catch (e) {
    showToast(e.message, 'err');
  } finally {
    if (btn) btn.disabled = false;
  }
}
