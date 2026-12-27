'use strict';

const { HttpError } = require('../../security');
const {
  SERVICE_BINARY_IDS,
  VALID_WS_BUDGET_MODES,
  VALID_WS_RTK_SCOPES,
  sanitizeWorkspaceBackendOverrides,
  sanitizeWorkspaceLspConfig,
  sanitizeWorkspaceOptimizerConfig
} = require('../../backends/backend-store');
const {
  probeServiceBinaryAsync,
  getEffectiveWebProvider
} = require('../../backends/services');
const { probeRtkAsync } = require('../../backends/rtk');
const { clearBinaryLookupCache } = require('../../tools/shared/process-resolver');
const { pickFileNative } = require('../../folder-picker');

async function handleBackendsAdminRoute(req, res, url, ctx) {
  const {
    getBackendStore,
    getLspManager,
    getRtkInstaller,
    getTunnel,
    ricogateMcpHome = '',
    getWorkspaceManager,
    resolveAdminWorkspace,
    scheduleDashboardPush,
    sendJson,
    readJsonBody
  } = ctx;

  if (!url.pathname.startsWith('/api/backends')) return false;

  const backendStore = typeof getBackendStore === 'function' ? getBackendStore() : null;
  const lspManager = typeof getLspManager === 'function' ? getLspManager() : null;
  const rtkInstaller = typeof getRtkInstaller === 'function' ? getRtkInstaller() : null;
  const workspaceManager = getWorkspaceManager();

  if (!backendStore || !lspManager) {
    sendJson(res, 501, { success: false, error: 'Backend subsystem is not available' });
    return true;
  }

  async function buildOptimizerStatusAsync(ws) {
    const pub = backendStore.getPublicState();
    const eff = typeof ws.getEffectiveOptimizerConfig === 'function' ? ws.getEffectiveOptimizerConfig() : null;
    const rtkProbe = await probeRtkAsync({
      ricogateMcpHome,
      customPath: eff?.rtk?.customPath || '',
      projectRoot: ws.projectRoot || ''
    });
    const rtkInstall = rtkInstaller ? rtkInstaller.getInstallState() : { installing: false, progress: '', error: '' };
    const fpSnap = ws.contextFootprint && typeof ws.contextFootprint.getSnapshot === 'function'
      ? ws.contextFootprint.getSnapshot(ws.sessions?.getActiveSessionIds?.() || [])
      : null;
    const agg = fpSnap?.aggregate || {};
    return {
      global: pub.optimizer,
      workspace: sanitizeWorkspaceOptimizerConfig(ws.optimizerConfig),
      effective: eff,
      rtkProbe,
      rtkInstall,
      savings: {
        savedTokens: agg.savedTokens || 0,
        savingsPct: agg.savingsPct || 0,
        rawToolResponseTokens: agg.rawToolResponseTokens || 0,
        toolResponseTokens: agg.toolResponseTokens || 0,
        savingsBySource: agg.savingsBySource || {}
      }
    };
  }

  if (req.method === 'GET' && url.pathname === '/api/backends/status') {
    const ws = resolveAdminWorkspace(url);
    const [binaries, lspStatus, optimizerStatus] = await Promise.all([
      Promise.all(SERVICE_BINARY_IDS.map(id => probeServiceBinaryAsync(backendStore, ws, id))),
      lspManager.getWorkspaceLspStatusAsync(ws),
      buildOptimizerStatusAsync(ws)
    ]);
    const pub = backendStore.getPublicState();
    const effWeb = getEffectiveWebProvider(backendStore, ws);
    const tunnel = typeof getTunnel === 'function' ? getTunnel() : null;
    const cloudflared = tunnel && typeof tunnel.getManagedCloudflaredStatus === 'function'
      ? tunnel.getManagedCloudflaredStatus()
      : { managedInstalled: false, path: '', sizeBytes: 0, active: false };
    sendJson(res, 200, {
      success: true,
      workspaceId: ws.id,
      workspaceName: ws.name,
      global: pub,
      workspaceOverrides: ws.backendOverrides || { binaries: {}, webProvider: 'inherit' },
      services: {
        binaries,
        cloudflared,
        webProvider: {
          ...pub.services.webProvider,
          effectiveProvider: effWeb.provider,
          overrideScope: effWeb.overrideScope,
          workspaceProvider: ws.backendOverrides?.webProvider || 'inherit'
        }
      },
      lsp: lspStatus,
      optimizer: optimizerStatus
    });
    return true;
  }

  if (req.method === 'POST' && url.pathname === '/api/backends/services') {
    const body = await readJsonBody(req);
    const scope = String(body.scope || 'global').trim().toLowerCase();
    try {
      if (scope === 'workspace') {
        const ws = resolveAdminWorkspace(url, body);
        const cur = sanitizeWorkspaceBackendOverrides(ws.backendOverrides);
        if (body.binaries && typeof body.binaries === 'object') {
          for (const [id, entry] of Object.entries(body.binaries)) {
            if (!SERVICE_BINARY_IDS.includes(id)) {
              throw new HttpError(400, `Unknown service binary id: ${id}`);
            }
            if (entry === null || entry?.reset) {
              delete cur.binaries[id];
              continue;
            }
            const next = { ...(cur.binaries[id] || {}) };
            if (entry.enabled !== undefined) next.enabled = !!entry.enabled;
            if (entry.customPath !== undefined) {
              const cp = String(entry.customPath || '').trim();
              if (cp) next.customPath = cp;
              else delete next.customPath;
            }
            cur.binaries[id] = next;
          }
        }
        if (body.webProvider !== undefined) {
          cur.webProvider = String(body.webProvider || 'inherit').trim().toLowerCase();
        }
        ws.backendOverrides = sanitizeWorkspaceBackendOverrides(cur);
        workspaceManager.save();
        clearBinaryLookupCache();
        scheduleDashboardPush('backends');
        sendJson(res, 200, { success: true, scope: 'workspace', workspaceId: ws.id, workspaceOverrides: ws.backendOverrides });
        return true;
      }

      const pub = backendStore.updateGlobalServices({
        binaries: body.binaries,
        webProvider: body.webProvider
      });
      clearBinaryLookupCache();
      sendJson(res, 200, { success: true, scope: 'global', global: pub });
    } catch (err) {
      const code = err instanceof HttpError ? err.statusCode : 400;
      sendJson(res, code, { success: false, error: err.message });
    }
    return true;
  }

  if (req.method === 'POST' && url.pathname === '/api/backends/services/probe') {
    const body = await readJsonBody(req);
    const ws = resolveAdminWorkspace(url, body);
    const serviceId = String(body.serviceId || '').trim();
    if (!SERVICE_BINARY_IDS.includes(serviceId)) {
      sendJson(res, 400, { success: false, error: `Unknown serviceId: ${serviceId}` });
      return true;
    }
    clearBinaryLookupCache();
    const probe = await probeServiceBinaryAsync(backendStore, ws, serviceId);
    sendJson(res, 200, { success: true, probe });
    return true;
  }

  if (req.method === 'POST' && url.pathname === '/api/backends/pick-binary') {
    try {
      const picked = await pickFileNative();
      sendJson(res, 200, { success: true, cancelled: !picked, path: picked || '' });
    } catch (err) {
      sendJson(res, 400, { success: false, error: err.message || 'Could not open file picker' });
    }
    return true;
  }

  if (req.method === 'POST' && url.pathname === '/api/backends/lsp/config') {
    const body = await readJsonBody(req);
    const ws = resolveAdminWorkspace(url, body);
    try {
      const prevHasLsp = Array.isArray(ws.lspConfig?.enabledServers) && ws.lspConfig.enabledServers.length > 0;
      let wsChanged = false;

      if (body.workspaceConfig && typeof body.workspaceConfig === 'object') {
        const prevEnabled = new Set(ws.lspConfig?.enabledServers || []);
        ws.lspConfig = sanitizeWorkspaceLspConfig({
          ...ws.lspConfig,
          ...body.workspaceConfig
        });
        const nextEnabled = new Set(ws.lspConfig.enabledServers || []);
        for (const oldId of prevEnabled) {
          if (!nextEnabled.has(oldId)) {
            await lspManager.stopInstance(ws.id, oldId);
          }
        }
        wsChanged = true;
      }

      if (body.toggleServer && typeof body.toggleServer === 'object') {
        const langId = String(body.toggleServer.langId || '').trim().toLowerCase();
        const enabled = !!body.toggleServer.enabled;
        const cur = new Set(ws.lspConfig?.enabledServers || []);
        if (enabled) cur.add(langId);
        else {
          cur.delete(langId);
          await lspManager.stopInstance(ws.id, langId);
        }
        ws.lspConfig = sanitizeWorkspaceLspConfig({
          ...ws.lspConfig,
          enabledServers: [...cur]
        });
        wsChanged = true;
      }

      if (body.limits || body.serverOverride || body.addCustomServer || body.deleteCustomServerId) {
        if (body.deleteCustomServerId) {
          const delId = String(body.deleteCustomServerId).trim().toLowerCase();
          for (const w of workspaceManager.listWorkspaces()) {
            if (Array.isArray(w.lspConfig?.enabledServers) && w.lspConfig.enabledServers.includes(delId)) {
              await lspManager.stopInstance(w.id, delId);
              w.lspConfig.enabledServers = w.lspConfig.enabledServers.filter(x => x !== delId);
              w.broadcastToolsListChanged();
              wsChanged = true;
            }
          }
        }
        backendStore.updateLspGlobal({
          limits: body.limits,
          serverOverride: body.serverOverride,
          addCustomServer: body.addCustomServer,
          deleteCustomServerId: body.deleteCustomServerId
        });
      }

      if (wsChanged) {
        workspaceManager.save();
        const nextHasLsp = Array.isArray(ws.lspConfig?.enabledServers) && ws.lspConfig.enabledServers.length > 0;
        if (prevHasLsp !== nextHasLsp) {
          ws.broadcastToolsListChanged();
        }
        scheduleDashboardPush('backends');
      }

      const lspStatus = await lspManager.getWorkspaceLspStatusAsync(ws);
      sendJson(res, 200, { success: true, lsp: lspStatus });
    } catch (err) {
      const code = err instanceof HttpError ? err.statusCode : 400;
      sendJson(res, code, { success: false, error: err.message });
    }
    return true;
  }

  if (req.method === 'POST' && url.pathname === '/api/backends/lsp/install') {
    const body = await readJsonBody(req);
    const langId = String(body.langId || '').trim().toLowerCase();
    try {
      const result = await lspManager.installer.installAsync(langId);
      sendJson(res, 200, { success: true, ...result });
    } catch (err) {
      const code = err instanceof HttpError ? err.statusCode : 500;
      sendJson(res, code, { success: false, error: err.message });
    }
    return true;
  }

  if (req.method === 'POST' && url.pathname === '/api/backends/lsp/uninstall') {
    const body = await readJsonBody(req);
    const langId = String(body.langId || '').trim().toLowerCase();
    try {
      for (const w of workspaceManager.listWorkspaces()) {
        await lspManager.stopInstance(w.id, langId);
      }
      const result = await lspManager.installer.uninstallAsync(langId);
      sendJson(res, 200, { success: true, ...result });
    } catch (err) {
      const code = err instanceof HttpError ? err.statusCode : 400;
      sendJson(res, code, { success: false, error: err.message });
    }
    return true;
  }

  if (req.method === 'POST' && url.pathname === '/api/backends/lsp/lifecycle') {
    const body = await readJsonBody(req);
    const ws = resolveAdminWorkspace(url, body);
    const action = String(body.action || '').trim().toLowerCase();
    const langId = String(body.langId || '').trim().toLowerCase();
    try {
      const result = await lspManager.handleLifecycleActionAsync(ws, { action, langId });
      const lspStatus = await lspManager.getWorkspaceLspStatusAsync(ws);
      sendJson(res, 200, { success: true, ...result, lsp: lspStatus });
    } catch (err) {
      const code = err instanceof HttpError ? err.statusCode : 400;
      sendJson(res, code, { success: false, error: err.message });
    }
    return true;
  }

  if (req.method === 'POST' && url.pathname === '/api/backends/optimizer') {
    const body = await readJsonBody(req);
    const scope = String(body.scope || 'global').trim().toLowerCase();
    const ws = resolveAdminWorkspace(url, body);
    try {
      if (scope === 'workspace') {
        const prevMode = ws.getEffectiveOptimizerConfig().budgetMode;
        const cur = sanitizeWorkspaceOptimizerConfig(ws.optimizerConfig);
        if (body.budgetMode !== undefined) {
          const bm = String(body.budgetMode || 'inherit').trim().toLowerCase();
          if (!VALID_WS_BUDGET_MODES.has(bm)) throw new HttpError(400, `Invalid workspace budgetMode: ${body.budgetMode}`);
          cur.budgetMode = bm;
        }
        if (body.builtinCompactorEnabled !== undefined) {
          cur.builtinCompactorEnabled = typeof body.builtinCompactorEnabled === 'boolean' ? body.builtinCompactorEnabled : null;
        }
        if (body.rtkEnabled !== undefined) {
          cur.rtkEnabled = typeof body.rtkEnabled === 'boolean' ? body.rtkEnabled : null;
        }
        if (body.rtkScope !== undefined) {
          const rs = String(body.rtkScope || 'inherit').trim().toLowerCase();
          if (!VALID_WS_RTK_SCOPES.has(rs)) throw new HttpError(400, `Invalid workspace rtkScope: ${body.rtkScope}`);
          cur.rtkScope = rs;
        }
        if (body.rtkCustomPath !== undefined) {
          const cp = String(body.rtkCustomPath || '').trim();
          if (cp && (/[\r\n\0]/.test(cp) || cp.length > 1024 || !require('path').isAbsolute(cp))) {
            throw new HttpError(400, 'rtkCustomPath must be an absolute filesystem path');
          }
          cur.rtkCustomPath = cp;
        }
        if (body.rereadDedup !== undefined) {
          cur.rereadDedup = typeof body.rereadDedup === 'boolean' ? body.rereadDedup : null;
        }
        ws.optimizerConfig = sanitizeWorkspaceOptimizerConfig(cur);
        workspaceManager.save();
        const nextMode = ws.getEffectiveOptimizerConfig().budgetMode;
        if ((prevMode === 'economy') !== (nextMode === 'economy')) {
          ws.broadcastToolsListChanged();
        }
        scheduleDashboardPush('backends');
      } else {
        const prevModes = new Map(workspaceManager.listWorkspaces().map(w => [w.id, w.getEffectiveOptimizerConfig().budgetMode]));
        backendStore.updateOptimizerGlobal({
          budgetMode: body.budgetMode,
          builtinCompactor: body.builtinCompactor,
          rtk: body.rtk,
          rereadDedup: body.rereadDedup
        });
        for (const w of workspaceManager.listWorkspaces()) {
          const nextMode = w.getEffectiveOptimizerConfig().budgetMode;
          if ((prevModes.get(w.id) === 'economy') !== (nextMode === 'economy')) {
            w.broadcastToolsListChanged();
          }
        }
      }
      const optimizerStatus = await buildOptimizerStatusAsync(ws);
      sendJson(res, 200, { success: true, scope, optimizer: optimizerStatus });
    } catch (err) {
      const code = err instanceof HttpError ? err.statusCode : 400;
      sendJson(res, code, { success: false, error: err.message });
    }
    return true;
  }

  if (req.method === 'POST' && url.pathname === '/api/backends/optimizer/rtk/probe') {
    const body = await readJsonBody(req).catch(() => ({}));
    const ws = resolveAdminWorkspace(url, body);
    clearBinaryLookupCache();
    const eff = ws.getEffectiveOptimizerConfig();
    const probe = await probeRtkAsync({
      ricogateMcpHome,
      customPath: body.customPath !== undefined ? String(body.customPath || '').trim() : (eff?.rtk?.customPath || ''),
      projectRoot: ws.projectRoot || ''
    });
    sendJson(res, 200, { success: true, probe });
    return true;
  }

  if (req.method === 'POST' && url.pathname === '/api/backends/optimizer/rtk/install') {
    if (!rtkInstaller) {
      sendJson(res, 501, { success: false, error: 'RTK installer is not available' });
      return true;
    }
    try {
      const probe = await rtkInstaller.installAsync();
      clearBinaryLookupCache();
      sendJson(res, 200, { success: true, probe });
    } catch (err) {
      const code = err instanceof HttpError ? err.statusCode : 500;
      sendJson(res, code, { success: false, error: err.message });
    }
    return true;
  }

  if (req.method === 'POST' && url.pathname === '/api/backends/optimizer/rtk/uninstall') {
    if (!rtkInstaller) {
      sendJson(res, 501, { success: false, error: 'RTK installer is not available' });
      return true;
    }
    try {
      const result = await rtkInstaller.uninstallAsync();
      clearBinaryLookupCache();
      sendJson(res, 200, { success: true, ...result });
    } catch (err) {
      const code = err instanceof HttpError ? err.statusCode : 400;
      sendJson(res, code, { success: false, error: err.message });
    }
    return true;
  }

  if (req.method === 'POST' && url.pathname === '/api/backends/cloudflared/uninstall') {
    const tunnel = typeof getTunnel === 'function' ? getTunnel() : null;
    if (!tunnel || typeof tunnel.uninstallManagedCloudflaredAsync !== 'function') {
      sendJson(res, 501, { success: false, error: 'Cloudflared uninstall is not available' });
      return true;
    }
    try {
      const result = await tunnel.uninstallManagedCloudflaredAsync();
      clearBinaryLookupCache();
      scheduleDashboardPush('backends');
      sendJson(res, 200, { success: true, ...result });
    } catch (err) {
      const code = err instanceof HttpError ? err.statusCode : 400;
      sendJson(res, code, { success: false, error: err.message });
    }
    return true;
  }

  return false;
}

module.exports = {
  handleBackendsAdminRoute
};
