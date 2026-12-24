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
  ['stats', 'tcRailStats', 'tcPanelStats', 'Stats'],
  ['jobs', 'tcRailJobs', 'tcPanelJobs', 'Jobs & REPLs']
];
const VALID_TOOL_CALLS_SECTIONS = new Set(TOOL_CALLS_SECTIONS.map(s => s[0]));

function getToolCallsSectionLabel(section){
  const found = TOOL_CALLS_SECTIONS.find(s => s[0] === section);
  return found ? found[3] : 'Calls';
}

function setToolCallsSection(section){
  const next = VALID_TOOL_CALLS_SECTIONS.has(section) ? section : 'calls';
  currentToolCallsSection = next;
  if (callDetailOpen) {
    closeCallDetail({ skipRestore: true, skipScrollRestore: true });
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
  if (next === 'jobs' && typeof jobsPendingScrollToBottom !== 'undefined' && jobsPendingScrollToBottom) {
    jobsPendingScrollToBottom = false;
    if (typeof scrollJobsCardToBottom === 'function') {
      scrollJobsCardToBottom();
      if (typeof requestAnimationFrame === 'function') {
        requestAnimationFrame(() => scrollJobsCardToBottom());
      }
    }
  }
  if (typeof syncScrollFades === 'function') syncScrollFades();
}

function getNavigableCallEntries(){
  const d = lastDashboard;
  if (!d) return [];
  const activeCalls = Array.isArray(d.inFlightCalls) ? d.inFlightCalls : [];
  const recentCalls = Array.isArray(d.recentCalls) ? d.recentCalls : [];
  const filteredActive = filterRecentCalls(activeCalls.map(c => ({ ...c, ok: true })), callsFilterMode, callsSearchQuery);
  const filteredDone = filterRecentCalls(recentCalls, callsFilterMode, callsSearchQuery);
  const out = [];
  const seen = new Set();
  for (const c of filteredActive) {
    if (!c || c.id == null || seen.has(c.id)) continue;
    seen.add(c.id);
    out.push({ id: c.id, live: true, workspaceId: c.workspaceId || selectedWorkspaceId });
  }
  for (const c of filteredDone) {
    if (!c || c.id == null || seen.has(c.id)) continue;
    seen.add(c.id);
    out.push({ id: c.id, live: false, workspaceId: c.workspaceId || selectedWorkspaceId });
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
  const idx = entries.findIndex(e => String(e.id) === String(callDetailTargetId));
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
  const idx = entries.findIndex(e => String(e.id) === String(callDetailTargetId));
  if (idx < 0) return;
  const nextIdx = idx + Number(delta || 0);
  if (nextIdx < 0 || nextIdx >= entries.length) return;
  const target = entries[nextIdx];
  if (target.live) openLiveCall(target.id, { workspaceId: target.workspaceId });
  else openCallDetail(target.id, { workspaceId: target.workspaceId });
}

function enterCallDetailStage(kind, targetId, opts){
  if (typeof document === 'undefined') return;
  if (typeof isDrawerOpen === 'function' && isDrawerOpen('consoleDrawer') && typeof closeConsoleDrawer === 'function') {
    closeConsoleDrawer();
  }
  if (currentView === 'workspace' && currentWorkspaceTab !== 'tool-calls' && typeof setWorkspaceTab === 'function') {
    setWorkspaceTab('tool-calls');
  }
  if (!callDetailOpen) {
    callDetailReturnSection = (opts && opts.returnSection && VALID_TOOL_CALLS_SECTIONS.has(opts.returnSection))
      ? opts.returnSection
      : (VALID_TOOL_CALLS_SECTIONS.has(currentToolCallsSection) ? currentToolCallsSection : 'calls');
    const callsScroll = document.querySelector('#callsCard .scroll-box');
    callDetailSavedScrollTop = callsScroll ? (callsScroll.scrollTop || 0) : 0;
  }
  callDetailOpen = true;
  callDetailKind = kind;
  callDetailTargetId = targetId;

  const backLabel = document.getElementById('callDetailBackLabel');
  if (backLabel) backLabel.textContent = getToolCallsSectionLabel(callDetailReturnSection);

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
  if (callsCard) callsCard.classList.add('is-detail');
  const feedView = document.getElementById('callsFeedView');
  if (feedView) feedView.hidden = true;
  const view = document.getElementById('callDetailView');
  if (view) {
    view.hidden = false;
    view.classList.add('is-active');
    view.setAttribute('aria-hidden', 'false');
  }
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

function syncAllSplitDiffHeights(){
  if (typeof document === 'undefined') return;
  const body = document.getElementById('callDetailBody');
  if (!body) return;
  body.querySelectorAll('.diff-block').forEach(b => syncSplitDiffRowHeights(b));
}

async function openLiveCall(id, opts){
  stopDrawerPoll();
  const seq = ++callDrawerOpenSeq;
  const reqWsId = (opts && opts.workspaceId) || '';
  enterCallDetailStage('live-call', id, { returnSection: (opts && opts.returnSection) || 'calls' });
  const titleEl = document.getElementById('callDetailTitle');
  const headActions = document.getElementById('callDetailHeadActions');
  const headMeta = document.getElementById('callDetailHeaderMeta');
  const body = document.getElementById('callDetailBody');
  if (titleEl) titleEl.innerHTML = '<span class="muted mono" style="font-size:12px;">Loading live output…</span>';
  if (headActions) headActions.innerHTML = '';
  if (headMeta) headMeta.innerHTML = '';
  if (body) body.innerHTML = '';
  try {
    const r = await apiFetch(withCallWsQuery('/api/call-details?id=' + encodeURIComponent(id), reqWsId));
    if (seq !== callDrawerOpenSeq) return;
    const d = await r.json();
    if (seq !== callDrawerOpenSeq) return;
    if (!r.ok) throw new Error(d.error || 'Not found');
    const resolvedWsId = d.workspaceId || reqWsId || selectedWorkspaceId;
    if (d.detachedJobId) return openJobLogs(d.detachedJobId, resolvedWsId);
    if (!d.running) return openCallDetail(id, { workspaceId: resolvedWsId });

    const labels = (lastDashboard && lastDashboard.toolLabels) || {};
    const canonicalName = labels[d.tool] || d.tool;
    if (titleEl) {
      const rawSuffix = canonicalName !== d.tool
        ? '<span class="call-head-raw mono" title="' + esc(d.tool) + '">· ' + esc(d.tool) + '</span>'
        : '';
      titleEl.innerHTML =
        toolIconSvg(d.tool) +
        '<strong class="call-head-name" title="' + esc(canonicalName) + '">' + esc(canonicalName) + '</strong>' +
        rawSuffix;
    }
    if (headActions) headActions.innerHTML = '';
    if (headMeta) {
      const timeMeta = d.ts
        ? '<span>·</span><span title="' + esc(formatCallTime(d.ts)) + '" data-time-ago="' + esc(d.ts) + '">' + esc(timeAgo(d.ts)) + '</span>'
        : '';
      headMeta.innerHTML =
        '<div class="call-head-meta">' +
        '<span>#' + d.id + '</span><span>·</span>' +
        '<span class="pill run" id="liveDrawerStatus">' + spinnerIconSvg() + '<span>running</span></span><span>·</span>' +
        '<span id="liveDrawerElapsed">' + esc(formatDurationShort(d.elapsedMs ?? 0)) + '</span>' +
        timeMeta +
        '</div>';
    }

    let parsedArgs = null;
    try { parsedArgs = JSON.parse(d.args || '{}'); } catch (e) {}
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
    const renderLiveBatchHtml = (payload, preservedOpenIndices, activeFilter) => {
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
        preservedOpenIndices,
        activeFilter
      });
    };
    let liveBatchKey = isLiveBatch ? makeLiveBatchKey(d) : '';
    const structured = isLiveBatch
      ? ('<div id="liveBatchStepsContainer">' + renderLiveBatchHtml(d, null, 'all') + '</div>')
      : renderStructuredArgs(d.tool, parsedArgs, null);
    const fallbackSummaryHtml = (!structured && d.summary) ? detailRow('Summary', d.summary) : '';
    const techFooterHtml = renderTechnicalDetailsFooter(d, {
      showRawJson: shouldShowRawJsonArgs(d.tool, parsedArgs, d.args)
    });
    let lastOutput = d.output || '';
    const liveLogRows = isLiveBatch ? 6 : 14;
    body.innerHTML =
      fallbackSummaryHtml +
      structured +
      '<div class="detail-row">' +
      '<div class="detail-head-row"><div class="k">Live Output</div><button type="button" class="copy-mini" data-copy-textarea="1">Copy</button></div>' +
      '<div class="v"><textarea id="liveLogOutput" class="detail-textarea mono wrap" readonly rows="' + liveLogRows + '" spellcheck="false">' +
      esc(lastOutput || '(waiting for output…)') + '</textarea></div></div>' +
      techFooterHtml;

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
            const activeFilterBtn = container.querySelector('button[data-batch-filter].is-active');
            const activeFilter = activeFilterBtn ? (activeFilterBtn.dataset?.batchFilter || activeFilterBtn.getAttribute('data-batch-filter') || 'all') : 'all';
            liveBatchKey = nextBatchKey;
            container.innerHTML = renderLiveBatchHtml(pd, preservedOpen, activeFilter);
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
  }
}

async function openCallDetail(id, opts){
  stopDrawerPoll();
  const seq = ++callDrawerOpenSeq;
  const reqWsId = (opts && opts.workspaceId) || '';
  currentCallDetailData = null;
  enterCallDetailStage('call', id, { returnSection: (opts && opts.returnSection) || 'calls' });
  const titleEl = document.getElementById('callDetailTitle');
  const headActions = document.getElementById('callDetailHeadActions');
  const headMeta = document.getElementById('callDetailHeaderMeta');
  const body = document.getElementById('callDetailBody');
  if (titleEl) titleEl.innerHTML = '<span class="muted mono" style="font-size:12px;">Loading…</span>';
  if (headActions) headActions.innerHTML = '';
  if (headMeta) headMeta.innerHTML = '';
  if (body) body.innerHTML = '';
  try {
    const r = await apiFetch(withCallWsQuery('/api/call-details?id=' + encodeURIComponent(id), reqWsId));
    if (seq !== callDrawerOpenSeq) return;
    const d = await r.json();
    if (seq !== callDrawerOpenSeq) return;
    if (!r.ok) throw new Error(d.error || 'Not found');
    const resolvedWsId = d.workspaceId || reqWsId || selectedWorkspaceId;
    if (d.running) return openLiveCall(id, { workspaceId: resolvedWsId });
    currentCallDetailData = { ...d, workspaceId: resolvedWsId };

    const labels = (lastDashboard && lastDashboard.toolLabels) || {};
    const canonicalName = labels[d.tool] || d.tool;
    if (titleEl) {
      const rawSuffix = canonicalName !== d.tool
        ? '<span class="call-head-raw mono" title="' + esc(d.tool) + '">· ' + esc(d.tool) + '</span>'
        : '';
      titleEl.innerHTML =
        toolIconSvg(d.tool, d.ok ? '' : 'ico-err') +
        '<strong class="call-head-name" title="' + esc(canonicalName) + '">' + esc(canonicalName) + '</strong>' +
        rawSuffix;
    }
    if (headActions) {
      if (d.reverted) {
        const revTitle = d.revertedAt ? ('Reverted ' + formatCallTime(d.revertedAt)) : 'Reverted';
        headActions.innerHTML = '<span class="pill info call-head-rev-badge" title="' + esc(revTitle) + '">Reverted</span>';
      } else if (d.canRevert) {
        const remainingCnt = Math.max(0, (d.totalEntryCount || 0) - (d.revertedCount || 0));
        const btnLabel = d.partialReverted
          ? ('Revert (' + remainingCnt + ')')
          : (d.canPartialRevert ? ('Revert (' + d.totalEntryCount + ')') : 'Revert');
        const btnTitle = d.partialReverted
          ? ('Partially reverted (' + d.revertedCount + '/' + d.totalEntryCount + ') — click to revert remaining ' + remainingCnt)
          : (d.canPartialRevert ? ('Choose files to revert (' + d.totalEntryCount + ' total)') : 'Revert this change');
        headActions.innerHTML = '<button type="button" class="btn btn-danger-ghost call-head-revert-btn" title="' + esc(btnTitle) + '" onclick="revertCall(' + d.id + ', this)">' + esc(btnLabel) + '</button>';
      } else {
        headActions.innerHTML = '';
      }
    }
    if (headMeta) {
      const statusPill = '<span class="pill ' + (d.ok ? 'ok' : 'err') + '">' + (d.ok ? 'OK' : 'ERROR') + '</span>';
      const timeMeta = d.ts
        ? '<span>·</span><span title="' + esc(formatCallTime(d.ts)) + '" data-time-ago="' + esc(d.ts) + '">' + esc(timeAgo(d.ts)) + '</span>'
        : '';
      const revPill = (!d.reverted && d.partialReverted)
        ? '<span>·</span><span class="pill info">reverted ' + esc(d.revertedCount) + '/' + esc(d.totalEntryCount) + '</span>'
        : '';
      headMeta.innerHTML =
        '<div class="call-head-meta">' +
        '<span>#' + d.id + '</span><span>·</span>' +
        statusPill + '<span>·</span>' +
        '<span title="' + esc(String(d.ms ?? 0) + ' ms') + '">' + esc(formatDurationShort(d.ms ?? 0)) + '</span>' +
        timeMeta + revPill +
        '</div>';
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
    const showRawJson = shouldShowRawJsonArgs(d.tool, parsedArgs, d.args);
    const errorHtml = d.ok ? '' : detailTextareaRow('Error', d.error || '(no error message)', { variant: 'err', wrap: true, copyable: true });
    const fallbackSummaryHtml = (!structured && d.summary) ? detailRow('Summary', d.summary) : '';
    const rawResponse = (d.ok && !resultHtml && d.result) ? String(d.result) : '';
    const techFooterHtml = renderTechnicalDetailsFooter(d, {
      showRawJson,
      rawResponse,
      open: !structured && !resultHtml && !errorHtml
    });

    body.innerHTML =
      errorHtml +
      fallbackSummaryHtml +
      structured +
      resultHtml +
      techFooterHtml;
    syncCallDetailNav();
    if (typeof requestAnimationFrame === 'function') {
      requestAnimationFrame(() => syncAllSplitDiffHeights());
    } else {
      syncAllSplitDiffHeights();
    }

    if (opts && opts.focusStepIndex != null) {
      const targetStep = body.querySelector('.batch-step-card[data-step-index="' + String(opts.focusStepIndex) + '"]');
      if (targetStep) {
        targetStep.open = true;
        targetStep.classList.add('is-focused');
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
  }
}

function closeCallDetail(opts){
  callDrawerOpenSeq++;
  stopDrawerPoll();
  callDetailOpen = false;
  callDetailKind = '';
  callDetailTargetId = null;
  currentCallDetailData = null;
  if (typeof document === 'undefined') return;
  const callsCard = document.getElementById('callsCard');
  if (callsCard) callsCard.classList.remove('is-detail');
  const feedView = document.getElementById('callsFeedView');
  if (feedView) feedView.hidden = false;
  const view = document.getElementById('callDetailView');
  if (view) {
    view.classList.remove('is-active');
    view.hidden = true;
    view.setAttribute('aria-hidden', 'true');
  }
  const navEl = document.getElementById('callDetailNav');
  if (navEl) navEl.style.display = 'none';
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
  if (body) body.innerHTML = '';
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
  if (body) body.innerHTML = '';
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

function renderCallsTable(d, opts){
  if (!d) return;
  latestCallsDashboard = d;
  const activeCalls = d.inFlightCalls || [];
  const activeIdSet = new Set(activeCalls.map(c => c.id));
  for (const existingId of [...liveCallStartMs.keys()]) {
    if (!activeIdSet.has(existingId)) liveCallStartMs.delete(existingId);
  }
  for (const c of activeCalls) {
    if (!liveCallStartMs.has(c.id)) {
      liveCallStartMs.set(c.id, Date.now() - Math.max(0, Number(c.elapsedMs) || 0));
    }
  }
  const allRecent = d.recentCalls || [];
  const filterState = callsFilterMode + '|' + callsSearchQuery;
  const filterChanged = prevCallsFilterState !== '' && prevCallsFilterState !== filterState;
  const reducedMotion = typeof window !== 'undefined' && typeof window.matchMedia === 'function'
    && window.matchMedia('(prefers-reduced-motion: reduce)').matches;
  const docHidden = typeof document !== 'undefined' && !!document.hidden;

  let curMaxDoneId = 0;
  for (const c of allRecent) {
    if (c && Number(c.id) > curMaxDoneId) curMaxDoneId = Number(c.id);
  }

  const wasHydrated = callsTableHydrated;
  let pacedReveal = false;

  if (!wasHydrated) {
    callsTableHydrated = true;
    clearCallsRenderQueue();
    revealedCallIds.clear();
    maxSeenDoneCallId = curMaxDoneId;
    for (const c of activeCalls) {
      if (c && c.id != null) revealedCallIds.add(c.id);
    }
    for (const c of allRecent) {
      if (c && c.id != null) {
        seenDoneCallIds.add(c.id);
        revealedCallIds.add(c.id);
      }
    }
  } else {
    if ((allRecent.length === 0 && activeCalls.length === 0) || (curMaxDoneId > 0 && curMaxDoneId < maxSeenDoneCallId)) {
      seenDoneCallIds.clear();
      revealedCallIds.clear();
      clearCallsRenderQueue();
      maxSeenDoneCallId = 0;
    }

    const presentIds = new Set();
    for (const c of activeCalls) if (c && c.id != null) presentIds.add(c.id);
    for (const c of allRecent) if (c && c.id != null) presentIds.add(c.id);

    const bypassQueue = !!(filterChanged || reducedMotion || docHidden || (opts && opts.flushAll));
    if (bypassQueue) {
      clearCallsRenderQueue();
      for (const id of presentIds) revealedCallIds.add(id);
    } else {
      // Prune queued IDs that disappeared before rendering
      if (callsRenderQueue.length) {
        callsRenderQueue = callsRenderQueue.filter(id => presentIds.has(id) && !revealedCallIds.has(id));
      }
      const queuedSet = new Set(callsRenderQueue);
      const newlyDiscovered = [];
      for (const id of presentIds) {
        if (!revealedCallIds.has(id) && !queuedSet.has(id)) {
          newlyDiscovered.push(id);
        }
      }
      if (newlyDiscovered.length) {
        newlyDiscovered.sort((a, b) => Number(a) - Number(b));
        for (const id of newlyDiscovered) callsRenderQueue.push(id);
      }
      // Cap huge catch-up bursts (e.g., waking from sleep) so UI stays responsive
      if (callsRenderQueue.length > CALL_RENDER_MAX_QUEUE_BACKLOG * 2) {
        const overflow = callsRenderQueue.splice(0, callsRenderQueue.length - CALL_RENDER_MAX_QUEUE_BACKLOG);
        for (const id of overflow) revealedCallIds.add(id);
      }
      if (callsRenderQueue.length > 0) {
        const nowMs = Date.now();
        if (!callsRenderQueueTimer && (nowMs - lastCallRevealAt) >= CALL_RENDER_MIN_GAP_MS) {
          const nextId = callsRenderQueue.shift();
          if (nextId !== undefined) {
            revealedCallIds.add(nextId);
            lastCallRevealAt = nowMs;
            pacedReveal = true;
          }
        }
        if (callsRenderQueue.length > 0) {
          scheduleCallsRenderQueueDrain();
        }
      }
    }

    if (revealedCallIds.size > 300) {
      for (const oldId of [...revealedCallIds]) {
        if (!presentIds.has(oldId)) revealedCallIds.delete(oldId);
      }
    }
  }

  const visibleActive = activeCalls.filter(c => c && revealedCallIds.has(c.id));
  const visibleRecent = allRecent.filter(c => c && revealedCallIds.has(c.id));
  const filteredActive = filterRecentCalls(visibleActive.map(c => ({ ...c, ok: true })), callsFilterMode, callsSearchQuery);
  const filteredCalls = filterRecentCalls(visibleRecent, callsFilterMode, callsSearchQuery);
  const totalCount = visibleRecent.length;
  const countLabel = (callsFilterMode !== 'all' || callsSearchQuery.trim())
    ? '(' + filteredCalls.length + '/' + totalCount + (visibleActive.length ? ' · ' + visibleActive.length + ' running' : '') + ')'
    : '(' + totalCount + (visibleActive.length ? ' · ' + visibleActive.length + ' running' : '') + ')';
  document.getElementById('callsCount').textContent = countLabel;
  const liveIdsKey = filteredActive.map(c => c.id + ':' + (Array.isArray(c.liveSteps) ? c.liveSteps.map(s => (s.index ?? '') + batchStepStateCode(s)).join('.') : '0') + ':' + (c.totalSteps ?? '')).join(',');
  const doneKey = filteredCalls.length ? filteredCalls.map(c => c.id + (c.ok ? '' : '!')).join(',') : '0';
  const revIds = filteredCalls.filter(c => c.reverted || c.partialReverted).map(c => c.id + ':' + (c.reverted ? 'all' : String(c.revertedCount || 0))).join(',');
  const callsKey = filterState + '|live:' + liveIdsKey + '|done:' + doneKey + '|rev:' + revIds;
  if (callsKey === prevCallsKey) return;
  prevCallsFilterState = filterState;
  prevCallsKey = callsKey;

  const newlyFinishedShimmers = [];
  if (wasHydrated) {
    for (const c of visibleRecent) {
      if (!c || c.id == null) continue;
      if (!seenDoneCallIds.has(c.id)) {
        seenDoneCallIds.add(c.id);
        if (!filterChanged) {
          const cls = getCommandFinishShimmer(c);
          if (cls) newlyFinishedShimmers.push({ id: String(c.id), cls });
        }
      }
    }
    if (curMaxDoneId > maxSeenDoneCallId) maxSeenDoneCallId = curMaxDoneId;
    if (seenDoneCallIds.size > 300) {
      const keep = new Set(allRecent.map(c => c.id));
      for (const oldId of [...seenDoneCallIds]) {
        if (!keep.has(oldId)) seenDoneCallIds.delete(oldId);
      }
    }
  }
  const cb = document.getElementById('callsBody');
  const liveItems = filteredActive.map(c => {
    const isBatch = isBatchToolName(c.tool);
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
        '<span class="call-detail-text mono">' + formatCallTableSummaryHtml({ ...c, ok: true }) + '</span>' +
        formatCallMetaChipHtml(c, true) +
        '</button></div>'
    };
  });
  const doneItems = filteredCalls.map(c => {
    if (isBatchToolName(c.tool)) {
      const stepCnt = Array.isArray(c.meta?.stepSummaries) ? c.meta.stepSummaries.length : 0;
      const revState = c.reverted ? 'all' : (c.partialReverted ? ('p' + (c.revertedCount || 0)) : '0');
      return {
        key: 'call:' + c.id,
        stateKey: 'done-batch|' + revState + '|' + (c.ok ? '1' : '0') + '|' + stepCnt,
        html: '<div class="call-row call-batch-row" role="listitem" data-call-id="' + c.id + '">' +
          renderBatchCallCellHtml(c, false) + '</div>'
      };
    }
    const textCls = 'call-detail-text mono' + (c.ok ? '' : ' call-detail-err');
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
    el => el.dataset.liveCallId ? 'call:' + el.dataset.liveCallId : (el.dataset.callId ? 'call:' + el.dataset.callId : ''),
    '<div class="calls-feed-empty empty">' + (totalCount ? 'No tool calls match the current filter.' : 'No tool calls yet.') + '</div>',
    { animateShift: !filterChanged, pacedReveal }
  );
  if (!reducedMotion && newlyFinishedShimmers.length && newlyFinishedShimmers.length <= 4) {
    for (const item of newlyFinishedShimmers) {
      const rowEl = cb.querySelector('.call-row[data-call-id="' + item.id + '"]');
      if (rowEl) triggerCallFinishShimmer(rowEl, item.cls);
    }
  }
  if (callDetailOpen && typeof syncCallDetailNav === 'function') syncCallDetailNav();
}
