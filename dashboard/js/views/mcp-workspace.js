function syncCfProtoFade(){
  // CF Transport now lives in Landing Page -> MCP Link Management -> Cloudflare settings dropdown.
}

function sanitizeMountAlias(name){
  return String(name || '')
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, '-')
    .replace(/^[^a-z0-9]+|[-_]+$/g, '')
    .slice(0, 32);
}

function computeDisplayedEndpoint(d){
  const wsTunMode = (d && (d.workspaceTunnelMode || d.tunnelMode)) || 'none';
  if (wsTunMode === 'none') {
    const val = (d && (d.includeTokenInLink ? d.localMcpUrl : d.localMcpBaseUrl)) || '';
    if (val) return { value: val, copyable: true };
    return { value: '(local-only)', copyable: false };
  }
  const url = (d && (d.includeTokenInLink ? d.mcpUrl : d.mcpBaseUrl)) || '';
  if (url) return { value: url, copyable: true };
  if (d && d.tunnelErrorCode === 'TAILSCALE_NOT_INSTALLED') {
    return { value: '(Tailscale not installed — see MCP Link Management)', copyable: false };
  }
  if (d && d.tunnelErrorCode === 'PROVIDER_DISABLED') {
    const label = wsTunMode === 'funnel' ? 'Tailscale Funnel' : 'Cloudflare tunnel';
    return { value: '(' + label + ' is off — enable in MCP Link Management)', copyable: false };
  }
  if (d && d.noTunnelBoot) {
    return { value: '(tunnel disabled at startup — --no-tunnel)', copyable: false };
  }
  if (d && d.tunnelError && d.tunnelErrorSeverity !== 'warn') {
    return { value: '(tunnel unavailable — see MCP Link Management)', copyable: false };
  }
  return { value: '(tunnel starting...)', copyable: false };
}

async function setLinkMode(includeToken){
  if (isNewWorkspaceDraft) {
    draftWsIncludeToken = !!includeToken;
    renderMcpDraftState();
    return;
  }
  await saveSetting('includeTokenInLink', !!includeToken);
}

function openTailscaleMissingModal(){
  const ov = document.getElementById('tailscaleMissingOverlay');
  if (ov) ov.style.display = 'flex';
  syncBodyScrollLock();
}

function closeTailscaleMissingModal(){
  const ov = document.getElementById('tailscaleMissingOverlay');
  if (ov) ov.style.display = 'none';
  syncBodyScrollLock();
}

const CONNECTOR_HEADSUP_STORAGE_KEY = 'rgmcp-hide-connector-headsup';

function isConnectorHeadsUpSuppressed(){
  try {
    if (typeof localStorage !== 'undefined') {
      return localStorage.getItem(CONNECTOR_HEADSUP_STORAGE_KEY) === '1';
    }
  } catch {}
  return false;
}

function setConnectorHeadsUpSuppressed(suppressed){
  try {
    if (typeof localStorage !== 'undefined') {
      if (suppressed) localStorage.setItem(CONNECTOR_HEADSUP_STORAGE_KEY, '1');
      else localStorage.removeItem(CONNECTOR_HEADSUP_STORAGE_KEY);
    }
  } catch {}
}

function renderConnectorHeadsUpMarkdown(md){
  const lines = String(md || '').replace(/\r\n/g, '\n').split('\n');
  const formatInline = (text) => esc(text)
    .replace(/`([^`]+)`/g, '<code>$1</code>')
    .replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>');
  const splitCells = (row) => row.trim().replace(/^\|/, '').replace(/\|$/, '').split('|').map(c => c.trim());
  const isSepLine = (line) => /^\|?\s*:?-{3,}:?\s*(\|\s*:?-{3,}:?\s*)+\|?$/.test(line.trim());

  const out = [];
  let inList = false;
  const closeList = () => { if (inList) { out.push('</ul>'); inList = false; } };

  for (let i = 0; i < lines.length; i++) {
    const raw = lines[i];
    const trimmed = raw.trim();
    if (!trimmed) {
      closeList();
      continue;
    }
    if (trimmed.includes('|') && i + 1 < lines.length && isSepLine(lines[i + 1])) {
      closeList();
      const headers = splitCells(trimmed);
      i++; // skip separator row
      const bodyRows = [];
      while (i + 1 < lines.length && lines[i + 1].trim() && lines[i + 1].includes('|')) {
        i++;
        bodyRows.push(splitCells(lines[i]));
      }
      out.push('<div class="md-table-wrap"><table class="md-table"><thead><tr>' +
        headers.map(h => '<th>' + formatInline(h) + '</th>').join('') +
        '</tr></thead><tbody>' +
        bodyRows.map(cols => {
          const rowText = cols.join(' ');
          const isHighlight = rowText.includes('★');
          return '<tr' + (isHighlight ? ' class="is-active-client"' : '') + '>' +
            cols.map(c => '<td>' + formatInline(c.replace(/\s*★\s*/g, '')) + '</td>').join('') +
            '</tr>';
        }).join('') +
        '</tbody></table></div>');
      continue;
    }
    if (trimmed.startsWith('### ')) {
      closeList();
      out.push('<h3>' + formatInline(trimmed.slice(4)) + '</h3>');
      continue;
    }
    if (trimmed.startsWith('## ')) {
      closeList();
      out.push('<h2>' + formatInline(trimmed.slice(3)) + '</h2>');
      continue;
    }
    if (/^[-*]\s+/.test(trimmed)) {
      if (!inList) { out.push('<ul>'); inList = true; }
      out.push('<li>' + formatInline(trimmed.replace(/^[-*]\s+/, '')) + '</li>');
      continue;
    }
    closeList();
    out.push('<p>' + formatInline(trimmed) + '</p>');
  }
  closeList();
  return out.join('');
}

function getConnectorHeadsUpContent(clientId, d){
  const id = ['claude', 'chatgpt', 'gemini'].includes(clientId) ? clientId : 'claude';
  const ep = computeDisplayedEndpoint(d || {});
  const curUrl = ep.copyable ? ep.value : '';
  const wsTunMode = (d && (d.workspaceTunnelMode || d.tunnelMode)) || 'none';

  let parsedPort = '';
  let isHttps = false;
  let isLocal = wsTunMode === 'none';
  if (curUrl) {
    try {
      const u = new URL(curUrl);
      isHttps = u.protocol === 'https:';
      parsedPort = u.port || (isHttps ? '443' : '80');
      if (['127.0.0.1', 'localhost', '[::1]'].includes(u.hostname.toLowerCase())) isLocal = true;
    } catch {}
  }

  let alertHtml = '';
  let alertKind = 'warn';
  if (id === 'claude') {
    if (isLocal) {
      alertHtml = '<strong>Current endpoint is Local Only:</strong> Claude connects from Anthropic\'s cloud and cannot reach <code>127.0.0.1</code>. Switch this workspace to <strong>Cloudflare</strong> or <strong>Tailscale Funnel (port 443)</strong> first.';
    } else if (isHttps && parsedPort && parsedPort !== '443') {
      alertHtml = '<strong>Current endpoint uses port <code>:' + esc(parsedPort) + '</code>:</strong> Claude blocks non-443 ports at the URL validation layer. Switch Tailscale Funnel to <strong>port 443</strong> in <em>MCP Link Management</em> or switch this workspace to <strong>Cloudflare</strong>.';
    } else if (curUrl && isHttps && parsedPort === '443') {
      alertKind = 'ok';
      alertHtml = '<strong>Port 443 ready:</strong> Your current workspace URL answers on standard HTTPS port <code>443</code> and is compatible with Claude.';
    }
  } else if (id === 'chatgpt') {
    if (isLocal) {
      alertHtml = '<strong>Current endpoint is Local Only:</strong> ChatGPT connects from OpenAI\'s cloud and cannot reach <code>127.0.0.1</code>. Enable <strong>Cloudflare</strong> or <strong>Tailscale Funnel</strong> to expose this workspace.';
    } else if (isHttps && parsedPort && parsedPort !== '443') {
      alertHtml = '<strong>Custom HTTPS port <code>:' + esc(parsedPort) + '</code> detected:</strong> OpenAI does not document a port-443-only block, but non-443 support is not formally guaranteed. If ChatGPT rejects this URL, switch to <strong>port 443</strong> or <strong>Cloudflare</strong>.';
    }
  } else if (id === 'gemini') {
    if (isHttps && parsedPort && parsedPort !== '443') {
      alertKind = 'ok';
      alertHtml = '<strong>Works with Gemini on port <code>:' + esc(parsedPort) + '</code>:</strong> Gemini allows custom HTTPS ports. If you plan to share this same endpoint with Claude later, use <strong>port 443</strong> so both clients work with one URL.';
    }
  }

  const star = (key) => (key === id ? ' ★' : '');
  const tableMd = [
    '| Client | Execution Location | Custom Ports (`:8443`, `:10000`) | Local / Private Access |',
    '| --- | --- | --- | --- |',
    '| **Claude** (Web / Desktop)' + star('claude') + ' | Anthropic Cloud | **Blocked (443 only)** | Public HTTPS or Enterprise tunnel |',
    '| **ChatGPT** (Custom MCP)' + star('chatgpt') + ' | OpenAI Cloud | **Allowed*** (public HTTPS) | Requires Funnel / Cloudflare / Secure Tunnel |',
    '| **Gemini** (Web / AI Studio / CLI)' + star('gemini') + ' | Local or Google Cloud | **Allowed** | Direct `localhost` / tailnet (CLI & Web) |'
  ].join('\n');

  const metaByClient = {
    claude: {
      title: 'Heads-Up: Connecting to Claude',
      subtitle: 'Anthropic cloud connectors require standard HTTPS port 443',
      continueLabel: 'Continue to Claude ↗',
      notesMd: [
        '### Port & Tunnel Comparison',
        tableMd,
        '### Why Claude Locks Connectors to Port 443',
        '- **SSRF & port-scanning prevention:** Because Claude connects from Anthropic\'s cloud rather than your device, arbitrary ports (`:8443`, `:10000`, `:3000`) are blocked at URL validation.',
        '- **Strict outbound egress firewall:** Traffic leaves Anthropic\'s dedicated egress range (`160.79.104.0/21`) and drops custom ports or private/RFC 1918 IPs before packets leave Anthropic\'s network.',
        '- **Consistent TLS & OAuth discovery:** Port `443` avoids issuer/resource URL mismatches during `.well-known` OAuth discovery (use the **URL Only** link mode for OAuth).',
        '### If Port 443 Is Already Occupied',
        '- Switch this workspace to **Cloudflare** (always answers on `443`), or use Tailscale Funnel path routing (`tailscale funnel --bg --set-path=/mcp 8443`) to share `443` across services.'
      ].join('\n\n')
    },
    chatgpt: {
      title: 'Heads-Up: Connecting to ChatGPT',
      subtitle: 'OpenAI cloud connectors require a public HTTPS endpoint',
      continueLabel: 'Continue to ChatGPT ↗',
      notesMd: [
        '### Port & Tunnel Comparison',
        tableMd,
        '### ChatGPT Connector Nuances',
        '- **Cloud-to-server connection:** ChatGPT connects from OpenAI\'s cloud—`localhost`, raw IPs, and tailnet-only (`tailscale serve`) links will fail without **Cloudflare** or **Tailscale Funnel**.',
        '- **Custom HTTPS ports (`*` caveat):** OpenAI requires a valid public HTTPS endpoint with a trusted TLS cert and does not document a port-443-only restriction, though non-443 ports like `:8443` are not explicitly guaranteed—use `443` if you hit validation errors.',
        '- **Transport & auth flexibility:** Supports both Streamable HTTP (`/mcp`) and legacy SSE (`/sse`), with OAuth or static token URLs.'
      ].join('\n\n')
    },
    gemini: {
      title: 'Heads-Up: Connecting to Gemini',
      subtitle: 'Custom ports work, and port 443 keeps one URL compatible everywhere',
      continueLabel: 'Continue to Gemini ↗',
      notesMd: [
        '### Port & Tunnel Comparison',
        tableMd,
        '### Why Gemini Allows Custom Ports',
        '- **Local & flexible cloud proxy:** Gemini CLI and local/browser flows can hit `localhost` directly, and Google\'s cloud MCP proxy allows non-standard HTTPS ports like `:8443` and `:10000` (relying on private-IP SSRF filtering rather than port blocking).',
        '- **Sharing one link with Claude:** If you want the exact same Tailscale Funnel URL to work in both Gemini and Claude without maintaining two endpoints, run Tailscale Funnel on **port `443`** (or use **Cloudflare**).'
      ].join('\n\n')
    }
  };

  const chosen = metaByClient[id];
  return {
    clientId: id,
    title: chosen.title,
    subtitle: chosen.subtitle,
    continueLabel: chosen.continueLabel,
    alertHtml,
    alertKind,
    markdown: chosen.notesMd
  };
}

function openConnectorHeadsUpModal(clientId, url){
  if (typeof document === 'undefined') return;
  const ov = document.getElementById('connectorHeadsUpOverlay');
  if (!ov) {
    if (url && typeof window !== 'undefined' && typeof window.open === 'function') {
      window.open(url, '_blank', 'noopener,noreferrer');
    }
    return;
  }
  pendingConnectorHeadsUp = { clientId: clientId || 'claude', url: url || '' };
  const info = getConnectorHeadsUpContent(pendingConnectorHeadsUp.clientId, lastDashboard);
  const titleEl = document.getElementById('connectorHeadsUpTitle');
  const subEl = document.getElementById('connectorHeadsUpSubtitle');
  const alertEl = document.getElementById('connectorHeadsUpAlert');
  const bodyEl = document.getElementById('connectorHeadsUpBody');
  const cbEl = document.getElementById('connectorHeadsUpDontShow');
  const contBtn = document.getElementById('connectorHeadsUpContinueBtn');

  if (titleEl) titleEl.textContent = info.title;
  if (subEl) subEl.textContent = info.subtitle;
  if (alertEl) {
    if (info.alertHtml) {
      alertEl.innerHTML = info.alertHtml;
      alertEl.className = 'modal-warn connector-headsup-alert' + (info.alertKind === 'ok' ? ' is-ok' : ' is-warn');
      alertEl.style.display = 'block';
    } else {
      alertEl.innerHTML = '';
      alertEl.style.display = 'none';
    }
  }
  if (bodyEl) bodyEl.innerHTML = renderConnectorHeadsUpMarkdown(info.markdown);
  if (cbEl) cbEl.checked = false;
  if (contBtn) contBtn.textContent = info.continueLabel;

  ov.style.display = 'flex';
  syncBodyScrollLock();
}

function closeConnectorHeadsUpModal(){
  pendingConnectorHeadsUp = null;
  const ov = typeof document !== 'undefined' ? document.getElementById('connectorHeadsUpOverlay') : null;
  if (ov) ov.style.display = 'none';
  if (typeof syncBodyScrollLock === 'function') syncBodyScrollLock();
}

function proceedConnectorHeadsUp(){
  const pending = pendingConnectorHeadsUp;
  const cbEl = typeof document !== 'undefined' ? document.getElementById('connectorHeadsUpDontShow') : null;
  if (cbEl && cbEl.checked) {
    setConnectorHeadsUpSuppressed(true);
  }
  closeConnectorHeadsUpModal();
  if (pending && pending.url && typeof window !== 'undefined' && typeof window.open === 'function') {
    window.open(pending.url, '_blank', 'noopener,noreferrer');
  }
}

function handleConnectorCardClick(clientId, url, event){
  if (event && (event.ctrlKey || event.metaKey || event.shiftKey || event.altKey || event.button === 1)) {
    return true;
  }
  if (isConnectorHeadsUpSuppressed()) {
    return true;
  }
  if (event && typeof event.preventDefault === 'function') event.preventDefault();
  openConnectorHeadsUpModal(clientId, url);
  return false;
}

async function setTunnel(mode){
  if (isNewWorkspaceDraft) {
    if (['cloudflare', 'funnel', 'none'].includes(mode)) {
      draftWsTunnelMode = mode;
      renderMcpDraftState();
    }
    return;
  }
  const urlEl = document.getElementById('mcpUrl');
  if (urlEl) urlEl.value = mode === 'none' ? '(switching to local-only...)' : '(updating exposure...)';
  try {
    await apiFetch('/api/set-tunnel', {
      method: 'POST',
      json: { mode, workspaceId: selectedWorkspaceId }
    });
  } catch {}
  tick();
}

function restartNote(text){
  const el = document.getElementById('restartMsg');
  if (el) el.textContent = text;
}

function setServerActionButtonsDisabled(disabled){
  for (const id of ['restartQuickBtn', 'restartFullBtn', 'shutdownServerBtn']) {
    const el = document.getElementById(id);
    if (el) el.disabled = !!disabled;
  }
}

async function restartServer(mode){
  if (restartPending) return;
  restartPending = true;
  setServerActionButtonsDisabled(true);
  restartNote(mode === 'soft' ? 'Restarting all workspaces (keeping active tunnels)…' : 'Restarting server process…');
  try {
    const res = await apiFetch('/api/restart', {
      method: 'POST',
      json: mode === 'soft' ? { mode: 'soft', scope: 'all' } : { mode: 'hard' }
    });
    const d = await res.json();
    if (!d.success) throw new Error(d.error || 'Restart failed');
    if (mode === 'soft') {
      restartNote('Done — reloading…');
      setTimeout(() => location.reload(), 300);
      return;
    }
    restartNote('Waiting for the new process…');
    await waitForRestart();
  } catch (e) {
    if (mode === 'soft') {
      restartNote('Restart failed: ' + e.message);
      restartPending = false;
      setServerActionButtonsDisabled(false);
    } else {
      await waitForRestart();
    }
  }
}

async function confirmFullRestart(){
  const yes = await openConfirmModal({
    title: 'Full Server Restart?',
    body: 'Full restart reloads the Ricogate MCP server process and code from disk.',
    warning: 'Your Cloudflare tunnel URL will change, so existing AI connector links and this dashboard tab may need to be reopened.',
    confirmLabel: 'Full Restart',
    variant: 'danger'
  });
  if (!yes) return;
  restartServer('hard');
}

async function confirmShutdownServer(){
  const yes = await openConfirmModal({
    title: 'Shut Down Ricogate MCP?',
    body: 'This will stop the Ricogate MCP server process, close active tunnels, and disconnect all MCP clients.',
    warning: 'You can still restart Ricogate MCP from this tab while it stays open, or close the tab to exit completely.',
    confirmLabel: 'Shut Down',
    variant: 'danger'
  });
  if (!yes) return;
  await shutdownServer();
}

let standbySseRunning = false;
let standbyStartingServer = false;

async function keepStandbySseAlive(){
  if (standbySseRunning) return;
  standbySseRunning = true;
  await new Promise(r => setTimeout(r, 450));
  while (!standbyStartingServer) {
    try {
      const res = await apiFetch('/api/events', {
        headers: { Accept: 'text/event-stream' },
        cache: 'no-store'
      });
      if (!res.ok || !res.body) {
        await new Promise(r => setTimeout(r, 500));
        continue;
      }
      const reader = res.body.getReader();
      while (!standbyStartingServer) {
        const { done } = await reader.read();
        if (done) break;
      }
    } catch {}
    if (standbyStartingServer) break;
    await new Promise(r => setTimeout(r, 800));
  }
  standbySseRunning = false;
}

function enterStandbyMode(){
  if (typeof document === 'undefined') return;
  if (typeof showLandingView === 'function') showLandingView({ from: 'shutdown' });
  const landingView = document.getElementById('landingView');
  const wsPanel = document.getElementById('landingWorkspacesPanel');
  const standbyPanel = document.getElementById('landingStandbyPanel');
  const startBtn = document.getElementById('standbyStartServerBtn');
  const msgEl = document.getElementById('standbyStatusMsg');
  if (landingView) landingView.classList.add('is-standby');
  if (wsPanel) wsPanel.setAttribute('aria-hidden', 'true');
  if (standbyPanel) standbyPanel.setAttribute('aria-hidden', 'false');
  if (startBtn) startBtn.disabled = false;
  if (msgEl) msgEl.textContent = '';
  keepStandbySseAlive();
}

async function startServerFromStandby(btn){
  if (standbyStartingServer) return;
  standbyStartingServer = true;
  const startBtn = btn || document.getElementById('standbyStartServerBtn');
  const msgEl = document.getElementById('standbyStatusMsg');
  if (startBtn) startBtn.disabled = true;
  if (msgEl) msgEl.textContent = 'Starting Ricogate MCP server…';
  try {
    const res = await apiFetch('/api/start', { method: 'POST', json: {} });
    const d = await res.json().catch(() => ({}));
    if (!res.ok || d.success === false) {
      throw new Error(d.error || ('HTTP ' + res.status));
    }
    await new Promise(r => setTimeout(r, 800));
    const deadline = Date.now() + 20000;
    while (Date.now() < deadline) {
      try {
        const probe = await fetch('/', { cache: 'no-store' });
        if (probe.ok) {
          const html = await probe.text();
          if (!html.includes('name="ricogate-mcp-standby"')) {
            if (msgEl) msgEl.textContent = 'Ricogate MCP is back online — reloading…';
            setTimeout(() => location.reload(), 200);
            return;
          }
        }
      } catch {}
      await new Promise(r => setTimeout(r, 500));
    }
    if (msgEl) msgEl.textContent = 'Server did not respond in time. Try launching Ricogate MCP from your terminal or shortcut.';
    if (startBtn) startBtn.disabled = false;
    standbyStartingServer = false;
  } catch (e) {
    if (msgEl) msgEl.textContent = 'Could not start server: ' + (e && e.message ? e.message : 'network error');
    if (startBtn) startBtn.disabled = false;
    standbyStartingServer = false;
  }
}

async function shutdownServer(){
  if (restartPending) return;
  restartPending = true;
  setServerActionButtonsDisabled(true);
  restartNote('Shutting down Ricogate MCP server…');
  try {
    const res = await apiFetch('/api/shutdown', { method: 'POST', json: {} });
    const d = await res.json().catch(() => ({}));
    if (!res.ok || d.success === false) throw new Error(d.error || ('Shutdown failed (HTTP ' + res.status + ')'));
    if (d.standby) {
      enterStandbyMode();
    } else {
      restartNote('Server shut down cleanly. You can close this tab.');
    }
  } catch (e) {
    restartNote('Shutdown failed: ' + (e && e.message ? e.message : 'network error'));
    restartPending = false;
    setServerActionButtonsDisabled(false);
  }
}

async function waitForRestart(){
  const note = document.getElementById('restartMsg');
  // Give the old process time to release its port before probing.
  await new Promise(r => setTimeout(r, 1200));
  const started = Date.now();
  while (Date.now() - started < 20000) {
    try {
      // Do NOT use the admin secret here: a full restart rotates it, so the
      // page's cached secret would be rejected by the new process forever.
      const res = await fetch('/', { cache: 'no-store' });
      if (res.ok) {
        note.textContent = 'Back online — reloading…';
        setTimeout(() => location.reload(), 300);
        return;
      }
    } catch (e) {}
    await new Promise(r => setTimeout(r, 700));
  }
  note.textContent = 'Server restarted, but this link may be stale. If the page stops working, open the new dashboard link printed in the launcher/console.';
  restartPending = false;
  setServerActionButtonsDisabled(false);
}

async function pickFolder(btn){
  const orig = btn ? btn.innerHTML : '';
  if (btn) { btn.disabled = true; btn.innerHTML = 'Browsing...'; }
  const msgEl = document.getElementById('msg');
  if (msgEl) msgEl.textContent = '';
  const notifyOutsideMcp = (msg, kind) => {
    if (typeof showToast === 'function' && (currentWorkspaceTab !== 'mcp' || kind === 'err' || kind === 'warn')) {
      showToast(msg, kind);
    }
  };
  const hintTimer = setTimeout(() => {
    const hint = 'Dialog open — check your taskbar if you don\'t see it.';
    if (msgEl) msgEl.textContent = hint;
    if (currentWorkspaceTab !== 'mcp' && typeof showToast === 'function') showToast(hint, 'info');
  }, 5000);
  try {
    const res = await apiFetch('/api/pick-folder', {
      method: 'POST',
      json: { workspaceId: selectedWorkspaceId, mode: 'primary' }
    });
    const d = await res.json();
    if (d.success) {
      if (msgEl) msgEl.textContent = '';
      prevFoldersKey = '';
      if (currentWorkspaceTab !== 'mcp' && typeof showToast === 'function') {
        showToast('Workspace folder updated.', 'ok');
      }
    } else if (d.status === 'cancelled') {
      if (msgEl) msgEl.textContent = '';
    } else if (d.status === 'busy') {
      const m = 'Folder picker is already open — check your taskbar.';
      if (msgEl) msgEl.textContent = m;
      notifyOutsideMcp(m, 'warn');
    } else {
      const m = d.error || 'Couldn\'t open folder picker.';
      if (msgEl) msgEl.textContent = m;
      notifyOutsideMcp(m, 'err');
    }
  } catch (e) {
    const m = 'Folder picker failed: ' + (e && e.message ? e.message : 'network error');
    if (msgEl) msgEl.textContent = m;
    notifyOutsideMcp(m, 'err');
  }
  clearTimeout(hintTimer);
  if (btn) { btn.disabled = false; btn.innerHTML = orig; }
  tick();
}

function buildFoldersArray(d){
  if (Array.isArray(d && d.folders)) return d.folders;
  const out = [];
  if (d && d.project) {
    out.push({
      index: 0,
      isPrimary: true,
      name: folderNameOf(d.project),
      path: d.project,
      readOnly: !!d.primaryReadOnly,
      missing: !!d.rootMissing
    });
  }
  const extras = Array.isArray(d && d.extraRoots) ? d.extraRoots : [];
  extras.forEach((r, i) => {
    out.push({
      index: out.length,
      isPrimary: false,
      alias: r.alias || '',
      name: folderNameOf(r.path) || r.alias || ('Folder ' + (i + 1)),
      path: r.path,
      readOnly: !!r.readOnly,
      missing: !!r.missing
    });
  });
  return out;
}

function renderWorkspaceFolders(folders, opts){
  const listEl = document.getElementById('workspaceFoldersList');
  if (!listEl) return;
  const items = Array.isArray(folders) ? folders : [];
  const key = (isNewWorkspaceDraft ? 'draft' : selectedWorkspaceId) + '|' + (editingFolderAlias || '') + '|' + JSON.stringify(items.map(f => [f.path, f.name, f.alias || '', !!f.isPrimary, !!f.readOnly, !!f.missing]));
  if (!(opts && opts.force) && key === prevFoldersKey) return;
  prevFoldersKey = key;
  if (!items.length) {
    listEl.innerHTML = '<div class="ws-folders-empty muted">No folders added yet. Click <strong>+ Add Folder</strong> below.</div>';
    return;
  }
  const delSvg = '<svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><polyline points="3 6 5 6 21 6"/><path d="M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6m3 0V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2"/></svg>';
  const copySvg = '<svg viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="9" y="9" width="13" height="13" rx="2"/><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"/></svg>';
  const lockClosedSvg = '<svg viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="3" y="11" width="18" height="11" rx="2" ry="2"/><path d="M7 11V7a5 5 0 0 1 10 0v4"/></svg>';
  const lockOpenSvg = '<svg viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="3" y="11" width="18" height="11" rx="2" ry="2"/><path d="M7 11V7a5 5 0 0 1 9.9-1"/></svg>';

  listEl.innerHTML = items.map((f, idx) => {
    const displayName = f.name || folderNameOf(f.path);
    const fullTitle = f.missing ? (f.path + ' (missing on disk)') : f.path;
    const canManageExtra = !isNewWorkspaceDraft && !f.isPrimary && !!f.alias;
    const primaryBadge = (f.isPrimary || (isNewWorkspaceDraft && idx === 0))
      ? '<span class="pill muted-pill ws-folder-primary" style="flex-shrink:0;" title="Primary workspace folder (unprefixed paths)">Primary</span>'
      : '';
    let aliasBadge = '';
    if (!f.isPrimary && f.alias) {
      if (canManageExtra && editingFolderAlias === f.alias) {
        aliasBadge = '<input type="text" class="ws-folder-alias-input mono" data-folder-alias-input="' + esc(f.alias) + '" maxlength="32" value="' + esc(f.alias) + '" aria-label="Rename alias @' + esc(f.alias) + '">';
      } else if (canManageExtra) {
        aliasBadge = '<button type="button" class="pill info ws-folder-alias ws-folder-alias-btn" style="flex-shrink:0;" data-folder-rename-alias="' + esc(f.alias) + '" title="Click to rename @' + esc(f.alias) + ' alias">@' + esc(f.alias) + '</button>';
      } else {
        aliasBadge = '<span class="pill info ws-folder-alias" style="flex-shrink:0;" title="Mounted extra root alias">@' + esc(f.alias) + '</span>';
      }
    }
    const roBadge = f.readOnly
      ? '<span class="pill custom ws-folder-ro" style="flex-shrink:0;" title="Read-only folder mount">Read-Only</span>'
      : '';
    const copyBtn = f.path
      ? '<button type="button" class="ws-folder-action" data-folder-copy-path="' + esc(f.path) + '" title="Copy full path" aria-label="Copy path for ' + esc(displayName) + '">' + copySvg + '</button>'
      : '';
    const roToggleBtn = canManageExtra
      ? '<button type="button" class="ws-folder-action' + (f.readOnly ? ' is-locked' : '') + '" data-folder-toggle-ro="' + esc(f.alias) + '" data-folder-ro-next="' + (f.readOnly ? '0' : '1') + '" title="' + (f.readOnly ? 'Make folder writable' : 'Lock folder read-only') + '" aria-label="' + (f.readOnly ? 'Unlock read-only on ' : 'Lock read-only on ') + esc(displayName) + '">' + (f.readOnly ? lockClosedSvg : lockOpenSvg) + '</button>'
      : '';
    return '<div class="ws-folder-item' + (f.missing ? ' is-missing' : '') + '" role="listitem" title="' + esc(fullTitle) + '">' +
      '<span class="ws-folder-name">' + esc(displayName) + '</span>' +
      primaryBadge +
      aliasBadge +
      roBadge +
      (f.missing ? '<span class="pill err" style="flex-shrink:0;">Missing</span>' : '') +
      '<span class="ws-folder-actions">' +
        copyBtn +
        roToggleBtn +
        '<button type="button" class="ws-folder-del" data-folder-idx="' + idx + '" title="Remove ' + esc(displayName) + '" aria-label="Remove ' + esc(displayName) + '">' + delSvg + '</button>' +
      '</span>' +
      '</div>';
  }).join('');

  if (editingFolderAlias) {
    const inp = listEl.querySelector('input[data-folder-alias-input]');
    if (inp && typeof inp.focus === 'function') {
      inp.focus();
      if (typeof inp.select === 'function') inp.select();
    }
  }
}

async function copyWorkspaceFolderPath(folderPath, btn){
  const val = String(folderPath || '').trim();
  if (!val) return;
  if (typeof navigator === 'undefined' || !navigator.clipboard || typeof navigator.clipboard.writeText !== 'function') {
    showToast('Copy failed — clipboard API unavailable.', 'err');
    return;
  }
  try {
    await navigator.clipboard.writeText(val);
    if (btn) {
      const checkSvg = '<svg viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><polyline points="20 6 9 17 4 12"/></svg>';
      flashButtonLabel(btn, checkSvg, 1200, true);
    }
    showToast('Copied folder path.', 'ok', { durationMs: 2000 });
  } catch (e) {
    showToast('Copy failed — clipboard permission denied.', 'err');
  }
}

async function toggleWorkspaceFolderReadOnly(alias, nextReadOnly, btn){
  if (!alias || isNewWorkspaceDraft) return;
  if (btn) btn.disabled = true;
  try {
    const res = await apiFetch('/api/workspaces/roots/update', {
      method: 'POST',
      json: { workspaceId: selectedWorkspaceId, alias, readOnly: !!nextReadOnly }
    });
    const d = await res.json().catch(() => ({}));
    if (!res.ok || !d.success) {
      showToast(d.error || ('Failed to update folder permissions (HTTP ' + res.status + ')'), 'err');
      return;
    }
    prevFoldersKey = '';
    showToast('@' + alias + (nextReadOnly ? ' locked to Read-Only.' : ' is now writable.'), 'ok');
    tick();
  } catch (e) {
    showToast('Update failed: ' + (e && e.message ? e.message : 'network error'), 'err');
  } finally {
    if (btn) btn.disabled = false;
  }
}

function startWorkspaceFolderAliasEdit(alias){
  if (!alias || isNewWorkspaceDraft) return;
  editingFolderAlias = alias;
  prevFoldersKey = '';
  if (lastDashboard) renderWorkspaceFolders(buildFoldersArray(lastDashboard), { force: true });
}

function cancelWorkspaceFolderAliasEdit(){
  if (!editingFolderAlias) return;
  editingFolderAlias = '';
  prevFoldersKey = '';
  if (lastDashboard) renderWorkspaceFolders(buildFoldersArray(lastDashboard), { force: true });
}

async function commitWorkspaceFolderAliasEdit(origAlias, rawValue){
  if (!origAlias || editingFolderAlias !== origAlias) return;
  const cleaned = sanitizeMountAlias(rawValue);
  if (!cleaned || cleaned.toLowerCase() === String(origAlias).toLowerCase()) {
    cancelWorkspaceFolderAliasEdit();
    return;
  }
  editingFolderAlias = '';
  try {
    const res = await apiFetch('/api/workspaces/roots/update', {
      method: 'POST',
      json: { workspaceId: selectedWorkspaceId, alias: origAlias, newAlias: cleaned }
    });
    const d = await res.json().catch(() => ({}));
    if (!res.ok || !d.success) {
      showToast(d.error || ('Failed to rename alias (HTTP ' + res.status + ')'), 'err');
      prevFoldersKey = '';
      if (lastDashboard) renderWorkspaceFolders(buildFoldersArray(lastDashboard), { force: true });
      return;
    }
    prevFoldersKey = '';
    showToast('Renamed @' + origAlias + ' to @' + cleaned + '.', 'ok');
    tick();
  } catch (e) {
    showToast('Rename failed: ' + (e && e.message ? e.message : 'network error'), 'err');
    prevFoldersKey = '';
    if (lastDashboard) renderWorkspaceFolders(buildFoldersArray(lastDashboard), { force: true });
  }
}

function normalizeFolderKey(p){
  return String(p || '').trim().replace(/[\\/]+$/, '').replace(/\\/g, '/').toLowerCase();
}

async function addWorkspaceFolder(btn){
  const orig = btn ? btn.innerHTML : '';
  const msgEl = document.getElementById('msg');
  if (btn) { btn.disabled = true; btn.innerHTML = 'Browsing…'; }
  if (msgEl) msgEl.textContent = '';
  const hintTimer = setTimeout(() => {
    if (msgEl) msgEl.textContent = 'Dialog open — check your taskbar if you don\'t see it.';
  }, 5000);
  try {
    const res = await apiFetch('/api/pick-folder', {
      method: 'POST',
      json: { workspaceId: selectedWorkspaceId, mode: 'pick-only' }
    });
    const d = await res.json();
    clearTimeout(hintTimer);
    if (d && d.status === 'cancelled') {
      if (msgEl) msgEl.textContent = '';
      return;
    }
    if (d && d.status === 'busy') {
      if (msgEl) msgEl.textContent = 'Folder picker is already open — check your taskbar.';
      return;
    }
    if (!res.ok || !d.success || !d.path) {
      if (msgEl) msgEl.textContent = (d && d.error) || 'Couldn\'t open folder picker.';
      return;
    }
    const pickedPath = d.path;
    const pickedName = folderNameOf(pickedPath);
    if (isNewWorkspaceDraft) {
      const pickedKey = normalizeFolderKey(pickedPath);
      if (draftWsFolders.some(f => normalizeFolderKey(f.path) === pickedKey)) {
        if (msgEl) msgEl.textContent = 'Folder is already in this workspace.';
        return;
      }
      draftWsFolders.push({ path: pickedPath, name: pickedName, missing: false });
      prevFoldersKey = '';
      renderWorkspaceFolders(draftWsFolders, { force: true });
      return;
    }
    const addRes = await apiFetch('/api/workspaces/folders/add', {
      method: 'POST',
      json: { workspaceId: selectedWorkspaceId, path: pickedPath }
    });
    const addData = await addRes.json();
    if (!addRes.ok || !addData.success) {
      if (msgEl) msgEl.textContent = addData.error || 'Failed to add folder.';
      return;
    }
    if (msgEl) msgEl.textContent = '';
    prevFoldersKey = '';
    prevWorkspacesKey = '';
    if (Array.isArray(addData.folders)) renderWorkspaceFolders(addData.folders, { force: true });
    showToast('Added "' + pickedName + '".', 'ok');
    tick();
  } catch (e) {
    if (msgEl) msgEl.textContent = 'Folder picker failed: ' + e.message;
  } finally {
    clearTimeout(hintTimer);
    if (btn) { btn.disabled = false; btn.innerHTML = orig; }
  }
}

async function removeWorkspaceFolder(idx, btn){
  if (!Number.isInteger(idx) || idx < 0) return;
  if (isNewWorkspaceDraft) {
    if (idx < draftWsFolders.length) {
      draftWsFolders.splice(idx, 1);
      prevFoldersKey = '';
      renderWorkspaceFolders(draftWsFolders, { force: true });
    }
    return;
  }
  const msgEl = document.getElementById('msg');
  if (btn) btn.disabled = true;
  try {
    const res = await apiFetch('/api/workspaces/folders/remove', {
      method: 'POST',
      json: { workspaceId: selectedWorkspaceId, index: idx }
    });
    const d = await res.json();
    if (!res.ok || !d.success) {
      if (msgEl) msgEl.textContent = d.error || 'Failed to remove folder.';
      showToast('Remove failed: ' + (d.error || 'Unknown error'), 'err');
      return;
    }
    if (msgEl) msgEl.textContent = '';
    prevFoldersKey = '';
    prevWorkspacesKey = '';
    if (Array.isArray(d.folders)) renderWorkspaceFolders(d.folders, { force: true });
    showToast('Removed folder from workspace.', 'ok');
    tick();
  } catch (e) {
    showToast('Remove failed: ' + e.message, 'err');
  } finally {
    if (btn) btn.disabled = false;
  }
}
