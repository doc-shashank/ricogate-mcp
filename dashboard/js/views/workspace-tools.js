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

function renderChangedFilesList(d){
  if (typeof document === 'undefined' || !d) return;
  const listEl = document.getElementById('changedFilesList');
  if (!listEl) return;
  const files = Array.isArray(d.changedFiles) ? d.changedFiles : [];
  if (!files.length) {
    listEl.innerHTML = '<div class="dispatch-list-empty muted">No modified files in this session yet.</div>';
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
  listEl.innerHTML = filtered.map(f => {
    const st = changedFileStatusMeta(f.status);
    const isSel = f.rel === changedFilesSelectedPath;
    const rawRel = String(f.rel || '(file)');
    const slashIdx = rawRel.lastIndexOf('/');
    const baseName = slashIdx >= 0 ? rawRel.slice(slashIdx + 1) : rawRel;
    const dirPart = slashIdx >= 0 ? rawRel.slice(0, slashIdx) : '';
    const subLabel = f.kind === 'move' && f.srcRel && f.dstRel
      ? ('from ' + f.srcRel)
      : (dirPart || (f.callCount > 1 ? (f.callCount + ' edits') : ('call #' + f.latestCallId)));
    const fileIco = typeof fileTypeIconSvg === 'function' ? fileTypeIconSvg(rawRel, 18) : toolIconSvg('edit_files');
    return '<button type="button" class="dispatch-tool-item cf-list-item' + (isSel ? ' is-selected' : '') + (f.reverted ? ' is-reverted' : '') + '" data-cf-select="' + esc(rawRel) + '" title="' + esc(rawRel) + '">' +
      fileIco +
      '<span class="dispatch-tool-item-text">' +
        '<span class="dispatch-tool-item-name">' + esc(baseName) + '</span>' +
        '<span class="dispatch-tool-item-raw mono">' + esc(subLabel) + '</span>' +
      '</span>' +
      '<span class="cf-status-badge ' + st.cls + '">' + esc(st.label) + '</span>' +
    '</button>';
  }).join('');
  if (typeof syncScrollFades === 'function') syncScrollFades(listEl);
}

function renderChangedFilesEmptyDetail(){
  if (typeof document === 'undefined') return;
  const hdr = document.getElementById('changedFilesDetailHeader');
  const body = document.getElementById('changedFilesDetailBody');
  const scroll = document.getElementById('changedFilesDetailScroll');
  if (hdr) {
    hdr.innerHTML = '<div class="dispatch-head-row"><div class="dispatch-head-title"><strong>Session Rollback Ledger</strong></div></div>' +
      '<div class="dispatch-head-desc">Files created, edited, moved, or deleted during this workspace session appear here with full diffs and 1-click rollback.</div>';
  }
  if (body) {
    body.innerHTML = '<div class="cf-empty-state muted">No files have been modified in this workspace session yet.</div>';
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
  const targetKey = JSON.stringify([relPath, metaRec?.status || '', metaRec?.canRevert ? 1 : 0, metaRec?.latestCallId || 0, metaRec?.callCount || 0]);
  if (!(opts && opts.force) && targetKey === changedFilesLastRenderedKey) return;
  changedFilesLastRenderedKey = targetKey;

  const seq = ++changedFilesDiffSeq;
  const fileIco = typeof fileTypeIconSvg === 'function' ? fileTypeIconSvg(relPath, 19) : toolIconSvg('edit_files');
  if (hdr) {
    hdr.innerHTML = '<div class="dispatch-head-row"><div class="dispatch-head-title">' + fileIco +
      '<strong class="mono">' + esc(relPath) + '</strong></div></div>' +
      '<div class="dispatch-head-desc">Loading session diff…</div>';
  }
  if (body) body.innerHTML = '<div class="cf-empty-state muted">Loading file diff…</div>';
  try {
    const r = await apiFetch(withCallWsQuery('/api/changed-files/diff?path=' + encodeURIComponent(relPath), selectedWorkspaceId));
    if (seq !== changedFilesDiffSeq) return;
    const d = await r.json();
    if (seq !== changedFilesDiffSeq) return;
    if (!r.ok || !d.success) throw new Error(d.error || 'Could not load diff');

    const st = changedFileStatusMeta(d.status);
    const ids = Array.isArray(d.callIds) ? d.callIds : [];
    const callsLinks = ids.map(cid =>
      '<button type="button" class="cf-call-link" onclick="openCallDetail(' + Number(cid) + ')">#' + esc(cid) + '</button>'
    ).join('');
    const actionHtml = d.canRevert
      ? '<button type="button" class="btn btn-danger-ghost call-head-revert-btn" data-cf-revert="' + esc(d.rel || relPath) + '">Revert File</button>'
      : '<span class="pill info call-head-rev-badge">Reverted</span>';
    if (hdr) {
      hdr.innerHTML =
        '<div class="dispatch-head-row">' +
          '<div class="dispatch-head-title">' +
            (typeof fileTypeIconSvg === 'function' ? fileTypeIconSvg(d.rel || relPath, 19) : toolIconSvg('edit_files')) +
            '<strong class="cf-detail-title mono" title="' + esc(d.rel || relPath) + '">' + esc(d.rel || relPath) + '</strong>' +
            '<span class="cf-status-badge ' + st.cls + '">' + esc(st.label) + '</span>' +
          '</div>' +
          '<div class="cf-detail-head-actions">' + actionHtml + '</div>' +
        '</div>' +
        (ids.length
          ? '<div class="call-head-meta cf-detail-calls"><span>Touched by ' + esc(ids.length) + ' call' + (ids.length === 1 ? '' : 's') + ':</span>' + callsLinks + '</div>'
          : '');
    }

    if (d.binary) {
      if (body) body.innerHTML = detailRow('File Diff', 'Binary file — inline text diff preview is not available.');
      if (scroll && typeof syncScrollFades === 'function') syncScrollFades(scroll);
      return;
    }

    const diffLabel = d.kind === 'move' && d.srcRel && d.dstRel
      ? ('Moved ' + d.srcRel + ' → ' + d.dstRel)
      : (d.rel || relPath);
    const diffHtml = typeof renderDiffBlock === 'function'
      ? renderDiffBlock(diffLabel, d.beforeText || '', d.afterText || '', {
          oldStartLine: 1,
          newStartLine: 1,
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
  if (lastDashboard) renderChangedFilesList(lastDashboard);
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

  if (!files.length) {
    changedFilesSelectedPath = '';
    changedFilesLastRenderedKey = '';
    if (prevChangedFilesKey !== 'empty' || (opts && opts.forceDiff)) {
      prevChangedFilesKey = 'empty';
      renderChangedFilesList(d);
      renderChangedFilesEmptyDetail();
    }
    return;
  }

  if (!changedFilesSelectedPath || !files.some(f => f && f.rel === changedFilesSelectedPath)) {
    changedFilesSelectedPath = files[0].rel;
  }

  const nextKey = JSON.stringify([changedFilesSelectedPath, files.map(f => [f.rel, f.status, f.canRevert ? 1 : 0, f.callCount, f.latestCallId])]);
  const changed = nextKey !== prevChangedFilesKey;
  if (changed) {
    prevChangedFilesKey = nextKey;
    renderChangedFilesList(d);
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

function getDispatchToolLockInfo(toolMeta, d, opts){
  if (!toolMeta) return { locked: false, profileOverride: false, reason: '' };
  if (toolMeta.disabled) {
    return { locked: true, profileOverride: false, reason: 'Tool "' + toolMeta.name + '" is disabled in the Tools drawer.' };
  }
  const wantOverride = opts && opts.overrideProfile !== undefined ? !!opts.overrideProfile : !!dispatchOverrideProfile;
  const canOverrideProfile = wantOverride && toolMeta.name !== 'set_project';
  const checkWorkspacePolicyLock = () => {
    if (toolMeta.name === 'set_project' && toolMeta.policyHidden) {
      return { locked: true, profileOverride: false, reason: 'set_project is disabled while Folder Jail is ON (cannot be overridden).' };
    }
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
    if (canOverrideProfile) {
      const wsLock = checkWorkspacePolicyLock();
      if (wsLock) return wsLock;
      if (toolMeta.profileBlockReason === 'profile_shell_disabled') {
        return { locked: false, profileOverride: true, reason: 'Shell is disabled by profile "' + profName + '" — will run with profile override.' };
      }
      if (toolMeta.profileBlockReason === 'profile_read_only') {
        return { locked: false, profileOverride: true, reason: 'Profile "' + profName + '" enforces Read-Only — will run with profile override.' };
      }
      return { locked: false, profileOverride: true, reason: 'Not in active profile "' + profName + '" — will run with profile override.' };
    }
    if (toolMeta.profileBlockReason === 'profile_shell_disabled') {
      return { locked: true, profileOverride: false, reason: 'Shell tools are disabled by profile "' + profName + '".' };
    }
    if (toolMeta.profileBlockReason === 'profile_read_only') {
      return { locked: true, profileOverride: false, reason: 'Write/execution tools are locked by Read-Only profile "' + profName + '".' };
    }
    return { locked: true, profileOverride: false, reason: 'Not enabled in active profile "' + profName + '".' };
  }
  if (toolMeta.policyHidden) {
    const wsLock = checkWorkspacePolicyLock();
    if (wsLock) return wsLock;
    return { locked: true, profileOverride: false, reason: 'Currently restricted by active workspace policy.' };
  }
  return { locked: false, profileOverride: false, reason: '' };
}

function setDispatchOverrideProfile(checked){
  dispatchOverrideProfile = !!checked;
  prevDispatchKey = '';
  if (lastDashboard) renderDispatchPanel(lastDashboard, { forceEditor: true });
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
  const d = lastDashboard;
  const toolMeta = getDispatchToolMeta(toolName, d);
  if (!toolMeta) return;
  dispatchSelectedTool = toolMeta.name;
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
  const next = mode === 'json' ? 'json' : 'form';
  if (next === dispatchMode) return;
  const d = lastDashboard;
  const toolMeta = getDispatchToolMeta(dispatchSelectedTool, d);
  if (next === 'json' && toolMeta) {
    try {
      const built = buildDispatchArgsFromForm(toolMeta, dispatchFormValues);
      dispatchRawJson = JSON.stringify(built, null, 2);
    } catch {}
  } else if (next === 'form' && toolMeta) {
    try {
      const parsed = JSON.parse(dispatchRawJson || '{}');
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        dispatchFormValues = formValuesFromArgsObj(toolMeta, parsed);
      }
    } catch {}
  }
  dispatchMode = next;
  if (typeof document !== 'undefined') {
    document.querySelectorAll('#dispatchModeSwitch .term-filter').forEach(b => {
      b.classList.toggle('active', b.dataset.dispatchMode === dispatchMode);
    });
  }
  renderDispatchEditor(d);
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
      html += '<button type="button" class="dispatch-tool-item' + (isSel ? ' is-selected' : '') + (lock.locked ? ' is-locked' : '') + '" data-dispatch-tool="' + esc(t.name) + '" title="' + esc(itemTitle) + '">' +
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
  const bannerHtml = lock.locked
    ? '<div class="dispatch-lock-banner">' + esc(lock.reason) + ' Dispatching will run through the live policy engine and show the exact server error.</div>'
    : (lock.profileOverride
      ? '<div class="dispatch-override-banner">' + esc(lock.reason) + '</div>'
      : '');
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
      '</div>' +
    '</div>' +
    (toolMeta.summary ? '<div class="dispatch-head-desc">' + esc(toolMeta.summary) + '</div>' : '') +
    bannerHtml;

  if (runBtn) runBtn.disabled = !!dispatchRunning;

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
  if (dispatchRunning) {
    outEl.innerHTML = '<div class="dispatch-out-status"><span class="pill run">' + spinnerIconSvg() + '<span>Running ' + esc(dispatchSelectedTool) + '…</span></span></div>';
    return;
  }
  const r = dispatchLastResult;
  if (!r) {
    outEl.innerHTML = '<div class="dispatch-out-empty muted">Output will appear here. Dispatched calls obey active workspace policies, appear in Recent Calls, and record 1-click Undo snapshots.</div>';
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
          '<button type="button" class="dispatch-preset-chip" data-dispatch-preset="' + esc(name) + '" title="Load run_preset(' + esc(name) + ')">' + esc(name) + '</button>'
        ).join('');
    } else {
      presetsBar.hidden = true;
      presetsBar.innerHTML = '';
    }
  }

  const overrideCb = document.getElementById('dispatchOverrideProfileCb');
  if (overrideCb) overrideCb.checked = !!dispatchOverrideProfile;

  const nextKey = JSON.stringify([
    d.workspaceId,
    d.readOnly,
    d.disableShell,
    d.profilesSummary?.activeProfileId || '',
    dispatchSelectedTool,
    !!dispatchOverrideProfile,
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

async function runManualDispatch(btn){
  if (dispatchRunning) return;
  const d = lastDashboard;
  const toolMeta = getDispatchToolMeta(dispatchSelectedTool, d);
  if (!toolMeta) {
    showToast('Select a tool first.', 'warn');
    return;
  }

  let argsObj = {};
  try {
    if (dispatchMode === 'json') {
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
    renderDispatchOutput();
    showToast(e.message, 'err');
    return;
  }

  dispatchRunning = true;
  if (btn) btn.disabled = true;
  renderDispatchOutput();
  try {
    const res = await apiFetch('/api/dispatch', {
      method: 'POST',
      json: {
        tool: toolMeta.name,
        arguments: argsObj,
        workspaceId: selectedWorkspaceId,
        overrideProfile: toolMeta.name === 'set_project' ? false : !!dispatchOverrideProfile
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
    dispatchLastResult = { ok: false, tool: toolMeta.name, code: 'NETWORK_ERROR', ms: 0, error: e.message };
    showToast('Dispatch failed: ' + e.message, 'err');
  } finally {
    dispatchRunning = false;
    if (btn) btn.disabled = false;
    renderDispatchOutput();
  }
}
