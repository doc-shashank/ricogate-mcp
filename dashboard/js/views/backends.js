// Backend Tab: Configurable Backend Services (Tier-1 Binaries + Tier-2 Providers) & Optional LSP Support

let backendSection = 'services'; // 'services' | 'lsp'
let backendServicesScope = 'global'; // 'global' | 'workspace'
let backendStatusCache = null;
let backendStatusInFlight = false;
let backendAddCustomLspOpen = false;

function setBackendSection(sec){
  const next = sec === 'lsp' ? 'lsp' : 'services';
  backendSection = next;
  if (typeof document === 'undefined') return;
  const pairs = [
    ['services', 'backendRailServices', 'backendPanelServices'],
    ['lsp', 'backendRailLsp', 'backendPanelLsp']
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
    if (sv && !backendStatusCache) sv.innerHTML = '<div class="muted" style="padding:18px;">Could not load backend status: ' + esc(e.message) + '</div>';
    if (lp && !backendStatusCache) lp.innerHTML = '<div class="muted" style="padding:18px;">Could not load LSP status: ' + esc(e.message) + '</div>';
    return null;
  } finally {
    backendStatusInFlight = false;
  }
}

function renderBackendStatus(data){
  if (typeof document === 'undefined' || !data) return;
  renderBackendServicesPanel(data);
  renderBackendLspPanel(data);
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
