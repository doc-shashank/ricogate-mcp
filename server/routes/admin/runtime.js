'use strict';

const { HttpError } = require('../../security');
const { stripAnsi } = require('../../tools');

async function handleRuntimeAdminRoute(req, res, url, ctx) {
  const {
    getWorkspaceManager,
    getTunnel,
    serverLogs,
    transportErrors,
    resolveAdminWorkspace,
    redactLogSecrets,
    scheduleDashboardPush,
    syncActiveTunnels,
    getEnabledTunnelProviders,
    setGlobalTunnelProvider,
    refreshGlobalTunnelProvider,
    setCloudflareProtocolGlobal,
    setTailscaleFunnelPortGlobal,
    softRestart,
    softRestartAll,
    scheduleFullRestart,
    scheduleShutdown,
    sendJson,
    readJsonBody
  } = ctx;

  const workspaceManager = getWorkspaceManager();
  const tunnel = getTunnel();

  if (req.method === 'GET' && url.pathname === '/api/call-details') {
    const id = Number(url.searchParams.get('id'));
    const rawWs = url.searchParams.get('ws') || '';
    const primaryWs = (rawWs && workspaceManager.getWorkspace(rawWs)) || workspaceManager.getDefaultWorkspace();
    const searchOrder = [primaryWs, ...workspaceManager.listWorkspaces().filter(w => w.id !== primaryWs.id)];
    for (const w of searchOrder) {
      const live = w.telemetry.getInFlight(id);
      if (live) {
        sendJson(res, 200, {
          running: true,
          workspaceId: w.id,
          id: live.id,
          ts: live.ts,
          tool: live.tool,
          summary: live.summary,
          elapsedMs: Date.now() - live.startedAt,
          sessionId: live.sessionId,
          source: live.source,
          ua: live.ua,
          args: live.argsFull || live.args || '{}',
          output: redactLogSecrets(stripAnsi(live.liveLog || '')),
          detachedJobId: live.detachedJobId || null,
          ...(live.totalSteps != null ? { totalSteps: live.totalSteps } : {}),
          ...(Array.isArray(live.liveSteps) ? { liveSteps: live.liveSteps } : {})
        });
        return true;
      }
    }
    for (const w of searchOrder) {
      const c = w.telemetry.findRecentCall(id);
      if (c) {
        const snap = w.snapshots.getSnapshotMeta(c.id);
        sendJson(res, 200, {
          running: false,
          workspaceId: w.id,
          id: c.id, ts: c.ts, tool: c.tool, ok: c.ok, ms: c.ms,
          summary: c.summary, meta: c.meta,
          sessionId: c.sessionId, source: c.source, ua: c.ua,
          args: c.argsFull, error: c.errorFull, result: c.resultFull || '',
          ...snap
        });
        return true;
      }
    }
    sendJson(res, 404, { error: 'Call not found' });
    return true;
  }

  if (req.method === 'POST' && url.pathname === '/api/revert-call') {
    const body = await readJsonBody(req);
    const ws = resolveAdminWorkspace(url, body);
    const id = Number(body.id);
    if (!Number.isInteger(id) || id <= 0) { sendJson(res, 400, { success: false, error: 'Valid numeric call id is required' }); return true; }
    try {
      const opts = Array.isArray(body.entryIndices) ? { entryIndices: body.entryIndices } : {};
      const result = await ws.snapshots.revertCallSnapshotAsync(id, !!body.force, opts);
      if (ws.toolRegistry && typeof ws.toolRegistry.clearCommandDedupCache === 'function') {
        ws.toolRegistry.clearCommandDedupCache();
      }
      if (ws.toolRegistry && typeof ws.toolRegistry.invalidateFilenameIndex === 'function') {
        ws.toolRegistry.invalidateFilenameIndex();
      }
      if (ws.gitChanges && typeof ws.gitChanges.invalidate === 'function') {
        ws.gitChanges.invalidate();
      }
      scheduleDashboardPush('revert');
      sendJson(res, 200, { success: true, ...result });
    } catch (err) {
      const code = err instanceof HttpError ? err.statusCode : 400;
      sendJson(res, code, { success: false, conflict: !!err.conflict, conflicts: err.conflicts || undefined, error: err.message });
    }
    return true;
  }

  if (req.method === 'GET' && url.pathname === '/api/changed-files') {
    const ws = resolveAdminWorkspace(url);
    try {
      const view = (ws.gitChanges && typeof ws.gitChanges.refreshAsync === 'function')
        ? await ws.gitChanges.refreshAsync({ notify: false })
        : { mode: 'snapshot', files: ws.snapshots.listChangedFiles() };
      sendJson(res, 200, { success: true, workspaceId: ws.id, mode: view.mode, files: view.files || [] });
    } catch (err) {
      sendJson(res, 500, { success: false, error: err.message });
    }
    return true;
  }

  if (req.method === 'GET' && url.pathname === '/api/changed-files/diff') {
    const ws = resolveAdminWorkspace(url);
    const relPath = url.searchParams.get('path') || '';
    if (!relPath.trim()) {
      sendJson(res, 400, { success: false, error: 'File path is required' });
      return true;
    }
    try {
      const diff = (ws.gitChanges && typeof ws.gitChanges.getFileDiffAsync === 'function')
        ? await ws.gitChanges.getFileDiffAsync(relPath, { redactSecrets: redactLogSecrets })
        : await ws.snapshots.getFileDiffAsync(relPath, { redactSecrets: redactLogSecrets });
      sendJson(res, 200, { success: true, workspaceId: ws.id, ...diff });
    } catch (err) {
      const code = err instanceof HttpError ? err.statusCode : 400;
      sendJson(res, code, { success: false, error: err.message });
    }
    return true;
  }

  if (req.method === 'POST' && url.pathname === '/api/revert-file') {
    const body = await readJsonBody(req);
    const ws = resolveAdminWorkspace(url, body);
    const relPath = typeof body.path === 'string' ? body.path.trim() : '';
    if (!relPath) {
      sendJson(res, 400, { success: false, error: 'File path is required' });
      return true;
    }
    try {
      const result = (ws.gitChanges && typeof ws.gitChanges.revertFileAsync === 'function')
        ? await ws.gitChanges.revertFileAsync(relPath, !!body.force)
        : await ws.snapshots.revertFileAsync(relPath, !!body.force);
      if (ws.toolRegistry && typeof ws.toolRegistry.clearCommandDedupCache === 'function') {
        ws.toolRegistry.clearCommandDedupCache();
      }
      if (ws.toolRegistry && typeof ws.toolRegistry.invalidateFilenameIndex === 'function') {
        ws.toolRegistry.invalidateFilenameIndex();
      }
      scheduleDashboardPush('revert');
      sendJson(res, 200, { success: true, ...result });
    } catch (err) {
      const code = err instanceof HttpError ? err.statusCode : 400;
      sendJson(res, code, { success: false, conflict: !!err.conflict, conflicts: err.conflicts || undefined, error: err.message });
    }
    return true;
  }

  if (req.method === 'POST' && url.pathname === '/api/context-footprint/new-chat') {
    const body = await readJsonBody(req).catch(() => ({}));
    const ws = resolveAdminWorkspace(url, body);
    const result = ws.contextFootprint && typeof ws.contextFootprint.startNewChatSegment === 'function'
      ? ws.contextFootprint.startNewChatSegment(body.sessionId || null)
      : { reset: false, archivedKey: '' };
    scheduleDashboardPush('footprint');
    sendJson(res, 200, { success: true, workspaceId: ws.id, ...result });
    return true;
  }

  if (req.method === 'POST' && url.pathname === '/api/dispatch') {
    const body = await readJsonBody(req);
    const ws = resolveAdminWorkspace(url, body);
    const toolName = typeof body.tool === 'string' ? body.tool.trim() : '';
    if (!toolName) {
      sendJson(res, 400, { success: false, error: 'Tool name is required' });
      return true;
    }
    if (toolName === 'set_project') {
      sendJson(res, 400, {
        success: false,
        ok: false,
        code: 'DISPATCH_FORBIDDEN',
        error: 'set_project cannot be invoked manually from Dispatch'
      });
      return true;
    }
    const rawArgs = body.arguments;
    if (rawArgs !== undefined && (rawArgs === null || typeof rawArgs !== 'object' || Array.isArray(rawArgs))) {
      sendJson(res, 400, { success: false, error: 'arguments must be a JSON object' });
      return true;
    }
    const overrideProfile = true;
    const reqAbort = new AbortController();
    const onResClose = () => { if (!res.writableEnded) reqAbort.abort(); };
    res.once('close', onResClose);
    const t0 = Date.now();
    try {
      const resObj = await ws.toolRegistry.callToolDetailed(
        toolName,
        rawArgs || {},
        undefined,
        'Dashboard',
        req.headers['user-agent'] || 'Ricogate Dashboard',
        null,
        { signal: reqAbort.signal, overrideProfile }
      );
      const ms = Date.now() - t0;
      sendJson(res, 200, {
        success: !resObj.isError,
        ok: !resObj.isError,
        workspaceId: ws.id,
        callId: resObj.callId || null,
        tool: toolName,
        ms,
        text: resObj.text,
        error: resObj.isError ? (resObj.error || resObj.text) : '',
        meta: resObj.meta || null
      });
    } catch (err) {
      const ms = Date.now() - t0;
      sendJson(res, 200, {
        success: false,
        ok: false,
        workspaceId: ws.id,
        callId: err.callId || null,
        tool: toolName,
        ms,
        code: err.code || 'TOOL_ERROR',
        text: '',
        error: err.message
      });
    } finally {
      res.removeListener('close', onResClose);
    }
    return true;
  }

  if (req.method === 'POST' && url.pathname === '/api/restart') {
    const body = await readJsonBody(req);
    const { mode, scope } = body;
    if (mode !== 'soft' && mode !== 'hard') { sendJson(res, 400, { success: false, error: 'mode must be soft or hard' }); return true; }
    if (mode === 'soft') {
      const explicitWsId = (typeof body.workspaceId === 'string' && body.workspaceId.trim()) || url.searchParams.get('ws') || '';
      if (scope === 'all' || (!explicitWsId && typeof softRestartAll === 'function')) {
        softRestartAll();
        sendJson(res, 200, { success: true, mode: 'soft', scope: 'all', reload: true });
        return true;
      }
      const ws = resolveAdminWorkspace(url, body);
      softRestart(ws);
      sendJson(res, 200, { success: true, mode: 'soft', workspaceId: ws.id, reload: true });
      return true;
    }
    sendJson(res, 200, { success: true, mode: 'hard', reload: true, tunnelUrlChanges: tunnel.getProviderState('cloudflare').active });
    scheduleFullRestart();
    return true;
  }

  if (req.method === 'POST' && url.pathname === '/api/shutdown') {
    if (typeof scheduleShutdown !== 'function') {
      sendJson(res, 501, { success: false, error: 'Shutdown handler unavailable' });
      return true;
    }
    sendJson(res, 200, { success: true, shuttingDown: true, standby: true });
    scheduleShutdown('dashboard', { handoffStandby: true });
    return true;
  }

  if (req.method === 'POST' && url.pathname === '/api/tunnels/set') {
    const body = await readJsonBody(req);
    const provider = String(body.provider || '').trim().toLowerCase();
    const enabled = !!body.enabled;
    const allowInterrupt = !!body.allowInterrupt;
    const forcePort = body.forcePort != null ? Number(body.forcePort) : null;
    try {
      const outcome = await setGlobalTunnelProvider(provider, enabled, { allowInterrupt, forcePort });
      const enabledSet = getEnabledTunnelProviders();
      sendJson(res, 200, {
        ...outcome,
        tunnelMode: tunnel.getTunnelMode(),
        activeTunnels: tunnel.getActiveProviders(),
        enabledTunnels: {
          cloudflare: enabledSet.has('cloudflare'),
          funnel: enabledSet.has('funnel')
        },
        tailscaleInstalled: tunnel.isTailscaleAvailable().available
      });
    } catch (err) {
      const code = err instanceof HttpError ? err.statusCode : 400;
      sendJson(res, code, { success: false, error: err.message });
    }
    return true;
  }

  if (req.method === 'POST' && url.pathname === '/api/tunnels/refresh') {
    const body = await readJsonBody(req);
    const provider = String(body.provider || '').trim().toLowerCase();
    const probeOnly = !!body.probeOnly;
    const allowInterrupt = !!body.allowInterrupt;
    const forcePort = body.forcePort != null ? Number(body.forcePort) : null;
    try {
      const outcome = await refreshGlobalTunnelProvider(provider, { probeOnly, allowInterrupt, forcePort });
      const enabledSet = getEnabledTunnelProviders();
      sendJson(res, 200, {
        ...outcome,
        tunnelMode: tunnel.getTunnelMode(),
        activeTunnels: tunnel.getActiveProviders(),
        enabledTunnels: {
          cloudflare: enabledSet.has('cloudflare'),
          funnel: enabledSet.has('funnel')
        },
        tailscaleInstalled: tunnel.isTailscaleAvailable().available
      });
    } catch (err) {
      const code = err instanceof HttpError ? err.statusCode : 400;
      sendJson(res, code, { success: false, error: err.message });
    }
    return true;
  }

  if (req.method === 'POST' && url.pathname === '/api/tunnels/settings') {
    const body = await readJsonBody(req);
    const provider = String(body.provider || '').trim().toLowerCase();
    try {
      if (provider === 'funnel' || body.tailscaleFunnelPort !== undefined || body.funnelPort !== undefined) {
        const portPref = body.tailscaleFunnelPort !== undefined ? body.tailscaleFunnelPort : body.funnelPort;
        const outcome = await setTailscaleFunnelPortGlobal(portPref, {
          allowInterrupt: !!body.allowInterrupt,
          activateIfNeeded: !!body.activateIfNeeded
        });
        sendJson(res, 200, outcome);
        return true;
      }
      const proto = String(body.cloudflareProtocol || '').trim().toLowerCase();
      const outcome = await setCloudflareProtocolGlobal(proto);
      sendJson(res, 200, outcome);
    } catch (err) {
      const code = err instanceof HttpError ? err.statusCode : 400;
      sendJson(res, code, { success: false, error: err.message });
    }
    return true;
  }

  if (req.method === 'GET' && url.pathname === '/api/tunnels/funnel-ports') {
    try {
      if (typeof tunnel.checkFunnelOwnership === 'function') {
        await tunnel.checkFunnelOwnership();
      }
      const info = await tunnel.inspectFunnelPorts();
      const st = tunnel.getProviderState('funnel');
      sendJson(res, 200, {
        success: true,
        known: !!info.known,
        notInstalled: !!info.notInstalled,
        ports: info.ports || st.ports || [],
        activeFunnelPort: st.funnelPort ?? null,
        configuredFunnelPort: st.configuredFunnelPort || 'auto',
        snatched: st.snatched || null
      });
    } catch (err) {
      const code = err instanceof HttpError ? err.statusCode : 400;
      sendJson(res, code, { success: false, error: err.message });
    }
    return true;
  }

  if (req.method === 'POST' && url.pathname === '/api/tunnels/funnel-ack') {
    const body = await readJsonBody(req);
    const kind = String(body.kind || 'all').trim();
    if (typeof tunnel.acknowledgeFunnelAlert === 'function') {
      tunnel.acknowledgeFunnelAlert(kind);
    }
    if (body && body.disable && typeof setGlobalTunnelProvider === 'function') {
      try { await setGlobalTunnelProvider('funnel', false); } catch {}
    } else {
      scheduleDashboardPush('tunnel');
    }
    sendJson(res, 200, { success: true });
    return true;
  }

  if (req.method === 'POST' && url.pathname === '/api/set-tunnel') {
    const body = await readJsonBody(req);
    const { mode } = body;
    const ws = resolveAdminWorkspace(url, body);
    try {
      if (!['cloudflare', 'funnel', 'none'].includes(mode)) {
        throw new Error('Unknown tunnel mode: ' + mode);
      }
      ws.updateSettings({ tunnelMode: mode });
      const enabledSet = getEnabledTunnelProviders();
      const pState = (mode === 'cloudflare' || mode === 'funnel') ? tunnel.getProviderState(mode) : { active: false, url: '', error: '' };
      scheduleDashboardPush('tunnel');
      sendJson(res, 200, {
        success: true,
        workspaceId: ws.id,
        workspaceTunnelMode: ws.tunnelMode,
        tunnelMode: tunnel.getTunnelMode(),
        activeTunnels: tunnel.getActiveProviders(),
        enabledTunnels: {
          cloudflare: enabledSet.has('cloudflare'),
          funnel: enabledSet.has('funnel')
        },
        providerEnabled: mode === 'none' ? true : enabledSet.has(mode),
        publicUrl: (mode === 'none' || !pState.active) ? null : (pState.url || null),
        error: mode === 'none' ? null : (pState.error || null)
      });
    } catch (err) {
      sendJson(res, 200, {
        success: false,
        workspaceId: ws.id,
        workspaceTunnelMode: ws.tunnelMode,
        tunnelMode: tunnel.getTunnelMode(),
        activeTunnels: tunnel.getActiveProviders(),
        error: err.message
      });
    }
    return true;
  }

  if (req.method === 'GET' && url.pathname === '/api/job-logs') {
    const ws = resolveAdminWorkspace(url);
    const id = url.searchParams.get('id') || '';
    const info = ws.toolRegistry.getJobLog(id);
    if (!info) { sendJson(res, 404, { success: false, error: 'Job not found' }); return true; }
    sendJson(res, 200, { success: true, ...info });
    return true;
  }

  if (req.method === 'POST' && url.pathname === '/api/stop-job') {
    const body = await readJsonBody(req);
    const ws = resolveAdminWorkspace(url, body);
    const normId = (typeof ws.toolRegistry.normalizeJobId === 'function' ? ws.toolRegistry.normalizeJobId(body.id) : '') || body.id;
    const job = ws.toolRegistry.jobs.get(normId);
    if (!job) { sendJson(res, 404, { success: false, error: 'Unknown job' }); return true; }
    if (job.status !== 'running') {
      sendJson(res, 200, { success: true, alreadyFinished: true, status: job.status });
      return true;
    }
    job.status = 'stopped';
    job.finishedAt = new Date().toISOString();
    ws.toolRegistry.killJob(job);
    ws.toolRegistry.pruneFinishedJobs();
    scheduleDashboardPush('jobs');
    sendJson(res, 200, { success: true });
    return true;
  }

  if (req.method === 'GET' && url.pathname === '/api/cli/repl-logs') {
    const ws = resolveAdminWorkspace(url);
    const key = url.searchParams.get('key') || '';
    const info = ws.toolRegistry.cliRunner && typeof ws.toolRegistry.cliRunner.getReplLogs === 'function'
      ? ws.toolRegistry.cliRunner.getReplLogs(key)
      : null;
    if (!info) { sendJson(res, 404, { success: false, error: 'REPL session not found or already closed' }); return true; }
    sendJson(res, 200, { success: true, ...info });
    return true;
  }

  if (req.method === 'POST' && url.pathname === '/api/cli/repl-stop') {
    const body = await readJsonBody(req);
    const ws = resolveAdminWorkspace(url, body);
    try {
      let stopped = 0;
      if (body && body.all) {
        stopped = ws.toolRegistry.cliRunner.stopAllReplSessions('dashboard-stop-all');
      } else if (body && typeof body.key === 'string' && body.key.trim()) {
        const r = await ws.toolRegistry.cliRunner.closeReplSession(body.key.trim(), { reason: 'dashboard-stop', graceful: true });
        stopped = r.closed ? 1 : 0;
      } else if (body && typeof body.identifier === 'string' && body.identifier.trim()) {
        const pid = String(body.profileId || ws.getActiveProfile().id || 'default').toLowerCase();
        const k = `${pid}::${body.identifier.trim().toLowerCase()}`;
        const r = await ws.toolRegistry.cliRunner.closeReplSession(k, { reason: 'dashboard-stop', graceful: true });
        stopped = r.closed ? 1 : 0;
      } else {
        throw new Error('Provide key, identifier, or all: true');
      }
      scheduleDashboardPush('repl');
      sendJson(res, 200, {
        success: true,
        stopped,
        replSessions: ws.toolRegistry.cliRunner.listReplSessions()
      });
    } catch (err) {
      const code = err instanceof HttpError ? err.statusCode : 400;
      sendJson(res, code, { success: false, error: err.message });
    }
    return true;
  }

  if (req.method === 'POST' && url.pathname === '/api/clear-sessions') {
    const body = await readJsonBody(req);
    const ws = resolveAdminWorkspace(url, body);
    const cleared = ws.sessions.clear();
    scheduleDashboardPush('sessions');
    sendJson(res, 200, { success: true, cleared });
    return true;
  }

  if (req.method === 'POST' && url.pathname === '/api/clear-transport-errors') {
    const cleared = transportErrors.length;
    transportErrors.length = 0;
    scheduleDashboardPush('transport');
    sendJson(res, 200, { success: true, cleared });
    return true;
  }

  if (req.method === 'POST' && url.pathname === '/api/clear-console') {
    const cleared = serverLogs.length;
    serverLogs.length = 0;
    scheduleDashboardPush('logs');
    sendJson(res, 200, { success: true, cleared });
    return true;
  }

  if (req.method === 'POST' && url.pathname === '/api/theme') {
    const body = await readJsonBody(req);
    if (typeof ctx.setDashboardTheme !== 'function') {
      sendJson(res, 501, { success: false, error: 'Theme persistence is not available' });
      return true;
    }
    try {
      const result = ctx.setDashboardTheme(body && body.theme);
      sendJson(res, 200, { success: true, theme: result.theme });
    } catch (err) {
      const code = err instanceof HttpError ? err.statusCode : 400;
      sendJson(res, code, { success: false, error: err.message });
    }
    return true;
  }

  return false;
}

module.exports = {
  handleRuntimeAdminRoute
};
