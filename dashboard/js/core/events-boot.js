function fmtUptime(s){
  if (s < 60) return s + 's';
  if (s < 3600) return Math.floor(s/60) + 'm ' + (s%60) + 's';
  return Math.floor(s/3600) + 'h ' + Math.floor((s%3600)/60) + 'm';
}

function formatLiveElapsed(ms){
  const clamped = Math.max(0, Math.round(Number(ms) || 0));
  if (clamped < 1000) return clamped + ' ms…';
  return fmtUptime(Math.floor(clamped / 1000)) + '…';
}

function tickUptime(){
  const rawStarted = (lastDashboard && lastDashboard.serverStartedAt) || serverStartedAt;
  if (!rawStarted) return;
  const started = new Date(rawStarted).getTime();
  if (!isFinite(started)) return;
  const secs = Math.max(0, Math.floor((Date.now() - started) / 1000));
  const el = document.getElementById('stUptime');
  if (el) el.textContent = '⏱ Uptime: ' + fmtUptime(secs);
}

function setServerDisconnected(disconnected){
  serverDisconnected = !!disconnected;
  if (typeof document === 'undefined') return;
  const pill = document.getElementById('topbarWsBadge');
  const statusEl = document.getElementById('statusLine');
  const flagsEl = document.getElementById('wsStatusFlags');
  const landingBanner = document.getElementById('landingDisconnectBanner');
  if (serverDisconnected) {
    if (typeof cancelInlineWorkspaceRename === 'function') cancelInlineWorkspaceRename();
    if (typeof closeWorkspaceSwitcher === 'function') closeWorkspaceSwitcher();
    if (pill) {
      pill.classList.add('is-disconnected');
      pill.classList.remove('is-editable', 'is-editing', 'has-switcher');
      pill.title = 'Connection to Ricogate MCP server lost — retrying…';
    }
    const swChev = document.getElementById('wsSwitcherChevron');
    if (swChev) swChev.style.display = 'none';
    const renBtn = document.getElementById('wsInlineRenameBtn');
    if (renBtn) renBtn.style.display = 'none';
    if (statusEl) {
      statusEl.textContent = 'SERVER DISCONNECTED';
      statusEl.title = 'Connection to Ricogate MCP server lost — retrying…';
    }
    if (flagsEl) flagsEl.style.display = 'none';
    if (landingBanner) landingBanner.style.display = 'flex';
  } else {
    if (pill) pill.classList.remove('is-disconnected');
    if (landingBanner) landingBanner.style.display = 'none';
  }
}

function tickLiveTimes(){
  if (typeof document === 'undefined') return;
  document.querySelectorAll('[data-time-ago]').forEach(el => {
    const iso = el.getAttribute('data-time-ago');
    if (!iso) return;
    const next = timeAgo(iso);
    if (el.textContent !== next) el.textContent = next;
  });
  document.querySelectorAll('[data-live-elapsed]').forEach(el => {
    const id = Number(el.getAttribute('data-live-elapsed'));
    let startMs = liveCallStartMs.get(id);
    if (startMs == null) {
      const attr = Number(el.getAttribute('data-live-start-ms'));
      if (isFinite(attr) && attr > 0) startMs = attr;
    }
    if (startMs != null && isFinite(startMs)) {
      const next = formatDurationShort(Date.now() - startMs);
      if (el.textContent !== next) el.textContent = next;
    }
  });
  const timerEl = document.getElementById('oauthPopTimer');
  if (timerEl && timerEl.dataset && timerEl.dataset.expiresAt) {
    const expMs = new Date(timerEl.dataset.expiresAt).getTime();
    const next = formatOAuthCountdown(timerEl.dataset.expiresAt, timerEl.dataset.extraQueued);
    if (next && timerEl.textContent !== next) timerEl.textContent = next;
    if (isFinite(expMs) && expMs <= Date.now()) {
      const reqId = timerEl.dataset.reqId || '__expired__';
      if (expiredOAuthTickReqId !== reqId) {
        expiredOAuthTickReqId = reqId;
        tick();
      }
    }
  }
}

function tickClock(){
  if (typeof document !== 'undefined' && document.hidden) return;
  tickUptime();
  tickLiveTimes();
}

async function tick(){
  if (document.hidden) return;
  if (tickInFlight) { tickQueued = true; return; }
  tickInFlight = true;
  try {
    const res = await apiFetch(withWsQuery('/api/dashboard'));
    if (res.status === 401) {
      if (await handleAuthSecretRotated()) return;
      throw new Error('Unauthorized');
    }
    if (res.status === 404 && selectedWorkspaceId !== 'default') {
      persistSelectedWorkspace('default');
      resetTransientWorkspaceState();
      prevWorkspacesKey = '';
      tickQueued = true;
      return;
    }
    if (!res.ok) {
      throw new Error('HTTP ' + res.status);
    }
    const d = await res.json();

    // If selected workspace was deleted (e.g. from another browser tab), fall back gracefully
    if (Array.isArray(d.workspaces) && d.workspaces.length && selectedWorkspaceId !== 'default') {
      const stillExists = d.workspaces.some(w => w.id === selectedWorkspaceId);
      if (!stillExists) {
        persistSelectedWorkspace('default');
        resetTransientWorkspaceState();
        prevWorkspacesKey = '';
        tickQueued = true;
        return;
      }
    }

    lastDashboard = d;
    setServerDisconnected(false);
    if (typeof syncThemeFromDashboard === 'function') syncThemeFromDashboard(d);

    // Sync version labels across landing meta bar
    if (d.version) {
      const verLabel = 'v' + d.version;
      const lv = document.getElementById('landingVersionText');
      if (lv) lv.textContent = verLabel;
    }

    // Landing workspace list & global control plane
    renderLandingWorkspaces(d);
    if (typeof renderLandingGlobal === 'function') renderLandingGlobal(d);

    // If user is currently in New Workspace Draft Mode, preserve draft form inputs & hide live banners
    // while keeping global OAuth approval popups and live Console updates active.
    if (isNewWorkspaceDraft) {
      renderMcpDraftState();
      renderConsole(d);
      renderPendingOAuth(d);
      return;
    }

    const missingWarnEl = document.getElementById('missingRootWarn');
    if (missingWarnEl) missingWarnEl.style.display = d.rootMissing ? 'flex' : 'none';

    const wsTunMode = d.workspaceTunnelMode || 'none';

    // Topbar workspace label (inline rename for custom workspaces) + separate status flags & nav dots
    const effReadOnly = !!d.readOnly || !!d.profilesSummary?.activeProfileReadOnly;
    const effDisableShell = !!d.disableShell || !!d.profilesSummary?.activeProfileShellDisabled;
    const wsTitleLabel = d.workspaceName || 'Default';
    const isEditableWs = d.isDefaultWorkspace === false;
    const hasMultiWs = Array.isArray(d.workspaces) && d.workspaces.length > 1;
    const pill = document.getElementById('topbarWsBadge');
    if (pill) {
      pill.classList.toggle('is-editable', isEditableWs);
      pill.title = hasMultiWs
        ? 'Click to switch workspace'
        : (isEditableWs ? 'Click to rename workspace' : wsTitleLabel);
    }
    const statusLine = document.getElementById('statusLine');
    const switcherTrigger = document.getElementById('wsSwitcherTrigger');
    if (statusLine && !isRenamingWorkspace) {
      statusLine.textContent = wsTitleLabel;
    }
    if (switcherTrigger) {
      switcherTrigger.title = hasMultiWs
        ? 'Click to switch workspace'
        : (isEditableWs ? 'Click to rename workspace' : wsTitleLabel);
    }
    if (typeof syncWorkspaceSwitcherUi === 'function') syncWorkspaceSwitcherUi(d);
    const flagsEl = document.getElementById('wsStatusFlags');
    if (flagsEl) {
      const flagPills = [];
      if (effReadOnly) flagPills.push('<span class="ws-flag-pill">READ-ONLY</span>');
      if (d.protectSecrets === false) flagPills.push('<span class="ws-flag-pill">SECRETS OFF</span>');
      if (d.skipJail) flagPills.push('<span class="ws-flag-pill is-danger">NO JAIL</span>');
      flagsEl.innerHTML = flagPills.join('');
      flagsEl.style.display = flagPills.length ? 'inline-flex' : 'none';
    }
    const showMcpWarn = !!(d.rootMissing || (wsTunMode !== 'none' && d.tunnelError));
    const mcpWarnTitle = d.rootMissing
      ? 'Workspace primary folder is missing'
      : (wsTunMode !== 'none' && d.tunnelError ? 'Workspace tunnel requires attention' : 'Workspace attention required');
    if (typeof setMcpWarnVisible === 'function') setMcpWarnVisible(showMcpWarn, mcpWarnTitle);

    document.getElementById('jailWarn').style.display = d.skipJail ? 'flex' : 'none';
    setShellWarnVisible(!effDisableShell);
    const secretsWarnEl = document.getElementById('secretsWarn');
    if (secretsWarnEl) secretsWarnEl.style.display = d.protectSecrets === false ? 'flex' : 'none';
    document.getElementById('togReadOnly').checked = effReadOnly;
    document.getElementById('togDisableShell').checked = effDisableShell;
    const tps = document.getElementById('togProtectSecrets');
    if (tps) tps.checked = d.protectSecrets !== false;
    const selAgents = document.getElementById('selAgentsMdMode');
    if (selAgents && document.activeElement !== selAgents) {
      const nextMode = (d.agentsMdMode === 'inline' || d.agentsMdMode === 'off') ? d.agentsMdMode : 'pointer';
      if (selAgents.value !== nextMode) selAgents.value = nextMode;
      if (typeof syncAppDropdownUi === 'function') syncAppDropdownUi(selAgents, nextMode);
    }
    document.getElementById('togSkipJail').checked = d.skipJail;
    renderWorkspaceFolders(buildFoldersArray(d));
    const psEl = document.getElementById('presetsSummary');
    if (psEl) {
      const gCnt = Object.keys(d.globalPresets || {}).length;
      const wCnt = Object.keys(d.workspacePresets || {}).length;
      const effCnt = d.presetsCount ?? Object.keys(d.effectivePresets || {}).length;
      psEl.textContent = effCnt
        ? effCnt + ' active (' + wCnt + ' workspace · ' + gCnt + ' global) · runs with shell: false'
        : '0 configured · runs allowlisted commands without a shell';
    }
    const pDrawer = document.getElementById('presetsDrawer');
    if (pDrawer && pDrawer.classList.contains('open')) renderPresetsDrawer(d);
    renderProfilesBadge(d);
    if (currentView === 'workspace' && currentWorkspaceTab === 'profiles') {
      renderProfilesDrawer(d);
      ensureActiveProfileLoadedInEditor(d);
    }
    if (currentView === 'workspace' && currentWorkspaceTab === 'backend' && typeof refreshBackendStatus === 'function') {
      refreshBackendStatus();
    }
    const toolDrawer = document.getElementById('toolDrawer');
    if (toolDrawer && toolDrawer.classList.contains('open')) {
      const nextToolKey = JSON.stringify([d.profilesSummary?.activeProfileName || 'Default', d.toolsCount, toolDrawerSearch, toolDrawerHideLocked, (d.allTools || []).map(t => [t.name, !!t.disabled, !!t.profileBlocked, !!t.policyHidden, !!t.hidden])]);
      if (nextToolKey !== prevToolListKey) renderToolList(d);
    }
    const osEl = document.getElementById('oauthSummary');
    if (osEl) {
      const oc = Number(d.oauthApprovedClients) || 0;
      osEl.textContent = oc + ' Approved Client' + (oc === 1 ? '' : 's');
    }
    const clientsList = d.oauthClients || [];
    const oauthKey = JSON.stringify([d.oauthApprovedClients || 0, d.oauthActiveAccessTokens ?? 0, d.oauthActiveRefreshTokens ?? 0, clientsList]);
    if (oauthKey !== prevOAuthKey) {
      prevOAuthKey = oauthKey;
      const oauthDrawerEl = document.getElementById('oauthDrawer');
      if (oauthDrawerEl && oauthDrawerEl.classList.contains('open')) renderOAuthDrawer(d);
    }

    const ep = computeDisplayedEndpoint(d);
    document.getElementById('mcpUrl').value = ep.value;
    const copyBtn = document.getElementById('copyLinkBtn');
    if (copyBtn) copyBtn.disabled = !ep.copyable;
    const lmUrl = document.getElementById('linkModeUrlOnly'), lmTok = document.getElementById('linkModeWithToken');
    if (lmUrl && lmTok) {
      lmUrl.classList.toggle('active', !d.includeTokenInLink);
      lmTok.classList.toggle('active', !!d.includeTokenInLink);
    }
    const tc = document.getElementById('tunCloudflare'), tf = document.getElementById('tunFunnel'), tn = document.getElementById('tunNone');
    if (tc && tf) {
      tc.classList.toggle('active', wsTunMode === 'cloudflare');
      tf.classList.toggle('active', wsTunMode === 'funnel');
      if (tn) tn.classList.toggle('active', wsTunMode === 'none');
    }
    const te = document.getElementById('tunError');
    const teRow = document.getElementById('tunErrorRow');
    const manageBtn = document.getElementById('wsManageTunnelsBtn');
    const showWsTunErr = !!(wsTunMode !== 'none' && d.tunnelError);
    if (te) {
      te.textContent = showWsTunErr ? d.tunnelError : '';
      te.style.color = d.tunnelErrorSeverity === 'warn' ? 'var(--gold)' : '#e5484d';
    }
    if (teRow) teRow.style.display = showWsTunErr ? 'flex' : 'none';
    if (manageBtn) {
      manageBtn.style.display = showWsTunErr ? 'inline-flex' : 'none';
    }

    // Telemetry
    serverStartedAt = d.startedAt || serverStartedAt;
    tickClock();
    const elCalls = document.getElementById('stCalls'); if (elCalls) elCalls.textContent = d.totalCalls;
    document.getElementById('stErrors').textContent = d.totalErrors;
    const errCell = document.getElementById('errorsCell');
    if (errCell) {
      const errCnt = Number(d.totalErrors) || 0;
      errCell.classList.toggle('has-errors', errCnt > 0);
      errCell.title = errCnt > 0
        ? ('Filter Recent Tool Calls to Errors (' + errCnt + ')')
        : 'Filter Recent Tool Calls to Errors';
    }
    const toolsCell = document.getElementById('toolsCell');
    if (toolsCell) toolsCell.title = 'View registered tools (' + (d.toolsCount ?? 0) + ' exposed)';
    const stProfEl = document.getElementById('stActiveProfile');
    const profCell = document.getElementById('profileCell');
    if (stProfEl) {
      const profSum = d.profilesSummary || {};
      const activeProfName = profSum.activeProfileName || 'Default';
      stProfEl.textContent = activeProfName;
      const isRestricted = !!(profSum.activeProfileReadOnly || profSum.activeProfileShellDisabled);
      const isCustom = !!(profSum.activeProfileId && profSum.activeProfileId !== 'default');
      stProfEl.classList.toggle('is-restricted', isRestricted);
      stProfEl.classList.toggle('is-custom', !isRestricted && isCustom);
      if (profCell) profCell.title = 'Active profile: ' + activeProfName + ' — click to manage profiles';
    }

    // Recent tool calls (live in-flight rows + filterable icon-prefixed clickable rows)
    renderCallsTable(d);
    if (typeof renderChangedFilesCard === 'function') renderChangedFilesCard(d);
    if (typeof renderContextFootprint === 'function') renderContextFootprint(d);
    if (typeof renderToolEfficiency === 'function') renderToolEfficiency(d);
    if (currentToolCallsSection === 'dispatch' && typeof renderDispatchPanel === 'function') {
      renderDispatchPanel(d);
    }

    // Live shell console drawer & badge
    renderConsole(d);
    renderSecurity(d);
    renderPendingOAuth(d);
    if (typeof maybeNotifyDashboardAlerts === 'function') maybeNotifyDashboardAlerts(d);

    // Background jobs
    const jobsCard = document.getElementById('jobsCard');
    const jobsList = d.jobs || [];
    jobsCard.style.display = jobsList.length ? 'block' : 'none';
    const jcEl = document.getElementById('jobsCount');
    if (jcEl) {
      const runningCount = jobsList.filter(j => j.status === 'running').length;
      jcEl.textContent = '(' + jobsList.length + (runningCount ? ' · ' + runningCount + ' running' : '') + ')';
    }
    const jobsKey = JSON.stringify(jobsList);
    if (jobsKey !== prevJobsKey) {
      prevJobsKey = jobsKey;
      const newlyFinishedJobShimmers = [];
      let hasNewJob = false;
      if (!jobsTableHydrated) {
        jobsTableHydrated = true;
        prevJobStatuses.clear();
        for (const j of jobsList) {
          if (j && j.id != null) prevJobStatuses.set(String(j.id), j.status);
        }
        if (jobsList.length > 0) hasNewJob = true;
      } else {
        const currentIds = new Set();
        for (const j of jobsList) {
          if (!j || j.id == null) continue;
          const jid = String(j.id);
          currentIds.add(jid);
          const prevStatus = prevJobStatuses.get(jid);
          if (prevStatus === undefined) {
            hasNewJob = true;
          }
          if (j.status !== 'running' && (!prevStatus || prevStatus === 'running')) {
            const cls = getJobFinishShimmer(j);
            if (cls) newlyFinishedJobShimmers.push({ id: jid, cls });
          }
          prevJobStatuses.set(jid, j.status);
        }
        for (const oldId of [...prevJobStatuses.keys()]) {
          if (!currentIds.has(oldId)) prevJobStatuses.delete(oldId);
        }
      }
      const jb = document.getElementById('jobsBody');
      const jTbl = jb.closest('table');
      if (jTbl) jTbl.classList.toggle('is-empty', jobsList.length === 0);
      const jobItems = jobsList.map(j => {
        const isRun = j.status === 'running';
        const isOkExit = j.status === 'exited' && (j.exitCode === 0 || j.exitCode == null);
        const pillCls = isRun ? 'run' : (isOkExit ? 'ok' : (j.status === 'stopped' ? 'info' : 'err'));
        const statusText = isRun
          ? spinnerIconSvg() + '<span>running</span>'
          : (j.status === 'exited' && j.exitCode != null ? 'exit ' + j.exitCode : esc(j.status));
        const actionHtml = '<div style="display:flex;gap:5px;justify-content:flex-end;">' +
          '<button type="button" class="btn" style="padding:4px 8px;font-size:11px;" data-job-logs="' + esc(j.id) + '">Logs</button>' +
          (isRun ? '<button type="button" class="btn btn-danger-ghost" style="padding:4px 9px;font-size:11px;" data-job-id="' + esc(j.id) + '">Stop</button>' : '') +
          '</div>';
        const rowCls = isRun ? 'job-row job-live row-live' : 'job-row';
        return {
          key: 'job:' + j.id,
          stateKey: [j.status, j.exitCode ?? '', j.pid ?? '', j.command || '', j.startedAt || ''].join('|'),
          html: '<tr class="' + rowCls + '" data-job-row-id="' + esc(j.id) + '">' +
            '<td class="mono muted">' + esc(j.id) + '</td>' +
            '<td><span class="job-cmd-text mono">' + esc(j.command) + '</span></td>' +
            '<td><span class="pill ' + pillCls + '">' + statusText + '</span></td>' +
            '<td class="mono muted"' + (j.startedAt ? ' data-time-ago="' + esc(j.startedAt) + '">' + esc(timeAgo(j.startedAt)) : '>—') + '</td>' +
            '<td>' + actionHtml + '</td></tr>'
        };
      });
      reconcileTableRows(
        jb,
        jobItems,
        tr => tr.dataset.jobRowId ? 'job:' + tr.dataset.jobRowId : '',
        ''
      );
      if (hasNewJob) {
        const isJobsPanelVisible = currentView === 'workspace' && currentWorkspaceTab === 'tool-calls' && currentToolCallsSection === 'jobs' && !callDetailOpen;
        scrollJobsCardToBottom();
        if (typeof requestAnimationFrame === 'function') {
          requestAnimationFrame(() => scrollJobsCardToBottom());
        }
        jobsPendingScrollToBottom = !isJobsPanelVisible;
      }
      const reducedMotion = typeof window !== 'undefined' && typeof window.matchMedia === 'function'
        && window.matchMedia('(prefers-reduced-motion: reduce)').matches;
      if (!reducedMotion && newlyFinishedJobShimmers.length) {
        const rowsByJobId = new Map();
        for (const child of [...jb.children]) {
          if (child && child.dataset && child.dataset.jobRowId) {
            rowsByJobId.set(child.dataset.jobRowId, child);
          }
        }
        for (const item of newlyFinishedJobShimmers) {
          const tr = rowsByJobId.get(item.id);
          if (tr) triggerCallFinishShimmer(tr, item.cls);
        }
      }
    }

    // Active CLI REPL Sessions card
    const replCard = document.getElementById('replCard');
    const replList = Array.isArray(d.replSessions) ? d.replSessions : [];
    if (replCard) {
      replCard.style.display = replList.length ? 'block' : 'none';
      const rcEl = document.getElementById('replCount');
      if (rcEl) rcEl.textContent = '(' + replList.length + ')';
      const replKey = JSON.stringify(replList.map(r => [r.key, r.pid, r.inTurn, r.unresponsive, r.lastActivityAt]));
      if (replKey !== prevReplKey) {
        prevReplKey = replKey;
        const rb = document.getElementById('replBody');
        if (rb) {
          const rTbl = rb.closest('table');
          if (rTbl) rTbl.classList.toggle('is-empty', replList.length === 0);
          rb.innerHTML = replList.map(r => {
            const stCls = r.unresponsive ? 'err' : (r.inTurn ? 'run' : 'ok');
            const stHtml = r.unresponsive
              ? '<span>unresponsive</span>'
              : (r.inTurn ? (spinnerIconSvg() + '<span>in turn</span>') : '<span>idle · live</span>');
            return '<tr class="job-row' + (r.inTurn ? ' job-live row-live' : '') + '" data-repl-row-key="' + esc(r.key) + '">' +
              '<td class="mono"><strong>' + esc(r.identifier) + '</strong></td>' +
              '<td class="mono muted">' + esc(r.pid ?? '—') + '</td>' +
              '<td><span class="pill ' + stCls + '">' + stHtml + '</span></td>' +
              '<td class="mono muted" title="' + esc(r.lastActivityAt || '') + '"' + (r.lastActivityAt ? ' data-time-ago="' + esc(r.lastActivityAt) + '">' + esc(timeAgo(r.lastActivityAt)) : '>—') + '</td>' +
              '<td><div style="display:flex;gap:5px;justify-content:flex-end;">' +
                '<button type="button" class="btn" style="padding:4px 8px;font-size:11px;" data-cli-repl-logs="' + esc(r.key) + '">Logs</button>' +
                '<button type="button" class="btn btn-danger-ghost" style="padding:4px 9px;font-size:11px;" data-cli-repl-stop="' + esc(r.key) + '">Stop</button>' +
              '</div></td></tr>';
          }).join('');
        }
      }
    }
    const jobsEmptyEl = document.getElementById('tcJobsEmpty');
    if (jobsEmptyEl) jobsEmptyEl.style.display = (jobsList.length === 0 && replList.length === 0) ? 'block' : 'none';
    const jobsRailDot = document.getElementById('tcRailJobsDot');
    if (jobsRailDot) {
      const hasLiveJobsOrRepls = jobsList.some(j => j && j.status === 'running') || replList.length > 0;
      jobsRailDot.classList.toggle('is-visible', hasLiveJobsOrRepls);
    }
    syncScrollFades();
    syncProfileScrollBlurs();

  } catch (e) {
    setServerDisconnected(true);
  } finally {
    tickInFlight = false;
    if (tickQueued) {
      tickQueued = false;
      tick();
    }
  }
}

function stopDashboardEvents(){
  dashboardSseActive = false;
  if (dirtyTickTimer) {
    clearTimeout(dirtyTickTimer);
    dirtyTickTimer = null;
  }
  if (dashboardSseRetryTimer) {
    clearTimeout(dashboardSseRetryTimer);
    dashboardSseRetryTimer = null;
  }
  if (dashboardSseAbort) {
    try { dashboardSseAbort.abort(); } catch {}
    dashboardSseAbort = null;
  }
}

function syncNotificationButtonUi(){
  if (typeof document === 'undefined') return;
  const btn = document.getElementById('topbarNotifyBtn');
  if (!btn) return;
  if (typeof Notification === 'undefined') {
    btn.style.display = 'none';
    return;
  }
  const perm = Notification.permission;
  btn.style.display = 'inline-flex';
  btn.classList.toggle('is-enabled', perm === 'granted');
  btn.title = perm === 'granted'
    ? 'Browser notifications enabled for approvals and tunnel drops'
    : (perm === 'denied'
      ? 'Browser notifications are blocked in browser site settings'
      : 'Enable browser notifications for approvals and tunnel drops');
}

async function requestDashboardNotifications(){
  if (typeof Notification === 'undefined') {
    showToast('Browser notifications are not supported in this browser.', 'warn');
    return;
  }
  if (Notification.permission === 'granted') {
    showToast('Browser notifications are already enabled.', 'ok');
    syncNotificationButtonUi();
    return;
  }
  if (Notification.permission === 'denied') {
    showToast('Notifications are blocked in browser settings — allow them for this site to enable alerts.', 'warn');
    syncNotificationButtonUi();
    return;
  }
  try {
    const res = await Notification.requestPermission();
    syncNotificationButtonUi();
    if (res === 'granted') {
      showToast('Browser notifications enabled for OAuth approvals and tunnel drops.', 'ok');
    }
  } catch {}
}

function maybeNotifyDashboardAlerts(d){
  if (!d || typeof Notification === 'undefined' || Notification.permission !== 'granted') return;
  const isBackground = typeof document !== 'undefined' && (document.hidden || (typeof document.hasFocus === 'function' && !document.hasFocus()));
  const oauthList = (Array.isArray(d.allPendingOAuthRequests) && d.allPendingOAuthRequests.length)
    ? d.allPendingOAuthRequests
    : (Array.isArray(d.pendingOAuthRequests) ? d.pendingOAuthRequests : []);
  const liveOAuthIds = new Set(oauthList.map(r => r && r.reqId).filter(Boolean));
  for (const id of [...notifiedOAuthReqIds]) {
    if (!liveOAuthIds.has(id)) notifiedOAuthReqIds.delete(id);
  }
  for (const req of oauthList) {
    if (!req || !req.reqId || notifiedOAuthReqIds.has(req.reqId)) continue;
    notifiedOAuthReqIds.add(req.reqId);
    if (!isBackground) continue;
    try {
      const client = req.clientName || req.redirectHost || 'MCP Client';
      const n = new Notification('Ricogate MCP — Approval Needed (' + (req.verifyCode || '') + ')', {
        body: client + ' is requesting access' + (req.workspaceId ? ' (' + req.workspaceId + ')' : '') + '.',
        tag: 'rgmcp-oauth-' + req.reqId
      });
      n.onclick = () => {
        try { if (typeof window !== 'undefined') window.focus(); } catch {}
        if (req.workspaceId && req.workspaceId !== selectedWorkspaceId && typeof openWorkspace === 'function') {
          openWorkspace(req.workspaceId, 'security');
        } else if (typeof setWorkspaceTab === 'function') {
          setWorkspaceTab('security');
        }
        if (typeof openOAuthDrawer === 'function') {
          try { openOAuthDrawer(); } catch {}
        }
        try { n.close(); } catch {}
      };
    } catch {}
  }

  const snatched = d.tunnels && d.tunnels.funnel && d.tunnels.funnel.snatched;
  if (snatched && snatched.id && snatched.id !== lastNotifiedFunnelSnatchedId) {
    lastNotifiedFunnelSnatchedId = snatched.id;
    if (isBackground) {
      try {
        const n = new Notification('Ricogate MCP — Tailscale Disconnected', {
          body: snatched.reason === 'replaced'
            ? ('Port ' + snatched.port + ' was taken over' + (snatched.replacedBy ? ' by ' + snatched.replacedBy : '') + '.')
            : ('Tailscale Funnel on port ' + snatched.port + ' was disconnected.'),
          tag: 'rgmcp-funnel-snatched-' + snatched.id
        });
        n.onclick = () => {
          try { if (typeof window !== 'undefined') window.focus(); } catch {}
          if (typeof setWorkspaceTab === 'function') setWorkspaceTab('mcp');
          try { n.close(); } catch {}
        };
      } catch {}
    }
  }

  const cf = d.tunnels && d.tunnels.cloudflare;
  const cfErrKey = (cf && cf.enabled && cf.error) ? String(cf.error) : '';
  if (cfErrKey && cfErrKey !== lastNotifiedCfErrorKey) {
    lastNotifiedCfErrorKey = cfErrKey;
    if (isBackground) {
      try {
        const n = new Notification('Ricogate MCP — Cloudflare Tunnel Error', {
          body: cfErrKey.slice(0, 180),
          tag: 'rgmcp-cf-error'
        });
        n.onclick = () => {
          try { if (typeof window !== 'undefined') window.focus(); } catch {}
          if (typeof setWorkspaceTab === 'function') setWorkspaceTab('mcp');
          try { n.close(); } catch {}
        };
      } catch {}
    }
  } else if (!cfErrKey) {
    lastNotifiedCfErrorKey = '';
  }
}

let bgAlertPollInFlight = false;
async function pollBackgroundAlerts(){
  if (bgAlertPollInFlight || typeof Notification === 'undefined' || Notification.permission !== 'granted') return;
  bgAlertPollInFlight = true;
  try {
    const res = await apiFetch(withWsQuery('/api/dashboard'));
    if (!res.ok) return;
    const d = await res.json();
    maybeNotifyDashboardAlerts(d);
  } catch {} finally {
    bgAlertPollInFlight = false;
  }
}

function shouldKeepSseInBackground(){
  const notifyGranted = typeof Notification !== 'undefined' && Notification.permission === 'granted';
  return !!(lastDashboard && lastDashboard.headless) || notifyGranted;
}

function scheduleDashboardEventsReconnect(){
  if (!dashboardSseActive || (typeof document !== 'undefined' && document.hidden && !shouldKeepSseInBackground())) return;
  if (dashboardSseRetryTimer) return;
  const wait = dashboardSseBackoffMs;
  dashboardSseBackoffMs = Math.min(5000, Math.round(dashboardSseBackoffMs * 1.8));
  dashboardSseRetryTimer = setTimeout(() => {
    dashboardSseRetryTimer = null;
    if (dashboardSseActive && (!document.hidden || shouldKeepSseInBackground())) connectDashboardEvents();
  }, wait);
}

function scheduleDirtyTick(){
  if (typeof document !== 'undefined' && document.hidden) return;
  const now = Date.now();
  const minGapMs = 220;
  const elapsed = now - lastDirtyTickAt;
  if (!tickInFlight && elapsed >= minGapMs) {
    if (dirtyTickTimer) {
      clearTimeout(dirtyTickTimer);
      dirtyTickTimer = null;
    }
    lastDirtyTickAt = now;
    tick();
    return;
  }
  if (dirtyTickTimer) return;
  const delay = Math.max(40, minGapMs - elapsed);
  dirtyTickTimer = setTimeout(() => {
    dirtyTickTimer = null;
    if (typeof document !== 'undefined' && document.hidden) return;
    lastDirtyTickAt = Date.now();
    tick();
  }, delay);
}

async function connectDashboardEvents(){
  if (!dashboardSseActive || (typeof document !== 'undefined' && document.hidden && !shouldKeepSseInBackground())) return;
  if (typeof fetch !== 'function' || typeof ReadableStream === 'undefined') return;
  if (dashboardSseAbort) {
    try { dashboardSseAbort.abort(); } catch {}
  }
  const ac = new AbortController();
  dashboardSseAbort = ac;
  try {
    const res = await apiFetch('/api/events', {
      method: 'GET',
      headers: { 'Accept': 'text/event-stream' },
      cache: 'no-store',
      signal: ac.signal
    });
    if (res.status === 401) {
      if (await handleAuthSecretRotated()) return;
      throw new Error('Unauthorized');
    }
    if (!res.ok || !res.body) throw new Error('HTTP ' + res.status);
    dashboardSseBackoffMs = 500;
    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let buf = '';
    while (dashboardSseActive && !ac.signal.aborted) {
      const { value, done } = await reader.read();
      if (done) break;
      buf += decoder.decode(value, { stream: true }).replace(/\r\n/g, '\n');
      let sep;
      while ((sep = buf.indexOf('\n\n')) !== -1) {
        const rawBlock = buf.slice(0, sep);
        buf = buf.slice(sep + 2);
        if (!rawBlock.trim()) continue;
        let evName = 'message';
        for (const line of rawBlock.split('\n')) {
          if (line.startsWith('event:')) evName = line.slice(6).trim();
        }
        if (evName === 'dirty') {
          if (typeof document !== 'undefined' && document.hidden) {
            pollBackgroundAlerts();
          } else {
            scheduleDirtyTick();
            if (activeDrawerPoll && typeof activeDrawerPoll.poll === 'function') activeDrawerPoll.poll();
          }
        } else if (evName === 'ready') {
          lastDirtyTickAt = Date.now();
          tick();
        }
      }
    }
  } catch (e) {
    if (ac.signal.aborted || !dashboardSseActive) return;
    setServerDisconnected(true);
  } finally {
    if (dashboardSseAbort === ac) dashboardSseAbort = null;
    if (dashboardSseActive && (!document.hidden || shouldKeepSseInBackground())) scheduleDashboardEventsReconnect();
  }
}

function startDashboardEvents(){
  if (dashboardSseActive) return;
  dashboardSseActive = true;
  dashboardSseBackoffMs = 500;
  connectDashboardEvents();
}

function closeIntro(){
  try { localStorage.setItem('rgmcp-intro-seen', '1'); } catch (e) {}
  document.getElementById('introOverlay').style.display = 'none';
  syncBodyScrollLock();
}

if (typeof document !== 'undefined') {
  document.addEventListener('keydown', e => {
    if ((e.key === 'Enter' || e.key === ' ') && e.target && (e.target.id === 'callsCell' || e.target.id === 'errorsCell' || e.target.id === 'toolsCell' || e.target.id === 'profileCell')) {
      e.preventDefault();
      if (e.target.id === 'callsCell') setToolCallsSection('calls');
      else if (e.target.id === 'errorsCell') jumpToErrorCalls();
      else if (e.target.id === 'toolsCell') openToolList();
      else if (e.target.id === 'profileCell') setWorkspaceTab('profiles');
      return;
    }
    if ((e.key === 'ArrowLeft' || e.key === 'ArrowRight') && callDetailOpen && !e.altKey && !e.ctrlKey && !e.metaKey) {
      const tag = e.target && e.target.tagName ? String(e.target.tagName).toLowerCase() : '';
      const isEditable = tag === 'input' || tag === 'textarea' || tag === 'select' || !!(e.target && e.target.isContentEditable);
      const anyModalOrDrawer = isOverlayVisible('confirmModalOverlay') || isOverlayVisible('revertModalOverlay') ||
        isOverlayVisible('oauthApprovalOverlay') || isOverlayVisible('rotateTokenOverlay') ||
        isOverlayVisible('deleteWorkspaceOverlay') || isOverlayVisible('releaseNotesOverlay') ||
        isOverlayVisible('connectorHeadsUpOverlay') ||
        isOverlayVisible('introOverlay') || isDrawerOpen('toolDrawer') || isDrawerOpen('consoleDrawer') ||
        isDrawerOpen('oauthDrawer') || isDrawerOpen('presetsDrawer') || isDrawerOpen('cliToolDrawer');
      if (!isEditable && !anyModalOrDrawer && typeof stepCallDetail === 'function') {
        e.preventDefault();
        stepCallDetail(e.key === 'ArrowLeft' ? -1 : 1);
      }
      return;
    }
    if (e.key === 'Enter' && (e.ctrlKey || e.metaKey) && currentView === 'workspace' && currentWorkspaceTab === 'tool-calls' && currentToolCallsSection === 'dispatch' && !callDetailOpen) {
      if (typeof runManualDispatch === 'function') {
        e.preventDefault();
        runManualDispatch(document.getElementById('dispatchRunBtn'));
      }
      return;
    }
    if (e.key !== 'Escape') return;
    if (isOverlayVisible('confirmModalOverlay')) { resolveConfirmModal(false); return; }
    if (isOverlayVisible('oauthApprovalOverlay')) return;
    if (isOverlayVisible('revertModalOverlay')) { closeRevertModal(); return; }
    if (isOverlayVisible('rotateTokenOverlay')) { closeRotateModal(); return; }
    if (isOverlayVisible('tailscaleMissingOverlay')) { closeTailscaleMissingModal(); return; }
    if (isOverlayVisible('deleteWorkspaceOverlay')) { closeDeleteWorkspaceModal(); return; }
    if (isOverlayVisible('connectorHeadsUpOverlay')) { closeConnectorHeadsUpModal(); return; }
    if (isOverlayVisible('releaseNotesOverlay')) { closeReleaseNotesModal(); return; }
    if (isOverlayVisible('introOverlay')) { closeIntro(); return; }
    if (shownToolName) { hideToolHoverCard(); return; }
    if (dispatchHintActiveBtn && typeof hideDispatchHintPopover === 'function') { hideDispatchHintPopover({ force: true }); return; }
    if (isDrawerOpen('cliToolDrawer')) { closeCliToolDrawer(); return; }
    if (isDrawerOpen('customLspDrawer')) { closeCustomLspDrawer(); return; }
    if (isDrawerOpen('toolDrawer')) { closeToolList(); return; }
    if (isDrawerOpen('consoleDrawer')) { closeConsoleDrawer(); return; }
    if (isDrawerOpen('oauthDrawer')) { closeOAuthDrawer(); return; }
    if (isDrawerOpen('presetsDrawer')) { closePresetsDrawer(); return; }
    if (typeof openBackendPopover !== 'undefined' && openBackendPopover && typeof closeBackendPopover === 'function') { closeBackendPopover(); return; }
    if (openTunnelDropdown && typeof closeTunnelSettingsDropdown === 'function') { closeTunnelSettingsDropdown(); return; }
    if (document.querySelector('.app-dropdown.is-open') && typeof closeAllAppDropdowns === 'function') { closeAllAppDropdowns(); return; }
    if (wsSwitcherOpen && typeof closeWorkspaceSwitcher === 'function') { closeWorkspaceSwitcher(); return; }
    if (callDetailOpen) { closeCallDetail(); return; }
  });
  document.addEventListener('mouseover', (e) => {
    const hintPop = e.target.closest && e.target.closest('#dispatchHintPopover');
    if (hintPop) {
      if (dispatchHintHideTimer) { clearTimeout(dispatchHintHideTimer); dispatchHintHideTimer = null; }
      return;
    }
    const hintBtn = e.target.closest && e.target.closest('#dispatchArgsPane button.dispatch-hint-btn');
    if (hintBtn && typeof showDispatchHintPopover === 'function') {
      if (dispatchHintHideTimer) { clearTimeout(dispatchHintHideTimer); dispatchHintHideTimer = null; }
      if (!dispatchHintPinnedBtn || dispatchHintPinnedBtn === hintBtn) {
        showDispatchHintPopover(hintBtn, { pin: false });
      }
      return;
    }
    const card = e.target.closest('#toolHoverCard');
    if (card) {
      if (toolHideTimer) { clearTimeout(toolHideTimer); toolHideTimer = null; }
      return;
    }
    const area = e.target.closest('#toolDrawerBody [data-tool-hover]');
    if (!area) return;
    if (toolHideTimer) { clearTimeout(toolHideTimer); toolHideTimer = null; }
    const name = area.dataset.toolHover;
    if (!name) return;
    if (shownToolName === name) {
      hoveredToolName = name;
      return;
    }
    if (shownToolName) {
      if (toolHoverTimer) { clearTimeout(toolHoverTimer); toolHoverTimer = null; }
      hoveredToolName = name;
      showToolHoverCard(name, area);
      return;
    }
    if (hoveredToolName === name && toolHoverTimer) return;
    if (toolHoverTimer) { clearTimeout(toolHoverTimer); toolHoverTimer = null; }
    hoveredToolName = name;
    toolHoverTimer = setTimeout(() => {
      toolHoverTimer = null;
      if (hoveredToolName === name) showToolHoverCard(name, area);
    }, 250);
  });
  document.addEventListener('focusin', (e) => {
    const hintBtn = e.target.closest && e.target.closest('#dispatchArgsPane button.dispatch-hint-btn');
    if (hintBtn && typeof showDispatchHintPopover === 'function') {
      if (!dispatchHintPinnedBtn || dispatchHintPinnedBtn === hintBtn) {
        showDispatchHintPopover(hintBtn, { pin: false });
      }
      return;
    }
    const info = e.target.closest && e.target.closest('#toolDrawerBody .tool-info-area');
    if (!info) return;
    const row = info.closest('[data-tool-hover]');
    if (!row || !row.dataset.toolHover) return;
    if (toolHideTimer) { clearTimeout(toolHideTimer); toolHideTimer = null; }
    showToolHoverCard(row.dataset.toolHover, row);
  });
  document.addEventListener('focusout', (e) => {
    const hintBtn = e.target.closest && e.target.closest('#dispatchArgsPane button.dispatch-hint-btn');
    if (hintBtn && typeof hideDispatchHintPopover === 'function') {
      const next = e.relatedTarget;
      if (next && next.closest && (next.closest('#dispatchHintPopover') || next.closest('#dispatchArgsPane button.dispatch-hint-btn'))) return;
      if (!dispatchHintPinnedBtn) hideDispatchHintPopover();
      return;
    }
    const info = e.target.closest && e.target.closest('#toolDrawerBody .tool-info-area');
    if (!info) return;
    const next = e.relatedTarget;
    if (next && (next.closest('#toolHoverCard') || next.closest('#toolDrawerBody .tool-info-area'))) return;
    if (toolHideTimer) clearTimeout(toolHideTimer);
    toolHideTimer = setTimeout(() => {
      toolHideTimer = null;
      if (!hoveredToolName) hideToolHoverCard();
    }, 180);
  });
  document.addEventListener('mouseout', (e) => {
    const hintBtn = e.target.closest && e.target.closest('#dispatchArgsPane button.dispatch-hint-btn');
    if (hintBtn && (!e.relatedTarget || !hintBtn.contains(e.relatedTarget))) {
      if (!dispatchHintPinnedBtn && typeof hideDispatchHintPopover === 'function') {
        if (dispatchHintHideTimer) clearTimeout(dispatchHintHideTimer);
        dispatchHintHideTimer = setTimeout(() => {
          dispatchHintHideTimer = null;
          hideDispatchHintPopover();
        }, 160);
      }
      return;
    }
    const hintPop = e.target.closest && e.target.closest('#dispatchHintPopover');
    if (hintPop && (!e.relatedTarget || !hintPop.contains(e.relatedTarget))) {
      if (!dispatchHintPinnedBtn && typeof hideDispatchHintPopover === 'function') {
        if (dispatchHintHideTimer) clearTimeout(dispatchHintHideTimer);
        dispatchHintHideTimer = setTimeout(() => {
          dispatchHintHideTimer = null;
          hideDispatchHintPopover();
        }, 140);
      }
      return;
    }
    const area = e.target.closest('#toolDrawerBody [data-tool-hover]');
    if (area && (!e.relatedTarget || !area.contains(e.relatedTarget))) {
      if (toolHoverTimer) { clearTimeout(toolHoverTimer); toolHoverTimer = null; }
      hoveredToolName = '';
      if (shownToolName) {
        if (toolHideTimer) clearTimeout(toolHideTimer);
        toolHideTimer = setTimeout(() => {
          toolHideTimer = null;
          hideToolHoverCard();
        }, 260);
      }
      return;
    }
    const card = e.target.closest('#toolHoverCard');
    if (card && (!e.relatedTarget || !card.contains(e.relatedTarget))) {
      if (toolHideTimer) clearTimeout(toolHideTimer);
      toolHideTimer = setTimeout(() => {
        toolHideTimer = null;
        hideToolHoverCard();
      }, 180);
    }
  });
  document.addEventListener('scroll', (e) => {
    if (e.target && e.target.id === 'toolDrawer') hideToolHoverCard();
    if (e.target && e.target.id === 'dispatchMainScroll' && typeof hideDispatchHintPopover === 'function') hideDispatchHintPopover({ force: true });
    if (e.target && e.target.classList && e.target.classList.contains('scroll-box')) syncScrollFades(e.target);
    if (e.target && (e.target.id === 'profilesList' || e.target.id === 'profileDetailContent' || e.target.id === 'landingWorkspaceList')) syncProfileScrollBlurs(e.target);
  }, true);
  window.addEventListener('resize', () => {
    syncScrollFades();
    syncProfileScrollBlurs();
    if (typeof syncProfileSelectorMarquees === 'function') syncProfileSelectorMarquees();
  });
  window.addEventListener('popstate', () => {
    try {
      const params = new URLSearchParams(window.location.search || '');
      const isDraftUrl = params.get('draft') === 'new';
      const fromUrl = (params.get('ws') || '').trim();
      const rawTab = (params.get('tab') || '').trim();
      if (isDraftUrl) {
        openNewWorkspaceDashboard({ skipHistory: true });
      } else if (fromUrl) {
        const normTab = typeof normalizeWorkspaceTabId === 'function' ? normalizeWorkspaceTabId(rawTab) : (VALID_WORKSPACE_TABS.has(rawTab) ? rawTab : '');
        enterWorkspaceView(fromUrl, normTab || 'mcp', { skipHistory: true, force: true });
      } else {
        showLandingView({ skipHistory: true, force: true });
      }
    } catch (e) {}
  });

  const landingWsEl = document.getElementById('landingWorkspaceList');
  if (landingWsEl) {
    landingWsEl.addEventListener('click', (e) => {
      const delBtn = e.target.closest('button[data-ws-delete]');
      if (delBtn) {
        e.stopPropagation();
        openDeleteOrResetWorkspaceModal(delBtn.dataset.wsDelete, 'delete');
        return;
      }
      const btn = e.target.closest('button[data-ws-id]');
      if (btn) enterWorkspaceView(btn.dataset.wsId, 'mcp');
    });
  }
  const wsFoldersEl = document.getElementById('workspaceFoldersList');
  if (wsFoldersEl) {
    wsFoldersEl.addEventListener('click', (e) => {
      const copyBtn = e.target.closest('button[data-folder-copy-path]');
      if (copyBtn) return copyWorkspaceFolderPath(copyBtn.dataset.folderCopyPath, copyBtn);
      const roBtn = e.target.closest('button[data-folder-toggle-ro]');
      if (roBtn) return toggleWorkspaceFolderReadOnly(roBtn.dataset.folderToggleRo, roBtn.dataset.folderRoNext === '1', roBtn);
      const renameBtn = e.target.closest('button[data-folder-rename-alias]');
      if (renameBtn) return startWorkspaceFolderAliasEdit(renameBtn.dataset.folderRenameAlias);
      const rem = e.target.closest('button[data-folder-idx]');
      if (rem) return removeWorkspaceFolder(Number(rem.dataset.folderIdx), rem);
    });
    wsFoldersEl.addEventListener('keydown', (e) => {
      const inp = e.target.closest && e.target.closest('input[data-folder-alias-input]');
      if (!inp) return;
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        cancelWorkspaceFolderAliasEdit();
      } else if (e.key === 'Enter') {
        e.preventDefault();
        commitWorkspaceFolderAliasEdit(inp.dataset.folderAliasInput, inp.value);
      }
    });
    wsFoldersEl.addEventListener('focusout', (e) => {
      const inp = e.target.closest && e.target.closest('input[data-folder-alias-input]');
      if (inp) commitWorkspaceFolderAliasEdit(inp.dataset.folderAliasInput, inp.value);
    });
  }
  document.getElementById('jobsBody').addEventListener('click', (e) => {
    const btn = e.target.closest('button[data-job-id]');
    if (btn) return stopJob(btn.dataset.jobId);
    const logBtn = e.target.closest('button[data-job-logs]');
    if (logBtn) return openJobLogs(logBtn.dataset.jobLogs);
    const row = e.target.closest('tr.job-row[data-job-row-id]');
    if (row) return openJobLogs(row.dataset.jobRowId);
  });
  const replBodyEl = document.getElementById('replBody');
  if (replBodyEl) {
    replBodyEl.addEventListener('click', (e) => {
      const logBtn = e.target.closest('button[data-cli-repl-logs]');
      if (logBtn) return openReplLogs(logBtn.dataset.cliReplLogs);
      const stopBtn = e.target.closest('button[data-cli-repl-stop]');
      if (stopBtn) return stopCliReplSession(stopBtn.dataset.cliReplStop, stopBtn);
      const row = e.target.closest('tr.job-row[data-repl-row-key]');
      if (row) return openReplLogs(row.dataset.replRowKey);
    });
  }
  document.getElementById('callsBody').addEventListener('click', (e) => {
    const liveRow = e.target.closest('.call-row[data-live-call-id]');
    if (liveRow) {
      const stIdx = liveRow.dataset.stepIndex ? Number(liveRow.dataset.stepIndex) : null;
      return openLiveCall(
        Number(liveRow.dataset.liveCallId),
        Number.isInteger(stIdx) && stIdx > 0 ? { stepIndex: stIdx } : undefined
      );
    }
    const row = e.target.closest('.call-row[data-call-id]');
    if (row) {
      const rowStepIdx = row.dataset.stepIndex ? Number(row.dataset.stepIndex) : null;
      if (Number.isInteger(rowStepIdx) && rowStepIdx > 0) {
        return openCallDetail(Number(row.dataset.callId), { stepIndex: rowStepIdx });
      }
      const subStep = e.target.closest('.call-batch-subline[data-step-index]');
      const focusIdx = subStep && subStep.dataset.stepIndex ? Number(subStep.dataset.stepIndex) : null;
      openCallDetail(Number(row.dataset.callId), Number.isInteger(focusIdx) && focusIdx > 0 ? { focusStepIndex: focusIdx } : undefined);
    }
  });
  document.addEventListener('click', (e) => {
    const ddTrigger = e.target.closest('.app-dropdown-trigger');
    if (ddTrigger) {
      const dd = ddTrigger.closest('.app-dropdown');
      if (!dd || dd.classList.contains('is-disabled') || ddTrigger.disabled) return;
      const wasOpen = dd.classList.contains('is-open');
      if (typeof closeAllAppDropdowns === 'function') closeAllAppDropdowns(wasOpen ? null : dd);
      if (!wasOpen) {
        dd.classList.remove('is-drop-up');
        dd.classList.add('is-open');
        ddTrigger.setAttribute('aria-expanded', 'true');
        if (typeof window !== 'undefined' && typeof ddTrigger.getBoundingClientRect === 'function') {
          const rect = ddTrigger.getBoundingClientRect();
          const spaceBelow = (window.innerHeight || 800) - rect.bottom;
          if (spaceBelow < 185 && rect.top > spaceBelow) {
            dd.classList.add('is-drop-up');
          }
        }
      } else {
        dd.classList.remove('is-open', 'is-drop-up');
        ddTrigger.setAttribute('aria-expanded', 'false');
      }
      return;
    }
    const ddOpt = e.target.closest('.app-dropdown-option');
    if (ddOpt) {
      const dd = ddOpt.closest('.app-dropdown');
      if (!dd) return;
      const val = ddOpt.dataset?.ddValue ?? ddOpt.getAttribute('data-dd-value') ?? '';
      const selId = dd.dataset?.dropdownFor || dd.getAttribute('data-dropdown-for') || '';
      const sel = (selId && document.getElementById(selId)) || dd.querySelector('select.app-select-native');
      if (sel && !sel.disabled) {
        const changed = sel.value !== val;
        sel.value = val;
        if (typeof syncAppDropdownUi === 'function') syncAppDropdownUi(sel, val);
        if (typeof closeAllAppDropdowns === 'function') closeAllAppDropdowns();
        if (changed) {
          if (sel.id === 'selAgentsMdMode' && typeof changeAgentsMdMode === 'function') {
            changeAgentsMdMode(val);
          } else {
            try {
              sel.dispatchEvent(new Event('change', { bubbles: true }));
            } catch {
              if (typeof sel.onchange === 'function') sel.onchange({ target: sel });
            }
          }
        }
      } else if (typeof closeAllAppDropdowns === 'function') {
        closeAllAppDropdowns();
      }
      return;
    }
    if (!e.target.closest('.app-dropdown') && typeof closeAllAppDropdowns === 'function') {
      closeAllAppDropdowns();
    }
    const wsSwitchItem = e.target.closest('#wsSwitcherMenu button[data-ws-switch]');
    if (wsSwitchItem) {
      const targetWs = wsSwitchItem.dataset.wsSwitch;
      closeWorkspaceSwitcher();
      if (targetWs && targetWs !== selectedWorkspaceId) {
        enterWorkspaceView(targetWs, currentWorkspaceTab);
      }
      return;
    }
    const wsSwitchNew = e.target.closest('#wsSwitcherMenu button[data-ws-switch-new]');
    if (wsSwitchNew) {
      closeWorkspaceSwitcher();
      openNewWorkspaceDashboard();
      return;
    }
    if (wsSwitcherOpen && !e.target.closest('#topbarWsSwitcher')) {
      closeWorkspaceSwitcher();
    }
    if (openTunnelDropdown && !e.target.closest('.tunnel-settings-anchor') && typeof closeTunnelSettingsDropdown === 'function') {
      closeTunnelSettingsDropdown();
    }
    if (typeof openBackendPopover !== 'undefined' && openBackendPopover && !e.target.closest('.backend-popover-anchor') && typeof closeBackendPopover === 'function') {
      closeBackendPopover();
    }
    if (shownToolName && !e.target.closest('#toolHoverCard') && !e.target.closest('#toolDrawerBody [data-tool-hover]')) {
      hideToolHoverCard();
    }
    const revokeDrawerBtn = e.target.closest('#oauthDrawerBody button[data-revoke-client]');
    if (revokeDrawerBtn) return revokeOAuthClient(revokeDrawerBtn.dataset.revokeClient, revokeDrawerBtn, revokeDrawerBtn.dataset.revokeClientWs);
    const chip = e.target.closest('#toolDrawerBody button[data-tool-cat]');
    if (chip) return toggleToolCategory(chip.dataset.toolCat, chip.dataset.catNext === '1');
    const openPresetsBtn = e.target.closest('[data-open-presets]');
    if (openPresetsBtn) { closeToolList(); return openPresetsDrawer(); }
    const toolInfoArea = e.target.closest('#toolDrawerBody .tool-info-area');
    if (toolInfoArea && !e.target.closest('button')) {
      const row = toolInfoArea.closest('[data-tool-hover]');
      if (row && row.dataset.toolHover) {
        if (shownToolName === row.dataset.toolHover) hideToolHoverCard();
        else showToolHoverCard(row.dataset.toolHover, row);
      }
      return;
    }
    const pTestBtn = e.target.closest('#presetsList button[data-preset-test]');
    if (pTestBtn) {
      const idx = pTestBtn.dataset.presetTest.indexOf(':');
      return testPreset(pTestBtn.dataset.presetTest.slice(0, idx), pTestBtn.dataset.presetTest.slice(idx + 1), pTestBtn);
    }
    const pEditBtn = e.target.closest('#presetsList button[data-preset-edit]');
    if (pEditBtn) {
      const idx = pEditBtn.dataset.presetEdit.indexOf(':');
      return editPreset(pEditBtn.dataset.presetEdit.slice(0, idx), pEditBtn.dataset.presetEdit.slice(idx + 1));
    }
    const pDelBtn = e.target.closest('#presetsList button[data-preset-delete]');
    if (pDelBtn) {
      const idx = pDelBtn.dataset.presetDelete.indexOf(':');
      return deletePreset(pDelBtn.dataset.presetDelete.slice(0, idx), pDelBtn.dataset.presetDelete.slice(idx + 1), pDelBtn);
    }
    const pSuggBtn = e.target.closest('#presetSuggestions button[data-preset-suggest]');
    if (pSuggBtn) return addSuggestedPreset(Number(pSuggBtn.dataset.presetSuggest), pSuggBtn);
    const profSelBtn = e.target.closest('#profilesList button[data-profile-select]');
    if (profSelBtn) {
      const targetId = profSelBtn.dataset.profileSelect;
      const selectTarget = () => {
        const st = getProfilesState(lastDashboard);
        const prof = st.profiles && st.profiles[targetId];
        if (prof) {
          loadProfileIntoEditor(prof);
          prevProfilesDrawerKey = '';
          renderProfilesDrawer(lastDashboard, { force: true });
        }
      };
      if (targetId !== selectedProfileEditId && typeof isProfileEditorDirty === 'function' && isProfileEditorDirty()) {
        confirmDiscardUnsavedProfile().then((ok) => { if (ok) selectTarget(); });
        return;
      }
      selectTarget();
      return;
    }
    const profMatClear = e.target.closest('#profileEditorBody button[data-prof-matrix-clear]');
    if (profMatClear && profileEditorDraft && !(profileEditorDraft.builtIn && profileDetailMode !== 'fork')) {
      syncDraftFromEditorInputs();
      profileEditorDraft.toolPolicy = { mode: 'allowlist', tools: [] };
      refreshProfileToolMatrixOnly();
      return;
    }
    const profMatCat = e.target.closest('#profileEditorBody button[data-prof-matrix-cat]');
    if (profMatCat && profileEditorDraft && !(profileEditorDraft.builtIn && profileDetailMode !== 'fork')) {
      syncDraftFromEditorInputs();
      const cat = profMatCat.dataset.profMatrixCat;
      const enable = profMatCat.dataset.profMatrixNext === '1';
      const eligible = getEligibleToolsForDraft(profileEditorDraft, lastDashboard);
      const inCat = eligible.filter(t => (t.category || 'Other') === cat);
      const set = getEffectiveAllowSet(profileEditorDraft, eligible);
      for (const t of inCat) {
        if (enable) set.add(t.name);
        else set.delete(t.name);
      }
      if (eligible.length > 0 && set.size === eligible.length && eligible.every(t => set.has(t.name))) {
        profileEditorDraft.toolPolicy = { mode: 'all_except_disabled', tools: [] };
      } else {
        profileEditorDraft.toolPolicy = { mode: 'allowlist', tools: [...set] };
      }
      refreshProfileToolMatrixOnly();
      return;
    }
    const cliReplLogsBtn = e.target.closest('#profileEditorBody button[data-cli-repl-logs]');
    if (cliReplLogsBtn) return openReplLogs(cliReplLogsBtn.dataset.cliReplLogs);
    const cliReplStopBtn = e.target.closest('#profileEditorBody button[data-cli-repl-stop]');
    if (cliReplStopBtn) return stopCliReplSession(cliReplStopBtn.dataset.cliReplStop, cliReplStopBtn);
    const cliAddBtn = e.target.closest('#profileEditorBody button[data-cli-add]');
    if (cliAddBtn && profileEditorDraft && !(profileEditorDraft.builtIn && profileDetailMode !== 'fork')) {
      syncDraftFromEditorInputs();
      openCliToolDrawer(-1);
      return;
    }
    const cliEditBtn = e.target.closest('#profileEditorBody button[data-cli-edit]');
    if (cliEditBtn && profileEditorDraft && !(profileEditorDraft.builtIn && profileDetailMode !== 'fork')) {
      syncDraftFromEditorInputs();
      const idx = Number(cliEditBtn.dataset.cliEdit);
      openCliToolDrawer(idx);
      return;
    }
    const cliToggleBtn = e.target.closest('#profileEditorBody button[data-cli-toggle]');
    if (cliToggleBtn && profileEditorDraft && !(profileEditorDraft.builtIn && profileDetailMode !== 'fork')) {
      syncDraftFromEditorInputs();
      if (cliToolFormOpen) syncCliToolDraftFromInputs();
      const idx = Number(cliToggleBtn.dataset.cliToggle);
      const entry = (profileEditorDraft.cliTools || [])[idx];
      if (entry) {
        entry.enabled = entry.enabled === false ? true : false;
        const sub = document.getElementById('profCliSubpanel');
        if (sub) sub.innerHTML = renderCliToolsSubpanelInnerHtml(profileEditorDraft, lastDashboard);
        if (typeof syncProfileDirtyUi === 'function') syncProfileDirtyUi();
        setProfileEditorMsg('Toggled "' + entry.identifier + '" — click "Save" to persist.', true);
      }
      return;
    }
    const cliDelBtn = e.target.closest('#profileEditorBody button[data-cli-delete]');
    if (cliDelBtn && profileEditorDraft && !(profileEditorDraft.builtIn && profileDetailMode !== 'fork')) {
      syncDraftFromEditorInputs();
      if (cliToolFormOpen) syncCliToolDraftFromInputs();
      const idx = Number(cliDelBtn.dataset.cliDelete);
      const list = profileEditorDraft.cliTools || [];
      if (idx >= 0 && idx < list.length) {
        const removed = list.splice(idx, 1)[0];
        if (cliToolEditIndex === idx) {
          closeCliToolDrawer();
        } else if (cliToolEditIndex > idx) {
          cliToolEditIndex--;
        }
        const sub = document.getElementById('profCliSubpanel');
        if (sub) sub.innerHTML = renderCliToolsSubpanelInnerHtml(profileEditorDraft, lastDashboard);
        if (typeof syncProfileDirtyUi === 'function') syncProfileDirtyUi();
        setProfileEditorMsg('Removed "' + (removed?.identifier || 'CLI') + '" — click "Save" to persist.', true);
      }
      return;
    }
    const cliBrowseBtn = e.target.closest('#cliToolDrawerBody button[data-cli-browse]');
    if (cliBrowseBtn) return browseCliExecutablePath(cliBrowseBtn);
    const cliModeBtn = e.target.closest('#cliToolDrawerBody button[data-cli-mode]');
    if (cliModeBtn && cliToolDraft) {
      syncCliToolDraftFromInputs();
      cliToolDraft.mode = cliModeBtn.dataset.cliMode || 'oneshot';
      const drawerBody = document.getElementById('cliToolDrawerBody');
      if (drawerBody) {
        drawerBody.querySelectorAll('button[data-cli-mode]').forEach(b => b.classList.toggle('active', b.dataset.cliMode === cliToolDraft.mode));
        const hintEl = document.getElementById('cliModeHint');
        if (hintEl) hintEl.textContent = cliModeHelpText(cliToolDraft.mode);
      }
      return;
    }
    const row = e.target.closest('#consoleViewport [data-console-call]');
    if (row) return openCallDetail(Number(row.dataset.consoleCall));
    const expandBtn = e.target.closest('#callDetailBody button[data-diff-expand], #changedFilesDetailBody button[data-diff-expand]');
    if (expandBtn) {
      const block = expandBtn.closest('.diff-block');
      if (block) block.querySelectorAll('.diff-lines-rest').forEach(el => { el.style.display = 'block'; });
      expandBtn.remove();
      if (block && typeof syncSplitDiffRowHeights === 'function') syncSplitDiffRowHeights(block);
      return;
    }
    const sepBtn = e.target.closest('#callDetailBody button[data-diff-sep], #changedFilesDetailBody button[data-diff-sep]');
    if (sepBtn) {
      const block = sepBtn.closest('.diff-block');
      const sepId = sepBtn.dataset.sepId;
      if (block && sepId) {
        block.querySelectorAll('.diff-sep-wrap[data-sep-id="' + sepId + '"]').forEach(wrap => {
          const hidden = wrap.querySelector('.diff-sep-hidden');
          if (hidden) hidden.style.display = 'block';
          const btn = wrap.querySelector('button[data-diff-sep]');
          if (btn) btn.remove();
        });
        if (typeof syncSplitDiffRowHeights === 'function') syncSplitDiffRowHeights(block);
      }
      return;
    }
    const wrapBtn = e.target.closest('#callDetailBody button[data-diff-wrap], #changedFilesDetailBody button[data-diff-wrap]');
    if (wrapBtn) {
      const block = wrapBtn.closest('.diff-block');
      if (block) {
        const wrapped = block.classList.toggle('is-wrapped');
        wrapBtn.classList.toggle('is-active', wrapped);
        wrapBtn.setAttribute('aria-pressed', wrapped ? 'true' : 'false');
        if (typeof syncSplitDiffRowHeights === 'function') syncSplitDiffRowHeights(block);
      }
      return;
    }
    const collapseBtn = e.target.closest('#callDetailBody button[data-diff-collapse], #changedFilesDetailBody button[data-diff-collapse]');
    if (collapseBtn) {
      const block = collapseBtn.closest('.diff-block');
      if (block) {
        const collapsed = block.classList.toggle('is-collapsed');
        collapseBtn.setAttribute('aria-expanded', collapsed ? 'false' : 'true');
        collapseBtn.title = collapsed ? 'Expand diff' : 'Collapse diff';
        if (!collapsed && typeof syncSplitDiffRowHeights === 'function') syncSplitDiffRowHeights(block);
      }
      return;
    }
    const modeBtn = e.target.closest('#callDetailBody button[data-diff-mode], #changedFilesDetailBody button[data-diff-mode]');
    if (modeBtn) {
      const block = modeBtn.closest('.diff-block');
      const uni = block && block.querySelector('.diff-unified');
      const spl = block && block.querySelector('.diff-split');
      if (uni && spl) {
        const curMode = block.dataset.diffModeCur || (spl.style.display === 'none' ? 'unified' : 'split');
        const showSplit = curMode !== 'split';
        uni.style.display = showSplit ? 'none' : 'block';
        spl.style.display = showSplit ? 'grid' : 'none';
        block.dataset.diffModeCur = showSplit ? 'split' : 'unified';
        modeBtn.textContent = showSplit ? 'Unified' : 'Split';
        if (typeof setPreferredDiffMode === 'function') setPreferredDiffMode(showSplit ? 'split' : 'unified');
        const expBtn = block.querySelector('button[data-diff-expand]');
        if (expBtn) {
          const rest = Number(showSplit ? expBtn.dataset.splitRest : expBtn.dataset.uniRest) || 0;
          const total = Number(showSplit ? expBtn.dataset.splitTotal : expBtn.dataset.uniTotal) || 0;
          if (rest > 0) {
            expBtn.style.display = '';
            expBtn.textContent = 'Show all ' + total + ' lines (+' + rest + ' more)';
          } else {
            expBtn.style.display = 'none';
          }
        }
        if (typeof syncSplitDiffRowHeights === 'function') syncSplitDiffRowHeights(block);
      }
      return;
    }
    const copyTextBtn = e.target.closest('#callDetailBody button[data-copy-text], #changedFilesDetailBody button[data-copy-text]');
    if (copyTextBtn) {
      if (!navigator.clipboard || typeof navigator.clipboard.writeText !== 'function') {
        showToast('Copy failed — clipboard API unavailable.', 'err');
        return;
      }
      navigator.clipboard.writeText(copyTextBtn.dataset.copyText || '').then(() => {
        flashButtonLabel(copyTextBtn, 'Copied!', 1200, false);
      }).catch(() => {
        showToast('Copy failed — clipboard permission denied.', 'err');
      });
      return;
    }
    const copyTaBtn = e.target.closest('#callDetailBody button[data-copy-textarea], #changedFilesDetailBody button[data-copy-textarea], #dispatchOutputPane button[data-copy-textarea]');
    if (copyTaBtn) {
      const detail = copyTaBtn.closest('.detail-row, .tech-detail-block, #dispatchOutputPane, #changedFilesDetailBody');
      const ta = detail && detail.querySelector('textarea');
      if (ta) {
        if (!navigator.clipboard || typeof navigator.clipboard.writeText !== 'function') {
          showToast('Copy failed — clipboard API unavailable.', 'err');
          return;
        }
        navigator.clipboard.writeText(ta.value).then(() => {
          flashButtonLabel(copyTaBtn, 'Copied!', 1200, false);
        }).catch(() => {
          showToast('Copy failed — clipboard permission denied.', 'err');
        });
      }
      return;
    }
    const cfGroupToggle = e.target.closest('#changedFilesList button[data-cf-group-toggle]');
    if (cfGroupToggle && typeof toggleChangedFilesRootGroup === 'function') {
      toggleChangedFilesRootGroup(cfGroupToggle.dataset.cfGroupToggle);
      return;
    }
    const cfSelectBtn = e.target.closest('#changedFilesList button[data-cf-select]');
    if (cfSelectBtn && typeof selectChangedFile === 'function') {
      selectChangedFile(cfSelectBtn.dataset.cfSelect);
      return;
    }
    const cfDiffBtn = e.target.closest('[data-cf-diff]');
    if (cfDiffBtn && typeof openChangedFileDiff === 'function') {
      openChangedFileDiff(cfDiffBtn.dataset.cfDiff);
      return;
    }
    const cfRevBtn = e.target.closest('button[data-cf-revert]');
    if (cfRevBtn && typeof revertChangedFile === 'function') {
      revertChangedFile(cfRevBtn.dataset.cfRevert, cfRevBtn, false);
      return;
    }
    const rerunBtn = e.target.closest('button[data-rerun-tool]');
    if (rerunBtn && typeof openCallInDispatch === 'function') {
      openCallInDispatch(rerunBtn.dataset.rerunTool, rerunBtn.dataset.rerunArgs || '{}');
      return;
    }
    const effRowBtn = e.target.closest('#toolEfficiencyBody button[data-eff-tool], #contextFootprintBody button[data-eff-tool]');
    if (effRowBtn && typeof filterCallsByTool === 'function') {
      filterCallsByTool(effRowBtn.dataset.effTool);
      return;
    }
    const dispHintBtn = e.target.closest('#dispatchArgsPane button.dispatch-hint-btn');
    if (dispHintBtn && typeof toggleDispatchHintPopover === 'function') {
      e.preventDefault();
      toggleDispatchHintPopover(dispHintBtn);
      return;
    }
    if (dispatchHintPinnedBtn && !e.target.closest('#dispatchHintPopover') && typeof hideDispatchHintPopover === 'function') {
      hideDispatchHintPopover({ force: true });
    }
    const dispPresetBtn = e.target.closest('#dispatchPresetsBar button[data-dispatch-preset]');
    if (dispPresetBtn && typeof dispatchQuickPreset === 'function') {
      dispatchQuickPreset(dispPresetBtn.dataset.dispatchPreset);
      return;
    }
    const dispToolBtn = e.target.closest('#dispatchToolList button[data-dispatch-tool]');
    if (dispToolBtn && typeof selectDispatchTool === 'function') {
      selectDispatchTool(dispToolBtn.dataset.dispatchTool);
      return;
    }
    const connCard = e.target.closest('a.connector-card[data-connector-client]');
    if (connCard && typeof handleConnectorCardClick === 'function') {
      handleConnectorCardClick(
        connCard.dataset.connectorClient || connCard.getAttribute('data-connector-client') || '',
        connCard.getAttribute('href') || '',
        e
      );
      return;
    }
  });
  document.addEventListener('input', (e) => {
    const paramInp = e.target && e.target.closest && e.target.closest('#dispatchArgsPane [data-dispatch-param]');
    if (paramInp && typeof updateDispatchFormField === 'function') {
      updateDispatchFormField(paramInp.dataset.dispatchParam, paramInp.value);
    }
  });
  document.addEventListener('change', (e) => {
    const dispSel = e.target && e.target.closest && e.target.closest('#dispatchArgsPane select.app-select-native');
    if (dispSel && typeof updateDispatchFormField === 'function') {
      const fieldWrap = dispSel.closest('[data-dispatch-field-param]');
      const pName = fieldWrap && (fieldWrap.dataset?.dispatchFieldParam || fieldWrap.getAttribute('data-dispatch-field-param'));
      if (pName) updateDispatchFormField(pName, dispSel.value);
      return;
    }
    const cb = e.target.closest('#toolDrawerBody input[data-toggle-tool]');
    if (cb && !cb.disabled) toggleSingleTool(cb.dataset.toggleTool, cb.checked);
    if (e.target && e.target.id === 'cliFormAllowShell' && cliToolDraft) {
      cliToolDraft.allowShellBinary = !!e.target.checked;
    }
    if (e.target && e.target.id === 'profToolAllEligibleCb' && profileEditorDraft && !(profileEditorDraft.builtIn && profileDetailMode !== 'fork')) {
      syncDraftFromEditorInputs();
      const eligible = getEligibleToolsForDraft(profileEditorDraft, lastDashboard);
      if (e.target.checked) {
        profileEditorDraft.toolPolicy = { mode: 'all_except_disabled', tools: [] };
      } else {
        const curSet = getEffectiveAllowSet(profileEditorDraft, eligible);
        profileEditorDraft.toolPolicy = { mode: 'allowlist', tools: [...curSet] };
      }
      refreshProfileToolMatrixOnly();
    }
    const pmCb = e.target.closest('#profileEditorBody input[data-prof-matrix-tool]');
    if (pmCb && profileEditorDraft && !(profileEditorDraft.builtIn && profileDetailMode !== 'fork')) {
      syncDraftFromEditorInputs();
      const eligible = getEligibleToolsForDraft(profileEditorDraft, lastDashboard);
      const set = getEffectiveAllowSet(profileEditorDraft, eligible);
      if (pmCb.checked) set.add(pmCb.dataset.profMatrixTool);
      else set.delete(pmCb.dataset.profMatrixTool);
      if (eligible.length > 0 && set.size === eligible.length && eligible.every(t => set.has(t.name))) {
        profileEditorDraft.toolPolicy = { mode: 'all_except_disabled', tools: [] };
      } else {
        profileEditorDraft.toolPolicy = { mode: 'allowlist', tools: [...set] };
      }
      refreshProfileToolMatrixOnly();
    }
    if (e.target && (e.target.id === 'profEditShellDisabled' || e.target.id === 'profEditReadOnly') && profileEditorDraft && !(profileEditorDraft.builtIn && profileDetailMode !== 'fork')) {
      syncDraftFromEditorInputs();
      refreshProfileToolMatrixOnly();
    } else if (e.target && e.target.closest && e.target.closest('#profileEditorBody') && e.target.id !== 'profToolSearchInput' && profileEditorDraft && !(profileEditorDraft.builtIn && profileDetailMode !== 'fork')) {
      if (typeof syncProfileDirtyUi === 'function') syncProfileDirtyUi();
    }
  });
  document.addEventListener('input', (e) => {
    if (e.target && e.target.id === 'newProfileNameInput') {
      const cnt = document.getElementById('newProfileNameCount');
      if (cnt) cnt.textContent = e.target.value.length + '/' + PROFILE_NAME_MAX_LEN;
    }
    if (e.target && e.target.id === 'newProfileDescInput') {
      const cnt = document.getElementById('newProfileDescCount');
      if (cnt) cnt.textContent = e.target.value.length + '/' + PROFILE_DESC_MAX_LEN;
    }
    if (e.target && e.target.id === 'profEditName') {
      const cnt = document.getElementById('profEditNameCount');
      if (cnt) cnt.textContent = e.target.value.length + '/' + PROFILE_NAME_MAX_LEN;
      const heading = document.getElementById('profileDetailHeading');
      if (heading) heading.textContent = e.target.value.trim() || 'Untitled Profile';
    }
    if (e.target && e.target.id === 'profEditDesc') {
      const cnt = document.getElementById('profEditDescCount');
      if (cnt) cnt.textContent = e.target.value.length + '/' + PROFILE_DESC_MAX_LEN;
    }
    if (e.target && e.target.id === 'profToolSearchInput') {
      profileToolSearch = e.target.value || '';
      const clearBtn = document.getElementById('profToolSearchClearBtn');
      if (clearBtn) clearBtn.style.display = profileToolSearch.length ? 'inline-flex' : 'none';
      refreshProfileToolMatrixOnly();
    } else if (e.target && e.target.closest && e.target.closest('#profileEditorBody') && profileEditorDraft && !(profileEditorDraft.builtIn && profileDetailMode !== 'fork')) {
      if (typeof syncProfileDirtyUi === 'function') syncProfileDirtyUi();
    }
    if (e.target && e.target.id === 'cliFormDefaultArgs') {
      const prev = document.getElementById('cliFormArgsPreview');
      if (prev) prev.innerHTML = renderCliArgsPreviewHtml(e.target.value);
    }
    if (e.target && e.target.id === 'cliFormPath' && cliToolDraft) {
      const prevAllowCb = document.getElementById('cliFormAllowShell');
      if (prevAllowCb) cliToolDraft.allowShellBinary = !!prevAllowCb.checked;
      cliToolDraft.executablePath = e.target.value.trim();
      const warnSlot = document.getElementById('cliShellWarnSlot');
      if (warnSlot) {
        const isShell = isShellBinaryClientPath(cliToolDraft.executablePath);
        const bn = cliToolDraft.executablePath.replace(/\\/g, '/').split('/').pop() || '';
        warnSlot.innerHTML = isShell
          ? '<div class="cli-shell-warn">' +
              '<div><strong>Warning:</strong> <code>' + esc(bn) + '</code> is a general shell interpreter. Allowlisting it bypasses CLI Sandbox restrictions and grants arbitrary command execution.</div>' +
              '<label class="check-pill" style="color:var(--err-text);font-size:11px;">' +
                '<input type="checkbox" id="cliFormAllowShell"' + (cliToolDraft.allowShellBinary ? ' checked' : '') + '>' +
                '<span>I understand the risk and explicitly allow this shell interpreter</span>' +
              '</label>' +
            '</div>'
          : '';
      }
    }
  });

  document.addEventListener('visibilitychange', () => {
    if (document.hidden) {
      if (currentView === 'workspace' && currentWorkspaceTab === 'tool-calls') {
        if (typeof markCallsFeedLeft === 'function') markCallsFeedLeft();
        if (typeof markChangedFilesLeft === 'function') markChangedFilesLeft();
      }
      if (!shouldKeepSseInBackground()) stopDashboardEvents();
    } else {
      tickClock();
      const onCallsFeed = currentView === 'workspace' && currentWorkspaceTab === 'tool-calls' && currentToolCallsSection === 'calls' && !callDetailOpen;
      const onChangedFiles = currentView === 'workspace' && currentWorkspaceTab === 'tool-calls' && currentToolCallsSection === 'changes' && !callDetailOpen;
      if (onCallsFeed && (callsFeedLeftAt > 0 || callsFeedDirtyWhileAway) && typeof onCallsFeedRevisited === 'function') {
        onCallsFeedRevisited({ checkFresh: true });
      } else if (onChangedFiles && (changedFilesLeftAt > 0 || changedFilesDirtyWhileAway) && typeof onChangedFilesRevisited === 'function') {
        onChangedFilesRevisited({ checkFresh: true });
      } else {
        tick();
      }
      startDashboardEvents();
      if (activeDrawerPoll && typeof activeDrawerPoll.poll === 'function') activeDrawerPoll.poll();
    }
  });
  window.addEventListener('pagehide', () => stopDashboardEvents());
  window.addEventListener('beforeunload', () => stopDashboardEvents());

  const attachSplitDiffScrollSync = (rootEl) => {
    if (!rootEl) return;
    rootEl.addEventListener('scroll', (e) => {
      const col = e.target;
      if (!col || !col.classList || !col.classList.contains('diff-split-col')) return;
      const split = col.parentElement;
      if (!split || !split.classList || !split.classList.contains('diff-split') || split._syncingScroll) return;
      const cols = split.querySelectorAll('.diff-split-col');
      if (cols.length !== 2) return;
      const other = cols[0] === col ? cols[1] : cols[0];
      if (!other) return;
      const syncX = other.scrollLeft !== col.scrollLeft;
      const syncY = other.scrollTop !== col.scrollTop;
      if (!syncX && !syncY) return;
      split._syncingScroll = true;
      if (syncX) other.scrollLeft = col.scrollLeft;
      if (syncY) other.scrollTop = col.scrollTop;
      if (typeof requestAnimationFrame === 'function') {
        requestAnimationFrame(() => { split._syncingScroll = false; });
      } else {
        split._syncingScroll = false;
      }
    }, true);
  };
  const callDetailBodyEl = document.getElementById('callDetailBody');
  const changedFilesDetailBodyEl = document.getElementById('changedFilesDetailBody');
  attachSplitDiffScrollSync(callDetailBodyEl);
  attachSplitDiffScrollSync(changedFilesDetailBodyEl);
  if (callDetailBodyEl) {
    callDetailBodyEl.addEventListener('toggle', (e) => {
      const card = e.target;
      if (!card || !card.classList || !card.classList.contains('batch-step-card')) return;
      if (card.open && typeof syncSplitDiffRowHeights === 'function') {
        card.querySelectorAll('.diff-block').forEach(b => syncSplitDiffRowHeights(b));
      }
      if (typeof syncBatchToggleButton === 'function') syncBatchToggleButton();
    }, true);
  }
  if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
    window.addEventListener('resize', () => {
      if (callDetailOpen && typeof syncAllSplitDiffHeights === 'function') syncAllSplitDiffHeights();
    });
  }
  if (typeof initTheme === 'function') initTheme();
  syncNotificationButtonUi();

  applyViewStateToDom();
  try {
    if (!localStorage.getItem('rgmcp-intro-seen')) {
      document.getElementById('introOverlay').style.display = 'flex';
      syncBodyScrollLock();
    }
  } catch (e) {}

  tick();
  tickClock();
  startDashboardEvents();
  // Low-frequency safety poll (25s) catches passive time-based transitions (e.g. idle session expiry)
  setInterval(tick, 25000);
  setInterval(tickClock, 1000);
}
