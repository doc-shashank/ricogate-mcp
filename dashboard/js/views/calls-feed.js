function updateRevertModalSelectionState(opts){
  const listEl = document.getElementById('revertModalList');
  const selCountEl = document.getElementById('revertModalSelCount');
  const confirmBtn = document.getElementById('revertModalConfirmBtn');
  const forceBtn = document.getElementById('revertModalForceBtn');
  const conflictEl = document.getElementById('revertModalConflict');
  if (!listEl) return;
  const cbs = [...listEl.querySelectorAll('input[data-revert-idx]')];
  if (!cbs.length) return;
  const checked = cbs.filter(cb => cb.checked).length;
  if (selCountEl) selCountEl.textContent = checked + ' of ' + cbs.length + ' file' + (cbs.length === 1 ? '' : 's') + ' selected';
  if (!(opts && opts.preserveConflict)) {
    if (conflictEl && conflictEl.style.display !== 'none') {
      conflictEl.style.display = 'none';
      conflictEl.textContent = '';
    }
    if (confirmBtn) confirmBtn.style.display = '';
    if (forceBtn) forceBtn.style.display = 'none';
  }
  if (confirmBtn) {
    confirmBtn.disabled = checked === 0;
    confirmBtn.textContent = checked === cbs.length ? ('Revert All (' + checked + ')') : ('Revert Selected (' + checked + ')');
  }
  if (forceBtn) {
    forceBtn.disabled = checked === 0;
  }
}

function setAllRevertCheckboxes(checked){
  const listEl = document.getElementById('revertModalList');
  if (!listEl) return;
  listEl.querySelectorAll('input[data-revert-idx]').forEach(cb => { cb.checked = !!checked; });
  updateRevertModalSelectionState();
}

function openRevertModal(id){
  const d = (currentCallDetailData && Number(currentCallDetailData.id) === Number(id)) ? currentCallDetailData : null;
  if (!d || !d.canRevert) {
    showToast('No revertible snapshot available for call #' + id, 'warn');
    return;
  }
  activeRevertModalCall = d;
  const overlay = document.getElementById('revertModalOverlay');
  const titleEl = document.getElementById('revertModalTitle');
  const descEl = document.getElementById('revertModalDesc');
  const atomicNoteEl = document.getElementById('revertModalAtomicNote');
  const selectRowEl = document.getElementById('revertModalSelectRow');
  const listEl = document.getElementById('revertModalList');
  const conflictEl = document.getElementById('revertModalConflict');
  const errEl = document.getElementById('revertModalError');
  const confirmBtn = document.getElementById('revertModalConfirmBtn');
  const forceBtn = document.getElementById('revertModalForceBtn');

  const entries = Array.isArray(d.entries) ? d.entries : [];
  const remaining = entries.filter(e => !e.reverted);
  const canPartial = !!d.canPartialRevert && remaining.length > 1;
  const hasMove = entries.some(e => e.kind === 'move');

  if (titleEl) titleEl.textContent = 'Revert Call #' + d.id + ' (' + (d.tool || 'call') + ')';
  if (descEl) {
    descEl.textContent = canPartial
      ? 'Choose which file changes from this call to roll back. Unchecked files will stay untouched and remain revertible.'
      : 'Confirm rolling back the file change' + (remaining.length === 1 ? '' : 's') + ' recorded by this tool call.';
  }
  if (atomicNoteEl) {
    if (hasMove && entries.length > 1) {
      atomicNoteEl.textContent = 'This call includes file move/rename operations, so all entries must be reverted together atomically.';
      atomicNoteEl.style.display = 'block';
    } else {
      atomicNoteEl.style.display = 'none';
    }
  }
  if (selectRowEl) selectRowEl.style.display = canPartial ? 'flex' : 'none';
  if (conflictEl) { conflictEl.style.display = 'none'; conflictEl.textContent = ''; }
  if (errEl) errEl.textContent = '';
  if (forceBtn) { forceBtn.style.display = 'none'; forceBtn.disabled = false; }
  if (confirmBtn) {
    confirmBtn.style.display = '';
    confirmBtn.disabled = false;
    confirmBtn.textContent = canPartial ? ('Revert All (' + remaining.length + ')') : 'Revert Changes';
  }

  if (listEl) {
    if (!entries.length) {
      listEl.innerHTML = '<div class="muted mono" style="font-size:11px;">1 change recorded for call #' + esc(d.id) + '.</div>';
    } else {
      listEl.innerHTML = entries.map(e => {
        const displayPath = e.kind === 'move' ? ((e.dstRel || '?') + ' → ' + (e.srcRel || '?')) : (e.rel || '(file)');
        const badgeText = e.reverted
          ? '<span class="pill info">Reverted</span>'
          : '<span class="revert-entry-action">' + esc(e.actionLabel || 'Restore') + '</span>';
        if (canPartial && !e.reverted) {
          return '<label class="revert-entry-item">' +
            '<span class="revert-entry-left">' +
            '<input type="checkbox" data-revert-idx="' + esc(e.index) + '" checked onchange="updateRevertModalSelectionState()">' +
            '<span class="revert-entry-path" title="' + esc(displayPath) + '">' + esc(displayPath) + '</span>' +
            '</span>' + badgeText + '</label>';
        }
        return '<div class="revert-entry-item' + (e.reverted ? ' is-disabled' : '') + '">' +
          '<span class="revert-entry-left">' +
          '<span class="revert-entry-path" title="' + esc(displayPath) + '">' + esc(displayPath) + '</span>' +
          '</span>' + badgeText + '</div>';
      }).join('');
    }
  }
  if (canPartial) updateRevertModalSelectionState();

  if (overlay) overlay.style.display = 'flex';
  syncBodyScrollLock();
}

function closeRevertModal(){
  activeRevertModalCall = null;
  const overlay = document.getElementById('revertModalOverlay');
  if (overlay) overlay.style.display = 'none';
  syncBodyScrollLock();
}

async function submitRevertModal(force, btn){
  const d = activeRevertModalCall;
  if (!d) return;
  const listEl = document.getElementById('revertModalList');
  const conflictEl = document.getElementById('revertModalConflict');
  const errEl = document.getElementById('revertModalError');
  const confirmBtn = document.getElementById('revertModalConfirmBtn');
  const forceBtn = document.getElementById('revertModalForceBtn');

  let entryIndices = undefined;
  const cbs = listEl ? [...listEl.querySelectorAll('input[data-revert-idx]')] : [];
  if (cbs.length) {
    entryIndices = cbs.filter(cb => cb.checked).map(cb => Number(cb.dataset.revertIdx));
    if (!entryIndices.length) {
      if (errEl) errEl.textContent = 'Select at least one file to revert.';
      return;
    }
  }

  if (errEl) errEl.textContent = '';
  if (btn) btn.disabled = true;
  const origLabel = btn ? btn.textContent : '';
  if (btn) btn.textContent = force ? 'Force Reverting…' : 'Reverting…';
  try {
    const targetWsId = d.workspaceId || selectedWorkspaceId;
    const payload = { id: d.id, force: !!force, workspaceId: targetWsId };
    if (entryIndices) payload.entryIndices = entryIndices;
    const res = await apiFetch('/api/revert-call', {
      method: 'POST',
      json: payload
    });
    const out = await res.json();
    if (res.status === 409 && out.conflict && !force) {
      if (conflictEl) {
        conflictEl.textContent = (out.error || ('One or more files changed after call #' + d.id + '.')) + ' Click "Force Revert" to overwrite current disk contents anyway.';
        conflictEl.style.display = 'block';
      }
      if (confirmBtn) confirmBtn.style.display = 'none';
      if (forceBtn) { forceBtn.style.display = ''; forceBtn.disabled = cbs.length ? (cbs.filter(cb => cb.checked).length === 0) : false; }
      return;
    }
    if (!res.ok || !out.success) {
      const msg = out.error || 'Unknown error';
      if (errEl) errEl.textContent = 'Revert failed: ' + msg;
      showToast('Revert failed: ' + msg, 'err');
      return;
    }
    const callId = d.id;
    closeRevertModal();
    const summaryNote = out.partial
      ? ('Reverted ' + out.revertedCount + '/' + out.totalCount + ' files from call #' + callId)
      : ('Reverted call #' + callId + (Array.isArray(out.details) && out.details.length ? (' (' + out.details.length + ' file' + (out.details.length === 1 ? '' : 's') + ')') : ''));
    showToast(summaryNote, 'ok');
    await tick();
    await openCallDetail(callId, { workspaceId: targetWsId });
  } catch (e) {
    if (errEl) errEl.textContent = 'Revert failed: ' + e.message;
    showToast('Revert failed: ' + e.message, 'err');
  } finally {
    if (btn) { btn.disabled = false; btn.textContent = origLabel; }
  }
}

async function revertCall(id){
  openRevertModal(id);
}

function stopDrawerPoll(){
  if (activeDrawerPoll) {
    clearInterval(activeDrawerPoll.timer);
    activeDrawerPoll = null;
  }
}

function withCallWsQuery(url, wsId){
  const target = wsId || selectedWorkspaceId || 'default';
  const sep = String(url).includes('?') ? '&' : '?';
  return url + sep + 'ws=' + encodeURIComponent(target);
}

const TOOL_CALLS_SECTIONS = [
  ['calls', 'tcRailCalls', 'tcPanelCalls', 'Calls'],
  ['jobs', 'tcRailJobs', 'tcPanelJobs', 'Jobs & REPLs'],
  ['changes', 'tcRailChanges', 'tcPanelChanges', 'Changed Files'],
  ['dispatch', 'tcRailDispatch', 'tcPanelDispatch', 'Dispatch'],
  ['stats', 'tcRailStats', 'tcPanelStats', 'Stats']
];
const VALID_TOOL_CALLS_SECTIONS = new Set(TOOL_CALLS_SECTIONS.map(s => s[0]));

function getToolCallsSectionLabel(section){
  const found = TOOL_CALLS_SECTIONS.find(s => s[0] === section);
  return found ? found[3] : 'Calls';
}

function canAnimateCallsSwap(opts){
  if (opts && opts.immediate) return false;
  if (typeof window === 'undefined' || typeof window.getComputedStyle !== 'function') return false;
  const reduced = typeof window.matchMedia === 'function' && window.matchMedia('(prefers-reduced-motion: reduce)').matches;
  return !reduced;
}

function formatDetailInlineMeta(ms, ts, opts){
  const parts = [];
  if (opts && opts.live) {
    parts.push('<span id="liveDrawerElapsed">' + esc(formatDurationShort(ms ?? 0)) + '</span>');
  } else if (ms != null && isFinite(Number(ms))) {
    parts.push('<span title="' + esc(String(ms) + ' ms') + '">' + esc(formatDurationShort(ms)) + '</span>');
  }
  if (ts) {
    parts.push('<span title="' + esc(formatCallTime(ts)) + '" data-time-ago="' + esc(ts) + '">' + esc(timeAgo(ts)) + '</span>');
  }
  if (!parts.length) return '';
  return '<span class="call-head-inline-meta">' + parts.join('<span class="call-head-dot">·</span>') + '</span>';
}

function syncBatchToggleButton(){
  if (typeof document === 'undefined') return;
  const btn = document.getElementById('callDetailBatchToggleBtn');
  if (!btn) return;
  const body = document.getElementById('callDetailBody');
  if (!callDetailOpen || !body) {
    btn.style.display = 'none';
    return;
  }
  const cards = [...body.querySelectorAll('.batch-step-card')].filter(c => c.style.display !== 'none');
  if (!cards.length) {
    btn.style.display = 'none';
    return;
  }
  const allOpen = cards.every(c => !!(c.open || c.hasAttribute('open')));
  btn.style.display = 'inline-flex';
  btn.dataset.batchToggleMode = allOpen ? 'collapse' : 'expand';
  btn.textContent = allOpen ? 'Collapse all' : 'Expand all';
}

function toggleAllBatchDetailSteps(){
  if (typeof document === 'undefined') return;
  const btn = document.getElementById('callDetailBatchToggleBtn');
  const body = document.getElementById('callDetailBody');
  if (!btn || !body) return;
  const expand = (btn.dataset?.batchToggleMode || btn.getAttribute('data-batch-toggle-mode')) !== 'collapse';
  body.querySelectorAll('.batch-step-card').forEach(card => {
    if (card.style.display === 'none') return;
    card.open = expand;
  });
  if (expand && typeof syncAllSplitDiffHeights === 'function') syncAllSplitDiffHeights();
  syncBatchToggleButton();
}

function isOnToolCallsFeedPage(){
  return currentView === 'workspace'
    && currentWorkspaceTab === 'tool-calls'
    && currentToolCallsSection === 'calls'
    && !(typeof document !== 'undefined' && document.hidden);
}

function markCallsFeedLeft(){
  if (!callsTableHydrated) return;
  if (!callsFeedLeftAt) {
    callsFeedLeftAt = Date.now();
  }
}

function refreshCallsFeedWithLoadingTransition(opts){
  const seq = ++callsFeedRefreshSeq;
  if (callsFeedLoadingTimer) {
    clearTimeout(callsFeedLoadingTimer);
    callsFeedLoadingTimer = null;
  }
  clearCallsRenderQueue();
  callsFeedLeftAt = 0;

  const canAnim = canAnimateCallsSwap(opts) && typeof document !== 'undefined';
  const scrollEl = typeof document !== 'undefined' ? document.getElementById('callsFeedScroll') : null;
  const loadingEl = typeof document !== 'undefined' ? document.getElementById('callsFeedLoading') : null;
  if (!canAnim || !scrollEl || !loadingEl) {
    callsFeedDirtyWhileAway = false;
    callsFeedIsReloading = false;
    if (loadingEl) loadingEl.hidden = true;
    if (scrollEl) scrollEl.classList.remove('is-fading-out', 'is-fading-in');
    if (lastDashboard || latestCallsDashboard) {
      prevCallsKey = '';
      renderCallsTable(lastDashboard || latestCallsDashboard, { flushAll: true, suppressShimmers: true });
    }
    if (typeof tick === 'function' && !(opts && opts.skipTick)) tick();
    return;
  }

  callsFeedIsReloading = true;
  scrollEl.classList.remove('is-fading-in');
  scrollEl.classList.add('is-fading-out');

  callsFeedLoadingTimer = setTimeout(() => {
    callsFeedLoadingTimer = null;
    if (seq !== callsFeedRefreshSeq) return;
    loadingEl.hidden = false;
    const minDwell = new Promise(r => setTimeout(r, 170));
    const fetchFresh = (typeof tick === 'function' && !(opts && opts.skipTick))
      ? Promise.resolve(tick()).catch(() => {})
      : Promise.resolve();
    Promise.all([minDwell, fetchFresh]).then(() => {
      if (seq !== callsFeedRefreshSeq) return;
      callsFeedDirtyWhileAway = false;
      callsFeedIsReloading = false;
      const snap = lastDashboard || latestCallsDashboard;
      if (snap) {
        prevCallsKey = '';
        renderCallsTable(snap, { flushAll: true, suppressShimmers: true });
      }
      loadingEl.hidden = true;
      scrollEl.classList.remove('is-fading-out');
      void scrollEl.offsetWidth;
      scrollEl.classList.add('is-fading-in');
      if (typeof syncScrollFades === 'function') syncScrollFades();
    });
  }, 125);
}

function onCallsFeedRevisited(opts){
  if (!callsFeedLeftAt && !callsFeedDirtyWhileAway && !(opts && opts.forceLoading)) return;
  const shouldShowLoading = callsFeedDirtyWhileAway || !!(opts && opts.forceLoading);
  callsFeedLeftAt = 0;
  if (shouldShowLoading) {
    callsFeedAwaitingReturnTick = false;
    refreshCallsFeedWithLoadingTransition(opts);
  } else if (opts && opts.checkFresh) {
    callsFeedAwaitingReturnTick = true;
    if (typeof tick === 'function') tick();
  }
}

function setToolCallsSection(section){
  const prevSection = currentToolCallsSection;
  const next = VALID_TOOL_CALLS_SECTIONS.has(section) ? section : 'calls';
  if (prevSection === 'calls' && next !== 'calls') {
    markCallsFeedLeft();
  }
  if (prevSection === 'changes' && next !== 'changes' && typeof markChangedFilesLeft === 'function') {
    markChangedFilesLeft();
  }
  currentToolCallsSection = next;
  if (callDetailOpen) {
    closeCallDetail({ skipRestore: true, skipScrollRestore: true, immediate: true });
  }
  if (typeof document === 'undefined') return;
  for (const [key, btnId, panelId] of TOOL_CALLS_SECTIONS) {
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
  if (next === 'calls' && prevSection !== 'calls') {
    onCallsFeedRevisited();
  }
  if (next === 'jobs' && typeof jobsPendingScrollToBottom !== 'undefined' && jobsPendingScrollToBottom) {
    jobsPendingScrollToBottom = false;
    if (typeof scrollJobsCardToBottom === 'function') {
      scrollJobsCardToBottom();
      if (typeof requestAnimationFrame === 'function') {
        requestAnimationFrame(() => scrollJobsCardToBottom());
      }
    }
  }
  if (next === 'changes') {
    if (prevSection !== 'changes' && typeof onChangedFilesRevisited === 'function' && (changedFilesLeftAt > 0 || changedFilesDirtyWhileAway)) {
      onChangedFilesRevisited();
    } else if (lastDashboard && typeof renderChangedFilesCard === 'function') {
      renderChangedFilesCard(lastDashboard, { forceDiff: true });
    }
  }
  if (next === 'dispatch' && lastDashboard && typeof renderDispatchPanel === 'function') {
    renderDispatchPanel(lastDashboard, { forceEditor: true });
  }
  if (next === 'stats' && lastDashboard) {
    if (typeof renderContextFootprint === 'function') renderContextFootprint(lastDashboard);
    if (typeof renderToolEfficiency === 'function') renderToolEfficiency(lastDashboard);
  }
  if (typeof syncScrollFades === 'function') syncScrollFades();
}

function getNavigableCallEntries(){
  const d = lastDashboard;
  if (!d) return [];
  const activeCalls = expandBatchReadFeedCalls(Array.isArray(d.inFlightCalls) ? d.inFlightCalls : [], true);
  const recentCalls = expandBatchReadFeedCalls(Array.isArray(d.recentCalls) ? d.recentCalls : [], false);
  const filteredActive = filterRecentCalls(activeCalls.map(c => ({ ...c, ok: c.running ? true : c.ok })), callsFilterMode, callsSearchQuery);
  const filteredDone = filterRecentCalls(recentCalls, callsFilterMode, callsSearchQuery);
  const out = [];
  const seen = new Set();
  for (const c of filteredActive) {
    if (!c || c.id == null) continue;
    const key = c._flatKey || String(c.id);
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({
      id: (c._flatBatchStep || c._flatFileEntry) ? c._parentCallId : c.id,
      stepIndex: c._flatBatchStep ? c._stepIndex : null,
      live: true,
      workspaceId: c.workspaceId || selectedWorkspaceId
    });
  }
  for (const c of filteredDone) {
    if (!c || c.id == null) continue;
    const key = c._flatKey || String(c.id);
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({
      id: (c._flatBatchStep || c._flatFileEntry) ? c._parentCallId : c.id,
      stepIndex: c._flatBatchStep ? c._stepIndex : null,
      live: false,
      workspaceId: c.workspaceId || selectedWorkspaceId
    });
  }
  return out;
}

function syncCallDetailNav(){
  if (typeof document === 'undefined') return;
  const navEl = document.getElementById('callDetailNav');
  const posEl = document.getElementById('callDetailNavPos');
  const prevBtn = document.getElementById('callDetailPrevBtn');
  const nextBtn = document.getElementById('callDetailNextBtn');
  if (!navEl) return;
  if (!callDetailOpen || (callDetailKind !== 'call' && callDetailKind !== 'live-call')) {
    navEl.style.display = 'none';
    return;
  }
  const entries = getNavigableCallEntries();
  const targetStep = callDetailStepIndex != null ? Number(callDetailStepIndex) : null;
  const idx = entries.findIndex(e => String(e.id) === String(callDetailTargetId) && (e.stepIndex ?? null) === targetStep);
  if (entries.length < 2 || idx < 0) {
    navEl.style.display = 'none';
    return;
  }
  navEl.style.display = 'inline-flex';
  if (posEl) posEl.textContent = (idx + 1) + ' / ' + entries.length;
  if (prevBtn) prevBtn.disabled = idx <= 0;
  if (nextBtn) nextBtn.disabled = idx >= entries.length - 1;
}

function stepCallDetail(delta){
  if (!callDetailOpen || (callDetailKind !== 'call' && callDetailKind !== 'live-call')) return;
  const entries = getNavigableCallEntries();
  const targetStep = callDetailStepIndex != null ? Number(callDetailStepIndex) : null;
  const idx = entries.findIndex(e => String(e.id) === String(callDetailTargetId) && (e.stepIndex ?? null) === targetStep);
  if (idx < 0) return;
  const nextIdx = idx + Number(delta || 0);
  if (nextIdx < 0 || nextIdx >= entries.length) return;
  const target = entries[nextIdx];
  const stepOpts = {
    workspaceId: target.workspaceId,
    ...(target.stepIndex != null ? { stepIndex: target.stepIndex } : {})
  };
  if (target.live) openLiveCall(target.id, stepOpts);
  else openCallDetail(target.id, stepOpts);
}

function enterCallDetailStage(kind, targetId, opts){
  if (typeof document === 'undefined') return;
  if (callDetailTransitionTimer) {
    clearTimeout(callDetailTransitionTimer);
    callDetailTransitionTimer = null;
  }
  if (typeof isDrawerOpen === 'function' && isDrawerOpen('consoleDrawer') && typeof closeConsoleDrawer === 'function') {
    closeConsoleDrawer();
  }
  if (currentView === 'workspace' && currentWorkspaceTab !== 'tool-calls' && typeof setWorkspaceTab === 'function') {
    setWorkspaceTab('tool-calls');
  }
  const wasOpen = !!callDetailOpen;
  if (!wasOpen) {
    callDetailReturnSection = (opts && opts.returnSection && VALID_TOOL_CALLS_SECTIONS.has(opts.returnSection))
      ? opts.returnSection
      : (VALID_TOOL_CALLS_SECTIONS.has(currentToolCallsSection) ? currentToolCallsSection : 'calls');
    const callsScroll = document.querySelector('#callsCard .scroll-box');
    callDetailSavedScrollTop = callsScroll ? (callsScroll.scrollTop || 0) : 0;
  }
  callDetailOpen = true;
  callDetailKind = kind;
  callDetailTargetId = targetId;
  callDetailStepIndex = (opts && opts.stepIndex != null) ? Number(opts.stepIndex) : null;

  const backBtn = document.getElementById('callDetailBackBtn');
  if (backBtn) {
    const retLbl = getToolCallsSectionLabel(callDetailReturnSection);
    backBtn.title = 'Back to ' + retLbl + ' (Esc)';
    backBtn.setAttribute('aria-label', 'Back to ' + retLbl);
  }
  const batchTogBtn = document.getElementById('callDetailBatchToggleBtn');
  if (batchTogBtn) batchTogBtn.style.display = 'none';

  for (const [key, btnId, panelId] of TOOL_CALLS_SECTIONS) {
    const isRet = key === callDetailReturnSection;
    const btn = document.getElementById(btnId);
    if (btn) {
      btn.classList.toggle('is-active', isRet);
      btn.setAttribute('aria-selected', isRet ? 'true' : 'false');
    }
    const panel = document.getElementById(panelId);
    if (panel) {
      const showPanel = key === 'calls';
      panel.classList.toggle('is-active', showPanel);
      panel.hidden = !showPanel;
    }
  }
  const callsCard = document.getElementById('callsCard');
  const feedView = document.getElementById('callsFeedView');
  const view = document.getElementById('callDetailView');

  const commitShowDetail = () => {
    if (callsCard) callsCard.classList.add('is-detail');
    if (feedView) {
      feedView.classList.remove('is-fading-out', 'is-fading-in');
      feedView.hidden = true;
    }
    if (view) {
      view.classList.remove('is-fading-out');
      view.hidden = false;
      view.classList.remove('is-active');
      void view.offsetWidth;
      view.classList.add('is-active');
      view.setAttribute('aria-hidden', 'false');
    }
  };

  commitShowDetail();
  syncCallDetailNav();
}

function syncSplitDiffRowHeights(block){
  if (typeof document === 'undefined' || !block) return;
  const spl = block.querySelector('.diff-split');
  if (!spl) return;
  const cols = spl.querySelectorAll('.diff-split-col');
  if (cols.length !== 2) return;
  const leftRows = cols[0].querySelectorAll('.diff-split-row[data-split-row]');
  const rightRows = cols[1].querySelectorAll('.diff-split-row[data-split-row]');
  const n = Math.min(leftRows.length, rightRows.length);
  const isSplitMode = (block.dataset?.diffModeCur || block.getAttribute('data-diff-mode-cur')) === 'split';
  const isWrappedSplit = block.classList.contains('is-wrapped') && isSplitMode && !block.classList.contains('is-collapsed');
  for (let i = 0; i < n; i++) {
    leftRows[i].style.minHeight = '';
    rightRows[i].style.minHeight = '';
  }
  if (!isWrappedSplit) return;
  for (let i = 0; i < n; i++) {
    const lh = leftRows[i].offsetHeight || 0;
    const rh = rightRows[i].offsetHeight || 0;
    const maxH = Math.max(lh, rh);
    if (maxH > 0) {
      leftRows[i].style.minHeight = maxH + 'px';
      rightRows[i].style.minHeight = maxH + 'px';
    }
  }
}

function syncCallDetailFlushDiff(body){
  if (!body || !body.classList) return;
  const hasFlush = typeof body.querySelector === 'function'
    ? !!body.querySelector('.edit-diff-card-view')
    : (typeof body.innerHTML === 'string' && body.innerHTML.includes('data-edit-diff-view="1"'));
  body.classList.toggle('has-flush-diff', hasFlush);
}

function syncAllSplitDiffHeights(){
  if (typeof document === 'undefined') return;
  for (const id of ['callDetailBody', 'changedFilesDetailBody']) {
    const body = document.getElementById(id);
    if (body) body.querySelectorAll('.diff-block').forEach(b => syncSplitDiffRowHeights(b));
  }
}

function renderCallDetailTechToggleBtn(isActive){
  const active = !!isActive;
  return '<button type="button" id="callDetailTechBtn" class="btn call-head-tech-btn' + (active ? ' is-active' : '') + '" aria-pressed="' + (active ? 'true' : 'false') + '" title="' + (active ? 'Switch back to formatted call view' : 'View raw technical details (metadata, JSON arguments, raw response)') + '" onclick="toggleCallDetailTechnicalView()">' + (active ? 'Friendly' : 'Technical') + '</button>';
}

function applyCallDetailViewMode(){
  if (typeof document === 'undefined' || !currentCallDetailViewState) return;
  const body = document.getElementById('callDetailBody');
  if (!body) return;
  const isTech = callDetailViewMode === 'technical';
  body.innerHTML = isTech
    ? (currentCallDetailViewState.technicalHtml || '')
    : (currentCallDetailViewState.friendlyHtml || currentCallDetailViewState.technicalHtml || '');
  if (isTech) {
    if (body.classList) body.classList.remove('has-flush-diff');
  } else {
    syncCallDetailFlushDiff(body);
  }
  const btn = document.getElementById('callDetailTechBtn');
  if (btn) {
    btn.classList.toggle('is-active', isTech);
    btn.setAttribute('aria-pressed', isTech ? 'true' : 'false');
    btn.textContent = isTech ? 'Friendly' : 'Technical';
    btn.title = isTech
      ? 'Switch back to formatted call view'
      : 'View raw technical details (metadata, JSON arguments, raw response)';
  }
  syncBatchToggleButton();
  if (!isTech) {
    if (typeof requestAnimationFrame === 'function') {
      requestAnimationFrame(() => syncAllSplitDiffHeights());
    } else {
      syncAllSplitDiffHeights();
    }
  }
}

function toggleCallDetailTechnicalView(){
  if (!currentCallDetailViewState) return;
  callDetailViewMode = callDetailViewMode === 'technical' ? 'friendly' : 'technical';
  applyCallDetailViewMode();
}

async function openLiveCall(id, opts){
  stopDrawerPoll();
  const seq = ++callDrawerOpenSeq;
  const reqWsId = (opts && opts.workspaceId) || '';
  const reqStepIndex = (opts && opts.stepIndex != null) ? Number(opts.stepIndex) : null;
  enterCallDetailStage('live-call', id, {
    returnSection: (opts && opts.returnSection) || 'calls',
    stepIndex: reqStepIndex
  });
  const titleEl = document.getElementById('callDetailTitle');
  const headActions = document.getElementById('callDetailHeadActions');
  const headMeta = document.getElementById('callDetailHeaderMeta');
  const body = document.getElementById('callDetailBody');
  if (titleEl) titleEl.innerHTML = '<span class="muted mono" style="font-size:12px;">Loading live output…</span>';
  if (headActions) headActions.innerHTML = '';
  if (headMeta) headMeta.innerHTML = '';
  if (body) {
    if (body.classList) body.classList.remove('has-flush-diff');
    body.innerHTML = '';
  }
  try {
    const r = await apiFetch(withCallWsQuery('/api/call-details?id=' + encodeURIComponent(id), reqWsId));
    if (seq !== callDrawerOpenSeq) return;
    const d = await r.json();
    if (seq !== callDrawerOpenSeq) return;
    if (!r.ok) throw new Error(d.error || 'Not found');
    const resolvedWsId = d.workspaceId || reqWsId || selectedWorkspaceId;
    if (d.detachedJobId) return openJobLogs(d.detachedJobId, resolvedWsId);
    if (!d.running) return openCallDetail(id, { workspaceId: resolvedWsId, ...(reqStepIndex != null ? { stepIndex: reqStepIndex } : {}) });

    let parsedArgs = null;
    try { parsedArgs = JSON.parse(d.args || '{}'); } catch (e) {}
    const labels = (lastDashboard && lastDashboard.toolLabels) || {};
    const isFlatLiveStep = reqStepIndex != null && (d.tool === 'batch_read' || d.tool === 'batch');
    const findLiveStep = (payload) => {
      const liveArr = Array.isArray(payload && payload.liveSteps) ? payload.liveSteps : [];
      const found = liveArr.find(s => s && Number(s.index) === reqStepIndex);
      if (found) return found;
      const planned = Array.isArray(parsedArgs && parsedArgs.calls) ? parsedArgs.calls[reqStepIndex - 1] : null;
      return planned ? { index: reqStepIndex, tool: planned.tool, running: true, status: 'running', argsObj: planned.arguments || {} } : null;
    };

    if (isFlatLiveStep) {
      const st = findLiveStep(d);
      const stTool = (st && st.tool) || d.tool;
      const stCanonical = labels[stTool] || stTool;
      const stRunning = !st || !!(st.running || st.status === 'running');
      if (titleEl) {
        titleEl.innerHTML =
          toolIconSvg(stTool, (!stRunning && st && st.ok === false) ? 'ico-err' : '') +
          '<strong class="call-head-name" title="' + esc(stCanonical) + '">' + esc(stCanonical) + '</strong>' +
          formatDetailInlineMeta(stRunning ? (d.elapsedMs ?? 0) : st.ms, d.ts, { live: stRunning });
      }
      const stArgs = (st && (st.argsObj || st.args)) || {};
      const stArgsStr = JSON.stringify(stArgs);
      const structured = !isBatchToolName(stTool) ? renderStructuredArgs(stTool, stArgs, st?.meta || null) : '';
      const fallbackSummaryHtml = (!structured && st && st.summary) ? detailRow('Summary', st.summary) : '';
      const errHtml = (st && !stRunning && st.ok === false && st.error) ? detailTextareaRow('Error', st.error, { variant: 'err', wrap: true, copyable: true }) : '';
      const friendlyHtml = errHtml + fallbackSummaryHtml + structured;
      const technicalHtml = renderTechnicalDetailsPanel({ ...d, args: stArgsStr }, {
        showRawJson: true,
        rawError: (st && !stRunning && st.ok === false && st.error) ? String(st.error) : '',
        extraMetaItems: [{ k: 'Batch Call', v: 'batch_read #' + d.id + ' (step ' + reqStepIndex + ')' }]
      });
      callDetailViewMode = friendlyHtml.trim() ? 'friendly' : 'technical';
      currentCallDetailViewState = { friendlyHtml, technicalHtml, isLive: true };
      if (headActions) headActions.innerHTML = renderCallDetailTechToggleBtn(callDetailViewMode === 'technical');
      if (headMeta) {
        headMeta.innerHTML = stRunning
          ? '<div class="call-head-meta"><span class="pill run" id="liveDrawerStatus">' + spinnerIconSvg() + '<span>running</span></span></div>'
          : (st && st.ok === false ? '<div class="call-head-meta"><span class="pill err">ERROR</span></div>' : '');
      }
      applyCallDetailViewMode();
      syncCallDetailNav();
      let inFlight = false;
      const poll = async () => {
        if (seq !== callDrawerOpenSeq || document.hidden || inFlight || !activeDrawerPoll || activeDrawerPoll.kind !== 'live-call' || activeDrawerPoll.targetId !== id) return;
        inFlight = true;
        try {
          const pr = await apiFetch(withCallWsQuery('/api/call-details?id=' + encodeURIComponent(id), resolvedWsId));
          if (seq !== callDrawerOpenSeq || !activeDrawerPoll || activeDrawerPoll.kind !== 'live-call' || activeDrawerPoll.targetId !== id) return;
          const pd = await pr.json();
          if (seq !== callDrawerOpenSeq || !activeDrawerPoll || activeDrawerPoll.kind !== 'live-call' || activeDrawerPoll.targetId !== id) return;
          if (!pr.ok) { stopDrawerPoll(); return; }
          const nextWsId = pd.workspaceId || resolvedWsId;
          if (!pd.running) { stopDrawerPoll(); return openCallDetail(id, { workspaceId: nextWsId, stepIndex: reqStepIndex }); }
          const elEl = document.getElementById('liveDrawerElapsed');
          if (elEl) elEl.textContent = formatDurationShort(pd.elapsedMs ?? 0);
        } catch {} finally {
          inFlight = false;
        }
      };
      activeDrawerPoll = { kind: 'live-call', targetId: id, poll, timer: setInterval(poll, 600) };
      return;
    }

    const canonicalName = labels[d.tool] || d.tool;
    if (titleEl) {
      titleEl.innerHTML =
        toolIconSvg(d.tool) +
        '<strong class="call-head-name" title="' + esc(canonicalName) + '">' + esc(canonicalName) + '</strong>' +
        formatDetailInlineMeta(d.elapsedMs ?? 0, d.ts, { live: true });
    }
    if (headActions) headActions.innerHTML = renderCallDetailTechToggleBtn(false);
    if (headMeta) {
      headMeta.innerHTML =
        '<div class="call-head-meta">' +
        '<span class="pill run" id="liveDrawerStatus">' + spinnerIconSvg() + '<span>running</span></span>' +
        '</div>';
    }

    const isLiveBatch = isBatchToolName(d.tool);
    const makeLiveBatchKey = (payload) => {
      const steps = Array.isArray(payload && payload.liveSteps) ? payload.liveSteps : [];
      return String(payload && payload.totalSteps != null ? payload.totalSteps : '') + '|' +
        steps.map(s => [
          s?.index ?? '',
          batchStepStateCode(s),
          s?.ms ?? '',
          s?.offsetMs ?? '',
          s?.error ? '1' : '0'
        ].join(':')).join(',');
    };
    const renderLiveBatchHtml = (payload, preservedOpenIndices) => {
      const liveSteps = Array.isArray(payload && payload.liveSteps) ? payload.liveSteps : [];
      const totalSteps = (payload && payload.totalSteps != null)
        ? Number(payload.totalSteps)
        : (Array.isArray(parsedArgs && parsedArgs.calls) ? parsedArgs.calls.length : liveSteps.length);
      return renderStructuredArgs(d.tool, parsedArgs, {
        mode: (parsedArgs && parsedArgs.mode) || 'parallel_reads',
        totalCount: totalSteps
      }, {
        isLive: true,
        liveSteps,
        totalSteps,
        elapsedMs: (payload && payload.elapsedMs) ?? 0,
        preservedOpenIndices
      });
    };
    let liveBatchKey = isLiveBatch ? makeLiveBatchKey(d) : '';
    const structured = isLiveBatch
      ? ('<div id="liveBatchStepsContainer">' + renderLiveBatchHtml(d, null) + '</div>')
      : renderStructuredArgs(d.tool, parsedArgs, null);
    const fallbackSummaryHtml = (!structured && d.summary) ? detailRow('Summary', d.summary) : '';
    let lastOutput = d.output || '';
    const liveLogRows = isLiveBatch ? 6 : 14;
    const friendlyHtml =
      fallbackSummaryHtml +
      structured +
      '<div class="detail-row">' +
      '<div class="detail-head-row"><div class="k">Live Output</div><button type="button" class="copy-mini" data-copy-textarea="1">Copy</button></div>' +
      '<div class="v"><textarea id="liveLogOutput" class="detail-textarea mono wrap" readonly rows="' + liveLogRows + '" spellcheck="false">' +
      esc(lastOutput || '(waiting for output…)') + '</textarea></div></div>';
    const technicalHtml = renderTechnicalDetailsPanel(d, {
      showRawJson: true,
      rawResponse: lastOutput || ''
    });
    callDetailViewMode = 'friendly';
    currentCallDetailViewState = { friendlyHtml, technicalHtml, isLive: true };
    applyCallDetailViewMode();

    const initTa = document.getElementById('liveLogOutput');
    if (initTa) initTa.scrollTop = initTa.scrollHeight;

    let inFlight = false;
    const poll = async () => {
      if (seq !== callDrawerOpenSeq || document.hidden || inFlight || !activeDrawerPoll || activeDrawerPoll.kind !== 'live-call' || activeDrawerPoll.targetId !== id) return;
      inFlight = true;
      try {
        const pr = await apiFetch(withCallWsQuery('/api/call-details?id=' + encodeURIComponent(id), resolvedWsId));
        if (seq !== callDrawerOpenSeq || !activeDrawerPoll || activeDrawerPoll.kind !== 'live-call' || activeDrawerPoll.targetId !== id) return;
        const pd = await pr.json();
        if (seq !== callDrawerOpenSeq || !activeDrawerPoll || activeDrawerPoll.kind !== 'live-call' || activeDrawerPoll.targetId !== id) return;
        if (!pr.ok) { stopDrawerPoll(); return; }
        const nextWsId = pd.workspaceId || resolvedWsId;
        if (pd.detachedJobId) { stopDrawerPoll(); return openJobLogs(pd.detachedJobId, nextWsId); }
        if (!pd.running) { stopDrawerPoll(); return openCallDetail(id, { workspaceId: nextWsId }); }
        const elEl = document.getElementById('liveDrawerElapsed');
        if (elEl) elEl.textContent = formatDurationShort(pd.elapsedMs ?? 0);
        if (isLiveBatch) {
          const nextBatchKey = makeLiveBatchKey(pd);
          const container = document.getElementById('liveBatchStepsContainer');
          if (container && nextBatchKey !== liveBatchKey) {
            const preservedOpen = new Set();
            container.querySelectorAll('.batch-step-card').forEach(card => {
              if (card.open || card.hasAttribute('open')) {
                const idx = Number(card.dataset?.stepIndex || card.getAttribute('data-step-index'));
                if (Number.isInteger(idx) && idx > 0) preservedOpen.add(idx);
              }
            });
            liveBatchKey = nextBatchKey;
            container.innerHTML = renderLiveBatchHtml(pd, preservedOpen);
            syncBatchToggleButton();
          }
        }
        const nextOut = pd.output || '';
        if (nextOut !== lastOutput) {
          lastOutput = nextOut;
          const ta = document.getElementById('liveLogOutput');
          if (ta) {
            const nearBottom = (ta.scrollHeight - ta.scrollTop - ta.clientHeight) < 24;
            ta.value = nextOut || '(waiting for output…)';
            if (nearBottom) ta.scrollTop = ta.scrollHeight;
          }
        }
      } catch {} finally {
        inFlight = false;
      }
    };
    activeDrawerPoll = {
      kind: 'live-call',
      targetId: id,
      poll,
      timer: setInterval(poll, 600)
    };
  } catch (e) {
    if (seq !== callDrawerOpenSeq) return;
    if (titleEl) titleEl.innerHTML = '<span class="pill err">Error</span>';
    if (headActions) headActions.innerHTML = '';
    if (headMeta) headMeta.innerHTML = '';
    body.innerHTML = detailTextareaRow('Details', e.message, { variant: 'err', wrap: true });
    syncBatchToggleButton();
  }
}

async function openCallDetail(id, opts){
  stopDrawerPoll();
  const seq = ++callDrawerOpenSeq;
  const reqWsId = (opts && opts.workspaceId) || '';
  const reqStepIndex = (opts && opts.stepIndex != null) ? Number(opts.stepIndex) : null;
  currentCallDetailData = null;
  enterCallDetailStage('call', id, {
    returnSection: (opts && opts.returnSection) || 'calls',
    stepIndex: reqStepIndex
  });
  const titleEl = document.getElementById('callDetailTitle');
  const headActions = document.getElementById('callDetailHeadActions');
  const headMeta = document.getElementById('callDetailHeaderMeta');
  const body = document.getElementById('callDetailBody');
  if (titleEl) titleEl.innerHTML = '<span class="muted mono" style="font-size:12px;">Loading…</span>';
  if (headActions) headActions.innerHTML = '';
  if (headMeta) headMeta.innerHTML = '';
  if (body) {
    if (body.classList) body.classList.remove('has-flush-diff');
    body.innerHTML = '';
  }
  try {
    const r = await apiFetch(withCallWsQuery('/api/call-details?id=' + encodeURIComponent(id), reqWsId));
    if (seq !== callDrawerOpenSeq) return;
    const d = await r.json();
    if (seq !== callDrawerOpenSeq) return;
    if (!r.ok) throw new Error(d.error || 'Not found');
    const resolvedWsId = d.workspaceId || reqWsId || selectedWorkspaceId;
    if (d.running) return openLiveCall(id, { workspaceId: resolvedWsId, ...(reqStepIndex != null ? { stepIndex: reqStepIndex } : {}) });
    currentCallDetailData = { ...d, workspaceId: resolvedWsId };

    const labels = (lastDashboard && lastDashboard.toolLabels) || {};

    if (reqStepIndex != null && Array.isArray(d.meta?.steps)) {
      const step = d.meta.steps.find(s => s && Number(s.index) === reqStepIndex);
      if (step) {
        const stepTool = step.tool || d.tool;
        const stepCanonical = labels[stepTool] || stepTool;
        const stepOk = !step.skipped && step.ok !== false;
        const stepArgs = (step.args && typeof step.args === 'object') ? step.args : {};
        const stepArgsStr = JSON.stringify(stepArgs);
        let stepOutput = typeof step.output === 'string' ? step.output : '';
        if (!stepOutput && stepOk && typeof d.result === 'string' && d.result) {
          const parsedFallbacks = parseBatchStepOutputs(d.result);
          stepOutput = parsedFallbacks[reqStepIndex] || '';
        }
        if (titleEl) {
          titleEl.innerHTML =
            toolIconSvg(stepTool, stepOk ? '' : 'ico-err') +
            '<strong class="call-head-name" title="' + esc(stepCanonical) + '">' + esc(stepCanonical) + '</strong>' +
            formatDetailInlineMeta(step.ms, d.ts);
        }
        const structured = !isBatchToolName(stepTool)
          ? renderStructuredArgs(stepTool, stepArgs, step.meta, { ok: stepOk, result: stepOutput })
          : '';
        const resultHtml = stepOk && stepOutput
          ? renderToolResult({ ok: true, tool: stepTool, meta: step.meta, result: stepOutput })
          : '';
        const errorHtml = stepOk ? '' : detailTextareaRow('Error', step.error || '(no error message)', { variant: 'err', wrap: true, copyable: true });
        const fallbackSummaryHtml = (!structured && step.summary) ? detailRow('Summary', step.summary) : '';
        const totalSteps = d.meta.totalCount || d.meta.steps.length;
        const friendlyHtml = errorHtml + fallbackSummaryHtml + structured + resultHtml;
        const technicalHtml = renderTechnicalDetailsPanel({
          ...d,
          ms: step.ms,
          args: stepArgsStr
        }, {
          showRawJson: true,
          rawError: stepOk ? '' : String(step.error || ''),
          rawResponse: stepOutput || '',
          extraMetaItems: [{ k: 'Batch Call', v: (d.tool || 'batch_read') + ' #' + d.id + ' (step ' + step.index + '/' + totalSteps + ')' }]
        });
        callDetailViewMode = friendlyHtml.trim() ? 'friendly' : 'technical';
        currentCallDetailViewState = { friendlyHtml, technicalHtml, isLive: false };
        if (headActions) {
          headActions.innerHTML =
            '<button type="button" class="btn call-head-rerun-btn" data-rerun-tool="' + esc(stepTool) + '" data-rerun-args="' + esc(stepArgsStr) + '" title="Load this call into Manual Dispatch">Re-run</button>' +
            renderCallDetailTechToggleBtn(callDetailViewMode === 'technical');
        }
        if (headMeta) {
          headMeta.innerHTML = stepOk ? '' : '<div class="call-head-meta"><span class="pill err">ERROR</span></div>';
        }
        applyCallDetailViewMode();
        syncCallDetailNav();
        return;
      }
    }

    const canonicalName = labels[d.tool] || d.tool;
    if (titleEl) {
      titleEl.innerHTML =
        toolIconSvg(d.tool, d.ok ? '' : 'ico-err') +
        '<strong class="call-head-name" title="' + esc(canonicalName) + '">' + esc(canonicalName) + '</strong>' +
        formatDetailInlineMeta(d.ms, d.ts);
    }
    let parsedArgs = null;
    try { parsedArgs = JSON.parse(d.args || '{}'); } catch (e) {}
    const structured = renderStructuredArgs(d.tool, parsedArgs, d.meta, {
      ok: d.ok,
      reverted: !!d.reverted,
      entries: d.entries,
      result: d.result || '',
      totalMs: d.ms,
      focusStepIndex: (opts && opts.focusStepIndex != null) ? opts.focusStepIndex : null
    });
    const resultHtml = renderToolResult(d);
    const errorHtml = d.ok ? '' : detailTextareaRow('Error', d.error || '(no error message)', { variant: 'err', wrap: true, copyable: true });
    const fallbackSummaryHtml = (!structured && d.summary) ? detailRow('Summary', d.summary) : '';
    const friendlyHtml = errorHtml + fallbackSummaryHtml + structured + resultHtml;
    const technicalHtml = renderTechnicalDetailsPanel(d, {
      showRawJson: true,
      rawError: d.ok ? '' : String(d.error || ''),
      rawResponse: d.result ? String(d.result) : ''
    });
    callDetailViewMode = friendlyHtml.trim() ? 'friendly' : 'technical';
    currentCallDetailViewState = { friendlyHtml, technicalHtml, isLive: false };

    if (headActions) {
      const actionParts = [
        '<button type="button" class="btn call-head-rerun-btn" data-rerun-tool="' + esc(d.tool || '') + '" data-rerun-args="' + esc(d.args || '{}') + '" title="Load this call into Manual Dispatch">Re-run</button>',
        renderCallDetailTechToggleBtn(callDetailViewMode === 'technical')
      ];
      if (d.reverted) {
        const revTitle = d.revertedAt ? ('Reverted ' + formatCallTime(d.revertedAt)) : 'Reverted';
        actionParts.push('<span class="pill info call-head-rev-badge" title="' + esc(revTitle) + '">Reverted</span>');
      } else if (d.canRevert) {
        const remainingCnt = Math.max(0, (d.totalEntryCount || 0) - (d.revertedCount || 0));
        const btnLabel = d.partialReverted
          ? ('Revert (' + remainingCnt + ')')
          : (d.canPartialRevert ? ('Revert (' + d.totalEntryCount + ')') : 'Revert');
        const btnTitle = d.partialReverted
          ? ('Partially reverted (' + d.revertedCount + '/' + d.totalEntryCount + ') — click to revert remaining ' + remainingCnt)
          : (d.canPartialRevert ? ('Choose files to revert (' + d.totalEntryCount + ' total)') : 'Revert this change');
        actionParts.push('<button type="button" class="btn btn-danger-ghost call-head-revert-btn" title="' + esc(btnTitle) + '" onclick="revertCall(' + d.id + ', this)">' + esc(btnLabel) + '</button>');
      }
      headActions.innerHTML = actionParts.join('');
    }
    if (headMeta) {
      const metaBits = [];
      if (!d.ok) metaBits.push('<span class="pill err">ERROR</span>');
      if (!d.reverted && d.partialReverted) {
        metaBits.push('<span class="pill info">reverted ' + esc(d.revertedCount) + '/' + esc(d.totalEntryCount) + '</span>');
      }
      headMeta.innerHTML = metaBits.length
        ? '<div class="call-head-meta">' + metaBits.join('<span>·</span>') + '</div>'
        : '';
    }

    applyCallDetailViewMode();
    syncCallDetailNav();

    if (opts && opts.focusStepIndex != null) {
      const targetStep = body.querySelector('.batch-step-card[data-step-index="' + String(opts.focusStepIndex) + '"]');
      if (targetStep) {
        targetStep.open = true;
        targetStep.classList.add('is-focused');
        syncBatchToggleButton();
        requestAnimationFrame(() => {
          try { targetStep.scrollIntoView({ behavior: 'smooth', block: 'center' }); } catch {}
        });
        setTimeout(() => targetStep.classList.remove('is-focused'), 1800);
      }
    }
  } catch (e) {
    if (seq !== callDrawerOpenSeq) return;
    if (titleEl) titleEl.innerHTML = '<span class="pill err">Error</span>';
    if (headActions) headActions.innerHTML = '';
    if (headMeta) headMeta.innerHTML = '';
    body.innerHTML = detailTextareaRow('Details', e.message, { variant: 'err', wrap: true });
    syncBatchToggleButton();
  }
}

function closeCallDetail(opts){
  callDrawerOpenSeq++;
  stopDrawerPoll();
  if (callDetailTransitionTimer) {
    clearTimeout(callDetailTransitionTimer);
    callDetailTransitionTimer = null;
  }
  callDetailOpen = false;
  callDetailKind = '';
  callDetailTargetId = null;
  callDetailStepIndex = null;
  currentCallDetailData = null;
  callDetailViewMode = 'friendly';
  currentCallDetailViewState = null;
  if (typeof document === 'undefined') return;
  const callsCard = document.getElementById('callsCard');
  const feedView = document.getElementById('callsFeedView');
  const view = document.getElementById('callDetailView');
  const navEl = document.getElementById('callDetailNav');
  const batchTogBtn = document.getElementById('callDetailBatchToggleBtn');
  if (navEl) navEl.style.display = 'none';
  if (batchTogBtn) batchTogBtn.style.display = 'none';

  const commitClose = (animateFeedIn) => {
    if (callsCard) callsCard.classList.remove('is-detail');
    if (feedView) {
      feedView.classList.remove('is-fading-out', 'is-fading-in');
      feedView.hidden = false;
      if (animateFeedIn) {
        void feedView.offsetWidth;
        feedView.classList.add('is-fading-in');
      }
    }
    if (view) {
      view.classList.remove('is-active', 'is-fading-out');
      view.hidden = true;
      view.setAttribute('aria-hidden', 'true');
    }
    const detailBody = document.getElementById('callDetailBody');
    if (detailBody && detailBody.classList) detailBody.classList.remove('has-flush-diff');
    if (!(opts && opts.skipRestore)) {
      const targetSec = VALID_TOOL_CALLS_SECTIONS.has(callDetailReturnSection) ? callDetailReturnSection : currentToolCallsSection;
      currentToolCallsSection = VALID_TOOL_CALLS_SECTIONS.has(targetSec) ? targetSec : 'calls';
      for (const [key, btnId, panelId] of TOOL_CALLS_SECTIONS) {
        const isAct = key === currentToolCallsSection;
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
      if (currentToolCallsSection === 'calls' && !(opts && opts.skipScrollRestore)) {
        const callsScroll = document.querySelector('#callsCard .scroll-box');
        if (callsScroll) callsScroll.scrollTop = callDetailSavedScrollTop || 0;
      }
      if (typeof syncScrollFades === 'function') syncScrollFades();
    }
  };

  commitClose(!(opts && opts.skipRestore) && canAnimateCallsSwap(opts));
}

async function stopJob(id){
  await apiFetch('/api/stop-job', {
    method: 'POST',
    json: { id, workspaceId: selectedWorkspaceId }
  });
  tick();
}

function setCallsFilter(mode){
  callsFilterMode = mode || 'all';
  if (typeof document !== 'undefined') {
    document.querySelectorAll('#callsFilters .term-filter').forEach(b => {
      b.classList.toggle('active', b.dataset.callFilter === callsFilterMode);
    });
  }
  prevCallsKey = '';
  if (lastDashboard) renderCallsTable(lastDashboard);
  if (typeof syncScrollFades === 'function') syncScrollFades();
}

function jumpToErrorCalls(){
  setCallsFilter('errors');
  setToolCallsSection('calls');
}

function setCallsSearch(val){
  callsSearchQuery = String(val || '');
  if (typeof document !== 'undefined') {
    const clearBtn = document.getElementById('callsSearchClearBtn');
    if (clearBtn) clearBtn.style.display = callsSearchQuery.length ? 'inline-flex' : 'none';
  }
  prevCallsKey = '';
  if (lastDashboard) renderCallsTable(lastDashboard);
  if (typeof syncScrollFades === 'function') syncScrollFades();
}

function clearCallsSearch(){
  if (typeof document !== 'undefined') {
    const inp = document.getElementById('callsSearch');
    if (inp) {
      inp.value = '';
      if (typeof inp.focus === 'function') inp.focus();
    }
  }
  setCallsSearch('');
}

function formatAuditLogMarkdown(calls, { project = '', filterMode = 'all', exportedAt = new Date().toISOString() } = {}) {
  const ordered = (Array.isArray(calls) ? calls.slice() : []).sort((a, b) => Number(b?.id || 0) - Number(a?.id || 0));
  const lines = [
    '# Ricogate MCP Tool Call Audit Log',
    '',
    '- **Project:** `' + project + '`',
    '- **Exported:** ' + exportedAt,
    '- **Entries:** ' + ordered.length + (filterMode !== 'all' ? ' (filter: ' + filterMode + ')' : ''),
    '',
    '| # | Time | Source | Duration | Status | Summary |',
    '|---|---|---|---|---|---|',
    ...ordered.map(c => {
      const m = (c && c.meta && typeof c.meta === 'object') ? c.meta : {};
      let rawSum = '';
      if (c.ok === false) {
        if (Array.isArray(c.summaryTokens) && c.summaryTokens.some(tok => tok && tok.t === 'err')) {
          rawSum = summaryTokensToText(c.summaryTokens);
        } else if (c.tool) {
          rawSum = summaryTokensToText(buildErrorSummaryTokens(c.tool, parseCallArgsObj(c), m, c.error || c.errorFull || '', c.summary));
        } else {
          rawSum = extractConciseErrorReason(c.error || c.summary || 'Error');
        }
      } else if (Array.isArray(c.summaryTokens) && c.summaryTokens.length) {
        rawSum = summaryTokensToText(c.summaryTokens);
      } else if (c.summary) {
        rawSum = String(c.summary);
      } else if (c.tool) {
        rawSum = summaryTokensToText(buildCallSummaryTokens(c.tool, parseCallArgsObj(c), m, ''));
      } else {
        rawSum = String(c.tool || '');
      }
      if (c.ok && m.detached && m.jobId && !rawSum.includes('Dispatched to ') && !rawSum.includes('Coalesced → ')) {
        rawSum += (m.coalesced ? ' · Coalesced → ' : ' · Dispatched to ') + formatDetachedJobLabel(m.jobId);
      } else if (c.ok && !m.detached && !rawSum.includes('Idempotent') && !rawSum.includes('Cached') && !rawSum.includes('Coalesced')) {
        if (m.idempotent) rawSum += ' · Idempotent';
        else if (m.cached) rawSum += ' · Cached';
        else if (m.coalesced) rawSum += ' · Coalesced';
      }
      const sum = String(rawSum || c.tool || '').replace(/\|/g, '\\|').replace(/\r?\n/g, ' ');
      return '| #' + c.id + ' | ' + (c.ts || '') + ' | ' + (c.source || 'MCP') + ' | ' + (c.ms ?? 0) + ' ms | ' + (c.ok ? 'OK' : 'ERROR') + ' | ' + sum + ' |';
    })
  ];
  return lines.join('\n') + '\n';
}

function exportCallHistory(btn){
  const calls = filterRecentCalls((lastDashboard && lastDashboard.recentCalls) || [], callsFilterMode, callsSearchQuery);
  const project = (lastDashboard && lastDashboard.project) || '';
  const md = formatAuditLogMarkdown(calls, { project, filterMode: callsFilterMode });
  const blob = new Blob([md], { type: 'text/markdown;charset=utf-8' });
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = 'ricogate-mcp-audit-' + new Date().toISOString().replace(/[:.]/g, '-') + '.md';
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 1500);
  if (btn) {
    flashButtonLabel(btn, 'Exported!', 1200, false);
  }
}

async function openJobLogs(jobId, wsId){
  stopDrawerPoll();
  const seq = ++callDrawerOpenSeq;
  const targetWsId = wsId || selectedWorkspaceId;
  enterCallDetailStage('job', jobId, { returnSection: 'jobs' });
  const titleEl = document.getElementById('callDetailTitle');
  const headActions = document.getElementById('callDetailHeadActions');
  const headMeta = document.getElementById('callDetailHeaderMeta');
  const body = document.getElementById('callDetailBody');
  if (titleEl) titleEl.innerHTML = '<span class="muted mono" style="font-size:12px;">Loading job logs…</span>';
  if (headActions) headActions.innerHTML = '';
  if (headMeta) headMeta.innerHTML = '';
  if (body) {
    if (body.classList) body.classList.remove('has-flush-diff');
    body.innerHTML = '';
  }
  const jobPillClass = (d) => d.status === 'running'
    ? 'run'
    : ((d.status === 'exited' && (d.exitCode === 0 || d.exitCode == null)) ? 'ok' : (d.status === 'stopped' ? 'info' : 'err'));
  const jobTimingMarkup = (d) =>
    (d.pid ? '<span>·</span><span>PID ' + esc(d.pid) + '</span>' : '') +
    (d.startedAt ? '<span>·</span><span>Started <span data-time-ago="' + esc(d.startedAt) + '" title="' + esc(formatCallTime(d.startedAt)) + '">' + esc(timeAgo(d.startedAt)) + '</span></span>' : '') +
    (d.finishedAt ? '<span>·</span><span>Finished <span data-time-ago="' + esc(d.finishedAt) + '" title="' + esc(formatCallTime(d.finishedAt)) + '">' + esc(timeAgo(d.finishedAt)) + '</span></span>' : '');
  const jobStatusLabel = (d) =>
    (d.status === 'running' ? spinnerIconSvg() : '') +
    '<span>' + esc(d.status) + (d.exitCode != null ? ' (exit ' + d.exitCode + ')' : '') + '</span>';
  try {
    const r = await apiFetch(withCallWsQuery('/api/job-logs?id=' + encodeURIComponent(jobId), targetWsId));
    if (seq !== callDrawerOpenSeq) return;
    const d = await r.json();
    if (seq !== callDrawerOpenSeq) return;
    if (!r.ok || !d.success) throw new Error(d.error || 'Job not found');
    const pillCls = jobPillClass(d);
    if (titleEl) {
      titleEl.innerHTML =
        toolIconSvg('background_job') +
        '<strong class="call-head-name">Background Job</strong>' +
        '<span class="call-head-raw mono" title="' + esc(d.id) + '">· ' + esc(d.id) + '</span>';
    }
    if (headActions) headActions.innerHTML = '';
    if (headMeta) {
      headMeta.innerHTML =
        '<div class="call-head-meta">' +
        '<span class="pill ' + pillCls + '" id="jobDrawerStatus">' + jobStatusLabel(d) + '</span>' +
        '<span id="jobDrawerTiming" style="display:inline-flex;align-items:center;gap:6px;">' + jobTimingMarkup(d) + '</span>' +
        '</div>';
    }
    let lastLog = d.log || '';
    body.innerHTML =
      detailTextareaRow('Command', d.command || '', { wrap: true, copyable: true }) +
      '<div class="detail-row">' +
      '<div class="detail-head-row"><div class="k">Output Log</div><button type="button" class="copy-mini" data-copy-textarea="1">Copy</button></div>' +
      '<div class="v"><textarea id="liveLogOutput" class="detail-textarea mono wrap" readonly rows="14" spellcheck="false">' +
      esc(lastLog || '(no output yet)') + '</textarea></div></div>';

    const initTa = document.getElementById('liveLogOutput');
    if (initTa) initTa.scrollTop = initTa.scrollHeight;

    if (d.status === 'running') {
      let inFlight = false;
      const poll = async () => {
        if (seq !== callDrawerOpenSeq || document.hidden || inFlight || !activeDrawerPoll || activeDrawerPoll.kind !== 'job' || activeDrawerPoll.targetId !== jobId) return;
        inFlight = true;
        try {
          const pr = await apiFetch(withCallWsQuery('/api/job-logs?id=' + encodeURIComponent(jobId), targetWsId));
          if (seq !== callDrawerOpenSeq || !activeDrawerPoll || activeDrawerPoll.kind !== 'job' || activeDrawerPoll.targetId !== jobId) return;
          const pd = await pr.json();
          if (seq !== callDrawerOpenSeq || !activeDrawerPoll || activeDrawerPoll.kind !== 'job' || activeDrawerPoll.targetId !== jobId) return;
          if (!pr.ok || !pd.success) { stopDrawerPoll(); return; }
          const stEl = document.getElementById('jobDrawerStatus');
          if (stEl) {
            stEl.className = 'pill ' + jobPillClass(pd);
            stEl.innerHTML = jobStatusLabel(pd);
          }
          const tmEl = document.getElementById('jobDrawerTiming');
          if (tmEl) tmEl.innerHTML = jobTimingMarkup(pd);
          const nextLog = pd.log || '';
          if (nextLog !== lastLog) {
            lastLog = nextLog;
            const ta = document.getElementById('liveLogOutput');
            if (ta) {
              const nearBottom = (ta.scrollHeight - ta.scrollTop - ta.clientHeight) < 24;
              ta.value = nextLog || '(no output yet)';
              if (nearBottom) ta.scrollTop = ta.scrollHeight;
            }
          }
          if (pd.status !== 'running') stopDrawerPoll();
        } catch {} finally {
          inFlight = false;
        }
      };
      activeDrawerPoll = {
        kind: 'job',
        targetId: jobId,
        poll,
        timer: setInterval(poll, 600)
      };
    }
  } catch (e) {
    if (seq !== callDrawerOpenSeq) return;
    if (titleEl) titleEl.innerHTML = '<span class="pill err">Error</span>';
    if (headActions) headActions.innerHTML = '';
    if (headMeta) headMeta.innerHTML = '';
    body.innerHTML = detailTextareaRow('Details', e.message, { variant: 'err', wrap: true });
  }
}

async function openReplLogs(key, wsId){
  stopDrawerPoll();
  const seq = ++callDrawerOpenSeq;
  const targetWsId = wsId || selectedWorkspaceId;
  enterCallDetailStage('repl', key, { returnSection: 'jobs' });
  const titleEl = document.getElementById('callDetailTitle');
  const headActions = document.getElementById('callDetailHeadActions');
  const headMeta = document.getElementById('callDetailHeaderMeta');
  const body = document.getElementById('callDetailBody');
  if (titleEl) titleEl.innerHTML = '<span class="muted mono" style="font-size:12px;">Loading REPL transcript…</span>';
  if (headActions) headActions.innerHTML = '';
  if (headMeta) headMeta.innerHTML = '';
  if (body) {
    if (body.classList) body.classList.remove('has-flush-diff');
    body.innerHTML = '';
  }
  const replStateBadge = (d) => {
    if (d.exited) return { cls: 'info', html: '<span>exited' + (d.exitCode != null ? ' (' + esc(d.exitCode) + ')' : '') + '</span>' };
    if (d.unresponsive) return { cls: 'err', html: '<span>unresponsive</span>' };
    if (d.inTurn) return { cls: 'run', html: spinnerIconSvg() + '<span>in turn</span>' };
    return { cls: 'ok', html: '<span>idle · live</span>' };
  };
  const replTimingMarkup = (d) =>
    (d.pid ? '<span>·</span><span>PID ' + esc(d.pid) + '</span>' : '') +
    (d.startedAt ? '<span>·</span><span>Started <span data-time-ago="' + esc(d.startedAt) + '" title="' + esc(formatCallTime(d.startedAt)) + '">' + esc(timeAgo(d.startedAt)) + '</span></span>' : '') +
    (d.lastActivityAt ? '<span>·</span><span>Active <span data-time-ago="' + esc(d.lastActivityAt) + '" title="' + esc(formatCallTime(d.lastActivityAt)) + '">' + esc(timeAgo(d.lastActivityAt)) + '</span></span>' : '');
  try {
    const r = await apiFetch(withCallWsQuery('/api/cli/repl-logs?key=' + encodeURIComponent(key), targetWsId));
    if (seq !== callDrawerOpenSeq) return;
    const d = await r.json();
    if (seq !== callDrawerOpenSeq) return;
    if (!r.ok || !d.success) throw new Error(d.error || 'REPL session not found');
    const st = replStateBadge(d);
    if (titleEl) {
      titleEl.innerHTML =
        toolIconSvg('execute') +
        '<strong class="call-head-name">CLI REPL</strong>' +
        '<span class="call-head-raw mono" title="' + esc(d.identifier) + '">· ' + esc(d.identifier) + '</span>';
    }
    if (headActions) {
      headActions.innerHTML = !d.exited
        ? '<button type="button" class="btn btn-danger-ghost call-head-revert-btn" id="replDrawerStopBtn">Stop REPL</button>'
        : '';
    }
    if (headMeta) {
      headMeta.innerHTML =
        '<div class="call-head-meta">' +
        '<span class="pill ' + st.cls + '" id="replDrawerStatus">' + st.html + '</span>' +
        '<span id="replDrawerTiming" style="display:inline-flex;align-items:center;gap:6px;">' + replTimingMarkup(d) + '</span>' +
        '</div>';
    }
    const stopBtn = document.getElementById('replDrawerStopBtn');
    if (stopBtn) {
      stopBtn.addEventListener('click', async () => {
        await stopCliReplSession(d.key, stopBtn);
        stopDrawerPoll();
        const stEl = document.getElementById('replDrawerStatus');
        if (stEl) { stEl.className = 'pill info'; stEl.innerHTML = '<span>stopped</span>'; }
        stopBtn.remove();
      });
    }
    let lastLog = d.log || '';
    body.innerHTML =
      detailMetaGrid([
        { k: 'Profile / Mode', v: (d.profileId || 'default') + ' · ' + (d.mode || 'repl') },
        d.cwd ? { k: 'Working Directory', v: d.cwd, title: d.cwd, copyValue: d.cwd, wide: true } : null
      ]) +
      '<div class="detail-row">' +
      '<div class="detail-head-row"><div class="k">Live Transcript (read-only)</div><button type="button" class="copy-mini" data-copy-textarea="1">Copy</button></div>' +
      '<div class="v"><textarea id="liveLogOutput" class="detail-textarea mono wrap" readonly rows="16" spellcheck="false">' +
      esc(lastLog || '(no output yet)') + '</textarea></div></div>';

    const initTa = document.getElementById('liveLogOutput');
    if (initTa) initTa.scrollTop = initTa.scrollHeight;

    if (!d.exited) {
      let inFlight = false;
      const poll = async () => {
        if (seq !== callDrawerOpenSeq || document.hidden || inFlight || !activeDrawerPoll || activeDrawerPoll.kind !== 'repl' || activeDrawerPoll.targetId !== key) return;
        inFlight = true;
        try {
          const pr = await apiFetch(withCallWsQuery('/api/cli/repl-logs?key=' + encodeURIComponent(key), targetWsId));
          if (seq !== callDrawerOpenSeq || !activeDrawerPoll || activeDrawerPoll.kind !== 'repl' || activeDrawerPoll.targetId !== key) return;
          if (pr.status === 404) {
            const stEl = document.getElementById('replDrawerStatus');
            if (stEl) { stEl.className = 'pill info'; stEl.innerHTML = '<span>closed</span>'; }
            const sb = document.getElementById('replDrawerStopBtn');
            if (sb) sb.remove();
            stopDrawerPoll();
            return;
          }
          const pd = await pr.json();
          if (seq !== callDrawerOpenSeq || !activeDrawerPoll || activeDrawerPoll.kind !== 'repl' || activeDrawerPoll.targetId !== key) return;
          if (!pr.ok || !pd.success) { stopDrawerPoll(); return; }
          const nextSt = replStateBadge(pd);
          const stEl = document.getElementById('replDrawerStatus');
          if (stEl) { stEl.className = 'pill ' + nextSt.cls; stEl.innerHTML = nextSt.html; }
          const tmEl = document.getElementById('replDrawerTiming');
          if (tmEl) tmEl.innerHTML = replTimingMarkup(pd);
          const nextLog = pd.log || '';
          if (nextLog !== lastLog) {
            lastLog = nextLog;
            const ta = document.getElementById('liveLogOutput');
            if (ta) {
              const nearBottom = (ta.scrollHeight - ta.scrollTop - ta.clientHeight) < 24;
              ta.value = nextLog || '(no output yet)';
              if (nearBottom) ta.scrollTop = ta.scrollHeight;
            }
          }
          if (pd.exited) {
            const sb = document.getElementById('replDrawerStopBtn');
            if (sb) sb.remove();
            stopDrawerPoll();
          }
        } catch {} finally {
          inFlight = false;
        }
      };
      activeDrawerPoll = {
        kind: 'repl',
        targetId: key,
        poll,
        timer: setInterval(poll, 600)
      };
    }
  } catch (e) {
    if (seq !== callDrawerOpenSeq) return;
    if (titleEl) titleEl.innerHTML = '<span class="pill err">Error</span>';
    if (headActions) headActions.innerHTML = '';
    if (headMeta) headMeta.innerHTML = '';
    body.innerHTML = detailTextareaRow('Details', e.message, { variant: 'err', wrap: true });
  }
}

function triggerCallFinishShimmer(tr, shimmerCls){
  if (!tr || !shimmerCls) return;
  tr.classList.remove('call-row-enter', 'row-finish-ok', 'row-finish-err', 'row-finish-detach', 'row-finish-stop');
  if (tr._enterTimer) {
    clearTimeout(tr._enterTimer);
    tr._enterTimer = null;
  }
  if (tr._finishShimmerTimer) {
    clearTimeout(tr._finishShimmerTimer);
    tr._finishShimmerTimer = null;
  }
  void tr.offsetWidth;
  tr.classList.add(shimmerCls);
  const cleanup = () => {
    tr.classList.remove('row-finish-ok', 'row-finish-err', 'row-finish-detach', 'row-finish-stop');
    if (tr._finishShimmerTimer) {
      clearTimeout(tr._finishShimmerTimer);
      tr._finishShimmerTimer = null;
    }
  };
  tr.addEventListener('animationend', cleanup, { once: true });
  tr._finishShimmerTimer = setTimeout(cleanup, 1600);
}

function clearCallsRenderQueue(){
  if (callsRenderQueueTimer) {
    clearTimeout(callsRenderQueueTimer);
    callsRenderQueueTimer = null;
  }
  callsRenderQueue = [];
}

function flushNextQueuedCall(){
  callsRenderQueueTimer = null;
  if (!latestCallsDashboard) return;
  renderCallsTable(latestCallsDashboard, { fromQueue: true });
}

function scheduleCallsRenderQueueDrain(){
  if (callsRenderQueueTimer || !callsRenderQueue.length) return;
  const elapsed = Date.now() - lastCallRevealAt;
  const delay = Math.max(1, CALL_RENDER_MIN_GAP_MS - elapsed);
  callsRenderQueueTimer = setTimeout(flushNextQueuedCall, delay);
}

function feedEntryKey(c){
  if (!c) return '';
  return c._flatKey || String(c.id);
}

function compareFeedEntryKeys(a, b){
  const parse = (k) => {
    const m = String(k || '').match(/^call:(\d+)(?::s(\d+))?(?::f(\d+))?$/);
    if (m) return [Number(m[1]), Number(m[2] || 0), Number(m[3] || 0)];
    return [Number(k) || 0, 0, 0];
  };
  const pa = parse(a);
  const pb = parse(b);
  return (pa[0] - pb[0]) || (pa[1] - pb[1]) || (pa[2] - pb[2]);
}

function renderCallsTable(d, opts){
  if (!d) return;
  latestCallsDashboard = d;
  const rawActiveCalls = d.inFlightCalls || [];
  const activeIdSet = new Set(rawActiveCalls.map(c => c.id));
  for (const existingId of [...liveCallStartMs.keys()]) {
    if (!activeIdSet.has(existingId)) liveCallStartMs.delete(existingId);
  }
  for (const c of rawActiveCalls) {
    if (!liveCallStartMs.has(c.id)) {
      liveCallStartMs.set(c.id, Date.now() - Math.max(0, Number(c.elapsedMs) || 0));
    }
  }
  const activeCalls = expandBatchReadFeedCalls(rawActiveCalls, true);
  const allRecent = expandBatchReadFeedCalls(d.recentCalls || [], false);
  const filterState = callsFilterMode + '|' + callsSearchQuery;
  const filterChanged = prevCallsFilterState !== '' && prevCallsFilterState !== filterState;
  const reducedMotion = typeof window !== 'undefined' && typeof window.matchMedia === 'function'
    && window.matchMedia('(prefers-reduced-motion: reduce)').matches;
  const docHidden = typeof document !== 'undefined' && !!document.hidden;

  let curMaxDoneId = 0;
  for (const c of (d.recentCalls || [])) {
    if (c && Number(c.id) > curMaxDoneId) curMaxDoneId = Number(c.id);
  }

  const wasHydrated = callsTableHydrated;
  const detectFeedDelta = () => {
    if (curMaxDoneId > maxSeenDoneCallId) return true;
    if (curMaxDoneId > 0 && curMaxDoneId < maxSeenDoneCallId) return true;
    for (const c of activeCalls) {
      const k = feedEntryKey(c);
      if (k && !revealedCallIds.has(k)) return true;
    }
    for (const c of allRecent) {
      const k = feedEntryKey(c);
      if (k && (!revealedCallIds.has(k) || !seenDoneCallIds.has(k))) return true;
    }
    return false;
  };
  if (wasHydrated && callsFeedAwaitingReturnTick && !(opts && opts.flushAll) && !filterChanged && canAnimateCallsSwap()) {
    callsFeedAwaitingReturnTick = false;
    if (detectFeedDelta()) {
      callsFeedDirtyWhileAway = true;
      refreshCallsFeedWithLoadingTransition({ skipTick: true });
      return;
    }
  }
  if (wasHydrated && (!isOnToolCallsFeedPage() || callsFeedLeftAt > 0 || callsFeedIsReloading) && !(opts && opts.flushAll) && !filterChanged && canAnimateCallsSwap()) {
    if (!callsFeedLeftAt && !callsFeedIsReloading) {
      callsFeedLeftAt = Date.now();
    }
    if (detectFeedDelta()) {
      callsFeedDirtyWhileAway = true;
    }
    return;
  }

  let pacedReveal = false;

  if (!wasHydrated) {
    callsTableHydrated = true;
    clearCallsRenderQueue();
    revealedCallIds.clear();
    maxSeenDoneCallId = curMaxDoneId;
    for (const c of activeCalls) {
      const k = feedEntryKey(c);
      if (k) revealedCallIds.add(k);
    }
    for (const c of allRecent) {
      const k = feedEntryKey(c);
      if (k) {
        seenDoneCallIds.add(k);
        revealedCallIds.add(k);
      }
    }
  } else {
    if ((allRecent.length === 0 && activeCalls.length === 0) || (curMaxDoneId > 0 && curMaxDoneId < maxSeenDoneCallId)) {
      seenDoneCallIds.clear();
      revealedCallIds.clear();
      clearCallsRenderQueue();
      maxSeenDoneCallId = 0;
    }

    const presentKeys = new Set();
    for (const c of activeCalls) { const k = feedEntryKey(c); if (k) presentKeys.add(k); }
    for (const c of allRecent) { const k = feedEntryKey(c); if (k) presentKeys.add(k); }

    const bypassQueue = !!(filterChanged || reducedMotion || docHidden || (opts && opts.flushAll));
    if (bypassQueue) {
      clearCallsRenderQueue();
      for (const k of presentKeys) revealedCallIds.add(k);
    } else {
      // Prune queued keys that disappeared before rendering
      if (callsRenderQueue.length) {
        callsRenderQueue = callsRenderQueue.filter(k => presentKeys.has(k) && !revealedCallIds.has(k));
      }
      const queuedSet = new Set(callsRenderQueue);
      const newlyDiscovered = [];
      for (const k of presentKeys) {
        if (!revealedCallIds.has(k) && !queuedSet.has(k)) {
          newlyDiscovered.push(k);
        }
      }
      if (newlyDiscovered.length) {
        newlyDiscovered.sort(compareFeedEntryKeys);
        for (const k of newlyDiscovered) callsRenderQueue.push(k);
      }
      // Cap huge catch-up bursts (e.g., waking from sleep) so UI stays responsive
      if (callsRenderQueue.length > CALL_RENDER_MAX_QUEUE_BACKLOG * 2) {
        const overflow = callsRenderQueue.splice(0, callsRenderQueue.length - CALL_RENDER_MAX_QUEUE_BACKLOG);
        for (const k of overflow) revealedCallIds.add(k);
      }
      if (callsRenderQueue.length > 0) {
        const nowMs = Date.now();
        if (!callsRenderQueueTimer && (nowMs - lastCallRevealAt) >= CALL_RENDER_MIN_GAP_MS) {
          const nextKey = callsRenderQueue.shift();
          if (nextKey !== undefined) {
            revealedCallIds.add(nextKey);
            lastCallRevealAt = nowMs;
            pacedReveal = true;
          }
        }
        if (callsRenderQueue.length > 0) {
          scheduleCallsRenderQueueDrain();
        }
      }
    }

    if (revealedCallIds.size > 400) {
      for (const oldKey of [...revealedCallIds]) {
        if (!presentKeys.has(oldKey)) revealedCallIds.delete(oldKey);
      }
    }
  }

  const visibleActive = activeCalls.filter(c => c && revealedCallIds.has(feedEntryKey(c)));
  const visibleRecent = allRecent.filter(c => c && revealedCallIds.has(feedEntryKey(c)));
  const filteredActive = filterRecentCalls(visibleActive.map(c => ({ ...c, ok: c.running ? true : c.ok })), callsFilterMode, callsSearchQuery);
  const filteredCalls = filterRecentCalls(visibleRecent, callsFilterMode, callsSearchQuery);
  const totalCount = visibleRecent.length;
  const countLabel = (callsFilterMode !== 'all' || callsSearchQuery.trim())
    ? '(' + filteredCalls.length + '/' + totalCount + (visibleActive.length ? ' · ' + visibleActive.length + ' running' : '') + ')'
    : '(' + totalCount + (visibleActive.length ? ' · ' + visibleActive.length + ' running' : '') + ')';
  document.getElementById('callsCount').textContent = countLabel;
  const liveIdsKey = filteredActive.map(c => feedEntryKey(c) + ':' + (c.running ? 'r' : (c.ok ? '1' : '0')) + ':' + (Array.isArray(c.liveSteps) ? c.liveSteps.map(s => (s.index ?? '') + batchStepStateCode(s)).join('.') : '0') + ':' + (c.totalSteps ?? '')).join(',');
  const doneKey = filteredCalls.length ? filteredCalls.map(c => feedEntryKey(c) + (c.ok ? '' : '!')).join(',') : '0';
  const revIds = filteredCalls.filter(c => c.reverted || c.partialReverted).map(c => feedEntryKey(c) + ':' + (c.reverted ? 'all' : String(c.revertedCount || 0))).join(',');
  const callsKey = filterState + '|live:' + liveIdsKey + '|done:' + doneKey + '|rev:' + revIds;
  if (callsKey === prevCallsKey) return;
  prevCallsFilterState = filterState;
  prevCallsKey = callsKey;

  const newlyFinishedShimmers = [];
  const suppressShimmers = !!(opts && opts.suppressShimmers);
  if (wasHydrated) {
    for (const c of visibleRecent) {
      const k = feedEntryKey(c);
      if (!k) continue;
      if (!seenDoneCallIds.has(k)) {
        seenDoneCallIds.add(k);
        if (!filterChanged && !suppressShimmers) {
          const cls = getCommandFinishShimmer(c);
          if (cls) newlyFinishedShimmers.push({ key: k, id: String(c.id), flatKey: c._flatKey || '', cls });
        }
      }
    }
    if (curMaxDoneId > maxSeenDoneCallId) maxSeenDoneCallId = curMaxDoneId;
    if (seenDoneCallIds.size > 400) {
      const keep = new Set(allRecent.map(c => feedEntryKey(c)));
      for (const oldKey of [...seenDoneCallIds]) {
        if (!keep.has(oldKey)) seenDoneCallIds.delete(oldKey);
      }
    }
  }
  const cb = document.getElementById('callsBody');
  const liveItems = filteredActive.map(c => {
    if (c._flatBatchStep || c._flatFileEntry) {
      const isStepRunning = !!c.running;
      const rowKey = c._flatKey;
      const textCls = 'call-detail-text' + (!isStepRunning && c.ok === false ? ' call-detail-err' : '');
      const ico = isStepRunning ? spinnerIconSvg() : toolIconSvg(c.tool, c.ok === false ? 'ico-err' : '');
      const rowCls = isStepRunning ? 'call-row call-live row-live' : 'call-row';
      const stepAttr = c._stepIndex != null ? (' data-step-index="' + c._stepIndex + '"') : '';
      const fileAttr = c._filePath ? (' data-file-path="' + esc(c._filePath) + '"') : '';
      return {
        key: rowKey,
        stateKey: (isStepRunning ? 'live-flat|' : 'done-flat|') + (c.ok ? '1' : '0') + '|' + String(c._filePath || c.summary || c.tool),
        html: '<div class="' + rowCls + '" role="listitem" data-live-call-id="' + c._parentCallId + '"' + stepAttr + fileAttr + ' data-flat-key="' + esc(rowKey) + '">' +
          '<button type="button" class="call-detail-trigger">' +
          ico +
          '<span class="' + textCls + '">' + formatCallTableSummaryHtml(isStepRunning ? { ...c, ok: true } : c) + '</span>' +
          formatCallMetaChipHtml(c, isStepRunning) +
          '</button></div>'
      };
    }
    const isBatch = c.tool === 'batch';
    const liveSteps = Array.isArray(c.liveSteps) ? c.liveSteps : [];
    if (isBatch) {
      const batchHeadHtml = formatBatchRowHeadHtml(c, true);
      return {
        key: 'call:' + c.id,
        liveBatch: true,
        batchHeadHtml,
        liveSteps,
        stateKey: 'live-batch|' + String(c.totalSteps ?? '') + '|' + liveSteps.map(s => (s.index ?? '') + ':' + batchStepStateCode(s)).join(','),
        html: '<div class="call-row call-live call-batch-row call-batch-live" role="listitem" data-live-call-id="' + c.id + '">' +
          renderBatchCallCellHtml(c, true) + '</div>'
      };
    }
    return {
      key: 'call:' + c.id,
      stateKey: 'live|' + String(c.summary || c.tool),
      html: '<div class="call-row call-live row-live" role="listitem" data-live-call-id="' + c.id + '">' +
        '<button type="button" class="call-detail-trigger">' +
        spinnerIconSvg() +
        '<span class="call-detail-text">' + formatCallTableSummaryHtml({ ...c, ok: true }) + '</span>' +
        formatCallMetaChipHtml(c, true) +
        '</button></div>'
    };
  });
  const doneItems = filteredCalls.map(c => {
    if (c._flatBatchStep || c._flatFileEntry) {
      const rowKey = c._flatKey;
      const textCls = 'call-detail-text' + (c.ok ? '' : ' call-detail-err');
      const stepAttr = c._stepIndex != null ? (' data-step-index="' + c._stepIndex + '"') : '';
      const fileAttr = c._filePath ? (' data-file-path="' + esc(c._filePath) + '"') : '';
      const showRev = WRITE_TOOL_NAMES.has(c.tool);
      const revPill = showRev && c.reverted
        ? '<span class="pill info" style="flex-shrink:0;">reverted</span>'
        : (showRev && c.partialReverted ? '<span class="pill info" style="flex-shrink:0;">reverted ' + esc(c.revertedCount) + '/' + esc(c.totalEntryCount) + '</span>' : '');
      const revState = showRev ? (c.reverted ? 'all' : (c.partialReverted ? ('p' + (c.revertedCount || 0)) : '0')) : '0';
      return {
        key: rowKey,
        stateKey: 'done-flat|' + revState + '|' + (c.ok ? '1' : '0') + '|' + String(c._filePath || c.summary || c.tool),
        html: '<div class="call-row" role="listitem" data-call-id="' + c._parentCallId + '"' + stepAttr + fileAttr + ' data-flat-key="' + esc(rowKey) + '">' +
          '<button type="button" class="call-detail-trigger">' +
          toolIconSvg(c.tool, c.ok ? '' : 'ico-err') +
          '<span class="' + textCls + '">' + formatCallTableSummaryHtml(c) + '</span>' +
          revPill +
          formatCallMetaChipHtml(c, false) +
          '</button></div>'
      };
    }
    if (c.tool === 'batch') {
      const stepCnt = Array.isArray(c.meta?.stepSummaries) ? c.meta.stepSummaries.length : 0;
      const revState = c.reverted ? 'all' : (c.partialReverted ? ('p' + (c.revertedCount || 0)) : '0');
      return {
        key: 'call:' + c.id,
        stateKey: 'done-batch|' + revState + '|' + (c.ok ? '1' : '0') + '|' + stepCnt,
        html: '<div class="call-row call-batch-row" role="listitem" data-call-id="' + c.id + '">' +
          renderBatchCallCellHtml(c, false) + '</div>'
      };
    }
    const textCls = 'call-detail-text' + (c.ok ? '' : ' call-detail-err');
    const revPill = c.reverted
      ? '<span class="pill info" style="flex-shrink:0;">reverted</span>'
      : (c.partialReverted ? '<span class="pill info" style="flex-shrink:0;">reverted ' + esc(c.revertedCount) + '/' + esc(c.totalEntryCount) + '</span>' : '');
    const revState = c.reverted ? 'all' : (c.partialReverted ? ('p' + (c.revertedCount || 0)) : '0');
    return {
      key: 'call:' + c.id,
      stateKey: 'done|' + revState + '|' + (c.ok ? '1' : '0'),
      html: '<div class="call-row" role="listitem" data-call-id="' + c.id + '">' +
        '<button type="button" class="call-detail-trigger">' +
        toolIconSvg(c.tool, c.ok ? '' : 'ico-err') +
        '<span class="' + textCls + '">' + formatCallTableSummaryHtml(c) + '</span>' +
        revPill +
        formatCallMetaChipHtml(c, false) +
        '</button></div>'
    };
  });
  const allItems = [...liveItems, ...doneItems];
  if (cb) cb.classList.toggle('is-empty', allItems.length === 0);
  reconcileTableRows(
    cb,
    allItems,
    el => el.dataset.flatKey || (el.dataset.liveCallId ? 'call:' + el.dataset.liveCallId : (el.dataset.callId ? 'call:' + el.dataset.callId : '')),
    '<div class="calls-feed-empty empty">' + (totalCount ? 'No tool calls match the current filter.' : 'No activity') + '</div>',
    { animateShift: !filterChanged, pacedReveal }
  );
  if (!reducedMotion && newlyFinishedShimmers.length && newlyFinishedShimmers.length <= 4) {
    for (const item of newlyFinishedShimmers) {
      const sel = item.flatKey
        ? ('.call-row[data-flat-key="' + item.flatKey + '"]')
        : ('.call-row[data-call-id="' + item.id + '"]');
      const rowEl = cb.querySelector(sel);
      if (rowEl) triggerCallFinishShimmer(rowEl, item.cls);
    }
  }
  if (callDetailOpen && typeof syncCallDetailNav === 'function') syncCallDetailNav();
}
