'use strict';

const {
  TOOL_CATEGORIES,
  FRIENDLY_TOOL_NAMES,
  compactToolMeta
} = require('../../tools');

function buildDashboardData(wsId = 'default', ctx) {
  const {
    version,
    port,
    serverStartedAt,
    getBoundPort,
    getMasterToken,
    getTokenMeta,
    getWorkspaceManager,
    getProfileManager,
    getOAuth,
    getTunnel,
    getEnabledTunnelProviders,
    presets,
    serverLogs,
    transportErrors,
    isNoTunnelBoot,
    isHeadless,
    getDashboardTheme,
    hasSavedDashboardTheme
  } = ctx;

  const workspaceManager = getWorkspaceManager();
  const profileManager = getProfileManager();
  const oauth = getOAuth();
  const tunnel = getTunnel();
  const masterToken = getMasterToken();
  const boundPort = getBoundPort() || port;
  const { tokenSource, activeKeyId, activeKeyName, persistentKeyId } = getTokenMeta();

  const ws = workspaceManager.getWorkspace(wsId) || workspaceManager.getDefaultWorkspace();
  ws.sessions.pruneIdleSessions();
  const folders = ws.getFoldersList();

  const oauthState = oauth.getDashboardOAuthState(ws.id);
  const globalOAuthState = oauth.getDashboardOAuthState(null);
  const {
    approvedClients,
    pendingApprovals,
    allPendingApprovals,
    pendingCountsByWorkspace,
    oauthActiveAccessTokens,
    oauthActiveRefreshTokens
  } = oauthState;

  const exposedTools = ws.toolRegistry.toolList();
  const exposedNames = new Set(exposedTools.map(t => t.name));
  const sessions = ws.sessions.listMergedSessions();
  const callStats = ws.telemetry.getStats();

  const enabledSet = typeof getEnabledTunnelProviders === 'function' ? getEnabledTunnelProviders() : new Set();
  const tailscaleInstalled = tunnel.isTailscaleAvailable().available;
  const cfState = tunnel.getProviderState('cloudflare');
  const funnelState = tunnel.getProviderState('funnel');
  const wsProviderState = (ws.tunnelMode === 'cloudflare' || ws.tunnelMode === 'funnel')
    ? tunnel.getProviderState(ws.tunnelMode)
    : { active: false, url: '', error: '', severity: '', errorCode: '' };
  const activeProviders = tunnel.getActiveProviders();
  const noTunnelBoot = !!isNoTunnelBoot();
  const wsProviderGloballyEnabled = (ws.tunnelMode === 'cloudflare' || ws.tunnelMode === 'funnel')
    ? enabledSet.has(ws.tunnelMode)
    : false;
  const wsTunnelDisabledAtBoot = noTunnelBoot && (ws.tunnelMode === 'cloudflare' || ws.tunnelMode === 'funnel') && !wsProviderState.active && !wsProviderState.error;
  const wsTunnelDisabledGlobally = !noTunnelBoot && (ws.tunnelMode === 'cloudflare' || ws.tunnelMode === 'funnel') && !wsProviderGloballyEnabled && !wsProviderState.active && !wsProviderState.error;
  const wsTailscaleMissing = ws.tunnelMode === 'funnel' && !tailscaleInstalled;
  const tunnelError = wsProviderState.error
    || (wsTailscaleMissing ? 'Tailscale is not installed on this machine.' : '')
    || (wsTunnelDisabledAtBoot ? 'Tunnel disabled at startup (--no-tunnel)' : '')
    || (wsTunnelDisabledGlobally ? `${ws.tunnelMode === 'funnel' ? 'Tailscale Funnel' : 'Cloudflare'} is turned off in MCP Link Management` : '');
  const tunnelErrorSeverity = wsProviderState.error
    ? (wsProviderState.severity || '')
    : (wsTailscaleMissing ? 'error' : ((wsTunnelDisabledAtBoot || wsTunnelDisabledGlobally) ? 'warn' : ''));
  const tunnelErrorCode = wsProviderState.error
    ? (wsProviderState.errorCode || '')
    : (wsTailscaleMissing ? 'TAILSCALE_NOT_INSTALLED' : (wsTunnelDisabledAtBoot ? 'NO_TUNNEL_BOOT' : (wsTunnelDisabledGlobally ? 'PROVIDER_DISABLED' : '')));

  const presetsInfo = presets.loadPresetsDetailed(ws.projectRoot, ws.id);
  const replSessions = ws.toolRegistry.cliRunner ? ws.toolRegistry.cliRunner.listReplSessions() : [];
  const profilesSummary = profileManager.getSummary(ws.projectRoot, {
    replRunningCount: replSessions.length,
    activeProfileId: ws.profileId
  });
  const profilesState = {
    ...profileManager.getState(),
    activeProfileId: ws.profileId
  };

  const mcpPath = ws.isDefault ? '/w/ws_default/mcp' : `/w/${ws.id}/mcp`;
  const activeTok = ws.instantToken || (ws.isDefault ? masterToken : '');
  const activeServerTunnel = tunnel.getTunnelMode();
  const wsProviderActive = (ws.tunnelMode === 'cloudflare' || ws.tunnelMode === 'funnel') && !!wsProviderState.active;
  const wsPublicUrl = wsProviderActive ? (wsProviderState.url || tunnel.getPublicUrl(ws.tunnelMode) || '') : '';
  const wsTunnelExposed = wsProviderActive && !!wsPublicUrl;
  const localOrigin = `http://127.0.0.1:${boundPort}`;
  const exposedPublicBase = (wsTunnelExposed && wsPublicUrl) ? `${wsPublicUrl}${mcpPath}` : null;
  const exposedPublicUrl = (wsTunnelExposed && wsPublicUrl) ? `${wsPublicUrl}${mcpPath}${activeTok ? '/' + activeTok : ''}` : null;

  return {
    status: 'online',
    version,
    dashboardTheme: typeof getDashboardTheme === 'function' ? getDashboardTheme() : 'original',
    dashboardThemeSaved: typeof hasSavedDashboardTheme === 'function' ? !!hasSavedDashboardTheme() : false,
    workspaceId: ws.id,
    workspaceName: ws.name,
    isDefaultWorkspace: ws.isDefault,
    rootMissing: !!ws.rootMissing,
    extraRoots: ws.getExtraRootsWithStatus(),
    folders,
    workspaceToken: ws.instantToken || null,
    localPort: boundPort,
    workspaces: workspaceManager.listSummaries({ refreshMissing: true }).map(s => {
      const sState = (s.tunnelMode === 'cloudflare' || s.tunnelMode === 'funnel')
        ? tunnel.getProviderState(s.tunnelMode)
        : { active: false, url: '' };
      const sActive = (s.tunnelMode === 'cloudflare' || s.tunnelMode === 'funnel') && !!sState.active;
      const sUrl = sActive ? (sState.url || tunnel.getPublicUrl(s.tunnelMode) || '') : '';
      const wsObj = workspaceManager.getWorkspace(s.id);
      const connectedProviders = (wsObj && wsObj.sessions && typeof wsObj.sessions.getConnectedProviders === 'function')
        ? wsObj.sessions.getConnectedProviders(cid => (typeof oauth.getClientSummary === 'function' ? oauth.getClientSummary(cid) : null))
        : [];
      return {
        ...s,
        tunnelExposed: sActive && !!sUrl,
        connectedProviders,
        pendingOAuthCount: (pendingCountsByWorkspace && pendingCountsByWorkspace[s.id]) || 0
      };
    }),
    project: ws.projectRoot,
    readOnly: ws.readOnly,
    disableShell: ws.disableShell,
    skipJail: ws.skipJail,
    protectSecrets: ws.protectSecrets,
    agentsMdMode: ws.agentsMdMode || 'pointer',
    profilesSummary,
    profilesState,
    replSessions,
    globalPresets: presetsInfo.globalPresets,
    workspacePresets: presetsInfo.workspacePresets,
    effectivePresets: presetsInfo.effectivePresets,
    presetsCount: Object.keys(presetsInfo.effectivePresets).length,
    toolsCount: exposedTools.length,
    toolLabels: FRIENDLY_TOOL_NAMES,
    toolCategories: TOOL_CATEGORIES,
    allTools: ws.toolRegistry.TOOLS.map(t => {
      const vis = ws.toolRegistry.getToolVisibility(t);
      return {
        name: t.name,
        friendlyName: FRIENDLY_TOOL_NAMES[t.name] || t.name,
        category: t.category || 'Other',
        summary: ws.toolRegistry.toolSummaryOf(t),
        description: t.description,
        write: !!t.write,
        shell: !!(t.shell || t.name === 'background_job'),
        profileExec: !!t.profileExec,
        profileKinds: t.profileKinds || null,
        profileBlocked: !!vis.profileBlocked,
        profileBlockReason: vis.profileBlockReason || null,
        policyHidden: !!vis.policyHidden,
        params: ws.toolRegistry.toolParamsOf(t),
        disabled: ws.disabledTools.has(t.name),
        hidden: !exposedNames.has(t.name)
      };
    }),
    activeSessions: sessions.length,
    sessions,
    sessionEvents: ws.sessions.sessionEvents.slice(0, 30),
    startedAt: new Date(ws.startedAt).toISOString(),
    serverStartedAt,
    totalCalls: callStats.totalCalls,
    totalErrors: callStats.totalErrors,
    toolEfficiency: typeof ws.telemetry.getToolEfficiencyStats === 'function'
      ? ws.telemetry.getToolEfficiencyStats()
      : { tools: [], totals: { totalCalls: 0, totalErrors: 0, totalMs: 0, avgMs: 0, cachedHits: 0, coalescedHits: 0, truncatedCount: 0 } },
    contextFootprint: (ws.contextFootprint && typeof ws.contextFootprint.getSnapshot === 'function')
      ? ws.contextFootprint.getSnapshot(new Set([
          ...(ws.sessions.mcpSessions ? ws.sessions.mcpSessions.keys() : []),
          ...(ws.sessions.sseSessions ? ws.sessions.sseSessions.keys() : [])
        ]))
      : { aggregate: { totalTokens: 0, initTokens: 0, toolsListTokens: 0, latestToolsListTokens: 0, toolsListCount: 0, toolRequestTokens: 0, toolResponseTokens: 0, toolCallCount: 0, promptsResourcesTokens: 0, topTools: [] }, sessions: [] },
    ...(function buildChangedFilesSection() {
      if (ws.gitChanges && typeof ws.gitChanges.getCachedView === 'function') {
        const v = ws.gitChanges.getCachedView();
        return { changedFiles: v.files || [], changedFilesMode: v.mode || 'snapshot' };
      }
      return {
        changedFiles: typeof ws.snapshots.listChangedFiles === 'function' ? ws.snapshots.listChangedFiles() : [],
        changedFilesMode: 'snapshot'
      };
    })(),
    inFlightCalls: ws.telemetry.listInFlight().map(c => ({
      id: c.id,
      ts: c.ts,
      tool: c.tool,
      summary: c.summary,
      ...(Array.isArray(c.summaryTokens) ? { summaryTokens: c.summaryTokens } : {}),
      elapsedMs: Date.now() - c.startedAt,
      sessionId: c.sessionId,
      source: c.source,
      ...(c.totalSteps != null ? { totalSteps: c.totalSteps } : {}),
      ...(Array.isArray(c.liveSteps) ? { liveSteps: c.liveSteps } : {})
    })),
    transportErrors: transportErrors.slice(0, 40),
    jobs: [...ws.toolRegistry.jobs.values()].map(j => ({
      id: j.id,
      command: j.command,
      pid: j.pid ?? null,
      status: j.status,
      exitCode: j.exitCode ?? null,
      startedAt: j.startedAt,
      finishedAt: j.finishedAt ?? null
    })),
    tunnelMode: activeServerTunnel,
    activeTunnels: activeProviders,
    enabledTunnels: {
      cloudflare: enabledSet.has('cloudflare'),
      funnel: enabledSet.has('funnel')
    },
    tunnels: {
      cloudflare: {
        active: cfState.active,
        enabled: enabledSet.has('cloudflare'),
        url: cfState.url || null,
        error: cfState.error || null,
        severity: cfState.severity || null,
        errorCode: cfState.errorCode || null
      },
      funnel: {
        active: funnelState.active,
        enabled: enabledSet.has('funnel'),
        installed: tailscaleInstalled,
        url: funnelState.url || null,
        error: funnelState.error || null,
        severity: funnelState.severity || null,
        errorCode: funnelState.errorCode || null,
        funnelPort: funnelState.funnelPort ?? null,
        configuredFunnelPort: funnelState.configuredFunnelPort || 'auto',
        ports: Array.isArray(funnelState.ports) ? funnelState.ports : [],
        snatched: funnelState.snatched || null,
        allOccupied: funnelState.allOccupied || null,
        portConflict: funnelState.portConflict || null
      }
    },
    workspaceTunnelMode: ws.tunnelMode,
    noTunnelBoot,
    headless: typeof isHeadless === 'function' ? !!isHeadless() : false,
    tunnelExposed: wsTunnelExposed,
    tailscaleInstalled,
    cloudflareProtocol: tunnel.getCloudflareProtocol(),
    tunnelError: tunnelError || null,
    tunnelErrorSeverity: tunnelError ? (tunnelErrorSeverity || 'error') : null,
    tunnelErrorCode: tunnelError ? (tunnelErrorCode || null) : null,
    mcpBaseUrl: exposedPublicBase,
    mcpUrl: exposedPublicUrl,
    localMcpBaseUrl: `${localOrigin}${mcpPath}`,
    localMcpUrl: `${localOrigin}${mcpPath}${activeTok ? '/' + activeTok : ''}`,
    includeTokenInLink: !!ws.includeTokenInLink,
    tokenSource,
    activeKeyId,
    activeKeyName,
    persistentKeyId,
    pendingOAuthRequests: pendingApprovals,
    allPendingOAuthRequests: allPendingApprovals,
    oauthApprovedClients: approvedClients.length,
    oauthClients: approvedClients,
    oauthActiveAccessTokens,
    oauthActiveRefreshTokens,
    oauthActiveTokens: oauthActiveAccessTokens + oauthActiveRefreshTokens,
    globalOAuth: {
      approvedClients: globalOAuthState.approvedClients.length,
      clients: globalOAuthState.approvedClients,
      activeAccessTokens: globalOAuthState.oauthActiveAccessTokens,
      activeRefreshTokens: globalOAuthState.oauthActiveRefreshTokens,
      activeTokens: globalOAuthState.oauthActiveAccessTokens + globalOAuthState.oauthActiveRefreshTokens
    },
    masterToken,
    serverLogs: serverLogs.slice(-250),
    recentCalls: ws.telemetry.recentCalls.map(({ argsFull, errorFull, resultFull, ua, ...summary }) => {
      const snap = ws.snapshots.getSnapshotMeta(summary.id);
      return {
        ...summary,
        meta: compactToolMeta(summary.tool, summary.meta),
        canRevert: snap.canRevert,
        reverted: snap.reverted,
        partialReverted: snap.partialReverted,
        revertedCount: snap.revertedCount,
        totalEntryCount: snap.totalEntryCount
      };
    })
  };
}

module.exports = {
  buildDashboardData
};
