// Workspace Changed Files / Rollback, Tool Efficiency Breakdown, and In-App Manual Command Dispatcher

// ---------------------------------------------------------------------------
// 1. Workspace Changed Files / Rollback Split Card
// ---------------------------------------------------------------------------

function changedFileStatusMeta(status){
  switch (status) {
    case 'created': return { label: 'Added', cls: 'cf-status-created' };
    case 'deleted': return { label: 'Deleted', cls: 'cf-status-deleted' };
    case 'moved': return { label: 'Moved', cls: 'cf-status-moved' };
    case 'reverted': return { label: 'Reverted', cls: 'cf-status-reverted' };
    default: return { label: 'Modified', cls: 'cf-status-modified' };
  }
}

function setChangedFilesSearch(val){
  changedFilesSearch = String(val || '');
  const clr = typeof document !== 'undefined' ? document.getElementById('changedFilesSearchClearBtn') : null;
  if (clr) clr.style.display = changedFilesSearch ? 'inline-flex' : 'none';
  if (lastDashboard) renderChangedFilesList(lastDashboard);
}

function clearChangedFilesSearch(){
  const inp = typeof document !== 'undefined' ? document.getElementById('changedFilesSearch') : null;
  if (inp) {
    inp.value = '';
    if (typeof inp.focus === 'function') inp.focus();
  }
  setChangedFilesSearch('');
}

function sortChangedFilesAlphabetically(files){
  const list = Array.isArray(files) ? files.filter(Boolean).slice() : [];
  list.sort((a, b) => {
    const ar = a.canRevert ? 0 : 1;
    const br = b.canRevert ? 0 : 1;
    if (ar !== br) return ar - br;
    const aRel = String(a.rel || '');
    const bRel = String(b.rel || '');
    const aBase = aRel.split('/').pop() || aRel;
    const bBase = bRel.split('/').pop() || bRel;
    return aBase.localeCompare(bBase, undefined, { sensitivity: 'base' })
      || aRel.localeCompare(bRel, undefined, { sensitivity: 'base' });
  });
  return list;
}

function getChangedFileRootInfo(rel, d){
  const raw = String(rel || '');
  const m = raw.match(/^@([^/]+)(?:\/(.*))?$/);
  if (m) {
    return {
      key: '@' + m[1],
      label: '@' + m[1],
      innerRel: m[2] || ''
    };
  }
  const primaryName = (d && d.project && typeof folderNameOf === 'function')
    ? folderNameOf(d.project)
    : 'Primary';
  return {
    key: '__primary__',
    label: primaryName || 'Primary',
    innerRel: raw
  };
}

function groupChangedFilesByRoot(files, d){
  const list = Array.isArray(files) ? files.filter(Boolean) : [];
  const hasExtraRoots = Array.isArray(d?.extraRoots) && d.extraRoots.length > 0;
  const hasAliasFile = list.some(f => typeof f.rel === 'string' && f.rel.startsWith('@'));
  const multiRoot = hasExtraRoots || hasAliasFile;
  if (!multiRoot) {
    return {
      multiRoot: false,
      groups: [{ key: '__primary__', label: '', files: sortChangedFilesAlphabetically(list) }]
    };
  }
  const map = new Map();
  for (const f of list) {
    const info = getChangedFileRootInfo(f.rel, d);
    let grp = map.get(info.key);
    if (!grp) {
      grp = { key: info.key, label: info.label, files: [] };
      map.set(info.key, grp);
    }
    grp.files.push({ ...f, _innerRel: info.innerRel });
  }
  const groups = [...map.values()];
  groups.sort((a, b) => {
    if (a.key === '__primary__' && b.key !== '__primary__') return -1;
    if (b.key === '__primary__' && a.key !== '__primary__') return 1;
    return a.label.localeCompare(b.label, undefined, { sensitivity: 'base' });
  });
  for (const g of groups) {
    g.files = sortChangedFilesAlphabetically(g.files);
  }
  return { multiRoot: true, groups };
}

function toggleChangedFilesRootGroup(rootKey){
  if (!rootKey) return;
  if (changedFilesCollapsedRoots.has(rootKey)) changedFilesCollapsedRoots.delete(rootKey);
  else changedFilesCollapsedRoots.add(rootKey);
  if (lastDashboard) renderChangedFilesList(lastDashboard, { suppressShimmers: true });
}

function isOnChangedFilesPage(){
  return currentView === 'workspace'
    && currentWorkspaceTab === 'tool-calls'
    && currentToolCallsSection === 'changes'
    && !callDetailOpen
    && !(typeof document !== 'undefined' && document.hidden);
}

function markChangedFilesLeft(){
  if (!changedFilesHydrated) return;
  if (!changedFilesLeftAt) changedFilesLeftAt = Date.now();
}

function refreshChangedFilesWithLoadingTransition(opts){
  const seq = ++changedFilesRefreshSeq;
  if (changedFilesLoadingTimer) {
    clearTimeout(changedFilesLoadingTimer);
    changedFilesLoadingTimer = null;
  }
  changedFilesLeftAt = 0;

  const canAnim = (typeof canAnimateCallsSwap === 'function' ? canAnimateCallsSwap(opts) : true) && typeof document !== 'undefined';
  const listEl = typeof document !== 'undefined' ? document.getElementById('changedFilesList') : null;
  const loadingEl = typeof document !== 'undefined' ? document.getElementById('changedFilesLoading') : null;
  if (!canAnim || !listEl || !loadingEl) {
    changedFilesDirtyWhileAway = false;
    changedFilesIsReloading = false;
    if (loadingEl) loadingEl.hidden = true;
    if (listEl) listEl.classList.remove('is-fading-out', 'is-fading-in');
    if (lastDashboard) {
      prevChangedFilesKey = '';
      renderChangedFilesCard(lastDashboard, { forceDiff: true, suppressShimmers: true });
    }
    if (typeof tick === 'function' && !(opts && opts.skipTick)) tick();
    return;
  }

  changedFilesIsReloading = true;
  listEl.classList.remove('is-fading-in');
  listEl.classList.add('is-fading-out');
  loadingEl.hidden = false;

  const minDwell = new Promise(r => {
    changedFilesLoadingTimer = setTimeout(() => {
      changedFilesLoadingTimer = null;
      r();
    }, 200);
  });
  const fetchFresh = (typeof tick === 'function' && !(opts && opts.skipTick))
    ? Promise.resolve(tick()).catch(() => {})
    : Promise.resolve();
  Promise.all([minDwell, fetchFresh]).then(() => {
    if (seq !== changedFilesRefreshSeq) return;
    changedFilesDirtyWhileAway = false;
    changedFilesIsReloading = false;
    loadingEl.hidden = true;
    if (lastDashboard) {
      prevChangedFilesKey = '';
      renderChangedFilesCard(lastDashboard, { forceDiff: true, suppressShimmers: true });
    }
    listEl.classList.remove('is-fading-out');
    void listEl.offsetWidth;
    listEl.classList.add('is-fading-in');
    if (typeof syncScrollFades === 'function') syncScrollFades(listEl);
  });
}

function onChangedFilesRevisited(opts){
  if (!changedFilesLeftAt && !changedFilesDirtyWhileAway && !(opts && opts.forceLoading)) return;
  const shouldShowLoading = changedFilesDirtyWhileAway || !!(opts && opts.forceLoading);
  changedFilesLeftAt = 0;
  if (shouldShowLoading) {
    changedFilesAwaitingReturnTick = false;
    refreshChangedFilesWithLoadingTransition(opts);
  } else if (opts && opts.checkFresh) {
    changedFilesAwaitingReturnTick = true;
    if (typeof tick === 'function') tick();
  }
}

function renderChangedFilesList(d, opts){
  if (typeof document === 'undefined' || !d) return;
  const listEl = document.getElementById('changedFilesList');
  if (!listEl) return;
  const files = Array.isArray(d.changedFiles) ? d.changedFiles : [];
  const allowShimmer = changedFilesHydrated && isOnChangedFilesPage() && !(opts && opts.suppressShimmers) && !changedFilesIsReloading;
  const newlyTouched = new Set();
  const nextMeta = new Map();
  for (const f of files) {
    if (!f || !f.rel) continue;
    const prev = changedFilesSeenMeta.get(f.rel);
    const sig = { latestCallId: Number(f.latestCallId || 0), status: String(f.status || ''), callCount: Number(f.callCount || 0) };
    nextMeta.set(f.rel, sig);
    if (allowShimmer && (!prev || sig.latestCallId > prev.latestCallId || sig.callCount > prev.callCount || sig.status !== prev.status)) {
      newlyTouched.add(f.rel);
    }
  }
  changedFilesSeenMeta.clear();
  for (const [k, v] of nextMeta.entries()) changedFilesSeenMeta.set(k, v);
  if (!changedFilesHydrated) changedFilesHydrated = true;

  if (!files.length) {
    const emptyMsg = d.changedFilesMode === 'git'
      ? 'Working tree clean — no uncommitted changes.'
      : 'No modified files in this session yet.';
    listEl.innerHTML = '<div class="dispatch-list-empty muted">' + emptyMsg + '</div>';
    if (typeof syncScrollFades === 'function') syncScrollFades(listEl);
    return;
  }
  const q = changedFilesSearch.trim();
  const filtered = q
    ? files.filter(f => matchesSearchQuery([f.rel, f.srcRel, f.dstRel, f.status, f.latestTool], q))
    : files;
  if (!filtered.length) {
    listEl.innerHTML = '<div class="dispatch-list-empty muted">No matching files.</div>';
    if (typeof syncScrollFades === 'function') syncScrollFades(listEl);
    return;
  }

  const grouped = groupChangedFilesByRoot(filtered, d);
  const renderItem = (f, stripRootPrefix) => {
    const st = changedFileStatusMeta(f.status);
    const isSel = f.rel === changedFilesSelectedPath;
    const rawRel = String(f.rel || '(file)');
    const displayRel = stripRootPrefix && typeof f._innerRel === 'string' ? f._innerRel : rawRel;
    const slashIdx = displayRel.lastIndexOf('/');
    const baseName = slashIdx >= 0 ? displayRel.slice(slashIdx + 1) : (rawRel.split('/').pop() || rawRel);
    const dirPart = slashIdx >= 0 ? displayRel.slice(0, slashIdx) : '';
    const fallbackSub = f.callCount > 1
      ? (f.callCount + ' edits')
      : (f.latestCallId ? ('call #' + f.latestCallId) : (f.gitTracked ? 'git' : 'untracked'));
    const subLabel = f.kind === 'move' && f.srcRel && f.dstRel
      ? ('from ' + f.srcRel)
      : (dirPart || fallbackSub);
    const fileIco = typeof fileTypeIconSvg === 'function' ? fileTypeIconSvg(rawRel, 18) : toolIconSvg('edit_files');
    const shimmerCls = newlyTouched.has(rawRel) ? ' cf-row-shimmer' : '';
    const ignoredBadge = f.gitIgnored
      ? '<span class="cf-gitignored-badge" title="Ignored by .gitignore (tracked via MCP session snapshot)">gitignored</span>'
      : '';
    return '<button type="button" class="dispatch-tool-item cf-list-item' + (isSel ? ' is-selected' : '') + (f.reverted ? ' is-reverted' : '') + shimmerCls + '" data-cf-select="' + esc(rawRel) + '" title="' + esc(rawRel) + '">' +
      fileIco +
      '<span class="dispatch-tool-item-text">' +
        '<span class="dispatch-tool-item-name">' + esc(baseName) + '</span>' +
        '<span class="dispatch-tool-item-raw mono">' + esc(subLabel) + '</span>' +
      '</span>' +
      ignoredBadge +
      '<span class="cf-status-badge ' + st.cls + '">' + esc(st.label) + '</span>' +
    '</button>';
  };

  if (!grouped.multiRoot) {
    listEl.innerHTML = grouped.groups[0].files.map(f => renderItem(f, false)).join('');
  } else {
    const chevSvg = '<svg class="cf-root-chev" viewBox="0 0 24 24" width="12" height="12" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><polyline points="6 9 12 15 18 9"/></svg>';
    const folderSvg = '<svg class="cf-root-ico" viewBox="0 0 24 24" width="12" height="12" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M22 19a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h5l2 3h9a2 2 0 0 1 2 2z"/></svg>';
    listEl.innerHTML = grouped.groups.map(grp => {
      const collapsed = changedFilesCollapsedRoots.has(grp.key);
      const isAlias = grp.key.startsWith('@');
      const itemsHtml = collapsed ? '' : ('<div class="cf-root-group-items">' + grp.files.map(f => renderItem(f, isAlias)).join('') + '</div>');
      return '<div class="cf-root-group' + (collapsed ? ' is-collapsed' : '') + '" data-cf-root-group="' + esc(grp.key) + '">' +
        '<button type="button" class="cf-root-group-hdr" data-cf-group-toggle="' + esc(grp.key) + '" aria-expanded="' + (collapsed ? 'false' : 'true') + '">' +
          chevSvg +
          folderSvg +
          '<span class="cf-root-group-name' + (isAlias ? ' mono' : '') + '">' + esc(grp.label) + '</span>' +
          '<span class="cf-root-group-count mono">' + esc(grp.files.length) + '</span>' +
        '</button>' +
        itemsHtml +
      '</div>';
    }).join('');
  }
  if (typeof syncScrollFades === 'function') syncScrollFades(listEl);
}

function renderChangedFilesEmptyDetail(){
  if (typeof document === 'undefined') return;
  const hdr = document.getElementById('changedFilesDetailHeader');
  const body = document.getElementById('changedFilesDetailBody');
  const scroll = document.getElementById('changedFilesDetailScroll');
  const isGitMode = lastDashboard?.changedFilesMode === 'git';
  if (hdr) {
    hdr.innerHTML = '<div class="dispatch-head-row"><div class="dispatch-head-title"><strong>' + (isGitMode ? 'Git Working Tree Changes' : 'Session Rollback Ledger') + '</strong></div></div>' +
      '<div class="dispatch-head-desc">' + (isGitMode
        ? 'Uncommitted workspace changes (plus gitignored MCP edits) appear here with diffs and rollback to HEAD.'
        : 'Files created, edited, moved, or deleted during this workspace session appear here with full diffs and 1-click rollback.') + '</div>';
  }
  if (body) {
    body.innerHTML = '<div class="cf-empty-state muted">' + (isGitMode
      ? 'Working tree clean — no uncommitted changes.'
      : 'No files have been modified in this workspace session yet.') + '</div>';
  }
  if (scroll && typeof syncScrollFades === 'function') syncScrollFades(scroll);
}

async function loadChangedFileDetail(relPath, opts){
  if (typeof document === 'undefined') return;
  const hdr = document.getElementById('changedFilesDetailHeader');
  const body = document.getElementById('changedFilesDetailBody');
  const scroll = document.getElementById('changedFilesDetailScroll');
  if (!relPath) {
    changedFilesLastRenderedKey = '';
    renderChangedFilesEmptyDetail();
    return;
  }
  const files = Array.isArray(lastDashboard?.changedFiles) ? lastDashboard.changedFiles : [];
  const metaRec = files.find(f => f && f.rel === relPath) || null;
  const targetKey = JSON.stringify([relPath, metaRec?.status || '', metaRec?.canRevert ? 1 : 0, metaRec?.latestCallId || 0, metaRec?.callCount || 0, metaRec?.gitIgnored ? 1 : 0]);
  if (!(opts && opts.force) && targetKey === changedFilesLastRenderedKey) return;
  changedFilesLastRenderedKey = targetKey;

  const seq = ++changedFilesDiffSeq;
  const initBaseName = String(relPath).split('/').pop() || String(relPath);
  const fileIco = typeof fileTypeIconSvg === 'function' ? fileTypeIconSvg(relPath, 19) : toolIconSvg('edit_files');
  if (hdr) {
    hdr.innerHTML = '<div class="dispatch-head-row"><div class="dispatch-head-title">' + fileIco +
      '<strong class="cf-detail-title mono" title="' + esc(relPath) + '">' + esc(initBaseName) + '</strong></div></div>' +
      '<div class="dispatch-head-desc">Loading session diff…</div>';
  }
  if (body) body.innerHTML = '<div class="cf-empty-state muted">Loading file diff…</div>';
  try {
    const r = await apiFetch(withCallWsQuery('/api/changed-files/diff?path=' + encodeURIComponent(relPath), selectedWorkspaceId));
    if (seq !== changedFilesDiffSeq) return;
    const d = await r.json();
    if (seq !== changedFilesDiffSeq) return;
    if (!r.ok || !d.success) throw new Error(d.error || 'Could not load diff');

    const fullRel = String(d.rel || relPath);
    const baseName = fullRel.split('/').pop() || fullRel;
    const actionHtml = d.canRevert
      ? '<button type="button" class="btn btn-danger-ghost call-head-revert-btn" data-cf-revert="' + esc(fullRel) + '">Revert File</button>'
      : '<span class="pill info call-head-rev-badge">Reverted</span>';
    const detailIgnoredBadge = (d.gitIgnored || metaRec?.gitIgnored)
      ? '<span class="cf-gitignored-badge" title="Ignored by .gitignore (diff &amp; revert use MCP session snapshot)">gitignored</span>'
      : '';
    if (hdr) {
      hdr.innerHTML =
        '<div class="dispatch-head-row">' +
          '<div class="dispatch-head-title">' +
            (typeof fileTypeIconSvg === 'function' ? fileTypeIconSvg(fullRel, 19) : toolIconSvg('edit_files')) +
            '<strong class="cf-detail-title mono" title="' + esc(fullRel) + '">' + esc(baseName) + '</strong>' +
            detailIgnoredBadge +
          '</div>' +
          '<div class="cf-detail-head-actions">' + actionHtml + '</div>' +
        '</div>';
    }

    if (d.binary) {
      if (body) body.innerHTML = detailRow('File Diff', 'Binary file — inline text diff preview is not available.');
      if (scroll && typeof syncScrollFades === 'function') syncScrollFades(scroll);
      return;
    }

    const diffLabel = d.kind === 'move' && d.srcRel && d.dstRel
      ? ('Moved ' + d.srcRel + ' → ' + d.dstRel)
      : fullRel;
    const diffHtml = typeof renderDiffBlock === 'function'
      ? renderDiffBlock(diffLabel, d.beforeText || '', d.afterText || '', {
          oldStartLine: 1,
          newStartLine: 1,
          controlsSubbar: true,
          removedTruncated: !!d.truncated,
          insertedTruncated: !!d.truncated,
          truncationCap: 65536,
          copyText: d.existsNow ? (d.afterText || '') : '',
          copyTitle: 'Copy current file content',
          note: d.status === 'deleted' ? 'File was deleted during this session.' : (d.status === 'created' ? 'New file created during this session.' : '')
        })
      : detailRow('Diff', (d.afterText || '(empty)'));
    if (body) body.innerHTML = diffHtml;
    if (typeof requestAnimationFrame === 'function') {
      requestAnimationFrame(() => {
        if (typeof syncAllSplitDiffHeights === 'function') syncAllSplitDiffHeights();
        if (scroll && typeof syncScrollFades === 'function') syncScrollFades(scroll);
      });
    } else {
      if (typeof syncAllSplitDiffHeights === 'function') syncAllSplitDiffHeights();
      if (scroll && typeof syncScrollFades === 'function') syncScrollFades(scroll);
    }
  } catch (e) {
    if (seq !== changedFilesDiffSeq) return;
    if (body) body.innerHTML = detailTextareaRow('Error', e.message, { variant: 'err', wrap: true });
    if (scroll && typeof syncScrollFades === 'function') syncScrollFades(scroll);
  }
}

function selectChangedFile(relPath, opts){
  if (!relPath) return;
  changedFilesSelectedPath = relPath;
  if (lastDashboard) renderChangedFilesList(lastDashboard, { suppressShimmers: true });
  return loadChangedFileDetail(relPath, opts);
}

function openChangedFileDiff(relPath){
  if (!relPath) return;
  if (typeof setToolCallsSection === 'function' && currentToolCallsSection !== 'changes') {
    setToolCallsSection('changes');
  }
  return selectChangedFile(relPath, { force: true });
}

function renderChangedFilesCard(d, opts){
  if (typeof document === 'undefined' || !d) return;
  const countEl = document.getElementById('changedFilesCount');
  const railDot = document.getElementById('tcRailChangesDot');
  const files = Array.isArray(d.changedFiles) ? d.changedFiles : [];
  const activeCnt = files.filter(f => f && f.canRevert).length;

  if (railDot) railDot.classList.toggle('is-visible', activeCnt > 0);
  if (countEl) {
    countEl.textContent = !files.length
      ? '(0)'
      : (activeCnt === files.length ? '(' + files.length + ')' : '(' + activeCnt + '/' + files.length + ')');
  }

  const filesSig = JSON.stringify(files.map(f => [f.rel, f.status, f.canRevert ? 1 : 0, f.callCount, f.latestCallId, f.gitIgnored ? 1 : 0, d.changedFilesMode || '']));
  if (changedFilesAwaitingReturnTick) {
    changedFilesAwaitingReturnTick = false;
    if (changedFilesHydrated && filesSig !== changedFilesLastRenderedSig && !changedFilesIsReloading) {
      changedFilesDirtyWhileAway = true;
      refreshChangedFilesWithLoadingTransition({ skipTick: true });
      return;
    }
  }
  if (!isOnChangedFilesPage() && changedFilesHydrated && filesSig !== changedFilesLastRenderedSig) {
    changedFilesDirtyWhileAway = true;
  }
  if (changedFilesIsReloading) return;

  if (!files.length) {
    changedFilesSelectedPath = '';
    changedFilesLastRenderedKey = '';
    changedFilesLastRenderedSig = filesSig;
    if (prevChangedFilesKey !== 'empty' || (opts && opts.forceDiff)) {
      prevChangedFilesKey = 'empty';
      renderChangedFilesList(d, opts);
      renderChangedFilesEmptyDetail();
    }
    return;
  }

  const sortedForDefault = sortChangedFilesAlphabetically(files);
  if (!changedFilesSelectedPath || !files.some(f => f && f.rel === changedFilesSelectedPath)) {
    changedFilesSelectedPath = sortedForDefault[0].rel;
  }

  const nextKey = JSON.stringify([changedFilesSelectedPath, filesSig]);
  const changed = nextKey !== prevChangedFilesKey;
  if (changed) {
    prevChangedFilesKey = nextKey;
    changedFilesLastRenderedSig = filesSig;
    renderChangedFilesList(d, opts);
  }
  if ((changed || (opts && opts.forceDiff)) && (currentToolCallsSection === 'changes' || (opts && opts.forceDiff))) {
    loadChangedFileDetail(changedFilesSelectedPath, { force: !!(opts && opts.forceDiff) });
  }
}

function renderChangedFilesStrip(d, opts){
  return renderChangedFilesCard(d, opts);
}

async function revertChangedFile(relPath, btn, force){
  if (!relPath) return;
  if (!force && typeof openConfirmModal === 'function') {
    const files = Array.isArray(lastDashboard?.changedFiles) ? lastDashboard.changedFiles : [];
    const rec = files.find(f => f && f.rel === relPath) || null;
    const isCreated = rec && rec.status === 'created';
    const isGitReset = lastDashboard?.changedFilesMode === 'git' && !(rec && rec.gitIgnored);
    const isGitTracked = isGitReset && rec && rec.gitTracked !== false && !isCreated;
    const baseName = String(relPath).split('/').pop() || String(relPath);
    const okConfirm = await openConfirmModal({
      title: isGitReset ? (isGitTracked ? 'Revert File to HEAD?' : 'Delete Untracked File?') : 'Revert File Changes?',
      body: isGitReset
        ? (isGitTracked
          ? ('Reset "' + baseName + '" (' + relPath + ') back to Git HEAD?')
          : ('Remove untracked file "' + baseName + '" (' + relPath + ') from disk?'))
        : (isCreated
          ? ('Revert "' + baseName + '" (' + relPath + ')? This file was created during this session and will be removed from disk.')
          : ('Revert all tracked session edits to "' + baseName + '" (' + relPath + ') and restore its pre-session contents?')),
      warning: isGitReset
        ? (isGitTracked
          ? 'This discards ALL uncommitted changes to this file (including local and IDE edits) and restores HEAD.'
          : 'This permanently deletes the untracked file from disk.')
        : 'This overwrites the current file on disk and cannot be undone from the dashboard.',
      confirmLabel: isGitReset ? (isGitTracked ? 'Revert to HEAD' : 'Delete File') : 'Revert File',
      variant: 'danger'
    });
    if (!okConfirm) return;
  }
  const origLabel = btn ? btn.textContent : '';
  if (btn) {
    btn.disabled = true;
    btn.textContent = force ? 'Forcing…' : 'Reverting…';
  }
  try {
    const res = await apiFetch('/api/revert-file', {
      method: 'POST',
      json: { path: relPath, force: !!force, workspaceId: selectedWorkspaceId }
    });
    const out = await res.json();
    if (res.status === 409 && out.conflict && !force) {
      const okForce = await openConfirmModal({
        title: 'File Modified Externally',
        body: out.error || ('File "' + relPath + '" changed on disk after the last tracked tool call.'),
        warning: 'Force Revert will overwrite the current disk contents with the pre-session snapshot.',
        confirmLabel: 'Force Revert',
        variant: 'danger'
      });
      if (okForce) {
        return await revertChangedFile(relPath, btn, true);
      }
      return;
    }
    if (!res.ok || !out.success) {
      showToast('Revert failed: ' + (out.error || 'Unknown error'), 'err');
      return;
    }
    showToast('Reverted ' + relPath, 'ok');
    prevChangedFilesKey = '';
    changedFilesLastRenderedKey = '';
    if (typeof tick === 'function') await tick();
    if (changedFilesSelectedPath === relPath) {
      await loadChangedFileDetail(relPath, { force: true });
    }
  } catch (e) {
    showToast('Revert failed: ' + e.message, 'err');
  } finally {
    if (btn) {
      btn.disabled = false;
      btn.textContent = origLabel;
    }
  }
}

// ---------------------------------------------------------------------------
// 1B. MCP Context Footprint (Stats Tab)
// ---------------------------------------------------------------------------

function formatCompactTokens(n){
  const num = Math.max(0, Math.round(Number(n) || 0));
  if (num >= 1_000_000) return (num / 1_000_000).toFixed(num >= 10_000_000 ? 0 : 1) + 'M';
  if (num >= 1_000) return (num / 1_000).toFixed(num >= 100_000 ? 0 : 1) + 'k';
  return String(num);
}

function setContextFootprintSession(sessionId){
  contextFootprintSelectedSession = String(sessionId || 'latest') || 'latest';
  prevContextFootprintKey = '';
  if (lastDashboard) renderContextFootprint(lastDashboard);
}

async function startNewContextFootprintChat(btn){
  if (btn) btn.disabled = true;
  try {
    const targetSession = (contextFootprintSelectedSession !== 'all' && contextFootprintSelectedSession !== 'latest')
      ? contextFootprintSelectedSession
      : null;
    const res = await apiFetch('/api/context-footprint/new-chat', {
      method: 'POST',
      json: { workspaceId: selectedWorkspaceId, sessionId: targetSession }
    });
    const out = await res.json();
    if (!res.ok || !out.success) throw new Error(out.error || 'Could not start a new chat segment');
    contextFootprintSelectedSession = 'latest';
    prevContextFootprintKey = '';
    showToast(out.reset ? 'Archived previous chat — tracking fresh token window' : 'Ready to track next chat', 'ok');
    if (typeof tick === 'function') await tick();
  } catch (e) {
    showToast(e.message, 'err');
  } finally {
    if (btn) btn.disabled = false;
  }
}

function renderContextFootprint(d){
  if (typeof document === 'undefined' || !d) return;
  const bodyEl = document.getElementById('contextFootprintBody');
  const summaryEl = document.getElementById('contextFootprintSummary');
  const pickerEl = document.getElementById('contextFootprintSessionPicker');
  if (!bodyEl) return;

  const fp = (d.contextFootprint && typeof d.contextFootprint === 'object')
    ? d.contextFootprint
    : { aggregate: null, sessions: [] };
  const sessions = Array.isArray(fp.sessions) ? fp.sessions : [];
  const aggregate = (fp.aggregate && typeof fp.aggregate === 'object')
    ? fp.aggregate
    : { totalTokens: 0, initTokens: 0, toolsListTokens: 0, latestToolsListTokens: 0, toolsListCount: 0, toolRequestTokens: 0, toolResponseTokens: 0, toolCallCount: 0, promptsResourcesTokens: 0, topTools: [] };
  const latestSession = sessions.find(s => s && !s.archivedSegment) || sessions[0] || null;

  if (contextFootprintSelectedSession !== 'all' && contextFootprintSelectedSession !== 'latest' && !sessions.some(s => s && s.sessionId === contextFootprintSelectedSession)) {
    contextFootprintSelectedSession = 'latest';
  }

  const nextKey = contextFootprintSelectedSession + '|' + JSON.stringify([aggregate, sessions]);
  if (nextKey === prevContextFootprintKey) return;
  prevContextFootprintKey = nextKey;

  const activeData = contextFootprintSelectedSession === 'all'
    ? aggregate
    : (contextFootprintSelectedSession === 'latest'
      ? (latestSession || aggregate)
      : (sessions.find(s => s && s.sessionId === contextFootprintSelectedSession) || latestSession || aggregate));

  if (pickerEl) {
    if (sessions.length) {
      const latestTokLabel = latestSession ? (' (' + formatCompactTokens(latestSession.totalTokens) + ' tok)') : '';
      const options = [
        { value: 'latest', label: 'Latest Session' + latestTokLabel },
        { value: 'all', label: 'Workspace Total (' + formatCompactTokens(aggregate.totalTokens) + ' tok)' }
      ].concat(sessions.map(s => {
        const who = s.clientName || (s.provider && s.provider !== 'mcp' ? s.provider : 'MCP');
        const dot = s.active ? '● ' : '';
        return {
          value: s.sessionId,
          label: dot + who + ' · ' + s.shortId + ' (' + formatCompactTokens(s.totalTokens) + ' tok)'
        };
      }));
      const canStartNewChat = sessions.some(s => s && !s.archivedSegment && Number(s.totalTokens) > 0);
      pickerEl.innerHTML =
        renderAppDropdownHtml({
          id: 'contextFootprintSessionSelect',
          value: contextFootprintSelectedSession,
          options,
          ariaLabel: 'Select MCP Session',
          compact: true,
          onchange: 'setContextFootprintSession(this.value)'
        }) +
        (canStartNewChat
          ? '<button type="button" class="btn cfp-new-chat-btn" title="Archive current chat tokens and start a fresh window" onclick="startNewContextFootprintChat(this)">New Chat</button>'
          : '');
    } else {
      pickerEl.innerHTML = '';
    }
  }

  const totalTok = Number(activeData.totalTokens) || 0;
  if (summaryEl) {
    const pills = [
      '<span class="eff-summary-pill"><strong>~' + esc(formatCompactTokens(totalTok)) + '</strong> est. tokens</span>'
    ];
    if (Number(activeData.latestToolsListTokens) > 0) {
      pills.push('<span class="eff-summary-pill"><strong>~' + esc(formatCompactTokens(activeData.latestToolsListTokens)) + '</strong> schemas</span>');
    }
    if (Number(activeData.toolCallCount) > 0) {
      pills.push('<span class="eff-summary-pill"><strong>' + esc(activeData.toolCallCount) + '</strong> calls</span>');
    }
    if (Number(activeData.savedTokens) > 0) {
      const pctTag = Number(activeData.savingsPct) > 0 ? ' (' + esc(activeData.savingsPct) + '%)' : '';
      pills.push('<span class="eff-summary-pill cfp-saved-pill"><strong>~' + esc(formatCompactTokens(activeData.savedTokens)) + '</strong> saved' + pctTag + '</span>');
    }
    summaryEl.innerHTML = pills.join('');
  }

  if (totalTok <= 0) {
    bodyEl.innerHTML = '<div class="eff-empty muted">No MCP context activity recorded in this workspace session yet.</div>';
    return;
  }

  const segments = [
    { key: 'schemas', label: 'Schemas (tools/list)', cls: 'cfp-seg-schemas', tokens: Number(activeData.toolsListTokens) || 0 },
    { key: 'init', label: 'Instructions (init)', cls: 'cfp-seg-init', tokens: Number(activeData.initTokens) || 0 },
    { key: 'req', label: 'Tool Inputs', cls: 'cfp-seg-req', tokens: Number(activeData.toolRequestTokens) || 0 },
    { key: 'res', label: 'Tool Outputs', cls: 'cfp-seg-res', tokens: Number(activeData.toolResponseTokens) || 0 },
    { key: 'other', label: 'Prompts / Resources', cls: 'cfp-seg-other', tokens: Number(activeData.promptsResourcesTokens) || 0 }
  ];

  const barHtml = '<div class="cfp-bar" role="img" aria-label="Estimated MCP context token breakdown">' +
    segments.filter(seg => seg.tokens > 0).map(seg => {
      const pct = Math.max(1.5, (seg.tokens / totalTok) * 100);
      return '<span class="cfp-bar-seg ' + seg.cls + '" style="width:' + pct.toFixed(2) + '%" title="' + esc(seg.label + ': ~' + seg.tokens.toLocaleString('en-US') + ' est. tokens') + '"></span>';
    }).join('') +
    '</div>';

  const legendHtml = '<div class="cfp-legend">' +
    segments.map(seg => {
      const pct = totalTok > 0 ? Math.round((seg.tokens / totalTok) * 100) : 0;
      return '<span class="cfp-legend-item' + (seg.tokens === 0 ? ' is-zero' : '') + '">' +
        '<span class="cfp-dot ' + seg.cls + '"></span>' +
        '<span class="cfp-legend-lbl">' + esc(seg.label) + '</span>' +
        '<strong class="mono">~' + esc(formatCompactTokens(seg.tokens)) + '</strong>' +
        (seg.tokens > 0 ? '<span class="muted">(' + esc(pct) + '%)</span>' : '') +
      '</span>';
    }).join('') +
    '</div>';

  const topTools = Array.isArray(activeData.topTools) ? activeData.topTools : [];
  const labels = (d && d.toolLabels) || {};
  let consumersHtml = '';
  if (topTools.length) {
    const maxTok = Math.max(1, ...topTools.map(t => Number(t.totalTokens) || 0));
    consumersHtml = '<div class="cfp-consumers-head">Top Tool Consumers</div>' +
      '<div class="eff-table cfp-consumers-list" role="list">' +
      topTools.slice(0, 10).map(t => {
        const label = labels[t.tool] || t.tool;
        const pct = Math.max(3, Math.round(((Number(t.totalTokens) || 0) / maxTok) * 100));
        return '<button type="button" class="eff-row cfp-tool-row" role="listitem" data-eff-tool="' + esc(t.tool) + '" title="Filter Recent Calls by ' + esc(t.tool) + '">' +
          '<div class="eff-row-main">' +
            '<div class="eff-tool-col">' +
              toolIconSvg(t.tool) +
              '<span class="eff-tool-names">' +
                '<span class="eff-tool-friendly">' + esc(label) + '</span>' +
                '<span class="eff-tool-raw mono">' + esc(t.tool) + '</span>' +
              '</span>' +
            '</div>' +
            '<div class="eff-metrics-col">' +
              '<span class="eff-metric"><strong>~' + esc(formatCompactTokens(t.totalTokens)) + '</strong> tok</span>' +
              '<span class="eff-metric-sep">·</span>' +
              '<span class="eff-metric">in ' + esc(formatCompactTokens(t.reqTokens)) + ' / out ' + esc(formatCompactTokens(t.resTokens)) + '</span>' +
              '<span class="eff-metric-sep">·</span>' +
              '<span class="eff-metric">' + esc(t.calls) + ' call' + (t.calls === 1 ? '' : 's') + '</span>' +
            '</div>' +
          '</div>' +
          '<div class="eff-bar-track"><div class="eff-bar-fill cfp-bar-fill" style="width:' + pct + '%"></div></div>' +
        '</button>';
      }).join('') +
      '</div>';
  }

  let savingsHtml = '';
  if (Number(activeData.savedTokens) > 0) {
    const srcLabels = {
      builtin: 'Built-in',
      rtk: 'RTK',
      webClean: 'Web Clean',
      gitCompact: 'Git',
      findGroup: 'Find',
      readFold: 'Read Fold',
      rereadDedup: 'Re-Read Dedup'
    };
    const bySrc = activeData.savingsBySource || {};
    const parts = Object.keys(srcLabels)
      .filter(k => Number(bySrc[k]) > 0)
      .map(k => '<span class="cfp-savings-chip">' + esc(srcLabels[k]) + ': <strong>~' + esc(formatCompactTokens(bySrc[k])) + '</strong></span>')
      .join('');
    if (parts) {
      savingsHtml = '<div class="cfp-savings-breakdown"><span class="muted">Savings by source:</span> ' + parts + '</div>';
    }
  }

  let advisoriesHtml = '';
  const advisories = Array.isArray(activeData.advisories) ? activeData.advisories : [];
  if (advisories.length) {
    advisoriesHtml = '<details class="cfp-advisories"><summary>' + esc(advisories.length) + ' token optimization tip' + (advisories.length === 1 ? '' : 's') + '</summary><ul>' +
      advisories.map(a => '<li>' + esc(a.message || '') + '</li>').join('') +
      '</ul></details>';
  }

  bodyEl.innerHTML = barHtml + legendHtml + savingsHtml + advisoriesHtml + consumersHtml;
}

// ---------------------------------------------------------------------------
// 2. Tool Efficiency Breakdown (Stats Tab)
// ---------------------------------------------------------------------------

function sortToolEfficiencyRows(rows, sortBy){
  const list = Array.isArray(rows) ? rows.map(r => ({ ...r })) : [];
  const key = sortBy || 'calls';
  list.sort((a, b) => {
    if (key === 'avgMs') return (b.avgMs - a.avgMs) || (b.calls - a.calls) || a.tool.localeCompare(b.tool);
    if (key === 'totalMs') return (b.totalMs - a.totalMs) || (b.calls - a.calls) || a.tool.localeCompare(b.tool);
    if (key === 'errors') return (b.errors - a.errors) || (b.errorRate - a.errorRate) || (b.calls - a.calls) || a.tool.localeCompare(b.tool);
    return (b.calls - a.calls) || (b.totalMs - a.totalMs) || a.tool.localeCompare(b.tool);
  });
  return list;
}

function setToolEfficiencySort(mode){
  const valid = new Set(['calls', 'avgMs', 'totalMs', 'errors']);
  toolEfficiencySort = valid.has(mode) ? mode : 'calls';
  if (typeof document !== 'undefined') {
    document.querySelectorAll('#toolEffSort .term-filter').forEach(b => {
      b.classList.toggle('active', b.dataset.effSort === toolEfficiencySort);
    });
  }
  prevToolEfficiencyKey = '';
  if (lastDashboard) renderToolEfficiency(lastDashboard);
}

function filterCallsByTool(toolName){
  if (!toolName) return;
  if (typeof setToolCallsSection === 'function') setToolCallsSection('calls');
  const inp = typeof document !== 'undefined' ? document.getElementById('callsSearch') : null;
  if (inp) inp.value = toolName;
  if (typeof setCallsFilter === 'function') setCallsFilter('all');
  if (typeof setCallsSearch === 'function') setCallsSearch(toolName);
}

function renderToolEfficiency(d){
  if (typeof document === 'undefined' || !d) return;
  const bodyEl = document.getElementById('toolEfficiencyBody');
  const summaryEl = document.getElementById('toolEffSummary');
  if (!bodyEl) return;

  const eff = d.toolEfficiency && typeof d.toolEfficiency === 'object' ? d.toolEfficiency : { tools: [], totals: {} };
  const rawTools = Array.isArray(eff.tools) ? eff.tools : [];
  const totals = eff.totals || {};

  const nextKey = toolEfficiencySort + '|' + JSON.stringify([totals, rawTools]);
  if (nextKey === prevToolEfficiencyKey) return;
  prevToolEfficiencyKey = nextKey;

  if (summaryEl) {
    const pills = [];
    pills.push('<span class="eff-summary-pill"><strong>' + esc(formatDurationShort(totals.avgMs || 0)) + '</strong> avg</span>');
    pills.push('<span class="eff-summary-pill"><strong>' + esc(formatDurationShort(totals.totalMs || 0)) + '</strong> total</span>');
    const saved = (Number(totals.cachedHits) || 0) + (Number(totals.coalescedHits) || 0);
    if (saved > 0) {
      pills.push('<span class="eff-summary-pill is-good"><strong>' + esc(saved) + '</strong> cached/coalesced</span>');
    }
    if ((Number(totals.truncatedCount) || 0) > 0) {
      pills.push('<span class="eff-summary-pill is-warn"><strong>' + esc(totals.truncatedCount) + '</strong> truncated</span>');
    }
    summaryEl.innerHTML = pills.join('');
  }

  if (!rawTools.length) {
    bodyEl.innerHTML = '<div class="eff-empty muted">No tool calls recorded in this workspace session yet.</div>';
    return;
  }

  const labels = (d && d.toolLabels) || {};
  const sorted = sortToolEfficiencyRows(rawTools, toolEfficiencySort);
  const metricForBar = (r) => {
    if (toolEfficiencySort === 'avgMs') return Number(r.avgMs) || 0;
    if (toolEfficiencySort === 'totalMs') return Number(r.totalMs) || 0;
    if (toolEfficiencySort === 'errors') return Number(r.errors) || 0;
    return Number(r.calls) || 0;
  };
  const maxVal = Math.max(1, ...sorted.map(metricForBar));

  bodyEl.innerHTML = '<div class="eff-table" role="list">' + sorted.map(r => {
    const label = labels[r.tool] || r.tool;
    const pct = Math.max(3, Math.round((metricForBar(r) / maxVal) * 100));
    const badges = [];
    if (r.errors > 0) {
      badges.push('<span class="pill err eff-badge">' + esc(r.errors) + ' err (' + esc(r.errorRate) + '%)</span>');
    }
    const dedupCnt = (Number(r.cachedHits) || 0) + (Number(r.coalescedHits) || 0);
    if (dedupCnt > 0) {
      badges.push('<span class="pill ok eff-badge">' + esc(dedupCnt) + ' cached</span>');
    }
    if (r.truncatedCount > 0) {
      badges.push('<span class="pill info eff-badge">' + esc(r.truncatedCount) + ' trunc</span>');
    }
    return '<button type="button" class="eff-row" role="listitem" data-eff-tool="' + esc(r.tool) + '" title="Filter Recent Calls by ' + esc(r.tool) + '">' +
      '<div class="eff-row-main">' +
        '<div class="eff-tool-col">' +
          toolIconSvg(r.tool, r.errors > 0 && r.errors === r.calls ? 'ico-err' : '') +
          '<span class="eff-tool-names">' +
            '<span class="eff-tool-friendly">' + esc(label) + '</span>' +
            '<span class="eff-tool-raw mono">' + esc(r.tool) + '</span>' +
          '</span>' +
          (badges.length ? '<div class="eff-badges">' + badges.join('') + '</div>' : '') +
        '</div>' +
        '<div class="eff-metrics-col">' +
          '<span class="eff-metric"><strong>' + esc(r.calls) + '</strong> calls</span>' +
          '<span class="eff-metric-sep">·</span>' +
          '<span class="eff-metric">avg <strong>' + esc(formatDurationShort(r.avgMs)) + '</strong></span>' +
          '<span class="eff-metric-sep">·</span>' +
          '<span class="eff-metric">max ' + esc(formatDurationShort(r.maxMs)) + '</span>' +
          '<span class="eff-metric-sep">·</span>' +
          '<span class="eff-metric">total ' + esc(formatDurationShort(r.totalMs)) + '</span>' +
        '</div>' +
      '</div>' +
      '<div class="eff-bar-track"><div class="eff-bar-fill' + (toolEfficiencySort === 'errors' && r.errors > 0 ? ' is-err' : '') + '" style="width:' + pct + '%"></div></div>' +
    '</button>';
  }).join('') + '</div>';
  if (typeof syncScrollFades === 'function') syncScrollFades(bodyEl);
}

// ---------------------------------------------------------------------------
// 3. In-App Manual Command Dispatcher
// ---------------------------------------------------------------------------

function coerceDispatchParamValue(paramSpec, rawVal){
  const spec = paramSpec && typeof paramSpec === 'object' ? paramSpec : { type: 'string' };
  const t = String(spec.type || 'string').toLowerCase();
  if (t === 'boolean') {
    if (rawVal === '' || rawVal === undefined || rawVal === null) return { include: false };
    if (typeof rawVal === 'boolean') return { include: true, value: rawVal };
    const s = String(rawVal).trim().toLowerCase();
    if (s === 'true' || s === '1') return { include: true, value: true };
    if (s === 'false' || s === '0') return { include: true, value: false };
    return { include: false };
  }
  const str = rawVal === undefined || rawVal === null ? '' : String(rawVal);
  if (str.trim() === '') {
    return { include: false };
  }
  if (t === 'number' || t === 'integer') {
    const n = Number(str.trim());
    if (!Number.isFinite(n)) throw new Error('Parameter "' + spec.name + '" must be a valid number');
    if (t === 'integer' && !Number.isInteger(n)) throw new Error('Parameter "' + spec.name + '" must be an integer');
    return { include: true, value: n };
  }
  if (t === 'array' || t === 'object') {
    const trimmed = str.trim();
    try {
      const parsed = JSON.parse(trimmed);
      if (t === 'array' && !Array.isArray(parsed)) throw new Error('Parameter "' + spec.name + '" must be a JSON array');
      if (t === 'object' && (!parsed || typeof parsed !== 'object' || Array.isArray(parsed))) {
        throw new Error('Parameter "' + spec.name + '" must be a JSON object');
      }
      return { include: true, value: parsed };
    } catch (e) {
      if (t === 'array' && spec.itemsType === 'string' && !trimmed.startsWith('[')) {
        const parts = trimmed.split(/[\r\n,]+/).map(x => x.trim()).filter(Boolean);
        return { include: true, value: parts };
      }
      throw new Error('Invalid JSON for "' + spec.name + '": ' + e.message);
    }
  }
  return { include: true, value: str };
}

function buildDispatchArgsFromForm(toolMeta, formValues){
  const params = Array.isArray(toolMeta?.params) ? toolMeta.params : [];
  const vals = formValues && typeof formValues === 'object' ? formValues : {};
  const args = {};
  for (const p of params) {
    if (!p || !p.name) continue;
    if (!Object.prototype.hasOwnProperty.call(vals, p.name)) continue;
    const res = coerceDispatchParamValue(p, vals[p.name]);
    if (res.include) args[p.name] = res.value;
  }
  return args;
}

function getDispatchToolLockInfo(toolMeta, d){
  if (!toolMeta) return { locked: false, profileOverride: false, reason: '' };
  if (toolMeta.name === 'set_project') {
    return { locked: true, profileOverride: false, reason: 'set_project cannot be run manually from Dispatch.' };
  }
  if (toolMeta.disabled) {
    return { locked: true, profileOverride: false, reason: 'Tool "' + toolMeta.name + '" is disabled in the Tools drawer.' };
  }
  const checkWorkspacePolicyLock = () => {
    if (d?.readOnly && (toolMeta.write || toolMeta.shell || toolMeta.profileExec)) {
      return { locked: true, profileOverride: false, reason: 'Blocked while workspace Read-Only Mode is ON.' };
    }
    if (d?.disableShell && toolMeta.shell) {
      return { locked: true, profileOverride: false, reason: 'Shell execution is OFF (enable in Security tab to run).' };
    }
    return null;
  };
  if (toolMeta.profileBlocked) {
    const profName = d?.profilesSummary?.activeProfileName || 'Active Profile';
    const wsLock = checkWorkspacePolicyLock();
    if (wsLock) return wsLock;
    if (toolMeta.profileBlockReason === 'profile_shell_disabled') {
      return { locked: false, profileOverride: true, reason: 'Shell is disabled by profile "' + profName + '" — manual Dispatch automatically overrides profiles.' };
    }
    if (toolMeta.profileBlockReason === 'profile_read_only') {
      return { locked: false, profileOverride: true, reason: 'Profile "' + profName + '" enforces Read-Only — manual Dispatch automatically overrides profiles.' };
    }
    return { locked: false, profileOverride: true, reason: 'Not in active profile "' + profName + '" — manual Dispatch automatically overrides profiles.' };
  }
  if (toolMeta.policyHidden) {
    const wsLock = checkWorkspacePolicyLock();
    if (wsLock) return wsLock;
    return { locked: true, profileOverride: false, reason: 'Currently restricted by active workspace policy.' };
  }
  return { locked: false, profileOverride: false, reason: '' };
}

function positionDispatchHintPopover(btn, pop){
  if (typeof window === 'undefined' || !btn || !pop || typeof btn.getBoundingClientRect !== 'function') return;
  const r = btn.getBoundingClientRect();
  const vw = window.innerWidth || 1280;
  const vh = window.innerHeight || 720;
  const pad = 12;
  const popW = pop.offsetWidth || 280;
  const popH = pop.offsetHeight || 84;
  let left = r.left + (r.width / 2) - (popW / 2);
  if (left + popW > vw - pad) left = vw - pad - popW;
  if (left < pad) left = pad;
  let top = r.bottom + 8;
  let placeAbove = false;
  if (top + popH > vh - pad && r.top - popH - 8 >= pad) {
    top = r.top - popH - 8;
    placeAbove = true;
  } else if (top + popH > vh - pad) {
    top = Math.max(pad, vh - pad - popH);
  }
  pop.style.left = Math.round(left) + 'px';
  pop.style.top = Math.round(top) + 'px';
  pop.classList.toggle('is-above', placeAbove);
}

function showDispatchHintPopover(btn, opts){
  if (typeof document === 'undefined' || !btn) return;
  const pop = document.getElementById('dispatchHintPopover');
  if (!pop) return;
  const hint = btn.getAttribute('data-dispatch-hint') || '';
  if (!hint) return;
  const title = btn.getAttribute('data-dispatch-hint-title') || '';
  if (dispatchHintHideTimer) {
    clearTimeout(dispatchHintHideTimer);
    dispatchHintHideTimer = null;
  }
  if (dispatchHintActiveBtn && dispatchHintActiveBtn !== btn) {
    dispatchHintActiveBtn.classList.remove('is-active');
    dispatchHintActiveBtn.setAttribute('aria-expanded', 'false');
  }
  dispatchHintActiveBtn = btn;
  if (opts && opts.pin) {
    dispatchHintPinnedBtn = btn;
  }
  btn.classList.add('is-active');
  btn.setAttribute('aria-expanded', 'true');
  pop.innerHTML =
    (title ? '<div class="dispatch-hint-pop-title mono">' + esc(title) + '</div>' : '') +
    '<div class="dispatch-hint-pop-body">' + esc(hint) + '</div>';
  pop.hidden = false;
  pop.classList.add('is-open');
  positionDispatchHintPopover(btn, pop);
}

function hideDispatchHintPopover(opts){
  if (typeof document === 'undefined') return;
  if (dispatchHintHideTimer) {
    clearTimeout(dispatchHintHideTimer);
    dispatchHintHideTimer = null;
  }
  const force = !!(opts && opts.force);
  if (!force && dispatchHintPinnedBtn) return;
  const pop = document.getElementById('dispatchHintPopover');
  if (pop) {
    pop.classList.remove('is-open', 'is-above');
    pop.hidden = true;
  }
  if (dispatchHintActiveBtn) {
    dispatchHintActiveBtn.classList.remove('is-active');
    dispatchHintActiveBtn.setAttribute('aria-expanded', 'false');
    dispatchHintActiveBtn = null;
  }
  if (force) {
    dispatchHintPinnedBtn = null;
  }
}

function toggleDispatchHintPopover(btn){
  if (!btn) return;
  if (dispatchHintPinnedBtn === btn) {
    hideDispatchHintPopover({ force: true });
    return;
  }
  showDispatchHintPopover(btn, { pin: true });
}

function getDispatchToolMeta(toolName, d){
  const list = Array.isArray(d?.allTools) ? d.allTools : [];
  return list.find(t => t && t.name === toolName) || null;
}

function formValuesFromArgsObj(toolMeta, argsObj){
  const vals = {};
  const params = Array.isArray(toolMeta?.params) ? toolMeta.params : [];
  const obj = argsObj && typeof argsObj === 'object' && !Array.isArray(argsObj) ? argsObj : {};
  for (const p of params) {
    if (!p || !p.name) continue;
    if (Object.prototype.hasOwnProperty.call(obj, p.name) && obj[p.name] !== undefined && obj[p.name] !== null) {
      const v = obj[p.name];
      if (p.type === 'boolean') vals[p.name] = v ? 'true' : 'false';
      else if (p.type === 'array' || p.type === 'object') vals[p.name] = JSON.stringify(v, null, 2);
      else vals[p.name] = String(v);
    }
  }
  return vals;
}

function setDispatchToolSearch(val){
  dispatchToolSearch = String(val || '');
  const clr = typeof document !== 'undefined' ? document.getElementById('dispatchToolSearchClearBtn') : null;
  if (clr) clr.style.display = dispatchToolSearch ? 'inline-flex' : 'none';
  if (lastDashboard) renderDispatchToolList(lastDashboard);
}

function clearDispatchToolSearch(){
  const inp = typeof document !== 'undefined' ? document.getElementById('dispatchToolSearch') : null;
  if (inp) {
    inp.value = '';
    if (typeof inp.focus === 'function') inp.focus();
  }
  setDispatchToolSearch('');
}

function selectDispatchTool(toolName, presetArgs){
  if (dispatchRunning && toolName !== dispatchSelectedTool) {
    showToast('Wait for "' + (dispatchRunningTool || dispatchSelectedTool) + '" to finish or click Stop first.', 'warn');
    return;
  }
  const d = lastDashboard;
  const toolMeta = getDispatchToolMeta(toolName, d);
  if (!toolMeta) return;
  dispatchSelectedTool = toolMeta.name;
  if (dispatchMode === 'output') {
    dispatchMode = dispatchLastInputMode || 'form';
  }
  if (presetArgs && typeof presetArgs === 'object' && !Array.isArray(presetArgs)) {
    dispatchFormValues = formValuesFromArgsObj(toolMeta, presetArgs);
    dispatchRawJson = JSON.stringify(presetArgs, null, 2);
  } else {
    dispatchFormValues = {};
    const defaults = {};
    for (const p of (toolMeta.params || [])) {
      if (p && p.required && Array.isArray(p.enum) && p.enum.length) {
        dispatchFormValues[p.name] = String(p.enum[0]);
        defaults[p.name] = p.enum[0];
      }
    }
    dispatchRawJson = Object.keys(defaults).length ? JSON.stringify(defaults, null, 2) : '{}';
  }
  renderDispatchPanel(d, { forceEditor: true });
}

function setDispatchMode(mode){
  const next = mode === 'json' ? 'json' : (mode === 'output' ? 'output' : 'form');
  if (next === dispatchMode) return;
  const d = lastDashboard;
  const toolMeta = getDispatchToolMeta(dispatchSelectedTool, d);
  if (next === 'json' && dispatchMode === 'form' && toolMeta) {
    try {
      const built = buildDispatchArgsFromForm(toolMeta, dispatchFormValues);
      dispatchRawJson = JSON.stringify(built, null, 2);
    } catch {}
  } else if (next === 'form' && dispatchMode === 'json' && toolMeta) {
    try {
      const parsed = JSON.parse(dispatchRawJson || '{}');
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        dispatchFormValues = formValuesFromArgsObj(toolMeta, parsed);
      }
    } catch {}
  }
  if (next === 'form' || next === 'json') dispatchLastInputMode = next;
  dispatchMode = next;
  if (typeof document !== 'undefined') {
    document.querySelectorAll('#dispatchModeSwitch .term-filter').forEach(b => {
      b.classList.toggle('active', b.dataset.dispatchMode === dispatchMode);
    });
  }
  renderDispatchEditor(d);
  renderDispatchOutput();
}

function updateDispatchFormField(paramName, value){
  if (!paramName) return;
  if (value === '' || value === undefined || value === null) {
    delete dispatchFormValues[paramName];
  } else {
    dispatchFormValues[paramName] = value;
  }
}

function updateDispatchRawJson(val){
  dispatchRawJson = String(val ?? '');
}

function dispatchQuickPreset(presetName){
  if (!presetName) return;
  if (typeof setToolCallsSection === 'function') setToolCallsSection('dispatch');
  selectDispatchTool('run_preset', { name: presetName });
}

function openCallInDispatch(toolName, rawArgsStr){
  if (!toolName) return;
  let parsed = {};
  if (typeof rawArgsStr === 'string' && rawArgsStr.trim()) {
    try {
      const obj = JSON.parse(rawArgsStr);
      if (obj && typeof obj === 'object' && !Array.isArray(obj)) parsed = obj;
    } catch {}
  } else if (rawArgsStr && typeof rawArgsStr === 'object' && !Array.isArray(rawArgsStr)) {
    parsed = rawArgsStr;
  }
  if (typeof setToolCallsSection === 'function') setToolCallsSection('dispatch');
  const d = lastDashboard;
  const meta = getDispatchToolMeta(toolName, d);
  if (!meta) {
    showToast('Tool "' + toolName + '" is not available in this workspace.', 'warn');
    return;
  }
  dispatchSelectedTool = meta.name;
  dispatchFormValues = formValuesFromArgsObj(meta, parsed);
  dispatchRawJson = JSON.stringify(parsed, null, 2);
  // If args contain complex nested structures, default to JSON mode for lossless editing
  const hasComplex = Object.values(parsed).some(v => v && typeof v === 'object');
  dispatchMode = hasComplex ? 'json' : 'form';
  dispatchLastInputMode = dispatchMode;
  renderDispatchPanel(d, { forceEditor: true });
}

function clearDispatchOutput(){
  dispatchLastResult = null;
  renderDispatchOutput();
}

function renderDispatchToolList(d){
  if (typeof document === 'undefined' || !d) return;
  const listEl = document.getElementById('dispatchToolList');
  if (!listEl) return;
  const tools = Array.isArray(d.allTools) ? d.allTools : [];
  const labels = d.toolLabels || {};
  const q = dispatchToolSearch.trim();
  const filtered = q
    ? tools.filter(t => matchesToolSearch(t, labels[t.name] || t.friendlyName || t.name, q, { includeSummary: true }))
    : tools;

  if (!filtered.length) {
    listEl.innerHTML = '<div class="dispatch-list-empty muted">No matching tools.</div>';
    return;
  }

  const groups = new Map();
  for (const t of filtered) {
    const cat = t.category || 'Other';
    if (!groups.has(cat)) groups.set(cat, []);
    groups.get(cat).push(t);
  }

  let html = '';
  for (const [cat, items] of groups.entries()) {
    html += '<div class="dispatch-cat-hdr">' + esc(cat) + '</div>';
    for (const t of items) {
      const isSel = t.name === dispatchSelectedTool;
      const lock = getDispatchToolLockInfo(t, d);
      const label = t.friendlyName || labels[t.name] || t.name;
      const itemTitle = lock.locked
        ? lock.reason
        : (lock.profileOverride ? lock.reason : (t.summary || label));
      const statusDot = lock.locked
        ? '<span class="dispatch-lock-dot" aria-label="Restricted"></span>'
        : (lock.profileOverride ? '<span class="dispatch-override-dot" aria-label="Profile override"></span>' : '');
      const lockedByRun = dispatchRunning && !isSel;
      html += '<button type="button" class="dispatch-tool-item' + (isSel ? ' is-selected' : '') + (lock.locked ? ' is-locked' : '') + (lockedByRun ? ' is-locked-running' : '') + '" data-dispatch-tool="' + esc(t.name) + '"' + (lockedByRun ? ' disabled' : '') + ' title="' + esc(lockedByRun ? ('Running ' + (dispatchRunningTool || dispatchSelectedTool) + '…') : itemTitle) + '">' +
        toolIconSvg(t.name) +
        '<span class="dispatch-tool-item-text">' +
          '<span class="dispatch-tool-item-name">' + esc(label) + '</span>' +
          '<span class="dispatch-tool-item-raw mono">' + esc(t.name) + '</span>' +
        '</span>' +
        statusDot +
      '</button>';
    }
  }
  listEl.innerHTML = html;
  if (typeof syncScrollFades === 'function') syncScrollFades(listEl);
}

function renderDispatchEditor(d){
  if (typeof document === 'undefined') return;
  hideDispatchHintPopover({ force: true });
  const hdrEl = document.getElementById('dispatchToolHeader');
  const argsEl = document.getElementById('dispatchArgsPane');
  const runBtn = document.getElementById('dispatchRunBtn');
  if (!hdrEl || !argsEl) return;

  const toolMeta = getDispatchToolMeta(dispatchSelectedTool, d);
  if (!toolMeta) {
    hdrEl.innerHTML = '<div class="muted" style="font-size:12.5px;">Select a tool from the left to configure and dispatch a manual call.</div>';
    argsEl.innerHTML = '';
    if (runBtn) runBtn.disabled = true;
    return;
  }

  const lock = getDispatchToolLockInfo(toolMeta, d);
  const label = toolMeta.friendlyName || (d?.toolLabels && d.toolLabels[toolMeta.name]) || toolMeta.name;
  const isForbiddenManual = toolMeta.name === 'set_project';
  const bannerHtml = isForbiddenManual
    ? '<div class="dispatch-lock-banner">' + esc(lock.reason) + '</div>'
    : (lock.locked
      ? '<div class="dispatch-lock-banner">' + esc(lock.reason) + ' Dispatching will run through the live policy engine and show the exact server error.</div>'
      : (lock.profileOverride
        ? '<div class="dispatch-override-banner">' + esc(lock.reason) + '</div>'
        : ''));
  hdrEl.innerHTML =
    '<div class="dispatch-head-row">' +
      '<div class="dispatch-head-title">' +
        toolIconSvg(toolMeta.name) +
        '<strong>' + esc(label) + '</strong>' +
        '<span class="mono muted dispatch-head-raw">' + esc(toolMeta.name) + '</span>' +
      '</div>' +
      '<div class="dispatch-mode-switch" id="dispatchModeSwitch">' +
        '<button type="button" class="term-filter' + (dispatchMode === 'form' ? ' active' : '') + '" data-dispatch-mode="form" onclick="setDispatchMode(\'form\')">Form</button>' +
        '<button type="button" class="term-filter' + (dispatchMode === 'json' ? ' active' : '') + '" data-dispatch-mode="json" onclick="setDispatchMode(\'json\')">JSON</button>' +
        '<button type="button" class="term-filter' + (dispatchMode === 'output' ? ' active' : '') + '" data-dispatch-mode="output" onclick="setDispatchMode(\'output\')">Output' + (dispatchRunning ? ' •' : '') + '</button>' +
      '</div>' +
    '</div>' +
    (toolMeta.summary ? '<div class="dispatch-head-desc">' + esc(toolMeta.summary) + '</div>' : '') +
    bannerHtml;

  const actionBar = document.getElementById('dispatchActionBar');
  const stopBtn = document.getElementById('dispatchStopBtn');
  const outEl = document.getElementById('dispatchOutputPane');
  if (runBtn) runBtn.disabled = !!dispatchRunning || isForbiddenManual;
  if (stopBtn) stopBtn.hidden = !dispatchRunning || dispatchMode === 'output';
  if (actionBar) actionBar.hidden = dispatchMode === 'output';
  if (argsEl) argsEl.hidden = dispatchMode === 'output';
  if (outEl) outEl.hidden = dispatchMode !== 'output';
  if (dispatchMode === 'output') return;

  if (dispatchMode === 'json') {
    argsEl.innerHTML =
      '<label class="dispatch-field">' +
        '<span class="dispatch-field-head"><span class="dispatch-field-name">Arguments JSON</span><span class="dispatch-field-type">object</span></span>' +
        '<textarea id="dispatchJsonInput" class="dispatch-json-input mono" rows="8" spellcheck="false" placeholder="{}" oninput="updateDispatchRawJson(this.value)">' + esc(dispatchRawJson || '{}') + '</textarea>' +
      '</label>';
    return;
  }

  const params = Array.isArray(toolMeta.params) ? toolMeta.params : [];
  if (!params.length) {
    argsEl.innerHTML = '<div class="dispatch-no-params muted">This tool takes no arguments. Press <strong>Run Tool</strong> or <kbd>Ctrl+Enter</kbd>.</div>';
    return;
  }

  const ordered = [...params].sort((a, b) => (b.required ? 1 : 0) - (a.required ? 1 : 0));
  argsEl.innerHTML = '<div class="dispatch-form-grid">' + ordered.map(p => {
    const curVal = Object.prototype.hasOwnProperty.call(dispatchFormValues, p.name) ? dispatchFormValues[p.name] : '';
    const fieldId = 'dispatchParam_' + p.name.replace(/[^a-zA-Z0-9_-]/g, '_');
    const reqBadge = p.required ? '<span class="dispatch-req-tag">required</span>' : '';
    let controlHtml = '';
    if (Array.isArray(p.enum) && p.enum.length) {
      const opts = (p.required ? [] : [{ value: '', label: '(default)' }]).concat(p.enum.map(v => ({ value: String(v), label: String(v) })));
      controlHtml = renderAppDropdownHtml({
        id: fieldId,
        value: curVal,
        options: opts,
        ariaLabel: p.name,
        compact: true,
        block: true,
        onchange: 'updateDispatchFormField(' + JSON.stringify(p.name) + ', this.value)'
      });
    } else if (p.type === 'boolean') {
      controlHtml = renderAppDropdownHtml({
        id: fieldId,
        value: curVal,
        options: [
          { value: '', label: '(default)' },
          { value: 'true', label: 'true' },
          { value: 'false', label: 'false' }
        ],
        ariaLabel: p.name,
        compact: true,
        block: true,
        onchange: 'updateDispatchFormField(' + JSON.stringify(p.name) + ', this.value)'
      });
    } else if (p.type === 'array' || p.type === 'object') {
      const ph = p.type === 'array'
        ? (p.itemsType === 'string' ? '["item1", "item2"] or comma-separated' : '[{ ... }]')
        : '{ ... }';
      controlHtml = '<textarea id="' + esc(fieldId) + '" class="input-text mono dispatch-field-textarea" rows="3" spellcheck="false" placeholder="' + esc(ph) + '" data-dispatch-param="' + esc(p.name) + '">' + esc(curVal) + '</textarea>';
    } else {
      const inputType = (p.type === 'number' || p.type === 'integer') ? 'number' : 'text';
      const ph = p.default !== undefined ? ('default: ' + String(p.default)) : '';
      controlHtml = '<input type="' + inputType + '" id="' + esc(fieldId) + '" class="input-text' + (p.name === 'command' || p.name === 'path' || p.name === 'query' ? ' mono' : '') + '" value="' + esc(curVal) + '" placeholder="' + esc(ph) + '" data-dispatch-param="' + esc(p.name) + '">';
    }
    const isWide = p.type === 'array' || p.type === 'object' || p.name === 'command' || p.name === 'content' || p.name === 'url';
    const hintBtn = p.description
      ? '<button type="button" class="dispatch-hint-btn" data-dispatch-hint="' + esc(p.description) + '" data-dispatch-hint-title="' + esc(p.name) + '" aria-label="Hint for ' + esc(p.name) + '" aria-expanded="false">' +
          '<svg viewBox="0 0 16 16" width="12" height="12" fill="none" aria-hidden="true">' +
            '<circle cx="8" cy="8" r="6.75" stroke="currentColor" stroke-width="1.35"/>' +
            '<line x1="8" y1="7.2" x2="8" y2="11.2" stroke="currentColor" stroke-width="1.45" stroke-linecap="round"/>' +
            '<circle cx="8" cy="4.9" r="0.85" fill="currentColor"/>' +
          '</svg>' +
        '</button>'
      : '';
    return '<div class="dispatch-field' + (isWide ? ' is-wide' : '') + '" data-dispatch-field-param="' + esc(p.name) + '">' +
      '<div class="dispatch-field-head">' +
        '<label class="dispatch-field-name mono" for="' + esc(fieldId) + '">' + esc(p.name) + '</label>' +
        reqBadge +
        hintBtn +
        '<span class="dispatch-field-type">' + esc(p.type || 'any') + '</span>' +
      '</div>' +
      controlHtml +
    '</div>';
  }).join('') + '</div>';
}

function renderDispatchOutput(){
  if (typeof document === 'undefined') return;
  const outEl = document.getElementById('dispatchOutputPane');
  if (!outEl) return;
  outEl.hidden = dispatchMode !== 'output';
  if (dispatchRunning) {
    const elapsed = dispatchStartedAt > 0 ? formatDurationShort(Date.now() - dispatchStartedAt) : '0ms';
    outEl.innerHTML =
      '<div class="dispatch-out-head">' +
        '<div class="dispatch-out-status">' +
          '<span class="pill run">' + spinnerIconSvg() + '<span>Running ' + esc(dispatchRunningTool || dispatchSelectedTool) + '…</span></span>' +
          '<span class="mono muted" id="dispatchRunElapsed">' + esc(elapsed) + '</span>' +
        '</div>' +
        '<button type="button" class="btn btn-danger-ghost dispatch-out-btn" onclick="stopManualDispatch()">Stop</button>' +
      '</div>' +
      '<div class="dispatch-out-empty muted">Tool execution is in progress. Switching tools is locked until this call finishes or is stopped.</div>';
    return;
  }
  const r = dispatchLastResult;
  if (!r) {
    outEl.innerHTML = '<div class="dispatch-out-empty muted">Output will appear here after you run a tool. Dispatched calls obey active workspace policies, appear in Recent Calls, and record 1-click Undo snapshots.</div>';
    return;
  }
  const statusPill = r.ok
    ? '<span class="pill ok">OK</span>'
    : '<span class="pill err">' + esc(r.code || 'ERROR') + '</span>';
  const openDetailBtn = r.callId
    ? '<button type="button" class="btn dispatch-out-btn" onclick="openCallDetail(' + Number(r.callId) + ')">Open Call #' + esc(r.callId) + '</button>'
    : '';
  const bodyText = r.ok ? (r.text || '(empty response)') : (r.error || r.text || 'Error');
  outEl.innerHTML =
    '<div class="dispatch-out-head">' +
      '<div class="dispatch-out-meta">' +
        statusPill +
        '<span class="mono muted">' + esc(r.tool || '') + '</span>' +
        '<span class="muted">·</span>' +
        '<span class="muted">' + esc(formatDurationShort(r.ms || 0)) + '</span>' +
      '</div>' +
      '<div class="dispatch-out-actions">' +
        openDetailBtn +
        '<button type="button" class="copy-mini" data-copy-textarea="1">Copy</button>' +
        '<button type="button" class="btn dispatch-out-btn" onclick="clearDispatchOutput()">Clear</button>' +
      '</div>' +
    '</div>' +
    '<textarea class="detail-textarea mono wrap dispatch-out-pre' + (r.ok ? '' : ' err') + '" readonly rows="9" spellcheck="false">' + esc(bodyText) + '</textarea>';
}

function renderDispatchPanel(d, opts){
  if (typeof document === 'undefined' || !d) return;
  const presetsBar = document.getElementById('dispatchPresetsBar');
  const tools = Array.isArray(d.allTools) ? d.allTools : [];
  if (!dispatchSelectedTool || !tools.some(t => t && t.name === dispatchSelectedTool)) {
    const preferred = tools.find(t => t && !t.hidden && t.name === 'project_summary')
      || tools.find(t => t && !t.hidden)
      || tools[0];
    dispatchSelectedTool = preferred ? preferred.name : '';
    dispatchFormValues = {};
    dispatchRawJson = '{}';
  }

  const effectivePresets = d.effectivePresets && typeof d.effectivePresets === 'object' ? d.effectivePresets : {};
  const presetNames = Object.keys(effectivePresets);
  if (presetsBar) {
    if (presetNames.length) {
      presetsBar.hidden = false;
      presetsBar.innerHTML = '<span class="dispatch-presets-lbl">Presets</span>' +
        presetNames.slice(0, 12).map(name =>
          '<button type="button" class="dispatch-preset-chip" data-dispatch-preset="' + esc(name) + '"' + (dispatchRunning ? ' disabled' : '') + ' title="Load run_preset(' + esc(name) + ')">' + esc(name) + '</button>'
        ).join('');
    } else {
      presetsBar.hidden = true;
      presetsBar.innerHTML = '';
    }
  }

  const nextKey = JSON.stringify([
    d.workspaceId,
    d.readOnly,
    d.disableShell,
    d.profilesSummary?.activeProfileId || '',
    dispatchSelectedTool,
    !!dispatchRunning,
    presetNames,
    tools.map(t => [t.name, !!t.disabled, !!t.profileBlocked, !!t.policyHidden])
  ]);
  if (nextKey !== prevDispatchKey || (opts && opts.forceEditor)) {
    prevDispatchKey = nextKey;
    renderDispatchToolList(d);
    renderDispatchEditor(d);
  }
  renderDispatchOutput();
  if (typeof syncScrollFades === 'function') {
    const sc = document.getElementById('dispatchMainScroll');
    if (sc) syncScrollFades(sc);
  }
}

function stopManualDispatch(){
  if (!dispatchRunning) return;
  if (dispatchAbortController) {
    try { dispatchAbortController.abort(); } catch {}
  }
}

async function runManualDispatch(btn){
  if (dispatchRunning) return;
  const d = lastDashboard;
  const toolMeta = getDispatchToolMeta(dispatchSelectedTool, d);
  if (!toolMeta) {
    showToast('Select a tool first.', 'warn');
    return;
  }
  if (toolMeta.name === 'set_project') {
    dispatchLastResult = {
      ok: false,
      tool: 'set_project',
      code: 'DISPATCH_FORBIDDEN',
      ms: 0,
      error: 'set_project cannot be run manually from Dispatch.'
    };
    dispatchMode = 'output';
    renderDispatchEditor(d);
    renderDispatchOutput();
    showToast('set_project cannot be run manually from Dispatch.', 'err');
    return;
  }

  const inputMode = (dispatchMode === 'form' || dispatchMode === 'json') ? dispatchMode : (dispatchLastInputMode || 'form');
  let argsObj = {};
  try {
    if (inputMode === 'json') {
      const rawEl = typeof document !== 'undefined' ? document.getElementById('dispatchJsonInput') : null;
      const raw = rawEl ? rawEl.value : dispatchRawJson;
      dispatchRawJson = raw;
      const trimmed = String(raw || '').trim();
      if (trimmed) {
        const parsed = JSON.parse(trimmed);
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
          throw new Error('Arguments must be a JSON object');
        }
        argsObj = parsed;
      }
    } else {
      argsObj = buildDispatchArgsFromForm(toolMeta, dispatchFormValues);
    }
  } catch (e) {
    dispatchLastResult = { ok: false, tool: toolMeta.name, code: 'INVALID_ARGS', ms: 0, error: e.message };
    dispatchMode = 'output';
    renderDispatchEditor(d);
    renderDispatchOutput();
    showToast(e.message, 'err');
    return;
  }

  dispatchRunning = true;
  dispatchRunningTool = toolMeta.name;
  dispatchStartedAt = Date.now();
  dispatchMode = 'output';
  dispatchAbortController = typeof AbortController !== 'undefined' ? new AbortController() : null;
  if (dispatchElapsedTimer) { clearInterval(dispatchElapsedTimer); dispatchElapsedTimer = null; }
  if (typeof setInterval === 'function') {
    dispatchElapsedTimer = setInterval(() => {
      const el = typeof document !== 'undefined' ? document.getElementById('dispatchRunElapsed') : null;
      if (el && dispatchStartedAt > 0) el.textContent = formatDurationShort(Date.now() - dispatchStartedAt);
    }, 250);
  }
  if (btn) btn.disabled = true;
  renderDispatchToolList(d);
  renderDispatchEditor(d);
  renderDispatchOutput();
  try {
    const res = await apiFetch('/api/dispatch', {
      method: 'POST',
      signal: dispatchAbortController ? dispatchAbortController.signal : undefined,
      json: {
        tool: toolMeta.name,
        arguments: argsObj,
        workspaceId: selectedWorkspaceId,
        overrideProfile: true
      }
    });
    const out = await res.json();
    dispatchLastResult = {
      ok: !!(res.ok && out.ok),
      tool: out.tool || toolMeta.name,
      callId: out.callId || null,
      ms: Number(out.ms) || 0,
      code: out.code || (res.ok ? '' : ('HTTP_' + res.status)),
      text: out.text || '',
      error: out.error || (!res.ok ? ('HTTP ' + res.status) : '')
    };
    if (dispatchLastResult.ok) {
      showToast('Dispatched ' + toolMeta.name + ' (' + formatDurationShort(dispatchLastResult.ms) + ')', 'ok');
    } else {
      showToast(toolMeta.name + ' failed: ' + (dispatchLastResult.error || 'Error'), 'err');
    }
    if (typeof tick === 'function') tick();
  } catch (e) {
    if (e && e.name === 'AbortError') {
      dispatchLastResult = {
        ok: false,
        tool: toolMeta.name,
        code: 'STOPPED',
        ms: Math.max(0, Date.now() - dispatchStartedAt),
        error: 'Stopped by user.'
      };
      showToast('Stopped ' + toolMeta.name, 'info');
    } else {
      dispatchLastResult = { ok: false, tool: toolMeta.name, code: 'NETWORK_ERROR', ms: 0, error: e.message };
      showToast('Dispatch failed: ' + e.message, 'err');
    }
  } finally {
    if (dispatchElapsedTimer) { clearInterval(dispatchElapsedTimer); dispatchElapsedTimer = null; }
    dispatchAbortController = null;
    dispatchRunning = false;
    dispatchRunningTool = '';
    dispatchStartedAt = 0;
    if (btn) btn.disabled = false;
    renderDispatchToolList(lastDashboard || d);
    renderDispatchEditor(lastDashboard || d);
    renderDispatchOutput();
  }
}
