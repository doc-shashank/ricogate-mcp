'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');

const { loadDashboardApp } = require('../helpers/dom-stub');

function sampleDashboardPayload(overrides = {}) {
  return {
    version: '1.0.0',
    workspaceId: 'default',
    workspaceName: 'Default',
    isDefaultWorkspace: true,
    project: 'C:\\Work\\demo-app',
    folders: [{ path: 'C:\\Work\\demo-app', alias: '', isPrimary: true, readOnly: false, missing: false }],
    extraRoots: [],
    workspaces: [
      { id: 'default', name: 'Default', isDefault: true, projectRoot: 'C:\\Work\\demo-app', foldersCount: 1, tunnelMode: 'none', activeSessions: 0, pendingOAuthCount: 0 },
      { id: 'ws_112233', name: 'Beta App', isDefault: false, projectRoot: 'C:\\Work\\beta', foldersCount: 1, tunnelMode: 'none', activeSessions: 0, pendingOAuthCount: 0 }
    ],
    localPort: 2107,
    tunnelMode: 'none',
    workspaceTunnelMode: 'none',
    activeTunnels: [],
    tunnelExposed: false,
    includeTokenInLink: false,
    localMcpBaseUrl: 'http://127.0.0.1:2107/mcp',
    localMcpUrl: 'http://127.0.0.1:2107/mcp/tok123',
    mcpBaseUrl: null,
    mcpUrl: null,
    startedAt: new Date(Date.now() - 10_000).toISOString(),
    serverStartedAt: '2026-12-22T10:00:00.000Z',
    totalCalls: 2,
    totalErrors: 0,
    activeSessions: 1,
    toolsCount: 30,
    readOnly: false,
    disableShell: true,
    skipJail: false,
    protectSecrets: true,
    recentCalls: [
      { id: 1, tool: 'read_file', ok: true, ms: 4, ts: new Date().toISOString(), summary: 'Read app.js', meta: { path: 'app.js' } }
    ],
    inFlightCalls: [],
    transportErrors: [],
    sessions: [],
    sessionEvents: [],
    jobs: [],
    replSessions: [],
    pendingOAuthRequests: [],
    allPendingOAuthRequests: [],
    oauthClients: [],
    allTools: [
      { name: 'read_file', friendlyName: 'Read Single File', category: 'File Read', summary: 'Read a file', profileBlocked: false, policyHidden: false, hidden: false, disabled: false },
      { name: 'dotnet_build', friendlyName: '.NET Build', category: 'C# / .NET', summary: 'Build project', profileBlocked: true, policyHidden: false, hidden: true, disabled: false }
    ],
    profilesSummary: {
      activeProfileId: 'default',
      activeProfileName: 'Default',
      activeProfileShellDisabled: false,
      activeProfileReadOnly: false
    },
    presetsSummary: { totalCount: 0, globalCount: 0, projectCount: 0 },
    ...overrides
  };
}

describe('dashboard/app.js runtime flows (node:vm fake DOM)', () => {
  it('boots cleanly, fetches /api/dashboard, connects /api/events with admin header, and refreshes on SSE dirty push', async (t) => {
    let dashboardCalls = 0;
    let totalCalls = 2;

    const app = loadDashboardApp({
      adminSecret: 'vm-secret-999',
      fetchHandler: (url) => {
        if (url.startsWith('/api/dashboard')) {
          dashboardCalls++;
          return { status: 200, json: sampleDashboardPayload({ totalCalls }) };
        }
        return { status: 200, json: {} };
      }
    });
    t.after(() => app.destroy());

    await app.flush();

    assert.ok(dashboardCalls >= 1, 'Expected initial /api/dashboard fetch');
    assert.equal(app.document.getElementById('stCalls').textContent, '2');

    // Verify /api/events used header authentication (never EventSource query token)
    const evReq = app.fetchCalls.find(c => c.url.startsWith('/api/events'));
    assert.ok(evReq, 'Expected fetch(/api/events) SSE connection');
    assert.equal(evReq.headers['X-Ricogate-Mcp-Admin'], 'vm-secret-999');

    // Push an SSE dirty event and verify dashboard refreshes DOM state
    const sse = app.getSseController();
    assert.ok(sse, 'Expected active mock SSE stream');
    totalCalls = 9;
    sse.push('ready', { seq: 1 });
    sse.push('dirty', { seq: 2, reasons: ['calls'] });
    await app.flush(10);

    assert.equal(app.document.getElementById('stCalls').textContent, '9');
  });

  it('navigates between landing view, workspace view, and workspace tabs updating DOM visibility', async (t) => {
    const app = loadDashboardApp({
      fetchHandler: (url) => {
        if (url.startsWith('/api/dashboard')) return { status: 200, json: sampleDashboardPayload() };
        if (url.startsWith('/api/profiles')) {
          return {
            status: 200,
            json: {
              activeProfileId: 'default',
              profilesList: [{ id: 'default', name: 'Default', kind: 'standard', builtIn: true, modified: false, description: 'Standard' }],
              profiles: {
                default: { id: 'default', name: 'Default', kind: 'standard', builtIn: true, modified: false, description: 'Standard', shellPolicy: 'inherit', readOnlyOverride: 'inherit', toolPolicy: { mode: 'all_except_disabled', tools: [] } }
              },
              replSessions: []
            }
          };
        }
        return { status: 200, json: {} };
      }
    });
    t.after(() => app.destroy());
    await app.flush();

    // Enter workspace view -> switches from landing to workspace
    app.eval("enterWorkspaceView('default', 'mcp')");
    await app.flush();
    assert.equal(app.document.body.getAttribute('data-view'), 'workspace');
    assert.equal(app.document.getElementById('pageMcp').classList.contains('is-active'), true);
    assert.equal(app.document.getElementById('pageMcp').hidden, false);
    assert.equal(app.document.getElementById('pageToolCalls').hidden, true);

    // Switch to Tool Calls tab
    app.eval("setWorkspaceTab('tool-calls')");
    await app.flush();
    assert.equal(app.document.getElementById('pageToolCalls').classList.contains('is-active'), true);
    assert.equal(app.document.getElementById('pageToolCalls').hidden, false);
    assert.equal(app.document.getElementById('pageMcp').hidden, true);

    // Switch to Security tab
    app.eval("setWorkspaceTab('security')");
    await app.flush();
    assert.equal(app.document.getElementById('pageSecurity').classList.contains('is-active'), true);
    assert.equal(app.document.getElementById('pageSecurity').hidden, false);

    // Return to Landing view
    app.eval('showLandingView()');
    await app.flush();
    assert.equal(app.document.body.getAttribute('data-view'), 'landing');
  });

  it('showToast renders non-blocking toast notifications into #toastStack', async (t) => {
    const app = loadDashboardApp({
      fetchHandler: (url) => (url.startsWith('/api/dashboard') ? { status: 200, json: sampleDashboardPayload() } : { status: 200, json: {} })
    });
    t.after(() => app.destroy());
    await app.flush();

    app.eval("showToast('Workspace saved', 'ok')");
    const stack = app.document.getElementById('toastStack');
    assert.ok(stack.children.length >= 1, 'Expected toast node appended to #toastStack');
    assert.match(stack.textContent, /Workspace saved/);
  });

  it('executes OAuth approval flow via /api/oauth/decide and updates pending requests', async (t) => {
    const decided = [];
    let pending = [{ reqId: 'req-42', clientName: 'Claude Web', scope: 'mcp:read', workspaceId: 'default', workspaceName: 'Default' }];

    const app = loadDashboardApp({
      fetchHandler: (url, opts) => {
        if (url.startsWith('/api/dashboard')) {
          return { status: 200, json: sampleDashboardPayload({ pendingOAuthRequests: pending, allPendingOAuthRequests: pending }) };
        }
        if (url === '/api/oauth/decide') {
          const parsed = JSON.parse(opts.body);
          decided.push(parsed);
          pending = [];
          return { status: 200, json: { status: 'approved' } };
        }
        return { status: 200, json: {} };
      }
    });
    t.after(() => app.destroy());
    await app.flush();

    await app.eval("decideOAuth('approve', { dataset: { reqId: 'req-42', wsId: 'default' } })");
    await app.flush();

    assert.equal(decided.length, 1);
    assert.deepEqual(decided[0], { reqId: 'req-42', decision: 'approve', workspaceId: 'default' });
  });

  it('opens release notes modal and renders fetched markdown safely without raw HTML injection', async (t) => {
    const app = loadDashboardApp({
      fetchHandler: (url) => {
        if (url.startsWith('/api/dashboard')) return { status: 200, json: sampleDashboardPayload() };
        if (url === '/api/release-notes') {
          return { status: 200, json: { version: '1.0.0', githubUrl: 'https://github.com/doc-shashank/ricogate-mcp', markdown: '# Notes\n- **Fast** <script>evil()</script>' } };
        }
        return { status: 200, json: {} };
      }
    });
    t.after(() => app.destroy());
    await app.flush();

    await app.eval('openReleaseNotesModal()');
    await app.flush();

    const overlay = app.document.getElementById('releaseNotesOverlay');
    assert.equal(overlay.style.display, 'flex');
    const body = app.document.getElementById('releaseNotesBody');
    assert.match(body.innerHTML, /<h1>Notes<\/h1>/);
    assert.equal(body.innerHTML.includes('<script>'), false);
  });

  it('creates a new workspace from draft, adds/removes folders, and switches into the created workspace', async (t) => {
    const apiPosts = [];
    const createdWs = { id: 'ws_998877', name: 'Gamma App', isDefault: false, projectRoot: 'C:\\Work\\gamma', foldersCount: 1, tunnelMode: 'none' };
    const app = loadDashboardApp({
      fetchHandler: (url, opts) => {
        if (url.startsWith('/api/dashboard')) {
          return {
            status: 200,
            json: sampleDashboardPayload({
              workspaces: [
                { id: 'default', name: 'Default', isDefault: true, projectRoot: 'C:\\Work\\demo-app', foldersCount: 1, tunnelMode: 'none', activeSessions: 0, pendingOAuthCount: 0 },
                createdWs
              ]
            })
          };
        }
        if (url === '/api/workspaces/create') {
          apiPosts.push({ url, body: JSON.parse(opts.body) });
          return { status: 200, json: { success: true, workspace: createdWs } };
        }
        if (url === '/api/pick-folder') {
          return { status: 200, json: { success: true, status: 'ok', path: 'C:\\Work\\extra-docs' } };
        }
        if (url === '/api/workspaces/folders/add') {
          apiPosts.push({ url, body: JSON.parse(opts.body) });
          return {
            status: 200,
            json: {
              success: true,
              folders: [
                { path: 'C:\\Work\\demo-app', alias: '', isPrimary: true, readOnly: false, missing: false },
                { path: 'C:\\Work\\extra-docs', alias: 'extra-docs', isPrimary: false, readOnly: false, missing: false }
              ]
            }
          };
        }
        if (url === '/api/workspaces/folders/remove') {
          apiPosts.push({ url, body: JSON.parse(opts.body) });
          return {
            status: 200,
            json: {
              success: true,
              folders: [{ path: 'C:\\Work\\demo-app', alias: '', isPrimary: true, readOnly: false, missing: false }]
            }
          };
        }
        return { status: 200, json: { success: true } };
      }
    });
    t.after(() => app.destroy());
    await app.flush();

    // Submit a new workspace draft
    app.eval('isNewWorkspaceDraft = true; draftWsFolders = [{ path: "C:\\\\Work\\\\gamma", name: "gamma" }];');
    app.document.getElementById('newWsName').value = 'Gamma App';
    await app.eval('submitNewWorkspaceDraft(null)');
    await app.flush();

    const createCall = apiPosts.find(p => p.url === '/api/workspaces/create');
    assert.ok(createCall);
    assert.equal(createCall.body.name, 'Gamma App');
    assert.equal(createCall.body.path, 'C:\\Work\\gamma');
    assert.equal(app.document.body.getAttribute('data-view'), 'workspace');

    // Add and remove workspace folders on the active workspace
    await app.eval('addWorkspaceFolder(null)');
    await app.flush();
    assert.ok(apiPosts.some(p => p.url === '/api/workspaces/folders/add' && p.body.path === 'C:\\Work\\extra-docs'));

    await app.eval('removeWorkspaceFolder(1, null)');
    await app.flush();
    assert.ok(apiPosts.some(p => p.url === '/api/workspaces/folders/remove' && p.body.index === 1));
  });

  it('opens Call Detail Drawer, handles 409 revert conflict -> force revert, and filters Tool Drawer without replacing inputs', async (t) => {
    const revertPayloads = [];
    const callDetail = {
      id: 42,
      tool: 'batch',
      ok: true,
      ms: 12,
      ts: new Date().toISOString(),
      summary: 'Batch · 2 calls',
      args: '{"calls":[]}',
      result: 'ok',
      canRevert: true,
      canPartialRevert: true,
      reverted: false,
      entries: [
        { index: 0, kind: 'file', rel: 'a.js', existed: true, actionLabel: 'Restore previous content', reverted: false },
        { index: 1, kind: 'file', rel: 'b.js', existed: false, actionLabel: 'Remove created file', reverted: false }
      ]
    };

    const app = loadDashboardApp({
      fetchHandler: (url, opts) => {
        if (url.startsWith('/api/dashboard')) return { status: 200, json: sampleDashboardPayload() };
        if (url.startsWith('/api/call-details')) return { status: 200, json: callDetail };
        if (url === '/api/revert-call') {
          const body = JSON.parse(opts.body);
          revertPayloads.push(body);
          if (!body.force) {
            return { status: 409, json: { success: false, conflict: true, error: 'a.js changed externally' } };
          }
          callDetail.canRevert = false;
          callDetail.reverted = true;
          return { status: 200, json: { success: true, partial: false, revertedCount: 2, totalCount: 2, details: ['restored a.js', 'removed b.js'] } };
        }
        return { status: 200, json: { success: true } };
      }
    });
    t.after(() => app.destroy());
    await app.flush();

    // Open call detail & revert modal -> 409 conflict surfaces Force Revert button -> force revert succeeds
    await app.eval('openCallDetail(42)');
    await app.flush();
    app.eval('openRevertModal(42)');
    assert.equal(app.document.getElementById('revertModalOverlay').style.display, 'flex');

    await app.eval('submitRevertModal(false, null)');
    await app.flush();
    assert.equal(revertPayloads.length, 1);
    assert.equal(revertPayloads[0].force, false);
    assert.equal(app.document.getElementById('revertModalConflict').style.display, 'block');

    await app.eval('submitRevertModal(true, null)');
    await app.flush();
    assert.equal(revertPayloads.length, 2);
    assert.equal(revertPayloads[1].force, true);
    assert.equal(app.document.getElementById('revertModalOverlay').style.display, 'none');

    // Tool drawer filtering keeps #toolSearchInput intact outside #toolDrawerBody
    const searchInput = app.document.getElementById('toolSearchInput');
    const hideLockedCb = app.document.getElementById('toolHideLockedCb');
    searchInput.value = 'read';
    hideLockedCb.checked = true;
    app.eval('toolDrawerSearch = "read"; toolDrawerHideLocked = true; renderToolList(lastDashboard);');
    assert.equal(app.document.getElementById('toolSearchInput'), searchInput);
    const drawerBody = app.document.getElementById('toolDrawerBody').innerHTML;
    assert.match(drawerBody, /<strong>read_file<\/strong>/);
    assert.equal(drawerBody.includes('<strong>dotnet_build</strong>'), false);
  });

  it('rotates master token via /api/keys/rotate without custom stored-keys UI', async (t) => {
    const keyCalls = [];
    const app = loadDashboardApp({
      fetchHandler: (url, opts) => {
        if (url.startsWith('/api/dashboard')) return { status: 200, json: sampleDashboardPayload() };
        if (url === '/api/keys/rotate') {
          keyCalls.push({ url, body: JSON.parse(opts.body) });
          return { status: 200, json: { success: true, closedSessions: 0, revokedClients: 0, revokedTokens: 0 } };
        }
        return { status: 200, json: { success: true } };
      }
    });
    t.after(() => app.destroy());
    await app.flush();

    assert.equal(app.document.getElementById('savedKeysSection'), null);
    app.eval('openRotateModal(true)');
    await app.eval('confirmRotateToken(null)');
    await app.flush();

    assert.equal(keyCalls.length, 1);
    assert.equal(keyCalls[0].url, '/api/keys/rotate');
    assert.equal(keyCalls[0].body.saveToActiveKey, true);
    assert.match(app.document.getElementById('toastStack').textContent, /Master token rotated/);
  });

  it('guards Tailscale selection, fades CF Transport instead of hiding, supports inline workspace rename, and drives Profiles master-detail + Workspace Delete/Reset modals', async (t) => {
    const apiPosts = [];
    const profilesState = {
      activeProfileId: 'default',
      profilesList: [
        { id: 'default', name: 'Default', kind: 'standard', builtIn: true, modified: false, activatable: true, description: 'Standard workspace tools', shellPolicy: 'inherit', readOnlyOverride: 'inherit', toolPolicy: { mode: 'all_except_disabled', tools: [] } },
        { id: 'rust', name: 'Rust / Cargo', kind: 'rust', builtIn: true, modified: false, activatable: true, description: 'Rust tools', shellPolicy: 'disabled', readOnlyOverride: 'inherit', toolPolicy: { mode: 'all_except_disabled', tools: [] }, rustConfig: { cargoPath: 'cargo', defaultRelease: false, defaultManifestPath: '', allTargets: false } },
        { id: 'cli-sandbox', name: 'CLI Sandbox', kind: 'cli_restricted', builtIn: true, modified: false, activatable: false, description: 'CLI Sandbox template', shellPolicy: 'disabled', readOnlyOverride: 'inherit', toolPolicy: { mode: 'all_except_disabled', tools: [] }, cliTools: [] },
        { id: 'ctm21300012', name: 'My Review', kind: 'custom', builtIn: false, modified: false, activatable: true, description: 'Read-only code review setup', shellPolicy: 'disabled', readOnlyOverride: 'force_read_only', toolPolicy: { mode: 'allowlist', tools: ['read_file'] } }
      ],
      profiles: {
        default: { id: 'default', name: 'Default', kind: 'standard', builtIn: true, modified: false, activatable: true, description: 'Standard workspace tools', shellPolicy: 'inherit', readOnlyOverride: 'inherit', toolPolicy: { mode: 'all_except_disabled', tools: [] } },
        rust: { id: 'rust', name: 'Rust / Cargo', kind: 'rust', builtIn: true, modified: false, activatable: true, description: 'Rust tools', shellPolicy: 'disabled', readOnlyOverride: 'inherit', toolPolicy: { mode: 'all_except_disabled', tools: [] }, rustConfig: { cargoPath: 'cargo', defaultRelease: false, defaultManifestPath: '', allTargets: false } },
        'cli-sandbox': { id: 'cli-sandbox', name: 'CLI Sandbox', kind: 'cli_restricted', builtIn: true, modified: false, activatable: false, description: 'CLI Sandbox template', shellPolicy: 'disabled', readOnlyOverride: 'inherit', toolPolicy: { mode: 'all_except_disabled', tools: [] }, cliTools: [] },
        ctm21300012: { id: 'ctm21300012', name: 'My Review', kind: 'custom', builtIn: false, modified: false, activatable: true, description: 'Read-only code review setup', shellPolicy: 'disabled', readOnlyOverride: 'force_read_only', toolPolicy: { mode: 'allowlist', tools: ['read_file'] } }
      }
    };
    let currentDash = sampleDashboardPayload({
      masterToken: 'super-secret-master-token-xyz',
      workspaceToken: 'ws-default-secret-token-999',
      workspaceTunnelMode: 'cloudflare',
      tunnelMode: 'cloudflare',
      tailscaleInstalled: false,
      enabledTunnels: { cloudflare: true, funnel: false },
      tunnels: {
        cloudflare: { active: false, enabled: true, url: null, error: 'Cloudflare tunnel error', severity: 'error' },
        funnel: { active: false, enabled: false, installed: false, url: null, error: null, severity: null }
      },
      mcpBaseUrl: null,
      tunnelError: 'Cloudflare tunnel error',
      tunnelErrorSeverity: 'error',
      profilesState
    });

    const app = loadDashboardApp({
      fetchHandler: (url, opts) => {
        if (url.startsWith('/api/dashboard')) return { status: 200, json: currentDash };
        if (opts && opts.method === 'POST') {
          const parsedBody = JSON.parse(opts.body || '{}');
          apiPosts.push({ url, body: parsedBody });
          if (url === '/api/profiles/save' && parsedBody.profile) {
            return { status: 200, json: { success: true, profile: parsedBody.profile } };
          }
          return { status: 200, json: { success: true, profile: profilesState.profiles.ctm21300012 } };
        }
        return { status: 200, json: { success: true } };
      }
    });
    t.after(() => app.destroy());
    await app.flush();

    // Workspace token (including Default Workspace) displays masked bullets in #secMasterToken; Global Master Token displays in #globalMasterToken
    const tokInp = app.document.getElementById('secMasterToken');
    const tokToggle = app.document.getElementById('secMasterTokenToggleBtn');
    const tokSource = app.document.getElementById('secTokenSource');
    assert.equal(tokInp.getAttribute('type'), 'text');
    assert.equal(tokInp.value.includes('ws-default-secret'), false);
    assert.match(tokInp.value, /^•+$/);
    assert.match(tokSource.innerHTML, /Workspace Token/);
    assert.equal(tokToggle.getAttribute('aria-label'), 'Show token');
    assert.equal(tokToggle.dataset.revealed, 'false');
    assert.match(tokToggle.innerHTML, /<line x1="1" y1="1" x2="23" y2="23"/, 'Masked state shows slashed eye icon');
    app.eval('toggleMaskMasterToken(document.getElementById("secMasterTokenToggleBtn"))');
    assert.equal(tokInp.value, 'ws-default-secret-token-999');
    assert.equal(tokToggle.getAttribute('aria-label'), 'Hide token');
    assert.equal(tokToggle.dataset.revealed, 'true');
    assert.equal(tokToggle.innerHTML.includes('x1="1" y1="1"'), false, 'Revealed state shows unslashed eye icon');

    // Global Master Token lives in Landing Page -> Security panel
    const gTokInp = app.document.getElementById('globalMasterToken');
    assert.match(gTokInp.value, /^•+$/);
    app.eval('toggleMaskGlobalMasterToken(document.getElementById("globalMasterTokenToggleBtn"))');
    assert.equal(gTokInp.value, 'super-secret-master-token-xyz');

    // Landing Page MCP Link Management: Tailscale missing shows "Tailscale not installed." + Download button instead of Copy, and Retry probes silently without modal
    assert.equal(app.document.getElementById('globalTsUrl').value, 'Tailscale not installed.');
    assert.equal(app.document.getElementById('globalTsCopyBtn').style.display, 'none');
    assert.equal(app.document.getElementById('globalTsDownloadBtn').style.display, 'inline-flex');
    await app.eval("retryGlobalTunnel('funnel', document.getElementById('globalTsRetryBtn'))");
    assert.notEqual(app.document.getElementById('confirmModalOverlay').style.display, 'flex', 'Silent Tailscale probe must not open warning modal');
    assert.ok(apiPosts.some(p => p.url === '/api/tunnels/refresh' && p.body.provider === 'funnel' && p.body.probeOnly === true));

    // Landing Page Cloudflare Retry opens warning modal before refreshing
    const cfRetryPromise = app.eval("retryGlobalTunnel('cloudflare', document.getElementById('globalCfRetryBtn'))");
    assert.equal(app.document.getElementById('confirmModalOverlay').style.display, 'flex');
    app.eval('resolveConfirmModal(false)');
    await cfRetryPromise;

    // Landing Page right-side settings dropdown toggles open and closes cleanly
    app.eval("toggleTunnelSettingsDropdown('cloudflare')");
    assert.equal(app.document.getElementById('globalCfSettingsMenu').style.display, 'flex');
    app.eval('closeTunnelSettingsDropdown()');
    assert.equal(app.document.getElementById('globalCfSettingsMenu').style.display, 'none');

    // Landing Page rail switches between MCP Link Management, Security, and Server panels
    app.eval("setLandingGlobalTab('security')");
    assert.equal(app.document.getElementById('landingPanelSecurity').hidden, false);
    assert.equal(app.document.getElementById('landingPanelLinks').hidden, true);
    app.eval("setLandingGlobalTab('server')");
    assert.equal(app.document.getElementById('landingPanelServer').hidden, false);
    app.eval("setLandingGlobalTab('links')");
    assert.equal(app.document.getElementById('landingPanelLinks').hidden, false);

    // Fatal tunnel error shows "(tunnel unavailable — see MCP Link Management)" and disables Copy Link
    assert.equal(app.document.getElementById('mcpUrl').value, '(tunnel unavailable — see MCP Link Management)');
    assert.equal(app.document.getElementById('copyLinkBtn').disabled, true);
    assert.equal(app.document.getElementById('wsManageTunnelsBtn').style.display, 'inline-flex');

    // Default Workspace has no Delete or Reset button and locks inline rename
    assert.equal(app.document.getElementById('wsDeleteBtn'), null);
    assert.equal(app.document.getElementById('wsResetBtn'), null);
    app.eval('startInlineWorkspaceRename()');
    assert.equal(app.eval('isRenamingWorkspace'), false);
    assert.notEqual(app.document.getElementById('wsNameInput').style.display, 'inline-block');

    // Decoupled workspace exposure: clicking Tailscale calls /api/set-tunnel without opening Tailscale missing modal
    await app.eval("setTunnel('funnel')");
    assert.ok(apiPosts.some(p => p.url === '/api/set-tunnel' && p.body.mode === 'funnel'));

    // Switching to Local Only hides tunnel error row and keeps Copy Link enabled
    currentDash = sampleDashboardPayload({
      workspaceId: 'ws_112233',
      workspaceName: 'Beta App',
      isDefaultWorkspace: false,
      workspaceToken: 'ws-beta-secret-token-123',
      workspaceTunnelMode: 'none',
      tunnelMode: 'none',
      tailscaleInstalled: false,
      readOnly: true,
      profilesState
    });
    app.eval("selectedWorkspaceId = 'ws_112233'");
    await app.eval('tick()');
    await app.flush();
    assert.equal(app.document.getElementById('tunErrorRow').style.display, 'none');
    assert.equal(app.document.getElementById('navMcpWarnIcon').classList.contains('is-visible'), false);
    assert.equal(app.document.getElementById('navMcpWarnIcon').getAttribute('aria-hidden'), 'true');
    assert.equal(app.document.getElementById('copyLinkBtn').disabled, false);
    assert.equal(app.document.getElementById('secTokenSource').style.display, '');
    assert.match(app.document.getElementById('secTokenSource').innerHTML, /Workspace Token/);

    // Custom workspace renders separate status flags and supports inline rename via /api/workspaces/rename
    assert.equal(app.document.getElementById('statusLine').textContent, 'Beta App');
    assert.match(app.document.getElementById('wsStatusFlags').innerHTML, /READ-ONLY/);
    app.eval('startInlineWorkspaceRename()');
    const wsInp = app.document.getElementById('wsNameInput');
    assert.equal(wsInp.style.display, 'inline-block');
    wsInp.value = 'Beta Renamed';
    await app.eval('commitInlineWorkspaceRename()');
    await app.flush();
    assert.ok(apiPosts.some(p => p.url === '/api/workspaces/rename' && p.body.workspaceId === 'ws_112233' && p.body.name === 'Beta Renamed'));
    assert.equal(wsInp.style.display, 'none');

    // Profiles page: Built In / Custom switch, right checkmark active indicator, read-only built-ins with Modify
    app.eval("enterWorkspaceView('ws_112233', 'profiles', { force: true })");
    await app.flush();
    const listHtml = app.document.getElementById('profilesList').innerHTML;
    assert.match(listHtml, /data-profile-select="default"/);
    assert.match(listHtml, /profile-active-check/);
    assert.equal(listHtml.includes('profile-active-dot'), false);
    assert.equal(listHtml.includes('ctm21300012'), false, 'Custom profiles should not appear under Built In tab');
    assert.equal(app.document.getElementById('profilesSelectorFoot').style.display, 'none', '+ New Profile hidden under Built In tab');

    // Built-in default profile: title is just profile name, Activate disabled ("Active"), Modify shown, Save/Delete hidden, Tool Access clean
    assert.equal(app.document.getElementById('profileDetailHeading').textContent, 'Default');
    assert.equal(app.document.getElementById('profActivateBtn').disabled, true);
    assert.equal(app.document.getElementById('profModifyBtn').style.display, 'inline-flex');
    assert.equal(app.document.getElementById('profSaveBtn').style.display, 'none');
    assert.equal(app.document.getElementById('profDeleteBtn').style.display, 'none');
    const defaultEditorHtml = app.document.getElementById('profileEditorBody').innerHTML;
    assert.match(defaultEditorHtml, /<textarea[^>]+id="profEditDesc"[^>]+maxlength="150"/);
    assert.match(defaultEditorHtml, /data-prof-matrix-tool="read_file"/, 'All Eligible mode should keep tool grid expanded');
    assert.match(defaultEditorHtml, /id="profToolAllEligibleCb"/, 'Tool Access uses All Eligible checkbox');
    assert.equal(defaultEditorHtml.includes('profToolPolicyLabel'), false, 'All Eligible (N tools) label removed');
    assert.equal(defaultEditorHtml.includes('Allowlist mode:'), false, 'Verbose allowlist note removed');
    assert.equal(defaultEditorHtml.includes('>Profile Name<'), false, 'Label renamed from Profile Name to Name');
    assert.match(defaultEditorHtml, />Name<\/label>/);

    // Tools are grouped by actual category (File Read -> File Write -> Git) and filtering narrows to matching groups
    app.eval(`
      lastDashboard.allTools = [
        { name: 'write_file', friendlyName: 'Write File', category: 'File Write' },
        { name: 'read_file', friendlyName: 'Read File', category: 'File Read' },
        { name: 'git', friendlyName: 'Git', category: 'Git' }
      ];
      lastDashboard.toolCategories = ['File Read', 'File Write', 'Git'];
      profileToolSearch = '';
      refreshProfileToolMatrixOnly();
    `);
    const sortedHtml = app.document.getElementById('profToolMatrixInner').innerHTML;
    assert.match(sortedHtml, /data-tool-group="File Read"/);
    assert.match(sortedHtml, /data-tool-group="File Write"/);
    assert.match(sortedHtml, /data-tool-group="Git"/);
    assert.equal(sortedHtml.includes('profile-tool-chips'), false, 'Single-row category pill bar should be replaced by grouped category sections');
    assert.ok(sortedHtml.indexOf('data-prof-matrix-tool="read_file"') < sortedHtml.indexOf('data-prof-matrix-tool="write_file"'), 'File Read should precede File Write');
    assert.ok(sortedHtml.indexOf('data-prof-matrix-tool="write_file"') < sortedHtml.indexOf('data-prof-matrix-tool="git"'), 'File Write should precede Git');
    app.eval("profileToolSearch = 'git'; refreshProfileToolMatrixOnly();");
    const filteredHtml = app.document.getElementById('profToolMatrixInner').innerHTML;
    assert.match(filteredHtml, /data-tool-group="Git"/);
    assert.match(filteredHtml, /data-prof-matrix-tool="git"/);
    assert.equal(filteredHtml.includes('data-prof-matrix-tool="read_file"'), false, 'Non-matching categories should be filtered out');
    app.eval("profileToolSearch = ''; refreshProfileToolMatrixOnly();");

    // Rust built-in profile must NOT trigger dirty state on untouched switch
    app.eval("loadProfileIntoEditor(lastDashboard.profilesState.profiles.rust)");
    assert.equal(app.eval('isProfileEditorDirty()'), false);

    // Stock CLI Sandbox built-in hides Activate button completely, shows only Modify,
    // places the read-only banner above Profile Details, and keeps CLI Sandbox Settings non-editable
    app.eval("loadProfileIntoEditor(lastDashboard.profilesState.profiles['cli-sandbox'])");
    assert.equal(app.document.getElementById('profActivateBtn').style.display, 'none');
    assert.equal(app.document.getElementById('profModifyBtn').style.display, 'inline-flex');
    const cliSandboxHtml = app.document.getElementById('profileEditorBody').innerHTML;
    assert.ok(
      cliSandboxHtml.indexOf('profile-readonly-note') >= 0 &&
      cliSandboxHtml.indexOf('profile-readonly-note') < cliSandboxHtml.indexOf('Profile Details'),
      'Stock CLI Sandbox read-only banner must appear above Profile Details'
    );
    assert.match(cliSandboxHtml, /No CLI executables configured" disabled/);
    app.eval('openCliToolDrawer(-1)');
    assert.equal(app.document.getElementById('cliToolDrawer').classList.contains('open'), false, 'Stock CLI Sandbox must block CLI drawer edits');

    // Console indicator keeps only "Console" text + red dot until opened, then clears red dot until a newer error arrives
    app.eval(`
      lastDashboard.serverLogs = [
        { id: 1, ts: new Date().toISOString(), level: 'info', source: 'server', text: 'Started' }
      ];
      renderConsole(lastDashboard);
    `);
    assert.equal(app.document.getElementById('landingRailConsole').classList.contains('has-err'), false);
    assert.equal(app.document.getElementById('landingRailConsole').title, 'Console');
    app.eval(`
      lastDashboard.serverLogs.push({ id: 2, ts: new Date().toISOString(), level: 'error', source: 'tunnel', text: 'boom' });
      renderConsole(lastDashboard);
    `);
    assert.equal(app.document.getElementById('landingRailConsole').classList.contains('has-err'), true);
    assert.equal(app.document.getElementById('landingRailConsole').title, 'Console');
    app.eval('openConsoleDrawer()');
    assert.equal(app.document.getElementById('landingRailConsole').classList.contains('has-err'), false);
    assert.equal(app.document.getElementById('landingRailConsole').title, 'Console');
    app.eval('closeConsoleDrawer(); renderConsole(lastDashboard);');
    assert.equal(app.document.getElementById('landingRailConsole').classList.contains('has-err'), false);
    app.eval(`
      lastDashboard.serverLogs.push({ id: 3, ts: new Date().toISOString(), level: 'error', source: 'tunnel', text: 'boom 2' });
      renderConsole(lastDashboard);
    `);
    assert.equal(app.document.getElementById('landingRailConsole').classList.contains('has-err'), true);
    assert.equal(app.document.getElementById('landingRailConsole').title, 'Console');

    // Scroll-edge fade-out classes toggle dynamically on Profile Selector and Configuration scrollpanes
    app.eval(`(() => {
      const detail = document.getElementById('profileDetailContent');
      detail.scrollHeight = 900;
      detail.clientHeight = 400;
      detail.scrollTop = 100;
      syncProfileScrollBlurs(detail);
    })()`);
    assert.equal(app.document.getElementById('profileDetailContent').classList.contains('fade-both'), true);
    assert.equal(app.document.getElementById('profileDetailContent').classList.contains('fade-top'), false);
    assert.equal(app.document.getElementById('profileDetailContent').classList.contains('fade-bottom'), false);
    app.eval(`(() => {
      const detail = document.getElementById('profileDetailContent');
      detail.scrollTop = 0;
      syncProfileScrollBlurs(detail);
    })()`);
    assert.equal(app.document.getElementById('profileDetailContent').classList.contains('fade-top'), false);
    assert.equal(app.document.getElementById('profileDetailContent').classList.contains('fade-bottom'), true);
    assert.equal(app.document.getElementById('profileDetailContent').classList.contains('fade-both'), false);

    // Clicking Modify opens Fork mode pre-filled with "<Name> - Fork", "Modified from <Name> profile", ctm... ID, and shows Activate
    app.eval('startForkBuiltInProfile()');
    assert.equal(app.eval('profileDetailMode'), 'fork');
    assert.equal(app.eval('profilesSelectorScope'), 'custom');
    assert.equal(app.document.getElementById('profilesSelectorFoot').style.display, 'block');
    assert.equal(app.document.getElementById('profileDetailHeading').textContent, 'CLI Sandbox - Fork');
    assert.match(app.document.getElementById('profileEditorIdTag').textContent, /^ctm\d{8}$/);
    assert.equal(app.document.getElementById('profActivateBtn').style.display, 'inline-flex');
    assert.equal(app.document.getElementById('profActivateBtn').disabled, false);
    assert.equal(app.document.getElementById('profSaveBtn').style.display, 'inline-flex');
    assert.equal(app.document.getElementById('profCancelForkBtn').style.display, 'inline-flex');
    assert.equal(app.document.getElementById('profModifyBtn').style.display, 'none');

    // Right-hand CLI Tool drawer opens, accepts entry, updates draft, and closes cleanly
    app.eval('openCliToolDrawer(-1)');
    assert.equal(app.document.getElementById('cliToolDrawer').classList.contains('open'), true);
    assert.equal(app.document.getElementById('cliToolDrawerTitle').textContent, 'Add CLI Tool');
    app.document.getElementById('cliFormId').value = 'mycli';
    app.document.getElementById('cliFormPath').value = 'C:\\tools\\mycli.exe';
    app.eval('applyCliToolFormToDraft()');
    assert.equal(app.document.getElementById('cliToolDrawer').classList.contains('open'), false);
    assert.equal(app.eval('profileEditorDraft.cliTools.length'), 1);
    assert.equal(app.eval('profileEditorDraft.cliTools[0].identifier'), 'mycli');

    // Switching tabs with unsaved fork opens themed confirm modal; confirming discard actually discards the fork
    app.eval("setWorkspaceTab('mcp')");
    assert.equal(app.document.getElementById('confirmModalOverlay').style.display, 'flex');
    app.eval('resolveConfirmModal(true)');
    await app.flush();
    assert.equal(app.eval('profileDetailMode'), 'edit');
    assert.equal(app.eval('selectedProfileEditId'), 'cli-sandbox');
    assert.equal(app.eval('isProfileEditorDirty()'), false);
    app.eval("setWorkspaceTab('profiles')");

    // Switching to Custom tab shows custom profile & + New Profile button; Save starts disabled until dirty
    app.eval("setProfilesSelectorScope('custom')");
    assert.equal(app.document.getElementById('profilesSelectorFoot').style.display, 'block');
    assert.match(app.document.getElementById('profilesList').innerHTML, /data-profile-select="ctm21300012"/);
    app.eval("loadProfileIntoEditor(lastDashboard.profilesState.profiles.ctm21300012)");
    assert.equal(app.document.getElementById('profileDetailHeading').textContent, 'My Review');
    assert.equal(app.document.getElementById('profActivateBtn').disabled, false);
    assert.equal(app.document.getElementById('profActivateBtn').textContent, 'Activate');
    assert.equal(app.document.getElementById('profSaveBtn').style.display, 'inline-flex');
    assert.equal(app.document.getElementById('profSaveBtn').disabled, true, 'Clean custom profile Save button should be disabled');
    assert.equal(app.document.getElementById('profDiscardBtn').style.display, 'inline-flex', 'Clean custom profile Discard button should keep reserved slot to prevent layout shift');
    assert.equal(app.document.getElementById('profDiscardBtn').classList.contains('is-slot-hidden'), true, 'Clean custom profile Discard button should be visually hidden');
    assert.equal(app.document.getElementById('profDiscardBtn').disabled, true);
    assert.equal(app.document.getElementById('profDuplicateBtn').style.display, 'inline-flex', 'Custom profile Duplicate icon button should be visible');
    assert.equal(app.document.getElementById('profDeleteBtn').style.display, 'inline-flex');
    assert.equal(app.document.getElementById('profModifyBtn').style.display, 'none');

    // Editing a custom profile enables Save, shows Unsaved badge + Discard cross-icon button without layout shift; clicking Discard resets draft cleanly
    app.document.getElementById('profEditName').value = 'Unsaved Edit';
    app.eval('syncProfileDirtyUi()');
    assert.equal(app.eval('isProfileEditorDirty()'), true);
    assert.equal(app.document.getElementById('profSaveBtn').disabled, false, 'Dirty custom profile Save button should enable');
    assert.equal(app.document.getElementById('profDiscardBtn').style.display, 'inline-flex', 'Dirty custom profile Discard button should stay in reserved slot');
    assert.equal(app.document.getElementById('profDiscardBtn').classList.contains('is-slot-hidden'), false, 'Dirty custom profile Discard button should become visible');
    assert.equal(app.document.getElementById('profDiscardBtn').disabled, false);
    assert.ok(app.document.getElementById('profUnsavedBadge'), 'Dirty custom profile should show Unsaved pill');
    app.eval('discardCurrentProfileDraft()');
    assert.equal(app.eval('isProfileEditorDirty()'), false);
    assert.equal(app.eval('profileEditorDraft.name'), 'My Review');
    assert.equal(app.document.getElementById('profSaveBtn').disabled, true);
    assert.equal(app.document.getElementById('profDiscardBtn').style.display, 'inline-flex');
    assert.equal(app.document.getElementById('profDiscardBtn').classList.contains('is-slot-hidden'), true);
    assert.equal(app.document.getElementById('profDiscardBtn').disabled, true);

    // Duplicate custom profile opens a pre-filled "<Name> - Copy" fork with New Copy badge
    app.eval('duplicateSelectedCustomProfile()');
    assert.equal(app.eval('profileDetailMode'), 'fork');
    assert.equal(app.document.getElementById('profileDetailHeading').textContent, 'My Review - Copy');
    assert.match(app.document.getElementById('profileEditorBadges').innerHTML, /New Copy/);
    app.eval('cancelForkBuiltInProfile()');
    assert.equal(app.eval('profileDetailMode'), 'edit');
    assert.equal(app.eval('selectedProfileEditId'), 'ctm21300012');

    // Dirty custom edit discarded on tab switch via themed confirm modal truly resets draft back to saved name
    app.document.getElementById('profEditName').value = 'Unsaved Edit';
    assert.equal(app.eval('isProfileEditorDirty()'), true);
    app.eval("setWorkspaceTab('security')");
    assert.equal(app.document.getElementById('confirmModalOverlay').style.display, 'flex');
    app.eval('resolveConfirmModal(true)');
    await app.flush();
    assert.equal(app.eval('isProfileEditorDirty()'), false);
    assert.equal(app.eval('profileEditorDraft.name'), 'My Review');
    app.eval("setWorkspaceTab('profiles')");

    // Auto-save on Activate: modifying an inactive custom profile and clicking Activate saves then activates
    apiPosts.length = 0;
    app.document.getElementById('profEditName').value = 'My Review Updated';
    assert.equal(app.eval('isProfileEditorDirty()'), true);
    await app.eval('activateSelectedProfile(null)');
    await app.flush();
    const saveIdx = apiPosts.findIndex(p => p.url === '/api/profiles/save' && p.body.profile.name === 'My Review Updated');
    const actIdx = apiPosts.findIndex(p => p.url === '/api/profiles/activate' && p.body.id === 'ctm21300012');
    assert.ok(saveIdx >= 0, 'Activate should auto-save unsaved profile edits');
    assert.ok(actIdx > saveIdx, 'Activate should run after auto-save succeeds');
    assert.match(app.document.getElementById('toastStack').textContent, /Saved and activated/);

    // Deleting a workspace while inside workspace view is blocked; works from landing page only
    app.eval("openDeleteOrResetWorkspaceModal('ws_112233')");
    assert.notEqual(app.document.getElementById('deleteWorkspaceOverlay').style.display, 'flex');

    app.eval('showLandingView({ force: true })');
    await app.flush();
    const landingHtml = app.document.getElementById('landingWorkspaceList').innerHTML;
    assert.match(landingHtml, /data-ws-delete="ws_112233"/);
    assert.equal(landingHtml.includes('data-ws-delete="default"'), false);

    // Workspace deletion slides the row out quickly to the right while fading
    app.eval("openDeleteOrResetWorkspaceModal('ws_112233')");
    assert.equal(app.document.getElementById('deleteWorkspaceOverlay').style.display, 'flex');
    await app.eval('confirmDeleteOrResetWorkspace(null)');
    await app.flush();
    assert.ok(apiPosts.some(p => p.url === '/api/workspaces/delete' && p.body.workspaceId === 'ws_112233'));
    const deletedRow = [...app.document.getElementById('landingWorkspaceList').children].find(el => el.dataset && el.dataset.wsRow === 'ws_112233');
    assert.ok(deletedRow && deletedRow.classList.contains('is-deleting'), 'Deleted workspace row should animate sliding out with .is-deleting');

    // Default workspace cannot be reset or deleted
    app.eval("openDeleteOrResetWorkspaceModal('default')");
    assert.notEqual(app.document.getElementById('deleteWorkspaceOverlay').style.display, 'flex');

    // Shell ON: no "SHELL ON" pill in workspace badge, and #shellWarnCollapse smoothly toggles is-open
    currentDash = sampleDashboardPayload({
      workspaceId: 'default',
      workspaceName: 'Default Workspace',
      isDefaultWorkspace: true,
      disableShell: false,
      readOnly: false,
      jobs: [{ id: 'job#1', command: 'npm test', status: 'running', startedAt: new Date().toISOString() }],
      profilesState
    });
    app.eval("enterWorkspaceView('default', 'security', { force: true })");
    await app.eval('tick()');
    await app.flush();
    assert.equal(app.document.getElementById('wsStatusFlags').innerHTML.includes('SHELL ON'), false, 'SHELL ON pill must be removed from workspace badge');
    assert.equal(app.document.getElementById('shellWarnCollapse').classList.contains('is-open'), true, 'Shell warning banner should open when shell is enabled');
    assert.equal(app.document.getElementById('shellWarnCollapse').getAttribute('aria-hidden'), 'false');
    assert.equal(app.document.getElementById('navSecurityShellWarn').classList.contains('is-visible'), true, 'Security tab warning icon should slide in when shell is enabled');
    assert.equal(app.document.getElementById('navSecurityShellWarn').getAttribute('aria-hidden'), 'false');

    // Jobs table shimmer + auto-scroll: adding job#2 while off-tab queues scroll-to-bottom for Tool Calls view without scrolling page
    app.eval(`(() => {
      const sb = document.getElementById('jobsCard').querySelector('.scroll-box');
      sb.clientHeight = 200;
      sb.scrollHeight = 640;
      sb.scrollTop = 0;
    })()`);
    currentDash = sampleDashboardPayload({
      workspaceId: 'default',
      workspaceName: 'Default Workspace',
      isDefaultWorkspace: true,
      disableShell: true,
      jobs: [
        { id: 'job#1', command: 'npm test', status: 'exited', exitCode: 0, startedAt: new Date().toISOString() },
        { id: 'job#2', command: 'npm run fail', status: 'running', startedAt: new Date().toISOString() }
      ],
      profilesState
    });
    await app.eval('tick()');
    await app.flush();
    assert.equal(app.document.getElementById('shellWarnCollapse').classList.contains('is-open'), false, 'Shell warning banner should collapse when shell is disabled');
    assert.equal(app.document.getElementById('navSecurityShellWarn').classList.contains('is-visible'), false, 'Security tab warning icon should slide out when shell is disabled');
    assert.equal(app.document.getElementById('navSecurityShellWarn').getAttribute('aria-hidden'), 'true');
    assert.equal(app.document.getElementById('jobsCard').querySelector('.scroll-box').scrollTop, 640, 'Jobs card scroll-box should auto-scroll to latest job when a new job is added');
    assert.equal(app.eval('jobsPendingScrollToBottom'), true, 'Off-tab new job should queue scroll-to-bottom on Tool Calls tab activation');
    app.eval(`(() => {
      const sb = document.getElementById('jobsCard').querySelector('.scroll-box');
      sb.scrollTop = 0;
      sb.scrollHeight = 720;
      setWorkspaceTab('tool-calls');
      setToolCallsSection('jobs');
    })()`);
    assert.equal(app.document.getElementById('jobsCard').querySelector('.scroll-box').scrollTop, 720, 'Switching to Tool Calls Jobs section should apply queued jobs scroll-to-bottom');
    assert.equal(app.eval('jobsPendingScrollToBottom'), false);
    const job1Row = [...app.document.getElementById('jobsBody').children].find(el => el.dataset.jobRowId === 'job#1');
    assert.ok(job1Row && job1Row.classList.contains('row-finish-ok'), 'Finished exit-0 job row should trigger green shimmer');

    currentDash = sampleDashboardPayload({
      workspaceId: 'default',
      workspaceName: 'Default Workspace',
      isDefaultWorkspace: true,
      disableShell: true,
      jobs: [
        { id: 'job#1', command: 'npm test', status: 'exited', exitCode: 0, startedAt: new Date().toISOString() },
        { id: 'job#2', command: 'npm run fail', status: 'exited', exitCode: 1, startedAt: new Date().toISOString() }
      ],
      profilesState
    });
    await app.eval('tick()');
    await app.flush();
    const job2Row = [...app.document.getElementById('jobsBody').children].find(el => el.dataset.jobRowId === 'job#2');
    assert.ok(job2Row && job2Row.classList.contains('row-finish-err'), 'Finished non-zero exit job row should trigger red shimmer');

    // Stopped job triggers light yellow shimmer (row-finish-stop)
    currentDash = sampleDashboardPayload({
      workspaceId: 'default',
      workspaceName: 'Default Workspace',
      isDefaultWorkspace: true,
      disableShell: true,
      jobs: [
        { id: 'job#1', command: 'npm test', status: 'exited', exitCode: 0, startedAt: new Date().toISOString() },
        { id: 'job#2', command: 'npm run fail', status: 'exited', exitCode: 1, startedAt: new Date().toISOString() },
        { id: 'job#3', command: 'npm run dev', status: 'running', startedAt: new Date().toISOString() }
      ],
      profilesState
    });
    await app.eval('tick()');
    await app.flush();
    currentDash = sampleDashboardPayload({
      workspaceId: 'default',
      workspaceName: 'Default Workspace',
      isDefaultWorkspace: true,
      disableShell: true,
      jobs: [
        { id: 'job#1', command: 'npm test', status: 'exited', exitCode: 0, startedAt: new Date().toISOString() },
        { id: 'job#2', command: 'npm run fail', status: 'exited', exitCode: 1, startedAt: new Date().toISOString() },
        { id: 'job#3', command: 'npm run dev', status: 'stopped', startedAt: new Date().toISOString() }
      ],
      profilesState
    });
    await app.eval('tick()');
    await app.flush();
    const job3Row = [...app.document.getElementById('jobsBody').children].find(el => el.dataset.jobRowId === 'job#3');
    assert.ok(job3Row && job3Row.classList.contains('row-finish-stop'), 'Stopped job row should trigger light yellow shimmer');
  });

  it('covers v3.0.0-alpha.4 GUI regression flows (workspace reset/overlays, draft mode, Read-Only lock, console persistence, 409 recovery, async drawer seq, profiles Custom tab, CLI regex, presets scope move, flashButtonLabel)', async (t) => {
    const apiPosts = [];
    let releaseLiveCallFetch = null;
    let currentDash = sampleDashboardPayload({
      workspaceId: 'default',
      workspaceName: 'Default Workspace',
      isDefaultWorkspace: true,
      tunnelMode: 'none',
      workspaceTunnelMode: 'none',
      activeTunnels: [],
      startedAt: '2026-12-22T10:00:00.000Z',
      serverStartedAt: '2026-12-22T10:00:00.000Z',
      readOnly: false,
      profilesSummary: { activeProfileId: 'ctm1', activeProfileName: 'Review RO', activeProfileReadOnly: true, activeProfileShellDisabled: false },
      profilesState: {
        activeProfileId: 'ctm1',
        profilesList: [
          { id: 'default', name: 'Default', kind: 'standard', builtIn: true, activatable: true, description: '', shellPolicy: 'inherit', readOnlyOverride: 'inherit', toolPolicy: { mode: 'all_except_disabled', tools: [] } },
          { id: 'ctm1', name: 'Review RO', kind: 'custom', builtIn: false, activatable: true, description: '', shellPolicy: 'inherit', readOnlyOverride: 'force_read_only', toolPolicy: { mode: 'allowlist', tools: ['read_file'] } }
        ],
        profiles: {
          default: { id: 'default', name: 'Default', kind: 'standard', builtIn: true, activatable: true, description: '', shellPolicy: 'inherit', readOnlyOverride: 'inherit', toolPolicy: { mode: 'all_except_disabled', tools: [] } },
          ctm1: { id: 'ctm1', name: 'Review RO', kind: 'custom', builtIn: false, activatable: true, description: '', shellPolicy: 'inherit', readOnlyOverride: 'force_read_only', toolPolicy: { mode: 'allowlist', tools: ['read_file'] } }
        }
      },
      serverLogs: [
        { id: 10, ts: new Date().toISOString(), source: 'server', level: 'error', text: 'Initial error' }
      ],
      workspacePresets: {
        lint: { argv: ['npm', 'run', 'lint'], description: 'Custom lint description', cwd: '', readOnly: true }
      },
      globalPresets: {},
      effectivePresets: {
        lint: { argv: ['npm', 'run', 'lint'], description: 'Custom lint description', cwd: '', readOnly: true }
      },
      folders: [
        { path: 'C:\\Work\\demo-app', alias: '', isPrimary: true, readOnly: false, missing: false },
        { path: 'C:\\Work\\docs', alias: 'docs', isPrimary: false, readOnly: true, missing: false }
      ]
    });

    const app = loadDashboardApp({
      fetchHandler: (url, opts) => {
        if (url.startsWith('/api/dashboard')) return { status: 200, json: currentDash };
        if (url.startsWith('/api/call-details?id=777')) {
          return new Promise((resolve) => {
            releaseLiveCallFetch = () => resolve({
              status: 200,
              json: { id: 777, tool: 'execute_command', running: true, elapsedMs: 500, ts: new Date().toISOString(), args: '{"command":"sleep 5"}', output: 'hi' }
            });
          });
        }
        if (url.startsWith('/api/presets/suggestions')) {
          return { status: 200, json: { success: true, suggestions: [{ name: 'lint', source: 'package.json', argv: ['npm', 'run', 'lint'], readOnly: true }] } };
        }
        if (opts && opts.method === 'POST') {
          const body = JSON.parse(opts.body || '{}');
          apiPosts.push({ url, body });
          if (url === '/api/workspaces/create') {
            return { status: 200, json: { success: true, workspace: { id: 'ws_new1' } } };
          }
          if (url === '/api/presets/save') {
            return { status: 200, json: { success: true, saved: { name: body.name } } };
          }
          if (url === '/api/profiles/delete') {
            currentDash.profilesState.profilesList = currentDash.profilesState.profilesList.filter(p => p.id !== body.id);
            delete currentDash.profilesState.profiles[body.id];
            return { status: 200, json: { success: true } };
          }
          return { status: 200, json: { success: true } };
        }
        return { status: 200, json: { success: true } };
      }
    });
    t.after(() => app.destroy());
    await app.flush();

    // Bug #8: Landing page title omits workspace name
    assert.equal(app.document.title, 'Ricogate MCP [2107]');

    // Enter workspace, check Read-Only profile lock (#39), folder @alias & Read-Only pills (#14)
    app.eval("enterWorkspaceView('default', 'mcp')");
    await app.flush();
    assert.equal(app.document.getElementById('togReadOnly').checked, true);
    assert.equal(app.document.getElementById('togReadOnly').disabled, true);
    assert.equal(app.document.getElementById('readOnlySwitch').classList.contains('is-locked'), true);
    const foldersHtml = app.document.getElementById('workspaceFoldersList').innerHTML;
    assert.match(foldersHtml, /@docs/);
    assert.match(foldersHtml, /Read-Only/);

    // Bug #44: Mark console errors seen, then switch to another workspace with different startedAt but SAME serverStartedAt
    app.eval('openConsoleDrawer(); closeConsoleDrawer();');
    assert.equal(app.document.getElementById('landingRailConsole').classList.contains('has-err'), false);

    // Open tool drawer, then switch workspace -> overlays must close (#2) & stale DOM clears (#1)
    app.eval('openToolList()');
    assert.equal(app.document.getElementById('toolDrawer').classList.contains('open'), true);
    currentDash = { ...currentDash, workspaceId: 'ws_112233', workspaceName: 'Beta App', isDefaultWorkspace: false, startedAt: '2026-12-22T10:05:00.000Z', serverStartedAt: '2026-12-22T10:00:00.000Z' };
    app.eval("enterWorkspaceView('ws_112233', 'mcp')");
    assert.equal(app.document.getElementById('toolDrawer').classList.contains('open'), false);
    assert.equal(app.document.getElementById('mcpUrl').value, '(loading...)');
    await app.flush();
    assert.equal(app.document.getElementById('landingRailConsole').classList.contains('has-err'), false);

    // Bug #44 (viewport stability): live running call renders into #consoleLiveSlot without mutating #consoleViewport
    app.eval('openConsoleDrawer()');
    const vpBefore = app.document.getElementById('consoleViewport').innerHTML;
    currentDash = { ...currentDash, inFlightCalls: [{ id: 55, ts: new Date().toISOString(), tool: 'execute_command', summary: 'npm test', elapsedMs: 1200 }] };
    await app.eval('tick()');
    assert.equal(app.document.getElementById('consoleViewport').innerHTML, vpBefore);
    assert.equal(app.document.getElementById('consoleLiveSlot').style.display, 'block');
    assert.match(app.document.getElementById('consoleLiveSlot').innerHTML, /npm test/);
    app.eval('closeConsoleDrawer()');

    // Bugs #3-#9: New Workspace Draft mode
    app.eval('openNewWorkspaceDashboard()');
    assert.equal(app.eval('draftWsTunnelMode'), 'none', 'Draft mode must default to none on --no-tunnel server');
    assert.equal(app.document.getElementById('tunErrorRow').style.display, 'none', 'Tunnel error row hidden in Draft mode');
    assert.equal(app.document.getElementById('navMcpWarnIcon').classList.contains('is-visible'), false);
    assert.match(app.location.search, /draft=new/);
    assert.equal(app.document.title, 'Ricogate MCP · New Workspace [2107]');
    // Incoming OAuth popup still renders while in Draft mode
    currentDash = {
      ...currentDash,
      allPendingOAuthRequests: [{ reqId: 'req_draft', verifyCode: '123456', clientName: 'Claude', scope: 'mcp', redirectHost: 'claude.ai', redirectUri: 'https://claude.ai/cb', expiresAt: new Date(Date.now() + 60_000).toISOString() }]
    };
    await app.eval('tick()');
    assert.equal(app.document.getElementById('oauthApprovalOverlay').style.display, 'flex');
    currentDash = { ...currentDash, allPendingOAuthRequests: [] };
    await app.eval('tick()');
    assert.equal(app.document.getElementById('oauthApprovalOverlay').style.display, 'none');

    // Duplicate Enter submit guard (#6)
    app.document.getElementById('newWsName').value = 'NoDup WS';
    const p1 = app.eval('submitNewWorkspaceDraft(document.getElementById("createWsSubmitBtn"))');
    const p2 = app.eval('submitNewWorkspaceDraft(document.getElementById("createWsSubmitBtn"))');
    await Promise.all([p1, p2]);
    await app.flush();
    assert.equal(apiPosts.filter(p => p.url === '/api/workspaces/create').length, 1);

    // Bug #24: Revert modal 409 checkbox recovery restores Confirm button and hides Force button
    app.eval(`
      currentCallDetailData = {
        id: 88, tool: 'edit_files', workspaceId: 'ws_112233', canRevert: true, canPartialRevert: true,
        entries: [
          { index: 0, kind: 'file', rel: 'x.js', reverted: false },
          { index: 1, kind: 'file', rel: 'y.js', reverted: false }
        ]
      };
      openRevertModal(88);
      document.getElementById('revertModalConflict').textContent = 'Conflict on x.js';
      document.getElementById('revertModalConflict').style.display = 'block';
      document.getElementById('revertModalConfirmBtn').style.display = 'none';
      document.getElementById('revertModalForceBtn').style.display = '';
    `);
    const firstCb = app.document.getElementById('revertModalList').querySelector('input[data-revert-idx]');
    firstCb.checked = false;
    app.eval('updateRevertModalSelectionState()');
    assert.equal(app.document.getElementById('revertModalConflict').style.display, 'none');
    assert.equal(app.document.getElementById('revertModalConfirmBtn').style.display, '');
    assert.equal(app.document.getElementById('revertModalForceBtn').style.display, 'none');
    app.eval('closeRevertModal()');

    // Bug #25: Closing #callDrawer while openLiveCall fetch is in flight leaks 0 intervals
    const baseIntervals = app.getIntervalCount();
    const openPromise = app.eval('openLiveCall(777)');
    app.eval('closeCallDetail()');
    releaseLiveCallFetch();
    await openPromise;
    await app.flush();
    assert.equal(app.getIntervalCount(), baseIntervals, 'Cancelled openLiveCall must not start a polling interval');

    // Bug #34 & #35: Profiles Custom tab stays on Custom after cancelling + New Profile or deleting custom profile, and sends workspaceId
    app.eval("setWorkspaceTab('profiles'); openNewProfilePanel(); closeProfileDetailDrawer();");
    await app.eval('tick()');
    assert.equal(app.eval('profilesSelectorScope'), 'custom', 'Cancelling + New Profile must not yank back to Built In');
    const delProfPromise = app.eval("deleteProfileById('ctm1', null)");
    assert.equal(app.document.getElementById('confirmModalOverlay').style.display, 'flex');
    app.eval('resolveConfirmModal(true)');
    await delProfPromise;
    await app.flush();
    assert.equal(app.eval('profilesSelectorScope'), 'custom', 'Deleting custom profile must remain on Custom tab');
    const delProfPost = apiPosts.find(p => p.url === '/api/profiles/delete');
    assert.ok(delProfPost && delProfPost.body.workspaceId, 'Profile delete must include workspaceId');

    // Bug #43: Presets scope switch during Edit deletes old scope entry, and suggested update preserves description
    app.eval("openPresetsDrawer(); editPreset('workspace', 'lint'); setPresetFormScope('global');");
    await app.eval('savePresetForm(document.getElementById("presetSaveBtn"))');
    await app.flush();
    assert.ok(apiPosts.some(p => p.url === '/api/presets/save' && p.body.scope === 'global' && p.body.name === 'lint'));
    assert.ok(apiPosts.some(p => p.url === '/api/presets/delete' && p.body.scope === 'workspace' && p.body.name === 'lint'));

    await app.eval('addSuggestedPreset(0, null)');
    await app.flush();
    const suggSave = apiPosts.filter(p => p.url === '/api/presets/save' && p.body.scope === 'workspace' && p.body.name === 'lint').pop();
    assert.equal(suggSave.body.description, 'Custom lint description');
    app.eval('closePresetsDrawer()');

    // Bug #17: Rapid double-click via flashButtonLabel preserves original label
    const fakeBtn = app.document.createElement('button');
    fakeBtn.textContent = 'Copy';
    app.window._testBtn = fakeBtn;
    app.eval('flashButtonLabel(window._testBtn, "Copied!", 10, false); flashButtonLabel(window._testBtn, "Copied!", 10, false);');
    assert.equal(fakeBtn.textContent, 'Copied!');
    await new Promise(r => setTimeout(r, 30));
    assert.equal(fakeBtn.textContent, 'Copy');
  });

  it('covers Quick Workspace Switcher, per-folder hover actions, clickable Errors telemetry + Active Profile cell, and themed confirm modal cancellation', async (t) => {
    const apiPosts = [];
    let currentDash = sampleDashboardPayload({
      workspaceId: 'default',
      workspaceName: 'Default',
      isDefaultWorkspace: true,
      totalErrors: 3,
      folders: [
        { path: 'C:\\Work\\demo-app', alias: '', isPrimary: true, readOnly: false, missing: false },
        { path: 'C:\\Work\\shared-lib', alias: 'shared', isPrimary: false, readOnly: false, missing: false }
      ],
      profilesSummary: {
        activeProfileId: 'csharp',
        activeProfileName: 'C# / .NET',
        activeProfileShellDisabled: true,
        activeProfileReadOnly: false
      }
    });

    const app = loadDashboardApp({
      fetchHandler: (url, opts) => {
        if (url.startsWith('/api/dashboard')) return { status: 200, json: currentDash };
        if (url === '/api/workspaces/roots/update') {
          const body = JSON.parse(opts.body);
          apiPosts.push({ url, body });
          return { status: 200, json: { success: true } };
        }
        if (url === '/api/settings') {
          const body = JSON.parse(opts.body);
          apiPosts.push({ url, body });
          return { status: 200, json: { success: true } };
        }
        return { status: 200, json: { success: true } };
      }
    });
    t.after(() => app.destroy());
    await app.flush();

    app.eval("enterWorkspaceView('default', 'tool-calls')");
    await app.flush();

    // Active Profile cell and clickable Errors cell
    assert.equal(app.document.getElementById('stActiveProfile').textContent, 'C# / .NET');
    assert.equal(app.document.getElementById('stActiveProfile').classList.contains('is-restricted'), true);
    assert.equal(app.document.getElementById('errorsCell').classList.contains('has-errors'), true);
    app.eval('jumpToErrorCalls()');
    assert.equal(app.eval('callsFilterMode'), 'errors');

    // Quick Workspace Switcher opens when multiple workspaces exist and renders both workspaces
    assert.equal(app.document.getElementById('topbarWsBadge').classList.contains('has-switcher'), true);
    app.eval('openWorkspaceSwitcher()');
    assert.equal(app.eval('wsSwitcherOpen'), true);
    const swMenuHtml = app.document.getElementById('wsSwitcherMenu').innerHTML;
    assert.match(swMenuHtml, /data-ws-switch="default"/);
    assert.match(swMenuHtml, /data-ws-switch="ws_112233"/);
    app.eval('closeWorkspaceSwitcher()');
    assert.equal(app.eval('wsSwitcherOpen'), false);

    // Per-folder hover quick actions: Primary pill, Copy path, Read-Only toggle, and inline @alias rename
    app.eval("setWorkspaceTab('mcp')");
    const foldersHtml = app.document.getElementById('workspaceFoldersList').innerHTML;
    assert.match(foldersHtml, /ws-folder-primary[^>]*>Primary</);
    assert.match(foldersHtml, /data-folder-copy-path=/);
    assert.match(foldersHtml, /data-folder-toggle-ro="shared"/);
    assert.match(foldersHtml, /data-folder-rename-alias="shared"/);

    await app.eval("toggleWorkspaceFolderReadOnly('shared', true, null)");
    await app.flush();
    assert.ok(apiPosts.some(p => p.url === '/api/workspaces/roots/update' && p.body.alias === 'shared' && p.body.readOnly === true));

    app.eval("startWorkspaceFolderAliasEdit('shared')");
    assert.equal(app.eval('editingFolderAlias'), 'shared');
    await app.eval("commitWorkspaceFolderAliasEdit('shared', 'common-lib')");
    await app.flush();
    assert.ok(apiPosts.some(p => p.url === '/api/workspaces/roots/update' && p.body.alias === 'shared' && p.body.newAlias === 'common-lib'));

    // Themed confirm modal cancellation rolls back Security toggle without posting /api/settings
    const secPromise = app.eval('toggleProtectSecrets(false)');
    assert.equal(app.document.getElementById('confirmModalOverlay').style.display, 'flex');
    app.eval('resolveConfirmModal(false)');
    await secPromise;
    assert.equal(app.document.getElementById('togProtectSecrets').checked, true);
    assert.equal(apiPosts.some(p => p.url === '/api/settings'), false);
  });

  it('drives Diff Viewer Overhaul interactions (Wide toggle, Split auto-expand + persistence, Wrap, Collapse, Sep expand, per-mode preview cap, Failed error order)', async (t) => {
    const old200 = Array.from({ length: 200 }, (_, i) => `old line ${i}`).join('\n');
    const new200 = Array.from({ length: 200 }, (_, i) => `new line ${i}`).join('\n');
    const sepOld = ['h0', 'a1', ...Array.from({ length: 10 }, (_, i) => `mid ${i}`), 'a2', 't0'].join('\n');
    const sepNew = ['h0', 'b1', ...Array.from({ length: 10 }, (_, i) => `mid ${i}`), 'b2', 't0'].join('\n');

    const callDetailsById = {
      501: {
        running: false, workspaceId: 'default', id: 501, tool: 'edit_files', ok: true, ms: 9,
        ts: new Date().toISOString(), summary: 'Edited app.js +200 -200', source: 'MCP',
        args: JSON.stringify({ path: 'src/app.js', edits: [{ old_text: old200, new_text: new200 }] }),
        meta: {
          files: [{
            path: 'src/app.js',
            edits: [
              { startLine: 1, endLine: 200, origStartLine: 1, finalStartLine: 1, removedText: old200, insertedText: new200 },
              { startLine: 300, endLine: 313, origStartLine: 300, finalStartLine: 300, removedText: sepOld, insertedText: sepNew }
            ]
          }]
        },
        entries: [{ index: 0, kind: 'file', rel: 'src/app.js', reverted: false }]
      },
      502: {
        running: false, workspaceId: 'default', id: 502, tool: 'edit_files', ok: false, ms: 4,
        ts: new Date().toISOString(), summary: 'Edited app.js', source: 'MCP',
        args: JSON.stringify({ path: 'src/app.js', edits: [{ old_text: 'missing()', new_text: 'fixed()' }] }),
        error: 'old_text not found in src/app.js',
        meta: null
      }
    };

    const app = loadDashboardApp({
      fetchHandler: (url) => {
        if (url.startsWith('/api/dashboard')) return { status: 200, json: sampleDashboardPayload() };
        if (url.startsWith('/api/call-details')) {
          const m = url.match(/id=(\d+)/);
          const rec = m && callDetailsById[Number(m[1])];
          return rec ? { status: 200, json: rec } : { status: 404, json: { error: 'Not found' } };
        }
        return { status: 200, json: { success: true } };
      }
    });
    t.after(() => app.destroy());
    await app.flush();

    // Open call #501 in default Unified mode -> same #callsCard morphs to detail view, expand btn visible for 400-op block
    await app.eval('openCallDetail(501)');
    await app.flush();
    const callsCard = app.document.getElementById('callsCard');
    const feedView = app.document.getElementById('callsFeedView');
    const detailView = app.document.getElementById('callDetailView');
    const body = app.document.getElementById('callDetailBody');
    assert.equal(callsCard.classList.contains('is-detail'), true);
    assert.equal(feedView.hidden, true);
    assert.equal(detailView.classList.contains('is-active'), true);
    assert.equal(detailView.hidden, false);
    assert.equal(app.document.getElementById('tcPanelCalls').hidden, false);
    const blocks = body.querySelectorAll('.diff-block');
    assert.equal(blocks.length, 2);
    const firstExpBtn = blocks[0].querySelector('button[data-diff-expand]');
    assert.ok(firstExpBtn);
    assert.notEqual(firstExpBtn.style.display, 'none');

    // Click Split mode on first block -> hides expand btn (split has 200 <= 250 rows), persists preference
    const clickDoc = (target) => app.document.dispatchEvent({ type: 'click', target });
    const modeBtn = blocks[0].querySelector('button[data-diff-mode]');
    clickDoc(modeBtn);
    assert.equal(modeBtn.textContent, 'Unified');
    assert.equal(firstExpBtn.style.display, 'none');
    assert.equal(app.eval('getPreferredDiffMode()'), 'split');

    // Toggle Wrap and Collapse on second block
    const wrapBtn = blocks[1].querySelector('button[data-diff-wrap]');
    clickDoc(wrapBtn);
    assert.equal(blocks[1].classList.contains('is-wrapped'), true);
    assert.equal(wrapBtn.getAttribute('aria-pressed'), 'true');

    const sepBtn = blocks[1].querySelector('button[data-diff-sep]');
    assert.ok(sepBtn, 'Expected expandable unchanged context separator button');
    clickDoc(sepBtn);
    assert.equal(blocks[1].querySelector('.diff-sep-hidden').style.display, 'block');

    const colBtn = blocks[1].querySelector('button[data-diff-collapse]');
    clickDoc(colBtn);
    assert.equal(blocks[1].classList.contains('is-collapsed'), true);
    assert.equal(colBtn.getAttribute('aria-expanded'), 'false');

    // Switch back to Unified -> expand btn returns
    clickDoc(modeBtn);
    assert.notEqual(firstExpBtn.style.display, 'none');

    // Failed edit #502 places Error block ABOVE collapsed Attempted Diff
    await app.eval('openCallDetail(502)');
    await app.flush();
    const errHtml = body.innerHTML;
    assert.ok(errHtml.indexOf('old_text not found') < errHtml.indexOf('Attempted Diff'), 'Error must render above collapsed Attempted Diff');
    assert.match(errHtml, /diff-block is-unapplied is-collapsed/);

    // Closing detail returns same #callsCard to Calls feed view
    app.eval('closeCallDetail()');
    assert.equal(callsCard.classList.contains('is-detail'), false);
    assert.equal(feedView.hidden, false);
    assert.equal(detailView.classList.contains('is-active'), false);
    assert.equal(detailView.hidden, true);
    assert.equal(app.document.getElementById('tcPanelCalls').hidden, false);
  });

  it('de-bloats Call Detail Drawer header, sticky Revert, relative time, fallback Summary, and collapsed Technical details', async (t) => {
    const nowIso = new Date(Date.now() - 120_000).toISOString();
    const callDetailsById = {
      601: {
        running: false, workspaceId: 'default', id: 601, tool: 'edit_files', ok: true, ms: 18,
        ts: nowIso, summary: 'Edited app.js +1 -1', source: 'MCP', sessionId: 'sess-601', ua: 'undici/6.19.0',
        args: JSON.stringify({ path: 'src/app.js', edits: [{ old_text: 'old()', new_text: 'new()' }] }),
        result: 'Edited src/app.js (1 edit applied)',
        canRevert: true, canPartialRevert: false, reverted: false, totalEntryCount: 1, revertedCount: 0,
        meta: { files: [{ path: 'src/app.js', edits: [{ startLine: 5, endLine: 5, origStartLine: 5, finalStartLine: 5, removedText: 'old()', insertedText: 'new()' }] }] },
        entries: [{ index: 0, kind: 'file', rel: 'src/app.js', reverted: false }]
      },
      602: {
        running: false, workspaceId: 'default', id: 602, tool: 'project_summary', ok: true, ms: 6,
        ts: nowIso, summary: 'Summarized workspace', source: 'MCP', ua: 'node-fetch',
        args: '{}', result: 'Project: demo\nFiles: 12', meta: {}
      },
      603: {
        running: false, workspaceId: 'default', id: 603, tool: 'edit_files', ok: true, ms: 7,
        ts: nowIso, summary: 'Edited b.js', source: 'MCP',
        args: JSON.stringify({ path: 'src/b.js', edits: [{ old_text: 'a', new_text: 'b' }] }),
        canRevert: false, reverted: true, revertedAt: nowIso,
        meta: { files: [{ path: 'src/b.js', edits: [{ startLine: 1, endLine: 1, removedText: 'a', insertedText: 'b' }] }] },
        entries: [{ index: 0, kind: 'file', rel: 'src/b.js', reverted: true }]
      }
    };

    const app = loadDashboardApp({
      fetchHandler: (url) => {
        if (url.startsWith('/api/dashboard')) {
          return {
            status: 200,
            json: sampleDashboardPayload({ toolLabels: { edit_files: 'Edit Files', project_summary: 'Project Summary' } })
          };
        }
        if (url.startsWith('/api/call-details')) {
          const m = url.match(/id=(\d+)/);
          const rec = m && callDetailsById[Number(m[1])];
          return rec ? { status: 200, json: rec } : { status: 404, json: { error: 'Not found' } };
        }
        return { status: 200, json: { success: true } };
      }
    });
    t.after(() => app.destroy());
    await app.flush();

    const titleEl = app.document.getElementById('callDetailTitle');
    const headActions = app.document.getElementById('callDetailHeadActions');
    const headMeta = app.document.getElementById('callDetailHeaderMeta');
    const body = app.document.getElementById('callDetailBody');

    // Call #601: friendly name with inline duration & relative time (no raw tool name, #id, or OK pill), Revert in header
    await app.eval('openCallDetail(601)');
    await app.flush();
    assert.match(titleEl.innerHTML, /Edit Files/);
    assert.equal(titleEl.innerHTML.includes('edit_files'), false, 'Technical tool name should be hidden from detail header');
    assert.match(titleEl.innerHTML, /call-head-inline-meta/);
    assert.match(titleEl.innerHTML, /data-time-ago=/);
    assert.match(headActions.innerHTML, /call-head-revert-btn[^>]*>Revert</);
    assert.equal(headMeta.innerHTML, '');

    // Technical button sits between Re-run and Revert; default Friendly view hides technical details cleanly
    const actionsHtml601 = headActions.innerHTML;
    assert.ok(actionsHtml601.indexOf('call-head-rerun-btn') < actionsHtml601.indexOf('call-head-tech-btn'));
    assert.ok(actionsHtml601.indexOf('call-head-tech-btn') < actionsHtml601.indexOf('call-head-revert-btn'));
    const mainBody = body.innerHTML;
    assert.equal(mainBody.includes('tech-details-panel'), false);
    assert.equal(mainBody.includes('Undo / Snapshot'), false);
    assert.equal(mainBody.includes('>Summary<'), false);
    assert.equal(mainBody.includes('>Time<'), false);
    assert.equal(mainBody.includes('Client (User-Agent)'), false);
    assert.equal(mainBody.includes('>Output<'), false);
    assert.equal(body.classList.contains('has-flush-diff'), true);
    assert.match(mainBody, /edit-diff-card-view/);
    assert.match(mainBody, /edit-diff-file-strip/);
    assert.match(mainBody, /diff-block/);

    // Toggling Technical replaces the whole body with full-pane Technical Details
    app.eval('toggleCallDetailTechnicalView()');
    assert.equal(body.classList.contains('has-flush-diff'), false);
    const techBody = body.innerHTML;
    assert.match(techBody, /tech-details-panel/);
    assert.equal(techBody.includes('edit-diff-card-view'), false);
    assert.match(techBody, /undici\/6\.19\.0/);
    assert.match(techBody, /sess-601/);
    assert.match(techBody, /Raw JSON arguments/);
    assert.match(techBody, /Raw response/);
    assert.match(techBody, /Edited src\/app\.js \(1 edit applied\)/);
    app.eval('toggleCallDetailTechnicalView()');
    assert.equal(body.classList.contains('has-flush-diff'), true);

    // Call #602: tool without structured args keeps Summary as fallback and auto-sizes 2-line textarea
    await app.eval('openCallDetail(602)');
    await app.flush();
    assert.equal(headActions.innerHTML.includes('call-head-revert-btn'), false);
    assert.equal(headActions.innerHTML.includes('call-head-rev-badge'), false);
    assert.match(headActions.innerHTML, /call-head-rerun-btn[^>]*>Re-run</);
    assert.match(headActions.innerHTML, /call-head-tech-btn[^>]*>Technical</);
    assert.match(body.innerHTML, />Summary<[\s\S]*Summarized workspace/);
    assert.match(body.innerHTML, /rows="2"[\s\S]*Project: demo/);

    // Call #603: reverted call shows Reverted pill in sticky header actions
    await app.eval('openCallDetail(603)');
    await app.flush();
    assert.match(headActions.innerHTML, /call-head-rev-badge[^>]*>Reverted</);
    assert.equal(body.innerHTML.includes('Undo / Snapshot'), false);
  });

  it('drives Batch Details Upgrade interactions (per-step outputs, filters, Expand/Collapse all, and live batch step polling)', async (t) => {
    const nowIso = new Date().toISOString();
    let livePollCount = 0;
    const completedBatch701 = {
      running: false, workspaceId: 'default', id: 701, tool: 'batch', ok: false, ms: 80,
      ts: nowIso, summary: 'Batch (3 calls)', source: 'MCP',
      args: JSON.stringify({
        mode: 'parallel_reads',
        calls: [
          { id: 'r1', tool: 'read_file', arguments: { path: 'src/a.js' } },
          { id: 'e1', tool: 'edit_files', arguments: { path: 'src/b.js', edits: [{ old_text: 'old', new_text: 'new' }] } },
          { id: 's1', tool: 'search_files', arguments: { query: 'boom' } }
        ]
      }),
      result: 'batch: 2/3 succeeded (1 failed, 0 skipped) in 80ms\n\n=== [1/3] read_file (r1) · ok (20ms) ===\nFile: src/a.js (1 lines)\n1|const alpha = 42;\n\n=== [2/3] edit_files (e1) · ok (30ms) ===\nEdited src/b.js\n\n=== [3/3] search_files (s1) · ERROR (10ms) ===\nError: Regex error',
      meta: {
        mode: 'parallel_reads', totalCount: 3, okCount: 2, failedCount: 1, skippedCount: 0,
        steps: [
          { index: 1, id: 'r1', tool: 'read_file', ok: true, skipped: false, ms: 20, offsetMs: 0, args: { path: 'src/a.js' }, meta: { path: 'src/a.js' }, output: 'File: src/a.js (1 lines)\n1|const alpha = 42;' },
          { index: 2, id: 'e1', tool: 'edit_files', ok: true, skipped: false, ms: 30, offsetMs: 20, args: { path: 'src/b.js' }, meta: { files: [{ path: 'src/b.js', edits: [{ startLine: 1, endLine: 1, removedText: 'old', insertedText: 'new' }] }], addedLines: 1, removedLines: 1 } },
          { index: 3, id: 's1', tool: 'search_files', ok: false, skipped: false, ms: 10, offsetMs: 50, args: { query: 'boom' }, error: 'Regex error' }
        ]
      },
      entries: [{ index: 0, kind: 'file', rel: 'src/b.js', reverted: true }]
    };

    const liveBatchArgs = JSON.stringify({
      mode: 'parallel_reads',
      calls: [
        { id: 'r1', tool: 'read_file', arguments: { path: 'src/one.js' } },
        { id: 'r2', tool: 'read_file', arguments: { path: 'src/two.js' } }
      ]
    });

    const app = loadDashboardApp({
      fetchHandler: (url) => {
        if (url.startsWith('/api/dashboard')) return { status: 200, json: sampleDashboardPayload() };
        if (url.startsWith('/api/call-details?id=701')) return { status: 200, json: completedBatch701 };
        if (url.startsWith('/api/call-details?id=702')) {
          livePollCount++;
          if (livePollCount === 1) {
            return {
              status: 200,
              json: {
                running: true, workspaceId: 'default', id: 702, tool: 'batch_read', ts: nowIso,
                elapsedMs: 120, source: 'MCP', args: liveBatchArgs, output: '[1/2] Starting read_file...\n',
                totalSteps: 2,
                liveSteps: [
                  { index: 1, id: 'r1', tool: 'read_file', status: 'running', running: true, ok: true, offsetMs: 0 }
                ]
              }
            };
          }
          if (livePollCount === 2) {
            return {
              status: 200,
              json: {
                running: true, workspaceId: 'default', id: 702, tool: 'batch_read', ts: nowIso,
                elapsedMs: 260, source: 'MCP', args: liveBatchArgs, output: '[1/2] read_file done\n[2/2] Starting read_file...\n',
                totalSteps: 2,
                liveSteps: [
                  { index: 1, id: 'r1', tool: 'read_file', status: 'ok', running: false, ok: true, ms: 40, offsetMs: 0, meta: { path: 'src/one.js' } },
                  { index: 2, id: 'r2', tool: 'read_file', status: 'running', running: true, ok: true, offsetMs: 42 }
                ]
              }
            };
          }
          return {
            status: 200,
            json: {
              running: false, workspaceId: 'default', id: 702, tool: 'batch_read', ok: true, ms: 310,
              ts: nowIso, summary: 'Batch Read (2 calls)', source: 'MCP', args: liveBatchArgs,
              meta: {
                mode: 'parallel_reads', totalCount: 2, okCount: 2, failedCount: 0, skippedCount: 0,
                steps: [
                  { index: 1, id: 'r1', tool: 'read_file', ok: true, skipped: false, ms: 40, offsetMs: 0, args: { path: 'src/one.js' }, meta: { path: 'src/one.js' }, output: '1|one' },
                  { index: 2, id: 'r2', tool: 'read_file', ok: true, skipped: false, ms: 55, offsetMs: 42, args: { path: 'src/two.js' }, meta: { path: 'src/two.js' }, output: '1|two' }
                ]
              }
            }
          };
        }
        return { status: 200, json: { success: true } };
      }
    });
    t.after(() => app.destroy());
    await app.flush();

    const body = app.document.getElementById('callDetailBody');
    const batchToggleBtn = app.document.getElementById('callDetailBatchToggleBtn');

    // Completed batch #701: inline step disclosures without summary strip/step IDs/OK pills, single header Expand/Collapse all toggle
    await app.eval('openCallDetail(701)');
    await app.flush();
    const cards701 = body.querySelectorAll('.batch-step-card');
    assert.equal(cards701.length, 3);
    assert.equal(body.querySelector('.batch-summary-bar'), null);
    assert.equal(body.querySelector('.batch-step-id'), null);
    assert.equal(cards701[0].open, false, 'read_file step starts collapsed');
    assert.equal(cards701[1].open, true, 'single write step auto-opens');
    assert.equal(cards701[2].open, true, 'error step auto-opens');
    assert.match(cards701[0].textContent, /const alpha = 42;/);
    assert.equal(/\bOK\b/.test(cards701[0].textContent), false);
    assert.match(cards701[2].textContent, /ERROR/);
    const revBadge = cards701[1].querySelector('.batch-step-rev');
    assert.ok(revBadge && revBadge.textContent.includes('reverted'));

    // Single Expand all / Collapse all toggle button in header
    assert.equal(batchToggleBtn.style.display, 'inline-flex');
    assert.equal(batchToggleBtn.textContent, 'Expand all');
    app.eval('toggleAllBatchDetailSteps()');
    assert.equal(cards701.every(c => c.open), true);
    assert.equal(batchToggleBtn.textContent, 'Collapse all');
    app.eval('toggleAllBatchDetailSteps()');
    assert.equal(cards701.every(c => !c.open), true);
    assert.equal(batchToggleBtn.textContent, 'Expand all');

    // Live batch #702: initial running state -> poll updates step statuses in place while preserving open card -> completes to final detail
    await app.eval('openLiveCall(702)');
    await app.flush();
    const liveContainer = app.document.getElementById('liveBatchStepsContainer');
    assert.ok(liveContainer, 'Expected live batch step container');
    let liveCards = liveContainer.querySelectorAll('.batch-step-card');
    assert.equal(liveCards.length, 2);
    assert.match(liveCards[0].textContent, /RUNNING/);
    assert.match(liveCards[1].textContent, /PENDING/);

    // User opens step #1 manually, then poll runs
    liveCards[0].open = true;
    await app.eval('activeDrawerPoll && activeDrawerPoll.poll()');
    await app.flush();
    liveCards = liveContainer.querySelectorAll('.batch-step-card');
    assert.equal(liveCards[0].open, true, 'Live batch re-render must preserve user-opened step card');
    assert.equal(/\bOK\b/.test(liveCards[0].textContent), false);
    assert.match(liveCards[0].textContent, /40 ms/);
    assert.match(liveCards[1].textContent, /RUNNING/);

    // Final poll transitions to completed detail view with per-step outputs
    await app.eval('activeDrawerPoll && activeDrawerPoll.poll()');
    await app.flush();
    assert.match(body.innerHTML, /1\|one/);
    assert.match(body.innerHTML, /1\|two/);
    app.eval('closeCallDetail()');
  });

  it('rotates landing page themes across original, olive, purple, blue, yellow and persists selection in localStorage', async () => {
    const app = loadDashboardApp({
      storage: { 'rgmcp-theme': 'purple' },
      fetchHandler: async () => ({ status: 200, json: baseDashboardPayload() })
    });
    await app.flush();

    // Restores persisted theme on boot & syncs adaptive SVG favicon
    assert.equal(app.document.documentElement.getAttribute('data-theme'), 'purple');
    assert.equal(app.document.getElementById('landingThemeLabel').textContent, 'Theme · Purple');
    assert.match(app.document.getElementById('appFavicon').getAttribute('href') || '', /%23b682ff/i);

    // Rotates purple -> blue -> yellow -> original -> olive
    app.eval('rotateTheme()');
    assert.equal(app.document.documentElement.getAttribute('data-theme'), 'blue');
    assert.equal(app.document.getElementById('landingThemeLabel').textContent, 'Theme · Blue');
    assert.equal(app.localStorage.getItem('rgmcp-theme'), 'blue');
    assert.match(app.document.getElementById('appFavicon').getAttribute('href') || '', /%234da6ff/i);

    app.eval('rotateTheme()');
    assert.equal(app.document.documentElement.getAttribute('data-theme'), 'yellow');
    assert.equal(app.document.getElementById('landingThemeLabel').textContent, 'Theme · Yellow');
    assert.equal(app.localStorage.getItem('rgmcp-theme'), 'yellow');

    app.eval('rotateTheme()');
    assert.equal(app.document.documentElement.getAttribute('data-theme'), 'original');
    assert.equal(app.document.getElementById('landingThemeLabel').textContent, 'Theme · Original');
    assert.equal(app.localStorage.getItem('rgmcp-theme'), 'original');

    app.eval('rotateTheme()');
    assert.equal(app.document.documentElement.getAttribute('data-theme'), 'olive');
    assert.equal(app.document.getElementById('landingThemeLabel').textContent, 'Theme · Olive Green');
    assert.equal(app.localStorage.getItem('rgmcp-theme'), 'olive');
  });

  it('drives Tool Calls rail sections, indicator dots, in-stage drill-down, Prev/Next stepping, scroll restore, and Esc/Back return', async (t) => {
    const nowIso = new Date().toISOString();
    const callDetailsById = {
      803: { running: false, workspaceId: 'default', id: 803, tool: 'git', ok: true, ms: 12, ts: nowIso, summary: 'Checked Git status', args: '{"action":"status"}', result: '## main', meta: { action: 'status' } },
      802: { running: false, workspaceId: 'default', id: 802, tool: 'read_files', ok: true, ms: 9, ts: nowIso, summary: 'Read a.js', args: '{"path":"a.js"}', result: '1|a', meta: { path: 'a.js' } },
      801: { running: false, workspaceId: 'default', id: 801, tool: 'execute_command', ok: false, ms: 40, ts: nowIso, summary: 'Ran test', args: '{"command":"npm test"}', error: 'Exit 1', meta: {} }
    };
    const dashPayload = sampleDashboardPayload({
      recentCalls: [
        { id: 803, tool: 'git', ok: true, ms: 12, ts: nowIso, summary: 'Checked Git status', workspaceId: 'default' },
        { id: 802, tool: 'read_files', ok: true, ms: 9, ts: nowIso, summary: 'Read a.js', workspaceId: 'default' },
        { id: 801, tool: 'execute_command', ok: false, ms: 40, ts: nowIso, summary: 'Ran test', error: 'Exit 1', workspaceId: 'default' }
      ],
      jobs: [{ id: 'job#9', command: 'npm run dev', status: 'running', startedAt: nowIso }],
      transportErrors: [{ ts: nowIso, status: 401, method: 'POST', path: '/mcp', bytes: 120, message: 'Unauthorized' }]
    });

    const app = loadDashboardApp({
      fetchHandler: (url) => {
        if (url.startsWith('/api/dashboard')) return { status: 200, json: dashPayload };
        if (url.startsWith('/api/call-details')) {
          const m = url.match(/id=(\d+)/);
          const rec = m && callDetailsById[Number(m[1])];
          return rec ? { status: 200, json: rec } : { status: 404, json: { error: 'Not found' } };
        }
        if (url.startsWith('/api/job-logs')) {
          return { status: 200, json: { success: true, id: 'job#9', command: 'npm run dev', status: 'exited', exitCode: 0, log: 'ready on 3000', startedAt: nowIso } };
        }
        return { status: 200, json: { success: true } };
      }
    });
    t.after(() => app.destroy());
    await app.flush();

    app.eval("enterWorkspaceView('default', 'tool-calls', { force: true })");
    await app.flush();
    assert.equal(app.document.body.classList.contains('tab-tool-calls'), true);
    assert.equal(app.document.getElementById('tcRailJobsDot').classList.contains('is-visible'), true);
    assert.equal(app.document.getElementById('tcRailSessions'), null);
    assert.equal(app.document.getElementById('tcRailTransport'), null);

    // Switch rail sections (Recent Calls, Stats, Jobs & REPLs)
    app.eval("setToolCallsSection('stats')");
    assert.equal(app.document.getElementById('tcPanelStats').hidden, false);
    assert.equal(app.document.getElementById('tcPanelCalls').hidden, true);
    assert.equal(app.document.getElementById('tcRailStats').classList.contains('is-active'), true);

    app.eval("setToolCallsSection('jobs')");
    assert.equal(app.document.getElementById('tcPanelJobs').hidden, false);
    assert.equal(app.document.getElementById('tcPanelStats').hidden, true);
    assert.equal(app.document.getElementById('tcJobsEmpty').style.display, 'none');

    // Back to calls: verify feed renders non-tabular call-row divs (no table), set scrollTop, drill into call #803 in same #callsCard
    app.eval("setToolCallsSection('calls'); document.querySelector('#callsCard .scroll-box').scrollTop = 145;");
    assert.equal(app.document.getElementById('callsCard').querySelector('table'), null, 'Calls feed should not use a table');
    assert.equal(app.document.getElementById('callsBody').querySelectorAll('.call-row[data-call-id]').length, 3);
    await app.eval('openCallDetail(803)');
    await app.flush();
    assert.equal(app.document.getElementById('callsCard').classList.contains('is-detail'), true);
    assert.equal(app.document.getElementById('callsFeedView').hidden, true);
    assert.equal(app.document.getElementById('callDetailView').hidden, false);
    assert.equal(app.document.getElementById('tcPanelCalls').hidden, false);
    assert.equal(app.document.getElementById('callDetailBackBtn').getAttribute('aria-label'), 'Back to Calls');
    assert.equal(app.document.getElementById('callDetailNav').style.display, 'inline-flex');
    assert.equal(app.document.getElementById('callDetailNavPos').textContent, '1 / 3');
    assert.equal(app.document.getElementById('callDetailPrevBtn').disabled, true);
    assert.equal(app.document.getElementById('callDetailNextBtn').disabled, false);

    // Step forward via ArrowRight -> call #802 (2 / 3)
    app.document.dispatchEvent({ type: 'keydown', key: 'ArrowRight', target: app.document.body, preventDefault() {} });
    await app.flush();
    assert.equal(app.document.getElementById('callDetailNavPos').textContent, '2 / 3');
    assert.match(app.document.getElementById('callDetailTitle').innerHTML, /9 ms/);

    // Escape closes detail view inside same #callsCard and restores scrollTop
    app.document.dispatchEvent({ type: 'keydown', key: 'Escape', target: app.document.body, preventDefault() {} });
    assert.equal(app.document.getElementById('callsCard').classList.contains('is-detail'), false);
    assert.equal(app.document.getElementById('callsFeedView').hidden, false);
    assert.equal(app.document.getElementById('callDetailView').hidden, true);
    assert.equal(app.document.getElementById('tcPanelCalls').hidden, false);
    assert.equal(app.document.querySelector('#callsCard .scroll-box').scrollTop, 145);

    // Job logs drill-down sets Back aria-label to Jobs & REPLs, hides call nav, and returns to Jobs section on close
    await app.eval("openJobLogs('job#9')");
    await app.flush();
    assert.equal(app.document.getElementById('callDetailBackBtn').getAttribute('aria-label'), 'Back to Jobs & REPLs');
    assert.equal(app.document.getElementById('callDetailNav').style.display, 'none');
    app.eval('closeCallDetail()');
    assert.equal(app.document.getElementById('tcPanelJobs').hidden, false);
  });

  it('renders icon-only landing workspace tunnel tags, formatted empty custom profiles, and Tailscale port conflict/snatch modals', async (t) => {
    const apiPosts = [];
    let currentDash = sampleDashboardPayload({
      workspaces: [
        { id: 'default', name: 'Default Workspace', isDefault: true, foldersCount: 1, tunnelMode: 'cloudflare', tunnelExposed: true },
        { id: 'ws_ts', name: 'Tailscale App', isDefault: false, foldersCount: 2, tunnelMode: 'funnel', tunnelExposed: true },
        { id: 'ws_loc', name: 'Local Only', isDefault: false, foldersCount: 0, tunnelMode: 'none', tunnelExposed: false }
      ],
      tailscaleInstalled: true,
      enabledTunnels: { cloudflare: true, funnel: false },
      tunnels: {
        cloudflare: { active: true, enabled: true, url: 'https://demo.trycloudflare.com' },
        funnel: {
          active: false,
          enabled: false,
          installed: true,
          url: null,
          funnelPort: null,
          configuredFunnelPort: 'auto',
          ports: [
            { port: 443, state: 'other', target: 'http://127.0.0.1:2077', funnel: true },
            { port: 8443, state: 'free', target: '', funnel: false },
            { port: 10000, state: 'free', target: '', funnel: false }
          ],
          snatched: null,
          allOccupied: null
        }
      },
      profilesState: {
        activeProfileId: 'default',
        profilesList: [{ id: 'default', name: 'Default', kind: 'standard', builtIn: true, modified: false, activatable: true, description: 'Default' }],
        profiles: { default: { id: 'default', name: 'Default', kind: 'standard', builtIn: true, modified: false, activatable: true, description: 'Default', shellPolicy: 'inherit', readOnlyOverride: 'inherit', toolPolicy: { mode: 'all_except_disabled', tools: [] } } }
      }
    });

    const app = loadDashboardApp({
      fetchHandler: (url, opts) => {
        if (url.startsWith('/api/dashboard')) return { status: 200, json: currentDash };
        if (opts && opts.method === 'POST') {
          const body = opts.body ? JSON.parse(opts.body) : {};
          apiPosts.push({ url, body });
          if (url === '/api/tunnels/set' && body.provider === 'funnel' && body.enabled && !body.allowInterrupt) {
            return {
              status: 200,
              json: {
                success: false,
                code: 'FUNNEL_ALL_PORTS_OCCUPIED',
                ports: [
                  { port: 443, state: 'other', target: 'http://127.0.0.1:2077' },
                  { port: 8443, state: 'other', target: 'http://127.0.0.1:3000' },
                  { port: 10000, state: 'other', target: 'http://127.0.0.1:4000' }
                ],
                state: { allOccupied: { id: 9 } }
              }
            };
          }
          return { status: 200, json: { success: true } };
        }
        return { status: 200, json: { success: true } };
      }
    });
    t.after(() => app.destroy());
    await app.flush();

    // 1. Landing workspace rows use icon-only tunnel tags (Cloudflare, Tailscale, Local)
    const wsHtml = app.document.getElementById('landingWorkspaceList').innerHTML;
    assert.match(wsHtml, /landing-ws-tag is-icon-only is-exposed[\s\S]*tun-ico-cf/);
    assert.match(wsHtml, /landing-ws-tag is-icon-only is-exposed[\s\S]*tun-ico-ts/);
    assert.match(wsHtml, /landing-ws-tag is-icon-only"[\s\S]*tun-ico-local/);

    // 2. Empty Custom profiles selector renders formatted icon + title + description
    app.eval("enterWorkspaceView('default', 'profiles', { force: true }); setProfilesSelectorScope('custom');");
    await app.flush();
    const profHtml = app.document.getElementById('profilesList').innerHTML;
    assert.match(profHtml, /profile-empty-title[^>]*>No custom profiles yet</);
    assert.match(profHtml, /profile-empty-desc/);

    // 3. Selecting occupied Tailscale port 443 prompts interrupt warning modal; confirming sends allowInterrupt: true
    app.eval('showLandingView()');
    assert.equal(app.document.getElementById('tsPort443').classList.contains('is-occupied'), true);
    const portPromise = app.eval('setTailscaleFunnelPortGlobal(443)');
    assert.equal(app.document.getElementById('confirmModalOverlay').style.display, 'flex');
    assert.match(app.document.getElementById('confirmModalTitle').textContent, /Interrupt Tailscale Port 443/);
    app.eval('resolveConfirmModal(true)');
    await portPromise;
    await app.flush();
    assert.ok(apiPosts.some(p => p.url === '/api/tunnels/settings' && p.body.tailscaleFunnelPort === 443 && p.body.allowInterrupt === true));

    // 4. Enabling Tailscale when all ports are occupied opens warning modal directly
    const togPromise = app.eval("toggleGlobalTunnel('funnel', true)");
    await app.flush();
    assert.equal(app.document.getElementById('confirmModalOverlay').style.display, 'flex');
    assert.match(app.document.getElementById('confirmModalTitle').textContent, /All Tailscale Funnel Ports Are Occupied/);
    app.eval('resolveConfirmModal(false)');
    await togPromise;
    await app.flush();
    assert.ok(apiPosts.some(p => p.url === '/api/tunnels/funnel-ack' && p.body.kind === 'allOccupied'));

    // 5. External snatch alert in manual pinned mode pops warning modal; confirming switches to next free port, dismissing disables Funnel
    currentDash.tunnels.funnel.snatched = {
      id: 42,
      port: 8443,
      configuredPort: 8443,
      reason: 'replaced',
      replacedBy: 'http://127.0.0.1:9000',
      freePorts: [10000]
    };
    await app.eval('tick()');
    await app.flush();
    assert.equal(app.document.getElementById('confirmModalOverlay').style.display, 'flex');
    assert.match(app.document.getElementById('confirmModalTitle').textContent, /Tailscale Connection Interrupted/);
    assert.match(app.document.getElementById('confirmModalConfirmBtn').textContent, /Switch to :10000/);
    app.eval('resolveConfirmModal(false)');
    await app.flush();
    assert.ok(apiPosts.some(p => p.url === '/api/tunnels/funnel-ack' && p.body.kind === 'snatched' && p.body.disable === true));

    // Confirming manual-mode snatch switches pinned port to next free port via /api/tunnels/settings
    currentDash.tunnels.funnel.snatched = {
      id: 43,
      port: 8443,
      configuredPort: 8443,
      reason: 'replaced',
      replacedBy: 'http://127.0.0.1:9000',
      freePorts: [10000]
    };
    await app.eval('tick()');
    await app.flush();
    app.eval('resolveConfirmModal(true)');
    await app.flush();
    assert.ok(apiPosts.some(p => p.url === '/api/tunnels/settings' && p.body.tailscaleFunnelPort === 10000 && p.body.activateIfNeeded === true));
  });

  it('paces newly arrived tool calls one-by-one at >=50ms intervals while hydrating initially and flushing on filter change', async (t) => {
    const nowIso = new Date().toISOString();
    let currentDash = sampleDashboardPayload({
      recentCalls: [
        { id: 10, tool: 'read_files', ok: true, ms: 5, ts: nowIso, summary: 'Read initial.js', meta: { path: 'initial.js' } }
      ]
    });
    const app = loadDashboardApp({
      fetchHandler: (url) => {
        if (url.startsWith('/api/dashboard')) return { status: 200, json: currentDash };
        return { status: 200, json: { success: true } };
      }
    });
    t.after(() => app.destroy());
    await app.flush();

    const rowIds = () => [...app.document.getElementById('callsBody').querySelectorAll('.call-row[data-call-id]')].map(r => Number(r.dataset.callId));

    // Initial hydration renders immediately without queueing
    assert.deepEqual(rowIds(), [10]);

    // Burst of 3 new calls arrives in one poll: reveal oldest new call (#11) first, queue #12 & #13
    currentDash = sampleDashboardPayload({
      recentCalls: [
        { id: 13, tool: 'fetch_url', ok: true, ms: 20, ts: nowIso, summary: 'Fetched docs', meta: { statusCode: 200 } },
        { id: 12, tool: 'git', ok: true, ms: 8, ts: nowIso, summary: 'Checked Git status', meta: { action: 'status' } },
        { id: 11, tool: 'read_files', ok: true, ms: 6, ts: nowIso, summary: 'Read second.js', meta: { path: 'second.js' } },
        { id: 10, tool: 'read_files', ok: true, ms: 5, ts: nowIso, summary: 'Read initial.js', meta: { path: 'initial.js' } }
      ]
    });
    await app.eval('tick()');
    await app.flush();
    assert.deepEqual(rowIds(), [11, 10]);

    // Wait for paced drain (>= 140ms covers 2x 50ms steps)
    await new Promise(r => setTimeout(r, 150));
    await app.flush();
    assert.deepEqual(rowIds(), [13, 12, 11, 10]);

    // Another burst arrives, then user changes filter -> flushes immediately
    currentDash = sampleDashboardPayload({
      recentCalls: [
        { id: 15, tool: 'fetch_url', ok: false, ms: 15, ts: nowIso, summary: 'Fetch 404', error: 'HTTP 404', meta: { statusCode: 404 } },
        { id: 14, tool: 'read_files', ok: true, ms: 4, ts: nowIso, summary: 'Read third.js', meta: { path: 'third.js' } },
        ...currentDash.recentCalls
      ]
    });
    await app.eval('tick()');
    await app.flush();
    assert.equal(rowIds().includes(14), true);
    assert.equal(rowIds().includes(15), false);

    app.eval("setCallsFilter('errors')");
    await app.flush();
    assert.deepEqual(rowIds(), [15]);
  });

  it('syncs dashboard theme with POST /api/theme and syncs AGENTS.md supply mode with POST /api/settings', async (t) => {
    const apiPosts = [];
    let currentDash = sampleDashboardPayload({
      dashboardTheme: 'blue',
      dashboardThemeSaved: true,
      agentsMdMode: 'inline'
    });
    const app = loadDashboardApp({
      storage: { 'rgmcp-theme': 'original' },
      fetchHandler: (url, opts = {}) => {
        if (opts.method === 'POST') {
          let parsed = {};
          try { parsed = JSON.parse(opts.body || '{}'); } catch {}
          apiPosts.push({ url, body: parsed });
          return { status: 200, json: { success: true, ...parsed } };
        }
        if (url.startsWith('/api/dashboard')) return { status: 200, json: currentDash };
        return { status: 200, json: { success: true } };
      }
    });
    t.after(() => app.destroy());
    await app.flush();

    // Adopts server-persisted theme and AGENTS.md mode from /api/dashboard
    assert.equal(app.document.documentElement.getAttribute('data-theme'), 'blue');
    assert.equal(app.document.getElementById('selAgentsMdMode').value, 'inline');

    // Rotating theme sends POST /api/theme
    app.eval('rotateTheme()');
    await app.flush();
    assert.equal(app.document.documentElement.getAttribute('data-theme'), 'yellow');
    assert.ok(apiPosts.some(p => p.url === '/api/theme' && p.body.theme === 'yellow'));

    // Changing AGENTS.md mode sends POST /api/settings
    await app.eval("changeAgentsMdMode('off')");
    await app.flush();
    assert.ok(apiPosts.some(p => p.url === '/api/settings' && p.body.agentsMdMode === 'off'));
  });

  it('flattens batch_read steps as normal feed rows, omits skipped steps, and opens single-step details on click', async (t) => {
    const nowIso = new Date().toISOString();
    const batchReadDetail = {
      running: false,
      workspaceId: 'default',
      id: 901,
      tool: 'batch_read',
      ok: false,
      ms: 45,
      ts: nowIso,
      summary: 'Batch Read (3 calls)',
      source: 'MCP',
      args: JSON.stringify({ calls: [{ tool: 'read_files', arguments: { path: 'a.js' } }, { tool: 'search_files', arguments: { query: 'bad[' } }, { tool: 'find_files', arguments: { pattern: '*.js' } }] }),
      meta: {
        totalCount: 3, okCount: 1, failedCount: 1, skippedCount: 1,
        steps: [
          { index: 1, id: 'r1', tool: 'read_files', ok: true, skipped: false, ms: 12, args: { path: 'a.js' }, meta: { path: 'a.js' }, output: '1|const a = 1;' },
          { index: 2, id: 's1', tool: 'search_files', ok: false, skipped: false, ms: 15, args: { query: 'bad[' }, error: 'Invalid regex' },
          { index: 3, id: 'f1', tool: 'find_files', ok: false, skipped: true, ms: 0, args: { pattern: '*.js' }, summary: 'Skipped' }
        ]
      }
    };
    const dashPayload = sampleDashboardPayload({
      toolLabels: { read_files: 'Read Files', search_files: 'Search Files', batch_read: 'Batch Read-Only Calls' },
      recentCalls: [
        {
          id: 901,
          tool: 'batch_read',
          ok: false,
          ms: 45,
          ts: nowIso,
          summary: 'Batch Read (3 calls)',
          meta: {
            totalCount: 3,
            okCount: 1,
            failedCount: 1,
            skippedCount: 1,
            stepSummaries: [
              { index: 1, id: 'r1', tool: 'read_files', ok: true, skipped: false, ms: 12, summary: 'Read a.js', meta: { path: 'a.js' } },
              { index: 2, id: 's1', tool: 'search_files', ok: false, skipped: false, ms: 15, error: 'Invalid regex' },
              { index: 3, id: 'f1', tool: 'find_files', ok: false, skipped: true, ms: 0, summary: 'Skipped' }
            ]
          }
        }
      ]
    });
    const app = loadDashboardApp({
      fetchHandler: (url) => {
        if (url.startsWith('/api/dashboard')) return { status: 200, json: dashPayload };
        if (url.startsWith('/api/call-details?id=901')) return { status: 200, json: batchReadDetail };
        return { status: 200, json: { success: true } };
      }
    });
    t.after(() => app.destroy());
    await app.flush();

    const rows = app.document.getElementById('callsBody').querySelectorAll('.call-row');
    assert.equal(rows.length, 2, 'Skipped step must be omitted and only executed batch_read steps rendered');
    assert.equal(rows[0].classList.contains('call-batch-row'), false);
    assert.equal(rows[0].dataset.stepIndex, '2');
    assert.equal(rows[1].dataset.stepIndex, '1');

    // Open flattened step #1 detail directly -> displays Read Files instead of Batch Read-Only Calls
    await app.eval('openCallDetail(901, { stepIndex: 1 })');
    await app.flush();
    assert.match(app.document.getElementById('callDetailTitle').innerHTML, /Read Files/);
    assert.match(app.document.getElementById('callDetailTitle').innerHTML, /12 ms/);
    assert.match(app.document.getElementById('callDetailBody').innerHTML, /const a = 1;/);
    assert.equal(app.document.getElementById('callDetailBatchToggleBtn').style.display, 'none');
    assert.equal(app.document.getElementById('callDetailNavPos').textContent, '2 / 2');
  });

  it('renders centered No activity state, connected provider badges, minimal OAuth drawer, and themed in-app dropdowns', async (t) => {
    const nowIso = new Date().toISOString();
    const apiPosts = [];
    const dashPayload = sampleDashboardPayload({
      recentCalls: [],
      workspaces: [
        {
          id: 'default',
          name: 'Default Workspace',
          isDefault: true,
          foldersCount: 1,
          tunnelMode: 'cloudflare',
          tunnelExposed: true,
          connectedProviders: [{ id: 'gemini', label: 'Gemini', clientName: 'Gemini' }]
        }
      ],
      oauthApprovedClients: 1,
      oauthClients: [
        {
          id: 'cli_999999999999_secret',
          workspaceId: 'default',
          workspaceName: 'Default Workspace',
          name: 'Gemini',
          redirectHosts: ['gemini.google.com'],
          authorizedAt: nowIso,
          lastUsedAt: nowIso,
          hasRefreshToken: true
        }
      ]
    });
    const app = loadDashboardApp({
      fetchHandler: (url, opts = {}) => {
        if (opts.method === 'POST') {
          let parsed = {};
          try { parsed = JSON.parse(opts.body || '{}'); } catch {}
          apiPosts.push({ url, body: parsed });
          if (url === '/api/settings' && parsed.agentsMdMode) {
            dashPayload.agentsMdMode = parsed.agentsMdMode;
          }
          return { status: 200, json: { success: true, ...parsed } };
        }
        if (url.startsWith('/api/dashboard')) return { status: 200, json: dashPayload };
        return { status: 200, json: { success: true } };
      }
    });
    t.after(() => app.destroy());
    await app.flush();

    // 1. Empty Tool Calls feed shows "No activity" inside .is-empty container
    const callsBody = app.document.getElementById('callsBody');
    assert.equal(callsBody.classList.contains('is-empty'), true);
    assert.equal(callsBody.textContent.trim(), 'No activity');

    // 2. Landing page workspace button renders connected provider badge alongside tunnel badge
    const wsHtml = app.document.getElementById('landingWorkspaceList').innerHTML;
    assert.match(wsHtml, /is-provider-gemini/);
    assert.match(wsHtml, /Connected: Gemini/);

    // 3. Minimal Approved OAuth Clients drawer omits raw client ID chips and token counts
    app.eval("openOAuthDrawer('', { scope: 'workspace' })");
    const oauthBody = app.document.getElementById('oauthDrawerBody');
    const oauthHtml = oauthBody.innerHTML;
    assert.match(oauthHtml, /Gemini/);
    assert.match(oauthHtml, /gemini\.google\.com/);
    assert.equal(oauthHtml.includes('oauth-client-id'), false);
    assert.equal(oauthBody.textContent.includes('cli_999999999999'), false);

    // 4. Themed in-app dropdown for AGENTS.md selects option and posts /api/settings
    const agentsDd = app.document.querySelector('.app-dropdown[data-dropdown-for="selAgentsMdMode"]');
    assert.ok(agentsDd, 'Expected themed .app-dropdown wrapper for selAgentsMdMode');
    const inlineOpt = agentsDd.querySelector('.app-dropdown-option[data-dd-value="inline"]');
    assert.ok(inlineOpt);
    app.document.dispatchEvent({ type: 'click', target: inlineOpt });
    await app.flush();
    assert.equal(app.document.getElementById('selAgentsMdMode').value, 'inline');
    assert.equal(agentsDd.querySelector('.app-dropdown-label').textContent, 'Inline');
    assert.ok(apiPosts.some(p => p.url === '/api/settings' && p.body.agentsMdMode === 'inline'));
  });

  it('drives Changed Files strip diff/rollback, Tool Efficiency breakdown, and Manual Command Dispatcher flows', async (t) => {
    const apiPosts = [];
    const dashPayload = sampleDashboardPayload({
      changedFiles: [
        { rel: 'src/app.js', kind: 'file', status: 'modified', canRevert: true, reverted: false, callCount: 2, callIds: [12, 11], latestCallId: 12 }
      ],
      toolEfficiency: {
        tools: [
          { tool: 'read_file', calls: 6, errors: 0, errorRate: 0, avgMs: 4, maxMs: 9, totalMs: 24, cachedHits: 2, coalescedHits: 0, truncatedCount: 0 },
          { tool: 'execute_command', calls: 2, errors: 1, errorRate: 50, avgMs: 120, maxMs: 200, totalMs: 240, cachedHits: 0, coalescedHits: 0, truncatedCount: 1 }
        ],
        totals: { totalCalls: 8, totalErrors: 1, totalMs: 264, avgMs: 33, cachedHits: 2, coalescedHits: 0, truncatedCount: 1 }
      },
      effectivePresets: { lint: { argv: ['npm', 'run', 'lint'] } },
      allTools: [
        { name: 'read_file', friendlyName: 'Read Single File', category: 'File Read', summary: 'Read a file', params: [{ name: 'path', type: 'string', required: true, description: 'Path' }], profileBlocked: false, policyHidden: false, hidden: false, disabled: false },
        { name: 'run_preset', friendlyName: 'Run Preset', category: 'Workflow', summary: 'Run preset', params: [{ name: 'name', type: 'string', required: true, description: 'Preset name' }], profileBlocked: false, policyHidden: false, hidden: false, disabled: false }
      ]
    });
    const app = loadDashboardApp({
      fetchHandler: (url, opts = {}) => {
        if (opts.method === 'POST') {
          let parsed = {};
          try { parsed = JSON.parse(opts.body || '{}'); } catch {}
          apiPosts.push({ url, body: parsed });
          if (url === '/api/dispatch') {
            return { status: 200, json: { success: true, ok: true, callId: 55, tool: parsed.tool, ms: 8, text: 'DISPATCH_OK_OUTPUT' } };
          }
          if (url === '/api/revert-file') {
            dashPayload.changedFiles[0].canRevert = false;
            dashPayload.changedFiles[0].reverted = true;
            dashPayload.changedFiles[0].status = 'reverted';
            return { status: 200, json: { success: true, rel: parsed.path, revertedCalls: [11, 12] } };
          }
          return { status: 200, json: { success: true } };
        }
        if (url.startsWith('/api/changed-files/diff')) {
          return { status: 200, json: { success: true, rel: 'src/app.js', kind: 'file', status: 'modified', canRevert: true, beforeText: 'const a = 1;\n', afterText: 'const a = 2;\n', callIds: [12, 11] } };
        }
        if (url.startsWith('/api/dashboard')) return { status: 200, json: dashPayload };
        return { status: 200, json: { success: true } };
      }
    });
    t.after(() => app.destroy());
    await app.flush();

    // 1. Changed Files split card lists modified file with file-type icon, filename-only header (no status pill or Touched by), controls sub-bar, and opens Revert Warning Modal before calling /api/revert-file
    assert.equal(app.document.getElementById('tcRailChangesDot').classList.contains('is-visible'), true);
    app.eval("setToolCallsSection('changes')");
    await app.flush();
    assert.equal(app.document.getElementById('tcPanelChanges').hidden, false);
    assert.match(app.document.getElementById('changedFilesList').innerHTML, /app\.js/);
    assert.match(app.document.getElementById('changedFilesList').innerHTML, /file-type-ico ft-js/);
    const cfHdrHtml = app.document.getElementById('changedFilesDetailHeader').innerHTML;
    assert.match(cfHdrHtml, />app\.js<\/strong>/);
    assert.equal(cfHdrHtml.includes('Touched by'), false, 'Viewer header must omit Touched by text');
    assert.equal(cfHdrHtml.includes('cf-status-badge'), false, 'Viewer header must omit status pills');
    assert.match(app.document.getElementById('changedFilesDetailBody').innerHTML, /diff-hdr-subbar/);
    assert.match(app.document.getElementById('changedFilesDetailBody').innerHTML, /const a = <mark class="diff-word-add">2<\/mark>;/);
    const revertPromise = app.eval("revertChangedFile('src/app.js', null, false)");
    await app.flush();
    assert.equal(app.document.getElementById('confirmModalOverlay').style.display, 'flex', 'Revert must open Warning Modal first');
    assert.equal(apiPosts.some(p => p.url === '/api/revert-file'), false, 'Must not call /api/revert-file before confirmation');
    app.eval('resolveConfirmModal(true)');
    await revertPromise;
    await app.flush();
    assert.ok(apiPosts.some(p => p.url === '/api/revert-file' && p.body.path === 'src/app.js'));

    // 2. Stats tab Tool Efficiency Breakdown renders rows, sorts by errors, and filters calls on click
    app.eval("setToolCallsSection('stats')");
    await app.flush();
    assert.match(app.document.getElementById('toolEffSummary').innerHTML, /cached\/coalesced/);
    app.eval("setToolEfficiencySort('errors')");
    const effRows = app.document.getElementById('toolEfficiencyBody').querySelectorAll('.eff-row');
    assert.equal(effRows.length, 2);
    assert.equal(effRows[0].dataset.effTool, 'execute_command');

    // 3. Manual Command Dispatcher renders "i" field hints (without inline descriptions), opens popover on click, and dispatches with overrideProfile
    app.eval("setToolCallsSection('dispatch')");
    await app.flush();
    app.eval("selectDispatchTool('read_file', { path: 'src/app.js' })");
    const argsPaneHtml = app.document.getElementById('dispatchArgsPane').innerHTML;
    assert.equal(argsPaneHtml.includes('dispatch-field-desc'), false);
    const hintBtn = app.document.getElementById('dispatchArgsPane').querySelector('button.dispatch-hint-btn');
    assert.ok(hintBtn, 'Expected "i" hint button for field description');
    app.document.dispatchEvent({ type: 'click', target: hintBtn, preventDefault() {} });
    const hintPop = app.document.getElementById('dispatchHintPopover');
    assert.equal(hintPop.hidden, false);
    assert.match(hintPop.innerHTML, /Path/);
    app.document.dispatchEvent({ type: 'keydown', key: 'Escape', target: app.document.body, preventDefault() {} });
    assert.equal(hintPop.hidden, true);
    await app.eval('runManualDispatch(null)');
    await app.flush();
    assert.ok(apiPosts.some(p => p.url === '/api/dispatch' && p.body.tool === 'read_file' && p.body.arguments.path === 'src/app.js' && p.body.overrideProfile === true));
    assert.match(app.document.getElementById('dispatchOutputPane').innerHTML, /DISPATCH_OK_OUTPUT/);
    assert.match(app.document.getElementById('dispatchOutputPane').innerHTML, /Open Call #55/);
  });

  it('opens Connector Heads-Up modal with Markdown comparison table and persists Dont show again preference', async (t) => {
    const openedUrls = [];
    const dashPayload = sampleDashboardPayload({
      workspaceTunnelMode: 'funnel',
      mcpBaseUrl: 'https://loq.tailnet.ts.net:8443/w/ws_default/mcp'
    });
    const app = loadDashboardApp({
      fetchHandler: (url) => (url.startsWith('/api/dashboard') ? { status: 200, json: dashPayload } : { status: 200, json: {} })
    });
    t.after(() => app.destroy());
    await app.flush();

    app.window.open = (u) => { openedUrls.push(u); };

    // Clicking Claude connector opens heads-up modal with port :8443 warning & Markdown table
    const claudeCard = app.document.querySelector('a.connector-card[data-connector-client="claude"]');
    assert.ok(claudeCard, 'Expected Claude connector card');
    let prevented = false;
    app.document.dispatchEvent({ type: 'click', target: claudeCard, preventDefault() { prevented = true; } });
    assert.equal(prevented, true);
    assert.equal(app.document.getElementById('connectorHeadsUpOverlay').style.display, 'flex');
    assert.match(app.document.getElementById('connectorHeadsUpAlert').innerHTML, /:8443/);
    assert.match(app.document.getElementById('connectorHeadsUpBody').innerHTML, /<table class="md-table">/);

    // Check "Don't show again" and click Continue -> opens URL and suppresses future modals
    app.document.getElementById('connectorHeadsUpDontShow').checked = true;
    app.eval('proceedConnectorHeadsUp()');
    assert.equal(app.document.getElementById('connectorHeadsUpOverlay').style.display, 'none');
    assert.deepEqual(openedUrls, ['https://claude.ai/plugins']);
    assert.equal(app.window.localStorage.getItem('rgmcp-hide-connector-headsup'), '1');

    // Subsequent click is not intercepted
    let preventedSecond = false;
    app.document.dispatchEvent({ type: 'click', target: claudeCard, preventDefault() { preventedSecond = true; } });
    assert.equal(preventedSecond, false);
    assert.equal(app.document.getElementById('connectorHeadsUpOverlay').style.display, 'none');
  });

  it('drives Backend -> Optimizer rail panel and Context Footprint savings pill safely', async (t) => {
    const apiPosts = [];
    const dashPayload = sampleDashboardPayload({
      contextFootprint: {
        aggregate: {
          totalTokens: 1500,
          initTokens: 300,
          toolsListTokens: 400,
          latestToolsListTokens: 400,
          toolsListCount: 1,
          toolRequestTokens: 200,
          toolResponseTokens: 600,
          rawToolResponseTokens: 1600,
          savedTokens: 1000,
          savingsPct: 62.5,
          savingsBySource: { builtin: 700, webClean: 300 },
          toolCallCount: 4,
          promptsResourcesTokens: 0,
          advisories: [{ id: 'init_bloat', level: 'info', message: 'Check <script>alert(1)</script> tip' }],
          topTools: [{ tool: 'read_files', calls: 4, reqTokens: 200, resTokens: 600, totalTokens: 800, maxResTokens: 300, sharePct: 100 }]
        },
        sessions: []
      }
    });
    const optimizerStatus = {
      global: {
        budgetMode: 'balanced',
        builtinCompactor: { enabled: true, collapseCr: true, foldRepeats: true, compactTests: true, compactLintBuild: true, stripWebChrome: true },
        rtk: { enabled: false, customPath: '', scope: 'shell_and_presets' },
        rereadDedup: null
      },
      workspace: { budgetMode: 'inherit', builtinCompactorEnabled: null, rtkEnabled: null, rtkScope: 'inherit', rtkCustomPath: '', rereadDedup: null },
      effective: {
        budgetMode: 'balanced',
        builtinCompactor: { enabled: true, collapseCr: true, foldRepeats: true, compactTests: true, compactLintBuild: true, stripWebChrome: true },
        rtk: { enabled: false, customPath: '', scope: 'shell_and_presets' },
        rereadDedup: false
      },
      rtkProbe: { installed: false, source: 'missing', path: '', version: '', error: '' },
      rtkInstall: { installing: false, progress: '', error: '' },
      savings: { savedTokens: 1000, savingsPct: 62.5, savingsBySource: { builtin: 700, webClean: 300 } }
    };

    const app = loadDashboardApp({
      fetchHandler: (url, opts) => {
        if (url.startsWith('/api/dashboard')) return { status: 200, json: dashPayload };
        if (url.startsWith('/api/backends/status')) {
          return { status: 200, json: { success: true, services: { binaries: [], webProvider: {} }, lsp: { servers: [], limits: {} }, optimizer: optimizerStatus } };
        }
        if (url === '/api/backends/optimizer') {
          const body = opts && opts.body ? JSON.parse(opts.body) : {};
          apiPosts.push({ url, body });
          return { status: 200, json: { success: true, optimizer: { ...optimizerStatus, effective: { ...optimizerStatus.effective, budgetMode: body.budgetMode || 'economy' } } } };
        }
        return { status: 200, json: { success: true } };
      }
    });
    t.after(() => app.destroy());
    await app.flush();

    // Context Footprint summary shows green saved pill + escaped advisory
    app.eval("setToolCallsSection('stats')");
    await app.flush();
    assert.match(app.document.getElementById('contextFootprintSummary').innerHTML, /cfp-saved-pill/);
    assert.match(app.document.getElementById('contextFootprintSummary').innerHTML, /saved \(62\.5%\)/);
    const fpBody = app.document.getElementById('contextFootprintBody').innerHTML;
    assert.match(fpBody, /Savings by source:/);
    assert.equal(fpBody.includes('<script>alert(1)</script>'), false, 'Advisory message must be HTML-escaped');

    // Switch to Backend -> Optimizer rail section
    app.eval("setBackendSection('optimizer')");
    await app.flush();
    assert.equal(app.document.getElementById('backendPanelOptimizer').hidden, false);
    assert.equal(app.document.getElementById('backendPanelServices').hidden, true);
    const optHtml = app.document.getElementById('backendOptimizerBody').innerHTML;
    assert.match(optHtml, /Token Optimizer/);
    assert.match(optHtml, /RTK_TELEMETRY_DISABLED=1/);
    assert.match(optHtml, /Download RTK/);

    // Switch budget mode to Economy
    await app.eval("saveOptimizerBudgetMode('economy')");
    await app.flush();
    assert.ok(apiPosts.some(p => p.url === '/api/backends/optimizer' && p.body.budgetMode === 'economy'));
  });

  it('keeps Backend Services, LSP, and Optimizer compact via popovers, filters, drawer, and progressive disclosure', async (t) => {
    const dashPayload = sampleDashboardPayload();
    const backendStatus = {
      success: true,
      global: {
        services: {
          binaries: {
            rg: { enabled: true, customPath: '' },
            fd: { enabled: true, customPath: '' }
          }
        }
      },
      workspaceOverrides: {
        binaries: {
          rg: { enabled: true, customPath: '/custom/rg' }
        }
      },
      services: {
        binaries: [
          { id: 'rg', label: 'ripgrep (rg)', description: 'Fast search', enabled: true, available: true, source: 'custom', path: '/custom/rg', version: 'ripgrep 14.1', overrideScope: 'workspace' },
          { id: 'fd', label: 'fd', description: 'Fast file finder', enabled: true, available: false, source: 'missing', path: '', version: '', error: 'Not found on PATH', overrideScope: 'global' }
        ],
        webProvider: { provider: 'builtin', effectiveProvider: 'builtin', workspaceProvider: 'inherit', fallbackToBuiltin: true, hasApiKey: false }
      },
      lsp: {
        activeGlobalCount: 1,
        workspaceConfig: { enabledServers: ['typescript'], postEditDiagnostics: true, includeWarnings: false },
        limits: { idleTimeoutMs: 900000, maxPerWorkspace: 2, maxGlobal: 4, maxRssMb: 1024, autoRestartOnRss: true },
        servers: [
          {
            id: 'typescript',
            name: 'TypeScript / JS',
            description: 'TS/JS diagnostics',
            extensions: ['.ts', '.js'],
            detected: true,
            enabled: true,
            canInstall: true,
            binarySource: 'managed',
            binaryPath: '/managed/tsserver',
            customPath: '',
            runtime: { status: 'running', pid: 4242, rssMb: 120, uptimeMs: 65000, diagnosticsCount: 2 }
          },
          {
            id: 'rust',
            name: 'Rust',
            description: 'rust-analyzer',
            extensions: ['.rs'],
            detected: false,
            enabled: false,
            canInstall: true,
            binarySource: 'missing',
            binaryPath: '',
            customPath: '',
            runtime: { status: 'stopped' }
          }
        ]
      },
      optimizer: {
        global: {
          budgetMode: 'balanced',
          builtinCompactor: { enabled: true, collapseCr: true, foldRepeats: true, compactTests: true, compactLintBuild: true, stripWebChrome: true },
          rtk: { enabled: false, customPath: '', scope: 'shell_and_presets' },
          rereadDedup: null
        },
        workspace: { budgetMode: 'inherit', builtinCompactorEnabled: null, rtkEnabled: null, rtkScope: 'inherit', rtkCustomPath: '', rereadDedup: null },
        effective: {
          budgetMode: 'balanced',
          builtinCompactor: { enabled: true },
          rtk: { enabled: false, customPath: '', scope: 'shell_and_presets' },
          rereadDedup: false
        },
        rtkProbe: { installed: false, source: 'missing', path: '', version: '', error: '' },
        rtkInstall: { installing: false, progress: '', error: '' },
        savings: { savedTokens: 0, savingsPct: 0, savingsBySource: {} }
      }
    };

    const app = loadDashboardApp({
      fetchHandler: (url) => {
        if (url.startsWith('/api/dashboard')) return { status: 200, json: dashPayload };
        if (url.startsWith('/api/backends/status')) return { status: 200, json: backendStatus };
        return { status: 200, json: { success: true } };
      }
    });
    t.after(() => app.destroy());
    await app.flush();

    // 1) Services: compact rows hide path inputs by default and hide web credentials for built-in
    app.eval("setBackendSection('services')");
    await app.flush();
    let svHtml = app.document.getElementById('backendServicesBody').innerHTML;
    assert.match(svHtml, /ripgrep \(rg\)/);
    assert.equal(svHtml.includes('backendBinPath_rg'), false, 'Custom binary path input should stay inside popover by default');
    assert.equal(svHtml.includes('backendWebApiKey'), false, 'Web provider API key input should stay hidden for built-in provider');

    // Open rg popover in workspace scope -> reveals custom path + Inherit Global
    app.eval("setBackendServicesScope('workspace'); toggleBackendPopover('bin:rg')");
    svHtml = app.document.getElementById('backendServicesBody').innerHTML;
    assert.match(svHtml, /backendBinPath_rg/);
    assert.match(svHtml, /Inherit Global/);

    // 2) LSP: defaults to Detected filter (hides undetected Rust), hides global limits & per-server path until popover opens
    app.eval("setBackendSection('lsp')");
    await app.flush();
    let lspHtml = app.document.getElementById('backendLspBody').innerHTML;
    assert.match(lspHtml, /TypeScript \/ JS/);
    assert.equal(lspHtml.includes('data-lsp-card="rust"'), false, 'Undetected server should be filtered out under default Detected view');
    assert.equal(lspHtml.includes('lspLimitIdleMin'), false, 'Global limits should stay inside header popover by default');
    assert.equal(lspHtml.includes('lspCustomPath_typescript'), false, 'Per-server custom path should stay inside popover by default');

    // Open global limits popover
    app.eval("toggleBackendPopover('lsp:limits')");
    lspHtml = app.document.getElementById('backendLspBody').innerHTML;
    assert.match(lspHtml, /lspLimitIdleMin/);
    assert.match(lspHtml, /Global Lifecycle/);

    // Switch filter to All -> reveals Rust + Download CTA
    app.eval("setBackendLspFilter('all')");
    lspHtml = app.document.getElementById('backendLspBody').innerHTML;
    assert.match(lspHtml, /data-lsp-card="rust"/);
    assert.match(lspHtml, /Download/);

    // Open & close Custom LSP slide-out drawer
    app.eval('openCustomLspDrawer()');
    assert.equal(app.document.getElementById('customLspDrawer').classList.contains('open'), true);
    app.eval('closeCustomLspDrawer()');
    assert.equal(app.document.getElementById('customLspDrawer').classList.contains('open'), false);

    // 3) Optimizer: Tier-0 rules collapsed in <details>, RTK wrapping/path collapsed while off & uninstalled
    app.eval("setBackendSection('optimizer')");
    await app.flush();
    let optHtml = app.document.getElementById('backendOptimizerBody').innerHTML;
    assert.match(optHtml, /<details class="opt-rules-details" ontoggle=/);
    assert.equal(optHtml.includes('<details class="opt-rules-details" open'), false, 'Tier-0 rules disclosure should start collapsed');
    assert.equal(optHtml.includes('optRtkCustomPathInput'), false, 'RTK custom path should stay in gear popover by default');
    assert.equal(optHtml.includes('RTK Wrapping Scope'), false, 'RTK wrapping scope should stay collapsed while off and not installed');

    // Open RTK gear popover -> reveals custom path input
    app.eval("toggleBackendPopover('opt:rtk')");
    optHtml = app.document.getElementById('backendOptimizerBody').innerHTML;
    assert.match(optHtml, /optRtkCustomPathInput/);
  });

  it('drives Dispatch Output pill + single-flight Stop abort, unified Workspace Switcher SVG icons, and disk-aware Backend Remove actions', async (t) => {
    let resolveDispatch = null;
    const dashPayload = sampleDashboardPayload({
      workspaces: [
        { id: 'default', name: 'Default Workspace', isDefault: true, project: '/proj/a', tunnelMode: 'cloudflare', tunnelExposed: true, inFlightCalls: 0, pendingOAuthCount: 0 },
        { id: 'ws_2', name: 'API Service', isDefault: false, project: '/proj/b', rootMissing: true, tunnelMode: 'funnel', tunnelExposed: false, inFlightCalls: 0, pendingOAuthCount: 1 }
      ],
      effectivePresets: { test: { command: 'npm test' } },
      allTools: [
        { name: 'project_summary', friendlyName: 'Project Summary', summary: 'Summarize project', category: 'File Read', params: [] },
        { name: 'read_files', friendlyName: 'Read Files', summary: 'Read files', category: 'File Read', params: [{ name: 'path', type: 'string', required: true }] }
      ]
    });
    const backendStatus = {
      success: true,
      workspaceId: 'default',
      services: {
        binaries: {
          rg: { id: 'rg', label: 'ripgrep (rg)', installed: true, source: 'system', path: '/usr/bin/rg', customPath: '' }
        },
        cloudflared: {
          installed: true,
          managedInstalled: true,
          path: '/home/.ricogate-mcp/bin/cloudflared',
          sizeBytes: 36 * 1024 * 1024,
          active: false
        },
        webProvider: { provider: 'builtin', effectiveProvider: 'builtin', workspaceOverride: 'inherit', hasApiKey: false, customUrl: '', timeoutMs: 15000 }
      },
      lsp: {
        limits: { maxServers: 4, idleTimeoutMinutes: 10, maxMemoryMb: 512 },
        detectedLanguages: ['typescript'],
        servers: [
          {
            id: 'typescript', name: 'TypeScript / JS', detected: true, enabled: false, running: false,
            binaryPath: '/usr/bin/typescript-language-server', binarySource: 'system', managedInstalled: true,
            canInstall: true, installState: { installing: false, progress: '' }
          }
        ]
      },
      optimizer: {
        global: {
          budgetMode: 'balanced',
          builtinCompactor: { enabled: true, collapseCr: true, foldRepeats: true, compactTests: true, compactLintBuild: true, stripWebChrome: true },
          rtk: { enabled: false, customPath: '', scope: 'shell_and_presets' },
          rereadDedup: null
        },
        workspace: { budgetMode: 'inherit', builtinCompactorEnabled: null, rtkEnabled: null, rtkScope: 'inherit', rtkCustomPath: '', rereadDedup: null },
        effective: {
          budgetMode: 'balanced',
          builtinCompactor: { enabled: true },
          rtk: { enabled: false, customPath: '', scope: 'shell_and_presets' },
          rereadDedup: false
        },
        rtkProbe: { installed: true, source: 'system', path: '/usr/bin/rtk', managedInstalled: true, managedPath: '/home/.ricogate-mcp/bin/rtk/rtk', version: '0.2.0', error: '' },
        rtkInstall: { installing: false, progress: '', error: '' },
        savings: { savedTokens: 0, savingsPct: 0, savingsBySource: {} }
      }
    };

    const app = loadDashboardApp({
      fetchHandler: (url, opts) => {
        if (url.startsWith('/api/dashboard')) return { status: 200, json: dashPayload };
        if (url.startsWith('/api/backends/status')) return { status: 200, json: backendStatus };
        if (url.startsWith('/api/dispatch')) {
          return new Promise((resolve, reject) => {
            resolveDispatch = resolve;
            if (opts && opts.signal) {
              opts.signal.addEventListener('abort', () => {
                const err = new Error('Aborted');
                err.name = 'AbortError';
                reject(err);
              });
            }
          });
        }
        return { status: 200, json: { success: true } };
      }
    });
    t.after(() => app.destroy());
    await app.flush();

    // 1) Workspace Switcher: unified trigger opens menu with SVG tunnel icons and warning SVG (no Unicode ⚠)
    app.eval('openWorkspaceSwitcher()');
    const menuHtml = app.document.getElementById('wsSwitcherMenu').innerHTML;
    assert.match(menuHtml, /ws-switcher-missing-ico[\s\S]*<svg/);
    assert.equal(menuHtml.includes('⚠'), false, 'Missing-folder warning must use vector SVG, not Unicode glyph');
    assert.match(menuHtml, /Cloudflare/);
    assert.match(menuHtml, /Tailscale/);
    app.eval('closeWorkspaceSwitcher()');

    // 2) Dispatch Output pill, single-flight lock, single Stop button (action bar hidden on Output), and Stop abort
    app.eval("setWorkspaceTab('tool-calls'); setToolCallsSection('dispatch')");
    await app.flush();
    app.eval("selectDispatchTool('project_summary')");
    const runPromise = app.eval('runManualDispatch()');
    await app.flush();

    assert.equal(app.eval('dispatchRunning'), true);
    assert.equal(app.eval('dispatchMode'), 'output');
    assert.equal(app.document.getElementById('dispatchActionBar').hidden, true, 'Action bar must hide on Output tab so Stop button is not duplicated');
    const outHtml = app.document.getElementById('dispatchOutputPane').innerHTML;
    assert.match(outHtml, /Running project_summary/);
    assert.match(outHtml, /stopManualDispatch\(\)/);
    assert.match(app.document.getElementById('dispatchToolList').innerHTML, /is-locked-running/);

    app.eval('stopManualDispatch()');
    await runPromise;
    await app.flush();
    assert.equal(app.eval('dispatchRunning'), false);
    assert.match(app.document.getElementById('dispatchOutputPane').innerHTML, /STOPPED/);
    assert.match(app.document.getElementById('dispatchOutputPane').innerHTML, /Stopped by user/);
    void resolveDispatch;

    // 3) Backend disk-aware Remove buttons visible even when system PATH overrides managed installs
    app.eval("setWorkspaceTab('backend'); setBackendSection('services')");
    await app.flush();
    assert.match(app.document.getElementById('backendServicesBody').innerHTML, /uninstallManagedCloudflared/);

    app.eval("setBackendSection('lsp')");
    await app.flush();
    assert.match(app.document.getElementById('backendLspBody').innerHTML, /uninstallManagedLsp\('typescript'/);

    app.eval("setBackendSection('optimizer')");
    await app.flush();
    assert.match(app.document.getElementById('backendOptimizerBody').innerHTML, /uninstallRtkBackend/);
  });
});
