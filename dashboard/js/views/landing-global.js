function computeGlobalTunnelRowState(provider, d){
  const tunnels = (d && d.tunnels) || {};
  const enabledMap = (d && d.enabledTunnels) || {};
  const slot = tunnels[provider] || {};
  const isFunnel = provider === 'funnel';
  const installed = isFunnel ? (d && d.tailscaleInstalled !== false && slot.installed !== false) : true;
  const enabled = typeof slot.enabled === 'boolean' ? slot.enabled : !!enabledMap[provider];
  const active = !!slot.active;
  const url = (active && slot.url) ? String(slot.url).replace(/\/+$/, '') : '';
  const err = slot.error ? String(slot.error) : '';
  const sev = slot.severity || (err ? 'error' : '');

  if (isFunnel && !installed) {
    return {
      provider,
      installed: false,
      enabled: false,
      active: false,
      value: 'Tailscale not installed.',
      copyable: false,
      showDownload: true,
      statusText: 'CLI not found on this machine',
      statusKind: 'muted',
      error: '',
      severity: ''
    };
  }
  if (url) {
    return {
      provider,
      installed: true,
      enabled: true,
      active: true,
      value: url,
      copyable: true,
      showDownload: false,
      statusText: isFunnel ? 'Funnel active' : 'Connected',
      statusKind: 'ok',
      error: err,
      severity: sev
    };
  }
  if (err && sev !== 'warn') {
    return {
      provider,
      installed: true,
      enabled,
      active,
      value: err,
      copyable: false,
      showDownload: false,
      statusText: 'Error',
      statusKind: 'err',
      error: '',
      severity: sev
    };
  }
  if (!enabled) {
    return {
      provider,
      installed: true,
      enabled: false,
      active: false,
      value: d && d.noTunnelBoot ? '(disabled at startup — --no-tunnel)' : '(disabled — enable in settings)',
      copyable: false,
      showDownload: false,
      statusText: 'Disabled',
      statusKind: 'muted',
      error: '',
      severity: ''
    };
  }
  return {
    provider,
    installed: true,
    enabled: true,
    active,
    value: isFunnel ? '(starting Tailscale Funnel...)' : '(starting Cloudflare tunnel...)',
    copyable: false,
    showDownload: false,
    statusText: 'Starting…',
    statusKind: 'warn',
    error: err,
    severity: sev
  };
}

function setLandingGlobalTab(tab){
  const valid = new Set(['links', 'security', 'server']);
  const next = valid.has(tab) ? tab : 'links';
  currentLandingTab = next;
  closeTunnelSettingsDropdown();
  if (typeof document === 'undefined') return;
  const map = [
    ['links', 'landingRailLinks', 'landingPanelLinks'],
    ['security', 'landingRailSecurity', 'landingPanelSecurity'],
    ['server', 'landingRailServer', 'landingPanelServer']
  ];
  for (const [key, btnId, panelId] of map) {
    const isAct = key === next;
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
  if (lastDashboard) renderLandingGlobal(lastDashboard);
}

function closeTunnelSettingsDropdown(){
  openTunnelDropdown = '';
  if (typeof document === 'undefined') return;
  for (const [menuId, btnId] of [
    ['globalCfSettingsMenu', 'globalCfSettingsBtn'],
    ['globalTsSettingsMenu', 'globalTsSettingsBtn']
  ]) {
    const menu = document.getElementById(menuId);
    const btn = document.getElementById(btnId);
    if (menu) {
      menu.style.display = 'none';
      menu.setAttribute('aria-hidden', 'true');
    }
    if (btn) {
      btn.setAttribute('aria-expanded', 'false');
      btn.classList.remove('is-open');
    }
  }
}

function toggleTunnelSettingsDropdown(provider, ev){
  if (ev && typeof ev.stopPropagation === 'function') ev.stopPropagation();
  if (typeof document === 'undefined') return;
  const target = provider === 'funnel' ? 'funnel' : 'cloudflare';
  if (openTunnelDropdown === target) {
    closeTunnelSettingsDropdown();
    return;
  }
  closeTunnelSettingsDropdown();
  openTunnelDropdown = target;
  const menuId = target === 'funnel' ? 'globalTsSettingsMenu' : 'globalCfSettingsMenu';
  const btnId = target === 'funnel' ? 'globalTsSettingsBtn' : 'globalCfSettingsBtn';
  const menu = document.getElementById(menuId);
  const btn = document.getElementById(btnId);
  if (menu) {
    menu.style.display = 'flex';
    menu.setAttribute('aria-hidden', 'false');
  }
  if (btn) {
    btn.setAttribute('aria-expanded', 'true');
    btn.classList.add('is-open');
  }
  if (target === 'funnel') {
    refreshTailscaleFunnelPortsUi();
  }
}

async function refreshTailscaleFunnelPortsUi(){
  if (typeof apiFetch !== 'function') return;
  try {
    const res = await apiFetch('/api/tunnels/funnel-ports');
    const out = await res.json().catch(() => ({}));
    if (res.ok && out && out.success && lastDashboard && lastDashboard.tunnels && lastDashboard.tunnels.funnel) {
      lastDashboard.tunnels.funnel.ports = Array.isArray(out.ports) ? out.ports : [];
      if (out.activeFunnelPort !== undefined) lastDashboard.tunnels.funnel.funnelPort = out.activeFunnelPort;
      if (out.configuredFunnelPort !== undefined) lastDashboard.tunnels.funnel.configuredFunnelPort = out.configuredFunnelPort;
      if (out.snatched !== undefined) lastDashboard.tunnels.funnel.snatched = out.snatched;
      renderGlobalTunnels(lastDashboard);
      checkAndShowFunnelAlerts(lastDashboard);
    }
  } catch {}
}

function renderTailscaleFunnelPortControls(d){
  if (typeof document === 'undefined' || !d) return;
  const slot = (d.tunnels && d.tunnels.funnel) || {};
  const installed = d.tailscaleInstalled !== false && slot.installed !== false;
  const configured = (slot.configuredFunnelPort === 443 || slot.configuredFunnelPort === 8443 || slot.configuredFunnelPort === 10000)
    ? slot.configuredFunnelPort
    : 'auto';
  const activePort = slot.funnelPort ? Number(slot.funnelPort) : null;
  const ports = Array.isArray(slot.ports) ? slot.ports : [];
  const byPort = {};
  for (const p of ports) {
    if (p && p.port != null) byPort[Number(p.port)] = p;
  }

  const autoBtn = document.getElementById('tsPortAuto');
  if (autoBtn) {
    autoBtn.classList.toggle('active', configured === 'auto');
    autoBtn.disabled = !installed;
    autoBtn.title = activePort && configured === 'auto'
      ? ('Auto (currently using HTTPS :' + activePort + ')')
      : 'Automatically pick the next free Funnel port (443, 8443, 10000)';
  }
  for (const p of [443, 8443, 10000]) {
    const btn = document.getElementById('tsPort' + p);
    if (!btn) continue;
    const info = byPort[p] || null;
    const isOccupiedOther = !!(info && info.state === 'other');
    const isSelf = !!(info && info.state === 'self') || (slot.active && activePort === p);
    btn.classList.toggle('active', configured === p);
    btn.classList.toggle('is-occupied', isOccupiedOther);
    btn.classList.toggle('is-in-use-self', isSelf && configured === 'auto');
    btn.disabled = !installed;
    if (isOccupiedOther) {
      btn.title = 'Port ' + p + ' is in use' + (info.target ? ' (' + info.target + ')' : '') + ' — selecting it will interrupt that connection';
    } else if (isSelf) {
      btn.title = 'Port ' + p + ' (active for this Ricogate MCP instance)';
    } else {
      btn.title = 'Use HTTPS port ' + p + ' (available)';
    }
  }

  const hintEl = document.getElementById('tsFunnelPortHint');
  if (hintEl) {
    const occupiedOthers = ports.filter(p => p && p.state === 'other').map(p => ':' + p.port);
    if (!installed) {
      hintEl.textContent = 'Install Tailscale to manage Funnel ports.';
    } else if (slot.active && activePort) {
      hintEl.textContent = 'Active on :' + activePort + (occupiedOthers.length ? (' · In use elsewhere: ' + occupiedOthers.join(', ')) : '');
    } else if (occupiedOthers.length === 3) {
      hintEl.textContent = 'All Funnel ports (443, 8443, 10000) are occupied.';
    } else if (occupiedOthers.length) {
      hintEl.textContent = 'In use elsewhere: ' + occupiedOthers.join(', ') + ' (Auto picks next free).';
    } else {
      hintEl.textContent = configured === 'auto' ? 'Auto picks the first free port (443 → 8443 → 10000).' : ('Pinned to HTTPS :' + configured + '.');
    }
  }
}

async function ackFunnelAlert(kind, opts){
  try {
    await apiFetch('/api/tunnels/funnel-ack', {
      method: 'POST',
      json: { kind: kind || 'all', disable: !!(opts && opts.disable) }
    });
  } catch {}
}

async function promptFunnelPortConflictModal({ code, port, target, ports }){
  const list = Array.isArray(ports) ? ports : [];
  if (code === 'FUNNEL_ALL_PORTS_OCCUPIED') {
    const summary = list.length
      ? list.map(p => 'Port ' + p.port + (p.target ? ' (' + p.target + ')' : '')).join(', ')
      : '443, 8443, 10000';
    return openConfirmModal({
      title: 'All Tailscale Funnel Ports Are Occupied',
      body: 'Every Tailscale Funnel HTTPS port (' + summary + ') is already in use by another connection.',
      warning: 'Trying to use Tailscale now will interrupt one of the current connections (defaulting to port 443).',
      confirmLabel: 'Interrupt & Connect',
      cancelLabel: 'Cancel',
      variant: 'warn'
    });
  }
  const targetNote = target ? (' (' + target + ')') : '';
  return openConfirmModal({
    title: 'Interrupt Tailscale Port ' + port + '?',
    body: 'Tailscale Funnel port ' + port + ' is currently occupied by another connection' + targetNote + '.',
    warning: 'Switching Ricogate MCP to port ' + port + ' will interrupt the existing connection on that port.',
    confirmLabel: 'Interrupt & Use :' + port,
    cancelLabel: 'Cancel',
    variant: 'warn'
  });
}

function checkAndShowFunnelAlerts(d){
  if (typeof document === 'undefined' || !d || !d.tunnels || !d.tunnels.funnel) return;
  if (funnelAlertModalActive || typeof openConfirmModal !== 'function') return;
  const slot = d.tunnels.funnel;

  if (slot.snatched && slot.snatched.id && slot.snatched.id !== lastShownFunnelSnatchedId) {
    const alert = slot.snatched;
    lastShownFunnelSnatchedId = alert.id;
    funnelAlertModalActive = true;
    const freePorts = Array.isArray(alert.freePorts) ? alert.freePorts : [];
    const isManualPinned = alert.configuredPort && alert.configuredPort !== 'auto';
    const targetNote = alert.replacedBy ? (' by ' + alert.replacedBy) : '';
    const portDesc = isManualPinned ? ('your pinned Tailscale Funnel port ' + alert.port) : ('Tailscale Funnel on port ' + alert.port);
    const bodyText = alert.reason === 'replaced'
      ? ('Another service took over ' + portDesc + targetNote + ', so Ricogate MCP\'s Tailscale connection was disconnected.')
      : ('Tailscale Funnel on port ' + alert.port + ' was disconnected externally.');
    const warnText = freePorts.length
      ? (isManualPinned
        ? ('Click "Switch to :' + freePorts[0] + '" to move Ricogate MCP to the next free Funnel port without interrupting other connections, or Dismiss to keep Tailscale off.')
        : ('Click "Reconnect" to claim the next free Funnel port (:' + freePorts[0] + ') without interrupting other connections.'))
      : 'All Tailscale Funnel ports (443, 8443, 10000) are currently occupied. Reconnecting will interrupt an existing connection.';
    const confirmLbl = freePorts.length
      ? (isManualPinned ? ('Switch to :' + freePorts[0]) : ('Reconnect on :' + freePorts[0]))
      : (isManualPinned ? ('Reclaim :' + alert.port + ' (Interrupt)') : 'Reconnect (Interrupt)');
    openConfirmModal({
      title: 'Tailscale Connection Interrupted',
      body: bodyText,
      warning: warnText,
      confirmLabel: confirmLbl,
      cancelLabel: 'Dismiss',
      variant: 'warn'
    }).then(async (yes) => {
      if (!yes) {
        await ackFunnelAlert('snatched', { disable: true });
        await tick();
        return;
      }
      await ackFunnelAlert('snatched');
      let res;
      if (isManualPinned && freePorts.length) {
        res = await apiFetch('/api/tunnels/settings', {
          method: 'POST',
          json: {
            provider: 'funnel',
            tailscaleFunnelPort: freePorts[0],
            activateIfNeeded: true,
            allowInterrupt: false
          }
        });
      } else {
        res = await apiFetch('/api/tunnels/set', {
          method: 'POST',
          json: {
            provider: 'funnel',
            enabled: true,
            forcePort: freePorts.length ? freePorts[0] : (alert.port || 443),
            allowInterrupt: freePorts.length === 0
          }
        });
      }
      const out = await res.json().catch(() => ({}));
      if (res.ok && out && out.success) {
        showToast('Tailscale Funnel reconnected.', 'ok');
      } else if (out && out.error) {
        showToast(out.error, 'err');
      }
      await tick();
    }).catch(() => {}).finally(() => {
      funnelAlertModalActive = false;
    });
    return;
  }

  if (slot.portConflict && slot.portConflict.id && slot.portConflict.id !== lastShownFunnelPortConflictId) {
    const alert = slot.portConflict;
    lastShownFunnelPortConflictId = alert.id;
    funnelAlertModalActive = true;
    promptFunnelPortConflictModal({ code: 'FUNNEL_PORT_OCCUPIED', port: alert.port, target: alert.target, ports: alert.ports }).then(async (yes) => {
      await ackFunnelAlert('portConflict');
      if (yes) {
        const res = await apiFetch('/api/tunnels/set', {
          method: 'POST',
          json: { provider: 'funnel', enabled: true, forcePort: alert.port, allowInterrupt: true }
        });
        const out = await res.json().catch(() => ({}));
        if (res.ok && out && out.success) {
          showToast('Tailscale Funnel connected on :' + alert.port + '.', 'ok');
        } else if (out && out.error) {
          showToast(out.error, 'err');
        }
        await tick();
      }
    }).catch(() => {}).finally(() => {
      funnelAlertModalActive = false;
    });
    return;
  }

  if (slot.allOccupied && slot.allOccupied.id && slot.allOccupied.id !== lastShownFunnelAllOccupiedId) {
    const alert = slot.allOccupied;
    lastShownFunnelAllOccupiedId = alert.id;
    funnelAlertModalActive = true;
    promptFunnelPortConflictModal({ code: 'FUNNEL_ALL_PORTS_OCCUPIED', ports: alert.ports }).then(async (yes) => {
      await ackFunnelAlert('allOccupied');
      if (yes) {
        const res = await apiFetch('/api/tunnels/set', {
          method: 'POST',
          json: { provider: 'funnel', enabled: true, allowInterrupt: true }
        });
        const out = await res.json().catch(() => ({}));
        if (res.ok && out && out.success) {
          showToast('Tailscale Funnel connected.', 'ok');
        } else if (out && out.error) {
          showToast(out.error, 'err');
        }
        await tick();
      }
    }).catch(() => {}).finally(() => {
      funnelAlertModalActive = false;
    });
  }
}

function renderGlobalTunnels(d){
  if (typeof document === 'undefined' || !d) return;
  const cf = computeGlobalTunnelRowState('cloudflare', d);
  const ts = computeGlobalTunnelRowState('funnel', d);

  const cfInput = document.getElementById('globalCfUrl');
  if (cfInput) {
    if (cfInput.value !== cf.value) cfInput.value = cf.value;
    cfInput.title = cf.value || '';
    cfInput.classList.toggle('is-error', cf.statusKind === 'err');
  }
  const cfCopyBtn = document.getElementById('globalCfCopyBtn');
  if (cfCopyBtn) cfCopyBtn.disabled = !cf.copyable;
  const cfErr = document.getElementById('globalCfErr');
  if (cfErr) {
    cfErr.textContent = cf.error || '';
    cfErr.style.display = cf.error ? 'block' : 'none';
    cfErr.style.color = cf.severity === 'warn' ? 'var(--gold)' : 'var(--err-text)';
  }
  const cfEnableTog = document.getElementById('globalCfEnableTog');
  if (cfEnableTog) cfEnableTog.checked = cf.enabled;
  const cfAuto = document.getElementById('cfProtoAuto');
  const cfHttp2 = document.getElementById('cfProtoHttp2');
  if (cfAuto && cfHttp2) {
    const proto = d.cloudflareProtocol === 'http2' ? 'http2' : 'auto';
    cfAuto.classList.toggle('active', proto === 'auto');
    cfHttp2.classList.toggle('active', proto === 'http2');
  }

  const tsInput = document.getElementById('globalTsUrl');
  if (tsInput) {
    if (tsInput.value !== ts.value) tsInput.value = ts.value;
    tsInput.title = ts.value || '';
    tsInput.classList.toggle('is-error', ts.statusKind === 'err');
  }
  const tsCopyBtn = document.getElementById('globalTsCopyBtn');
  const tsDownloadBtn = document.getElementById('globalTsDownloadBtn');
  if (tsCopyBtn) {
    tsCopyBtn.style.display = ts.showDownload ? 'none' : 'inline-flex';
    tsCopyBtn.disabled = !ts.copyable;
  }
  if (tsDownloadBtn) {
    tsDownloadBtn.style.display = ts.showDownload ? 'inline-flex' : 'none';
  }
  const tsRetryBtn = document.getElementById('globalTsRetryBtn');
  if (tsRetryBtn) {
    tsRetryBtn.title = ts.installed
      ? 'Refresh Tailscale Funnel link'
      : 'Check if Tailscale is installed';
  }
  const tsErr = document.getElementById('globalTsErr');
  if (tsErr) {
    tsErr.textContent = ts.error || '';
    tsErr.style.display = ts.error ? 'block' : 'none';
    tsErr.style.color = ts.severity === 'warn' ? 'var(--gold)' : 'var(--err-text)';
  }
  const tsEnableTog = document.getElementById('globalTsEnableTog');
  if (tsEnableTog) {
    tsEnableTog.checked = ts.enabled;
    tsEnableTog.disabled = !ts.installed;
  }
  const tsStatusEl = document.getElementById('globalTsSettingsStatus');
  if (tsStatusEl) {
    const tsSlot = (d.tunnels && d.tunnels.funnel) || {};
    const portTag = tsSlot.funnelPort ? (' · :' + tsSlot.funnelPort) : '';
    if (!ts.installed) {
      tsStatusEl.innerHTML = '<span class="pill err">Not Installed</span> <a class="landing-meta-link" href="https://tailscale.com/download" target="_blank" rel="noopener noreferrer">Download ↗</a>';
    } else if (ts.active && ts.copyable) {
      tsStatusEl.innerHTML = '<span class="pill ok">Funnel Active' + esc(portTag) + '</span>';
    } else if (ts.enabled) {
      tsStatusEl.innerHTML = '<span class="pill warn">' + esc(ts.error ? 'Attention Needed' : 'Connecting…') + '</span>';
    } else {
      tsStatusEl.innerHTML = '<span class="pill muted-pill">Installed · Off</span>';
    }
  }
  renderTailscaleFunnelPortControls(d);
}

async function copyGlobalTunnelUrl(provider, btn){
  const inputId = provider === 'funnel' ? 'globalTsUrl' : 'globalCfUrl';
  const el = document.getElementById(inputId);
  if (!el || !el.value || !/^https?:\/\//i.test(el.value)) return;
  if (!navigator.clipboard || typeof navigator.clipboard.writeText !== 'function') {
    showToast('Copy failed — clipboard API unavailable.', 'err');
    return;
  }
  try {
    await navigator.clipboard.writeText(el.value);
    if (btn) {
      btn.classList.add('is-copied');
      setTimeout(() => btn.classList.remove('is-copied'), 1200);
    }
    showToast((provider === 'funnel' ? 'Tailscale' : 'Cloudflare') + ' link copied.', 'ok');
  } catch {
    showToast('Copy failed — clipboard permission denied.', 'err');
  }
}

async function retryGlobalTunnel(provider, btn){
  const isFunnel = provider === 'funnel';
  const tsState = isFunnel ? computeGlobalTunnelRowState('funnel', lastDashboard) : null;

  // Tailscale not installed: silently re-check installation without warning modal
  if (isFunnel && tsState && !tsState.installed) {
    if (btn) { btn.disabled = true; btn.classList.add('is-spinning'); }
    try {
      const res = await apiFetch('/api/tunnels/refresh', {
        method: 'POST',
        json: { provider: 'funnel', probeOnly: true }
      });
      const out = await res.json().catch(() => ({}));
      if (out && out.tailscaleInstalled) {
        showToast('Tailscale detected — refreshing Funnel link…', 'ok');
      }
      await tick();
    } catch {} finally {
      if (btn) { btn.disabled = false; btn.classList.remove('is-spinning'); }
    }
    return;
  }

  const yes = await openConfirmModal({
    title: isFunnel ? 'Refresh Tailscale Funnel Link?' : 'Refresh Cloudflare Tunnel Link?',
    body: isFunnel
      ? 'Refreshing restarts the Tailscale Funnel route for this Ricogate MCP server.'
      : 'Refreshing reconnects Cloudflare Quick Tunnel and generates a brand-new public hostname.',
    warning: isFunnel
      ? 'Active AI sessions using Tailscale Funnel may briefly disconnect while Funnel re-registers.'
      : 'All existing AI connectors using Cloudflare links across every workspace will stop working until updated with the new URL.',
    confirmLabel: isFunnel ? 'Refresh Tailscale' : 'Refresh Cloudflare',
    variant: 'warn'
  });
  if (!yes) return;

  if (btn) { btn.disabled = true; btn.classList.add('is-spinning'); }
  try {
    const res = await apiFetch('/api/tunnels/refresh', {
      method: 'POST',
      json: { provider }
    });
    const out = await res.json().catch(() => ({}));
    if (isFunnel && out && (out.code === 'FUNNEL_ALL_PORTS_OCCUPIED' || out.code === 'FUNNEL_PORT_OCCUPIED')) {
      if (out.state && out.state.allOccupied && out.state.allOccupied.id) {
        lastShownFunnelAllOccupiedId = out.state.allOccupied.id;
      }
      if (out.state && out.state.portConflict && out.state.portConflict.id) {
        lastShownFunnelPortConflictId = out.state.portConflict.id;
      }
      const proceed = await promptFunnelPortConflictModal(out);
      await ackFunnelAlert(out.code === 'FUNNEL_PORT_OCCUPIED' ? 'portConflict' : 'allOccupied');
      if (proceed) {
        const res2 = await apiFetch('/api/tunnels/refresh', {
          method: 'POST',
          json: { provider: 'funnel', allowInterrupt: true, forcePort: out.port || null }
        });
        const out2 = await res2.json().catch(() => ({}));
        if (!res2.ok || (out2 && out2.success === false)) {
          showToast((out2 && out2.error) || 'Failed to refresh Tailscale Funnel.', 'err');
        } else {
          showToast('Tailscale Funnel refreshed.', 'ok');
        }
      }
    } else if (!res.ok || (out && out.success === false && out.code !== 'TAILSCALE_NOT_INSTALLED')) {
      showToast((out && out.error) || 'Failed to refresh tunnel link.', 'err');
    } else if (out && out.code !== 'TAILSCALE_NOT_INSTALLED') {
      showToast((isFunnel ? 'Tailscale Funnel' : 'Cloudflare tunnel') + ' refreshed.', 'ok');
    }
    await tick();
  } catch (e) {
    showToast('Refresh failed: ' + (e && e.message ? e.message : 'network error'), 'err');
  } finally {
    if (btn) { btn.disabled = false; btn.classList.remove('is-spinning'); }
  }
}

async function toggleGlobalTunnel(provider, enabled){
  const isFunnel = provider === 'funnel';
  const tog = document.getElementById(isFunnel ? 'globalTsEnableTog' : 'globalCfEnableTog');
  if (tog) tog.disabled = true;
  try {
    const res = await apiFetch('/api/tunnels/set', {
      method: 'POST',
      json: { provider, enabled: !!enabled }
    });
    const out = await res.json().catch(() => ({}));
    if (out && out.code === 'TAILSCALE_NOT_INSTALLED') {
      showToast('Tailscale is not installed on this machine.', 'warn');
    } else if (isFunnel && enabled && out && (out.code === 'FUNNEL_ALL_PORTS_OCCUPIED' || out.code === 'FUNNEL_PORT_OCCUPIED')) {
      if (out.state && out.state.allOccupied && out.state.allOccupied.id) {
        lastShownFunnelAllOccupiedId = out.state.allOccupied.id;
      }
      if (out.state && out.state.portConflict && out.state.portConflict.id) {
        lastShownFunnelPortConflictId = out.state.portConflict.id;
      }
      const proceed = await promptFunnelPortConflictModal(out);
      await ackFunnelAlert(out.code === 'FUNNEL_PORT_OCCUPIED' ? 'portConflict' : 'allOccupied');
      if (proceed) {
        const res2 = await apiFetch('/api/tunnels/set', {
          method: 'POST',
          json: { provider: 'funnel', enabled: true, allowInterrupt: true, forcePort: out.port || null }
        });
        const out2 = await res2.json().catch(() => ({}));
        if (!res2.ok || (out2 && out2.success === false)) {
          showToast((out2 && out2.error) || 'Failed to enable Tailscale Funnel.', 'err');
        } else {
          showToast('Tailscale Funnel enabled.', 'ok');
        }
      }
    } else if (!res.ok || (out && out.success === false)) {
      showToast((out && out.error) || 'Failed to update tunnel state.', 'err');
    } else {
      showToast((isFunnel ? 'Tailscale Funnel' : 'Cloudflare tunnel') + (enabled ? ' enabled.' : ' disabled.'), 'ok');
    }
    await tick();
  } catch (e) {
    showToast('Tunnel update failed: ' + (e && e.message ? e.message : 'network error'), 'err');
    await tick();
  } finally {
    if (tog) {
      const tsInstalled = !isFunnel || !(lastDashboard && lastDashboard.tailscaleInstalled === false);
      tog.disabled = !tsInstalled;
    }
  }
}

async function setCloudflareProtocolGlobal(proto){
  const clean = proto === 'http2' ? 'http2' : 'auto';
  const cur = (lastDashboard && lastDashboard.cloudflareProtocol === 'http2') ? 'http2' : 'auto';
  if (clean === cur) return;
  const cfActive = !!(lastDashboard && lastDashboard.tunnels && lastDashboard.tunnels.cloudflare && lastDashboard.tunnels.cloudflare.active);
  if (cfActive) {
    const yes = await openConfirmModal({
      title: 'Change Cloudflare Transport?',
      body: 'Switching Cloudflare transport to ' + (clean === 'http2' ? 'HTTP/2 (TCP)' : 'Auto (QUIC)') + ' reconnects the active Cloudflare tunnel.',
      warning: 'Your Cloudflare Quick Tunnel URL will change, so connected AI clients using Cloudflare links will need the updated URL.',
      confirmLabel: 'Switch & Reconnect',
      variant: 'warn'
    });
    if (!yes) return;
  }
  try {
    const res = await apiFetch('/api/tunnels/settings', {
      method: 'POST',
      json: { provider: 'cloudflare', cloudflareProtocol: clean }
    });
    const out = await res.json().catch(() => ({}));
    if (!res.ok || !out.success) {
      showToast((out && out.error) || 'Failed to update Cloudflare transport.', 'err');
    } else {
      showToast('Cloudflare transport set to ' + (clean === 'http2' ? 'HTTP/2 (TCP)' : 'Auto (QUIC)') + (cfActive ? ' — reconnecting…' : '.'), 'ok');
    }
    await tick();
  } catch (e) {
    showToast('Failed to update Cloudflare transport: ' + (e && e.message ? e.message : 'network error'), 'err');
  }
}

async function setTailscaleFunnelPortGlobal(portPref){
  const isAuto = portPref === 'auto' || portPref === '' || portPref == null;
  const clean = isAuto ? 'auto' : Number(portPref);
  if (!isAuto && ![443, 8443, 10000].includes(clean)) return;

  const slot = (lastDashboard && lastDashboard.tunnels && lastDashboard.tunnels.funnel) || {};
  const curPref = (slot.configuredFunnelPort === 443 || slot.configuredFunnelPort === 8443 || slot.configuredFunnelPort === 10000)
    ? slot.configuredFunnelPort
    : 'auto';
  if (clean === curPref) return;

  let allowInterrupt = false;
  if (!isAuto) {
    const ports = Array.isArray(slot.ports) ? slot.ports : [];
    const entry = ports.find(p => p && Number(p.port) === clean);
    if (entry && entry.state === 'other') {
      const yes = await promptFunnelPortConflictModal({
        code: 'FUNNEL_PORT_OCCUPIED',
        port: clean,
        target: entry.target || '',
        ports
      });
      if (!yes) return;
      allowInterrupt = true;
    }
  }

  const activateIfNeeded = slot.errorCode === 'FUNNEL_SNATCHED';
  try {
    const res = await apiFetch('/api/tunnels/settings', {
      method: 'POST',
      json: { provider: 'funnel', tailscaleFunnelPort: clean, allowInterrupt, activateIfNeeded }
    });
    const out = await res.json().catch(() => ({}));
    if (out && (out.code === 'FUNNEL_PORT_OCCUPIED' || out.code === 'FUNNEL_ALL_PORTS_OCCUPIED')) {
      if (out.state && out.state.allOccupied && out.state.allOccupied.id) {
        lastShownFunnelAllOccupiedId = out.state.allOccupied.id;
      }
      if (out.state && out.state.portConflict && out.state.portConflict.id) {
        lastShownFunnelPortConflictId = out.state.portConflict.id;
      }
      const yes = await promptFunnelPortConflictModal(out);
      if (out.code === 'FUNNEL_ALL_PORTS_OCCUPIED') await ackFunnelAlert('allOccupied');
      if (out.code === 'FUNNEL_PORT_OCCUPIED') await ackFunnelAlert('portConflict');
      if (!yes) {
        await tick();
        return;
      }
      const res2 = await apiFetch('/api/tunnels/settings', {
        method: 'POST',
        json: { provider: 'funnel', tailscaleFunnelPort: clean, allowInterrupt: true, activateIfNeeded }
      });
      const out2 = await res2.json().catch(() => ({}));
      if (!res2.ok || !out2.success) {
        showToast((out2 && out2.error) || 'Failed to switch Tailscale Funnel port.', 'err');
      } else {
        showToast('Tailscale Funnel port set to ' + (isAuto ? 'Auto' : (':' + clean)) + '.', 'ok');
      }
    } else if (!res.ok || !out.success) {
      showToast((out && out.error) || 'Failed to update Tailscale Funnel port.', 'err');
    } else {
      showToast('Tailscale Funnel port set to ' + (isAuto ? 'Auto' : (':' + clean)) + '.', 'ok');
    }
    await tick();
  } catch (e) {
    showToast('Failed to update Tailscale Funnel port: ' + (e && e.message ? e.message : 'network error'), 'err');
  }
}

function syncGlobalMasterTokenDisplay(btn){
  const inp = document.getElementById('globalMasterToken');
  const toggleBtn = btn || document.getElementById('globalMasterTokenToggleBtn');
  if (inp) {
    if (!currentGlobalMasterToken) {
      inp.value = '';
    } else {
      inp.value = isGlobalMasterTokenRevealed ? currentGlobalMasterToken : maskTokenDisplay(currentGlobalMasterToken);
    }
    inp.classList.toggle('is-masked', !isGlobalMasterTokenRevealed);
  }
  if (toggleBtn) {
    toggleBtn.innerHTML = isGlobalMasterTokenRevealed ? TOKEN_EYE_OPEN_SVG : TOKEN_EYE_OFF_SVG;
    const lbl = isGlobalMasterTokenRevealed ? 'Hide master token' : 'Show master token';
    toggleBtn.setAttribute('aria-label', lbl);
    toggleBtn.setAttribute('aria-pressed', isGlobalMasterTokenRevealed ? 'true' : 'false');
    toggleBtn.title = lbl;
  }
}

function toggleMaskGlobalMasterToken(btn){
  isGlobalMasterTokenRevealed = !isGlobalMasterTokenRevealed;
  syncGlobalMasterTokenDisplay(btn);
}

async function copyGlobalMasterToken(btn){
  await copyMasterToken(btn, true);
}

function renderGlobalSecurity(d){
  if (typeof document === 'undefined' || !d) return;
  currentGlobalMasterToken = d.masterToken || '';
  syncGlobalMasterTokenDisplay();

  const srcEl = document.getElementById('globalTokenSource');
  if (srcEl) {
    if (d.tokenSource === 'cli') {
      srcEl.innerHTML = '<span class="pill info">CLI --token override</span>';
      srcEl.style.display = '';
    } else {
      srcEl.innerHTML = '';
      srcEl.style.display = 'none';
    }
  }

  const g = d.globalOAuth || {
    approvedClients: d.oauthApprovedClients || 0,
    clients: d.oauthClients || [],
    activeAccessTokens: d.oauthActiveAccessTokens || 0,
    activeRefreshTokens: d.oauthActiveRefreshTokens || 0
  };
  const sumEl = document.getElementById('globalOAuthSummary');
  if (sumEl) {
    const oc = Number(g.approvedClients) || 0;
    const at = Number(g.activeAccessTokens) || 0;
    const rt = Number(g.activeRefreshTokens) || 0;
    sumEl.innerHTML = '<span>' + oc + ' approved client' + (oc === 1 ? '' : 's') + ' across all workspaces</span> · <span>' + at + ' access · ' + rt + ' refresh</span>';
  }
  const gClients = Array.isArray(g.clients) ? g.clients : [];
  const gKey = JSON.stringify([g.approvedClients || 0, g.activeAccessTokens || 0, g.activeRefreshTokens || 0, gClients]);
  if (gKey !== prevGlobalOAuthKey) {
    prevGlobalOAuthKey = gKey;
    const oauthDrawerEl = document.getElementById('oauthDrawer');
    if (oauthDrawerEl && oauthDrawerEl.classList.contains('open') && oauthDrawerScope === 'global') {
      renderOAuthDrawer(d);
    }
  }
}

async function revokeAllGlobalOAuth(btn){
  const yes = await openConfirmModal({
    title: 'Revoke All OAuth Access?',
    body: 'Revoke every approved OAuth client and all access/refresh tokens across ALL workspaces?',
    warning: 'Every OAuth-connected AI agent across all workspaces will be immediately disconnected and must re-authorize.',
    confirmLabel: 'Revoke All Access',
    variant: 'danger'
  });
  if (!yes) return;
  if (btn) btn.disabled = true;
  try {
    const res = await apiFetch('/api/revoke-oauth', {
      method: 'POST',
      json: { allWorkspaces: true }
    });
    const out = await res.json().catch(() => ({}));
    if (!res.ok) {
      showToast(out.error || ('Failed to revoke all OAuth access (HTTP ' + res.status + ')'), 'err');
    } else {
      showToast('Revoked OAuth access across all workspaces.', 'ok');
    }
    tick();
  } catch (e) {
    showToast('Failed to revoke all OAuth access: ' + (e && e.message ? e.message : 'network error'), 'err');
  } finally {
    if (btn) btn.disabled = false;
  }
}

function renderGlobalServer(d){
  if (typeof document === 'undefined' || !d) return;
  const addrEl = document.getElementById('globalServerAddr');
  if (addrEl && d.localPort) addrEl.textContent = '127.0.0.1:' + d.localPort;
  const modeEl = document.getElementById('globalServerMode');
  if (modeEl) modeEl.style.display = d.headless ? 'inline-flex' : 'none';
}

function renderLandingGlobal(d){
  if (typeof document === 'undefined' || !d) return;
  renderGlobalTunnels(d);
  renderGlobalSecurity(d);
  renderGlobalServer(d);
  checkAndShowFunnelAlerts(d);
}

function navigateToGlobalTunnelManagement(){
  showLandingView({ from: 'workspace' });
  setLandingGlobalTab('links');
}

function normalizeThemeId(id){
  const norm = String(id || '').trim().toLowerCase();
  return DASHBOARD_THEMES.some(t => t.id === norm) ? norm : 'original';
}

function getThemeMeta(id){
  const norm = normalizeThemeId(id);
  return DASHBOARD_THEMES.find(t => t.id === norm) || DASHBOARD_THEMES[0];
}

function getNextThemeId(id){
  const norm = normalizeThemeId(id);
  const idx = DASHBOARD_THEMES.findIndex(t => t.id === norm);
  return DASHBOARD_THEMES[(idx + 1) % DASHBOARD_THEMES.length].id;
}

function buildFaviconDataUrl(accentHex){
  const safeHex = /^#[0-9a-f]{6}$/i.test(String(accentHex || '')) ? String(accentHex) : '#f59e0b';
  const enc = encodeURIComponent(safeHex);
  return "data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 64 64' width='64' height='64'%3E%3Crect width='64' height='64' rx='15' fill='%230c0c0f'/%3E%3Crect x='2.5' y='2.5' width='59' height='59' rx='12.5' fill='none' stroke='" + enc + "' stroke-opacity='0.32' stroke-width='2'/%3E%3Cpath d='M13 51V31a19 19 0 0 1 38 0v20' fill='none' stroke='" + enc + "' stroke-opacity='0.48' stroke-width='3.6' stroke-linecap='round'/%3E%3Ccircle cx='32' cy='12' r='3.4' fill='" + enc + "'/%3E%3Cpath d='M23 23h11.2c5.4 0 8.8 3 8.8 7.6 0 3.3-1.9 5.8-5.1 6.8L43.5 47h-6.1l-4.9-8.3H28.4V47H23V23zm5.4 4.6v6.5h5.3c2.5 0 4-1.2 4-3.25s-1.5-3.25-4-3.25h-5.3z' fill='" + enc + "'/%3E%3C/svg%3E";
}

function syncThemeToServer(themeId){
  if (typeof apiFetch !== 'function' || typeof ADMIN === 'undefined' || !ADMIN) return;
  themeSyncInFlight = true;
  Promise.resolve()
    .then(() => apiFetch('/api/theme', { method: 'POST', json: { theme: themeId } }))
    .catch(() => {})
    .finally(() => { themeSyncInFlight = false; });
}

function syncThemeFromDashboard(d){
  if (!d || typeof d !== 'object') return;
  const serverSaved = !!d.dashboardThemeSaved;
  const serverTheme = normalizeThemeId(d.dashboardTheme);
  if (serverSaved) {
    if (!themeSyncInFlight && serverTheme !== currentTheme) {
      applyTheme(serverTheme, { persist: true, syncServer: false });
    }
    return;
  }
  if (!themeBootMigrated && currentTheme !== 'original') {
    themeBootMigrated = true;
    syncThemeToServer(currentTheme);
  }
}

function applyTheme(themeId, opts = {}){
  const meta = getThemeMeta(themeId);
  currentTheme = meta.id;
  if (opts.persist !== false) {
    try {
      if (typeof localStorage !== 'undefined') localStorage.setItem('rgmcp-theme', meta.id);
    } catch (e) {}
    if (opts.syncServer === true) {
      syncThemeToServer(meta.id);
    }
  }
  if (typeof document !== 'undefined') {
    if (document.documentElement && typeof document.documentElement.setAttribute === 'function') {
      document.documentElement.setAttribute('data-theme', meta.id);
    }
    const fav = document.getElementById('appFavicon');
    if (fav && typeof fav.setAttribute === 'function') {
      fav.setAttribute('href', buildFaviconDataUrl(meta.swatch));
    }
    const btn = document.getElementById('landingRailTheme');
    const lbl = document.getElementById('landingThemeLabel');
    const dot = document.getElementById('landingThemeSwatch');
    const nextMeta = getThemeMeta(getNextThemeId(meta.id));
    if (lbl) lbl.textContent = 'Theme · ' + meta.name;
    if (dot && dot.style) dot.style.background = meta.swatch;
    if (btn) {
      const tip = 'Theme: ' + meta.name + ' (click for ' + nextMeta.name + ')';
      btn.setAttribute('aria-label', tip);
      btn.title = tip;
      if (btn.dataset) btn.dataset.theme = meta.id;
    }
  }
  return meta;
}

function rotateTheme(){
  const nextId = getNextThemeId(currentTheme);
  const meta = applyTheme(nextId, { persist: true, syncServer: true });
  if (typeof document !== 'undefined') {
    const btn = document.getElementById('landingRailTheme');
    if (btn && btn.classList) {
      btn.classList.remove('is-rotating');
      if (typeof btn.offsetWidth === 'number') void btn.offsetWidth;
      btn.classList.add('is-rotating');
      setTimeout(() => { btn.classList.remove('is-rotating'); }, 320);
    }
  }
  return meta;
}

function initTheme(){
  let saved = 'original';
  try {
    if (typeof localStorage !== 'undefined') {
      const stored = localStorage.getItem('rgmcp-theme');
      if (stored) saved = stored;
    }
  } catch (e) {}
  return applyTheme(saved, { persist: false });
}
