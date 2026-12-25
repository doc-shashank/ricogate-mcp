'use strict';

const { HttpError } = require('../../security');
const {
  SERVICE_BINARY_IDS,
  sanitizeWorkspaceBackendOverrides,
  sanitizeWorkspaceLspConfig
} = require('../../backends/backend-store');
const {
  probeServiceBinaryAsync,
  getEffectiveWebProvider
} = require('../../backends/services');
const { clearBinaryLookupCache } = require('../../tools/shared/process-resolver');
const { pickFileNative } = require('../../folder-picker');

async function handleBackendsAdminRoute(req, res, url, ctx) {
  const {
    getBackendStore,
    getLspManager,
    getWorkspaceManager,
    resolveAdminWorkspace,
    scheduleDashboardPush,
    sendJson,
    readJsonBody
  } = ctx;

  if (!url.pathname.startsWith('/api/backends')) return false;

  const backendStore = typeof getBackendStore === 'function' ? getBackendStore() : null;
  const lspManager = typeof getLspManager === 'function' ? getLspManager() : null;
  const workspaceManager = getWorkspaceManager();

  if (!backendStore || !lspManager) {
    sendJson(res, 501, { success: false, error: 'Backend subsystem is not available' });
    return true;
  }

  if (req.method === 'GET' && url.pathname === '/api/backends/status') {
    const ws = resolveAdminWorkspace(url);
    const [binaries, lspStatus] = await Promise.all([
      Promise.all(SERVICE_BINARY_IDS.map(id => probeServiceBinaryAsync(backendStore, ws, id))),
      lspManager.getWorkspaceLspStatusAsync(ws)
    ]);
    const pub = backendStore.getPublicState();
    const effWeb = getEffectiveWebProvider(backendStore, ws);
    sendJson(res, 200, {
      success: true,
      workspaceId: ws.id,
      workspaceName: ws.name,
      global: pub,
      workspaceOverrides: ws.backendOverrides || { binaries: {}, webProvider: 'inherit' },
      services: {
        binaries,
        webProvider: {
          ...pub.services.webProvider,
          effectiveProvider: effWeb.provider,
          overrideScope: effWeb.overrideScope,
          workspaceProvider: ws.backendOverrides?.webProvider || 'inherit'
        }
      },
      lsp: lspStatus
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

  return false;
}

module.exports = {
  handleBackendsAdminRoute
};
