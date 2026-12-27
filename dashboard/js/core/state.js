const ADMIN = (typeof document !== 'undefined' && document.querySelector('meta[name="ricogate-mcp-admin"]')?.content) || '';

const VALID_WORKSPACE_TABS = new Set(['mcp', 'tool-calls', 'security', 'profiles', 'backend']);
function normalizeWorkspaceTabId(tab){
  const t = String(tab || '').trim().toLowerCase();
  if (t === 'activity') return 'tool-calls';
  return VALID_WORKSPACE_TABS.has(t) ? t : '';
}
const DASHBOARD_THEMES = [
  { id: 'original', name: 'Original', swatch: '#f59e0b' },
  { id: 'olive', name: 'Olive Green', swatch: '#a3b856' },
  { id: 'purple', name: 'Purple', swatch: '#b682ff' },
  { id: 'blue', name: 'Blue', swatch: '#4da6ff' },
  { id: 'yellow', name: 'Yellow', swatch: '#f7cf1d' }
];

// Navigation, theme & workspace draft state
let currentTheme = 'original';
let themeSyncInFlight = false;
let themeBootMigrated = false;
let selectedWorkspaceId = 'default';
let currentView = 'landing'; // 'landing' | 'workspace'
let currentLandingTab = 'links'; // 'links' | 'security' | 'server'
let openTunnelDropdown = ''; // '' | 'cloudflare' | 'funnel'
let currentWorkspaceTab = 'mcp'; // 'mcp' | 'tool-calls' | 'security' | 'profiles'
let currentToolCallsSection = 'calls'; // 'calls' | 'changes' | 'stats' | 'jobs' | 'dispatch'
let isNewWorkspaceDraft = false;
let draftWsName = '';
let draftWsFolders = [];
let draftWsTunnelMode = 'cloudflare';
let draftWsIncludeToken = false;
let draftSubmitInFlight = false;
let releaseNotesCache = null;

// Latest dashboard snapshot & render-key caches
let lastDashboard = null;
let prevWorkspacesKey = '';
let prevFoldersKey = '';
let prevCallsKey = '';
let prevJobsKey = '';
let prevReplKey = '';
let prevOAuthKey = '';
let prevGlobalOAuthKey = '';
let prevToolListKey = '';
let prevPresetsKey = '';
let prevProfilesDrawerKey = '';
let prevPendingOAuthKey = '';
let prevConsoleKey = '';
let prevChangedFilesKey = '';
let changedFilesSelectedPath = '';
let changedFilesSearch = '';
let changedFilesDiffSeq = 0;
let changedFilesLastRenderedKey = '';
let changedFilesLastRenderedSig = '';
let changedFilesLeftAt = 0;
let changedFilesDirtyWhileAway = false;
let changedFilesAwaitingReturnTick = false;
let changedFilesRefreshSeq = 0;
let changedFilesLoadingTimer = null;
let changedFilesIsReloading = false;
let changedFilesHydrated = false;
const changedFilesSeenMeta = new Map();
const changedFilesCollapsedRoots = new Set();
let prevToolEfficiencyKey = '';
let toolEfficiencySort = 'calls'; // 'calls' | 'avgMs' | 'totalMs' | 'errors'
let contextFootprintSelectedSession = 'latest';
let prevContextFootprintKey = '';
let dispatchSelectedTool = '';
let dispatchMode = 'form'; // 'form' | 'json' | 'output'
let dispatchLastInputMode = 'form'; // 'form' | 'json'
let dispatchFormValues = {};
let dispatchRawJson = '{}';
let dispatchRunning = false;
let dispatchAbortController = null;
let dispatchRunningTool = '';
let dispatchStartedAt = 0;
let dispatchElapsedTimer = null;
let dispatchLastResult = null;
let dispatchToolSearch = '';
let dispatchHintPinnedBtn = null;
let dispatchHintActiveBtn = null;
let dispatchHintHideTimer = null;
let prevDispatchKey = '';

// Call detail, revert modal, live polling, and shimmer tracking
let currentCallDetailData = null;
let activeRevertModalCall = null;
let activeDrawerPoll = null;
let callDrawerOpenSeq = 0;
let callDetailOpen = false;
let callDetailReturnSection = 'calls';
let callDetailKind = ''; // 'call' | 'live-call' | 'job' | 'repl'
let callDetailTargetId = null;
let callDetailStepIndex = null;
let callDetailViewMode = 'friendly'; // 'friendly' | 'technical'
let currentCallDetailViewState = null;
let callDetailSavedScrollTop = 0;
let callDetailTransitionTimer = null;
let callsFeedLeftAt = 0;
let callsFeedDirtyWhileAway = false;
let callsFeedAwaitingReturnTick = false;
let callsFeedRefreshSeq = 0;
let callsFeedLoadingTimer = null;
let callsFeedIsReloading = false;
let callsFilterMode = 'all';
let callsSearchQuery = '';
let jobsTableHydrated = false;
let jobsPendingScrollToBottom = false;
const prevJobStatuses = new Map();
let prevCallsFilterState = '';
const CALL_RENDER_MIN_GAP_MS = 50;
const CALL_RENDER_MAX_QUEUE_BACKLOG = 20;
let callsTableHydrated = false;
let maxSeenDoneCallId = 0;
const seenDoneCallIds = new Set();
const revealedCallIds = new Set();
let callsRenderQueue = [];
let callsRenderQueueTimer = null;
let lastCallRevealAt = 0;
let latestCallsDashboard = null;
let serverStartedAt = null;
const liveCallStartMs = new Map();

// Tool drawer & hover card state
let toolDrawerSearch = '';
let toolDrawerHideLocked = false;
let toolHoverTimer = null;
let toolHideTimer = null;
let hoveredToolName = '';
let shownToolName = '';

// Console drawer state
let consoleFilter = 'all';
let consoleSeenMaxErrId = 0;
let consoleSeenAnonErrCount = 0;
let consoleLastStartedAt = '';

// Presets drawer state
let presetFormScope = 'workspace';
let presetEditingOrig = null;
let lastPresetsProject = '';
let lastPresetSuggestions = [];

// Profiles editor & CLI drawer state
let selectedProfileEditId = '';
let profileDetailMode = '';
let profilesSelectorScope = 'builtin';
let profileSelectionClearedByUser = false;
let forkSourceProfileId = '';
let profileToolSearch = '';
let profileEditorDraft = null;
let profileEditorCleanSnapshot = '';
let cliPathStatusesCache = {};
let cliToolFormOpen = false;
let cliToolEditIndex = -1;
let cliToolDraft = null;

// Security, tunnel & workspace modal state
let isMasterTokenRevealed = false;
let currentDisplayedMasterToken = '';
let isGlobalMasterTokenRevealed = false;
let currentGlobalMasterToken = '';
let oauthDrawerScope = 'workspace'; // 'workspace' | 'global'
let rotateModalForceMaster = false;
let restartPending = false;
let isRenamingWorkspace = false;
let wsRenameInFlight = false;
let pendingWorkspaceDangerAction = null; // { workspaceId, mode: 'delete', name }
const deletingWorkspaceIds = new Set();
let activeOAuthFocusClientId = '';
let expiredOAuthTickReqId = '';
let serverDisconnected = false;
let confirmModalResolver = null;
let pendingConnectorHeadsUp = null; // { clientId, url }
let wsSwitcherOpen = false;
let editingFolderAlias = '';
let lastShownFunnelSnatchedId = 0;
let lastShownFunnelAllOccupiedId = 0;
let lastShownFunnelPortConflictId = 0;
let funnelAlertModalActive = false;
const notifiedOAuthReqIds = new Set();
let lastNotifiedFunnelSnatchedId = 0;
let lastNotifiedCfErrorKey = '';

// Poll & SSE loop state
let tickInFlight = false;
let tickQueued = false;
let dirtyTickTimer = null;
let lastDirtyTickAt = 0;
let dashboardSseAbort = null;
let dashboardSseRetryTimer = null;
let dashboardSseBackoffMs = 500;
let dashboardSseActive = false;

if (typeof window !== 'undefined') {
  try {
    const params = new URLSearchParams(window.location.search || '');
    const fromUrl = (params.get('ws') || '').trim();
    const rawTab = (params.get('tab') || '').trim();
    if (fromUrl) {
      selectedWorkspaceId = fromUrl;
      currentView = 'workspace';
      const normTab = normalizeWorkspaceTabId(rawTab);
      if (normTab) currentWorkspaceTab = normTab;
    } else {
      selectedWorkspaceId = 'default';
      currentView = 'landing';
    }
  } catch (e) {
    selectedWorkspaceId = 'default';
    currentView = 'landing';
  }
}

function withWsQuery(url){
  const sep = String(url).includes('?') ? '&' : '?';
  return url + sep + 'ws=' + encodeURIComponent(selectedWorkspaceId || 'default');
}

async function apiFetch(url, opts){
  const options = opts ? { ...opts } : {};
  const headers = { 'X-Ricogate-Mcp-Admin': ADMIN, ...(options.headers || {}) };
  if (options.json !== undefined) {
    if (!headers['Content-Type']) headers['Content-Type'] = 'application/json';
    options.body = JSON.stringify(options.json);
    delete options.json;
  }
  options.headers = headers;
  return fetch(url, options);
}

async function handleAuthSecretRotated(){
  try {
    const lastReload = Number(sessionStorage.getItem('rgmcp-auth-reload-ts') || '0');
    if (Date.now() - lastReload < 8000) return false;
    const probe = await fetch('/', { cache: 'no-store' });
    if (probe.ok) {
      sessionStorage.setItem('rgmcp-auth-reload-ts', String(Date.now()));
      location.reload();
      return true;
    }
  } catch {}
  return false;
}

function closeAllWorkspaceOverlays(){
  if (typeof document === 'undefined') return;
  if (typeof closeCallDetail === 'function' && callDetailOpen) {
    closeCallDetail({ skipScrollRestore: true });
  }
  if (typeof closeToolList === 'function') {
    const td = document.getElementById('toolDrawer');
    if (td && td.classList.contains('open')) closeToolList();
  }
  if (typeof closeConsoleDrawer === 'function') {
    const cnd = document.getElementById('consoleDrawer');
    if (cnd && cnd.classList.contains('open')) closeConsoleDrawer();
  }
  if (typeof closeOAuthDrawer === 'function') {
    const od = document.getElementById('oauthDrawer');
    if (od && od.classList.contains('open')) closeOAuthDrawer();
  }
  if (typeof closePresetsDrawer === 'function') {
    const pd = document.getElementById('presetsDrawer');
    if (pd && pd.classList.contains('open')) closePresetsDrawer();
  }
  if (typeof closeCliToolDrawer === 'function') {
    const cld = document.getElementById('cliToolDrawer');
    if (cld && cld.classList.contains('open')) closeCliToolDrawer();
  }
  if (typeof closeCustomLspDrawer === 'function') {
    const lspd = document.getElementById('customLspDrawer');
    if (lspd && lspd.classList.contains('open')) closeCustomLspDrawer();
  }
  if (typeof closeBackendPopover === 'function') closeBackendPopover();
  if (typeof closeRevertModal === 'function' && isOverlayVisible('revertModalOverlay')) closeRevertModal();
  if (typeof closeRotateModal === 'function' && isOverlayVisible('rotateTokenOverlay')) closeRotateModal();
  if (typeof closeTailscaleMissingModal === 'function' && isOverlayVisible('tailscaleMissingOverlay')) closeTailscaleMissingModal();
  if (typeof closeDeleteWorkspaceModal === 'function' && isOverlayVisible('deleteWorkspaceOverlay')) closeDeleteWorkspaceModal();
  if (typeof closeConnectorHeadsUpModal === 'function' && isOverlayVisible('connectorHeadsUpOverlay')) closeConnectorHeadsUpModal();
  if (typeof resolveConfirmModal === 'function' && (isOverlayVisible('confirmModalOverlay') || confirmModalResolver)) resolveConfirmModal(false);
  if (typeof closeWorkspaceSwitcher === 'function') closeWorkspaceSwitcher();
}

function resetTransientWorkspaceState(){
  if (typeof cancelInlineWorkspaceRename === 'function') cancelInlineWorkspaceRename();
  closeAllWorkspaceOverlays();
  prevCallsKey = '';
  prevJobsKey = '';
  prevReplKey = '';
  prevOAuthKey = '';
  prevPresetsKey = '';
  prevToolListKey = '';
  prevFoldersKey = '';
  prevProfilesDrawerKey = '';
  prevCallsFilterState = '';
  prevPendingOAuthKey = '';
  prevChangedFilesKey = '';
  if (typeof resetBackendUiTransientState === 'function') resetBackendUiTransientState();
  changedFilesSelectedPath = '';
  changedFilesSearch = '';
  changedFilesDiffSeq++;
  changedFilesLastRenderedKey = '';
  changedFilesLastRenderedSig = '';
  changedFilesLeftAt = 0;
  changedFilesDirtyWhileAway = false;
  changedFilesAwaitingReturnTick = false;
  changedFilesRefreshSeq++;
  if (changedFilesLoadingTimer) {
    clearTimeout(changedFilesLoadingTimer);
    changedFilesLoadingTimer = null;
  }
  changedFilesIsReloading = false;
  changedFilesHydrated = false;
  changedFilesSeenMeta.clear();
  changedFilesCollapsedRoots.clear();
  prevToolEfficiencyKey = '';
  contextFootprintSelectedSession = 'all';
  prevContextFootprintKey = '';
  prevDispatchKey = '';
  dispatchSelectedTool = '';
  dispatchFormValues = {};
  dispatchRawJson = '{}';
  dispatchRunning = false;
  dispatchLastResult = null;
  dispatchToolSearch = '';
  dispatchHintPinnedBtn = null;
  dispatchHintActiveBtn = null;
  if (dispatchHintHideTimer) {
    clearTimeout(dispatchHintHideTimer);
    dispatchHintHideTimer = null;
  }
  if (typeof hideDispatchHintPopover === 'function') hideDispatchHintPopover({ force: true });
  if (callsRenderQueueTimer) {
    clearTimeout(callsRenderQueueTimer);
    callsRenderQueueTimer = null;
  }
  if (callDetailTransitionTimer) {
    clearTimeout(callDetailTransitionTimer);
    callDetailTransitionTimer = null;
  }
  if (callsFeedLoadingTimer) {
    clearTimeout(callsFeedLoadingTimer);
    callsFeedLoadingTimer = null;
  }
  callDetailStepIndex = null;
  callsFeedLeftAt = 0;
  callsFeedDirtyWhileAway = false;
  callsFeedAwaitingReturnTick = false;
  callsFeedRefreshSeq++;
  callsFeedIsReloading = false;
  callsRenderQueue = [];
  revealedCallIds.clear();
  lastCallRevealAt = 0;
  latestCallsDashboard = null;
  callsTableHydrated = false;
  maxSeenDoneCallId = 0;
  seenDoneCallIds.clear();
  jobsTableHydrated = false;
  jobsPendingScrollToBottom = false;
  prevJobStatuses.clear();
  liveCallStartMs.clear();
  isRenamingWorkspace = false;
  wsRenameInFlight = false;
  editingFolderAlias = '';
  isMasterTokenRevealed = false;
  currentDisplayedMasterToken = '';
  selectedProfileEditId = '';
  profileDetailMode = '';
  profileSelectionClearedByUser = false;
  forkSourceProfileId = '';
  profileEditorDraft = null;
  profileEditorCleanSnapshot = '';
  profileToolSearch = '';
  cliPathStatusesCache = {};
  presetEditingOrig = null;
  lastPresetsProject = '';
  if (typeof backendStatusCache !== 'undefined') backendStatusCache = null;
  if (typeof syncMasterTokenInputDisplay === 'function') syncMasterTokenInputDisplay();
  if (typeof document !== 'undefined') {
    const setTxt = (id, v) => { const el = document.getElementById(id); if (el) el.textContent = v; };
    const setHtml = (id, v) => { const el = document.getElementById(id); if (el) el.innerHTML = v; };
    const hideEl = (id) => { const el = document.getElementById(id); if (el) el.style.display = 'none'; };
    setTxt('msg', '');
    setTxt('tunError', '');
    hideEl('tunReconnectBtn');
    const urlEl = document.getElementById('mcpUrl');
    if (urlEl) urlEl.value = '(loading...)';
    const copyBtn = document.getElementById('copyLinkBtn');
    if (copyBtn) copyBtn.disabled = true;
    setHtml('workspaceFoldersList', '');
    setHtml('callsBody', '');
    setHtml('jobsBody', '');
    setHtml('replBody', '');
    setHtml('changedFilesList', '');
    setHtml('changedFilesDetailHeader', '');
    setHtml('changedFilesDetailBody', '');
    setTxt('changedFilesCount', '(0)');
    const cfSearchEl = document.getElementById('changedFilesSearch');
    if (cfSearchEl) cfSearchEl.value = '';
    const cfClearEl = document.getElementById('changedFilesSearchClearBtn');
    if (cfClearEl) cfClearEl.style.display = 'none';
    const cfDot = document.getElementById('tcRailChangesDot');
    if (cfDot) cfDot.classList.remove('is-visible');
    const dispOut = document.getElementById('dispatchOutputPane');
    if (dispOut) dispOut.innerHTML = '';
    setHtml('wsStatusFlags', '');
    hideEl('wsStatusFlags');
    setTxt('stCalls', '0');
    setTxt('stErrors', '0');
    const errCell = document.getElementById('errorsCell');
    if (errCell) errCell.classList.remove('has-errors');
    setTxt('stActiveProfile', '—');
    const profVal = document.getElementById('stActiveProfile');
    if (profVal) profVal.classList.remove('is-restricted', 'is-custom');
    setTxt('callsCount', '(0)');
    setTxt('jobsCount', '(0)');
    setTxt('replCount', '(0)');
    hideEl('jobsCard');
    hideEl('replCard');
    const tcJobsEmpty = document.getElementById('tcJobsEmpty');
    if (tcJobsEmpty) tcJobsEmpty.style.display = 'block';
    const jobsDot = document.getElementById('tcRailJobsDot');
    if (jobsDot) jobsDot.classList.remove('is-visible');
    if (typeof setToolCallsSection === 'function') setToolCallsSection('calls');
    hideEl('missingRootWarn');
    hideEl('jailWarn');
    hideEl('secretsWarn');
    if (typeof setShellWarnVisible === 'function') setShellWarnVisible(false);
    hideEl('navMcpWarnDot');
    const statusLine = document.getElementById('statusLine');
    if (statusLine && !isNewWorkspaceDraft && !serverDisconnected) statusLine.textContent = 'Loading…';
  }
}

if (typeof window !== 'undefined') {
  const rgmcp = window.RICOGATE_MCP || {};
  rgmcp.state = {
    get currentTheme() { return currentTheme; },
    set currentTheme(v) { currentTheme = v; },
    get selectedWorkspaceId() { return selectedWorkspaceId; },
    set selectedWorkspaceId(v) { selectedWorkspaceId = v; },
    get currentView() { return currentView; },
    set currentView(v) { currentView = v; },
    get currentWorkspaceTab() { return currentWorkspaceTab; },
    set currentWorkspaceTab(v) { currentWorkspaceTab = v; },
    get currentToolCallsSection() { return currentToolCallsSection; },
    set currentToolCallsSection(v) { currentToolCallsSection = v; },
    get callDetailOpen() { return callDetailOpen; },
    set callDetailOpen(v) { callDetailOpen = v; },
    get lastDashboard() { return lastDashboard; },
    set lastDashboard(v) { lastDashboard = v; },
    get isNewWorkspaceDraft() { return isNewWorkspaceDraft; },
    set isNewWorkspaceDraft(v) { isNewWorkspaceDraft = v; },
    get activeDrawerPoll() { return activeDrawerPoll; },
    set activeDrawerPoll(v) { activeDrawerPoll = v; },
    seenDoneCallIds,
    prevJobStatuses,
    liveCallStartMs
  };
  rgmcp.withWsQuery = withWsQuery;
  rgmcp.apiFetch = apiFetch;
  rgmcp.handleAuthSecretRotated = handleAuthSecretRotated;
  rgmcp.closeAllWorkspaceOverlays = closeAllWorkspaceOverlays;
  rgmcp.resetTransientWorkspaceState = resetTransientWorkspaceState;
  window.RICOGATE_MCP = rgmcp;
}
