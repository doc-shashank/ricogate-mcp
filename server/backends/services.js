'use strict';

const fs = require('fs');
const path = require('path');
const dns = require('dns');
const http = require('http');
const https = require('https');
const { execFile } = require('child_process');
const { buildSafeChildEnv, isPrivateHost, isLoopbackHost, codedError } = require('../security');
const {
  findSystemBinaryAsync,
  clearBinaryLookupCache,
  isRegularFileAsync
} = require('../tools/shared/process-resolver');

const SERVICE_BINARY_CATALOG = Object.freeze({
  rg: Object.freeze({
    id: 'rg',
    label: 'ripgrep (rg)',
    description: 'Tier-1 content & file search accelerator for search_files and find_files.',
    candidates: ['rg'],
    versionArgs: ['--version']
  }),
  fd: Object.freeze({
    id: 'fd',
    label: 'fd',
    description: 'Fast Rust file finder for find_files (falls back to rg / git / JS).',
    candidates: ['fd', 'fdfind'],
    versionArgs: ['--version']
  }),
  git: Object.freeze({
    id: 'git',
    label: 'Git',
    description: 'Powers git tools and Tier-2 git grep / git ls-files search acceleration.',
    candidates: ['git'],
    versionArgs: ['--version']
  }),
  astGrep: Object.freeze({
    id: 'astGrep',
    label: 'ast-grep (sg)',
    description: 'Optional structural AST symbol accelerator for file_outline.',
    candidates: ['sg', 'ast-grep'],
    versionArgs: ['--version']
  })
});

function getEffectiveBinarySetting(backendStore, workspace, serviceId) {
  const globalEntry = backendStore?.getState?.()?.services?.binaries?.[serviceId] || { enabled: true, customPath: '' };
  const wsEntry = workspace?.backendOverrides?.binaries?.[serviceId] || null;
  const enabled = (wsEntry && typeof wsEntry.enabled === 'boolean') ? wsEntry.enabled : (globalEntry.enabled !== false);
  const customPath = (wsEntry && typeof wsEntry.customPath === 'string' && wsEntry.customPath.trim())
    ? wsEntry.customPath.trim()
    : (globalEntry.customPath || '');
  const overrideScope = (wsEntry && (typeof wsEntry.enabled === 'boolean' || wsEntry.customPath)) ? 'workspace' : 'global';
  return { enabled, customPath, overrideScope };
}

async function resolveServiceBinaryDetailedAsync(backendStore, workspace, serviceId, searchRoot = '') {
  const spec = SERVICE_BINARY_CATALOG[serviceId];
  if (!spec) return { path: '', source: 'missing', enabled: false };
  const { enabled, customPath, overrideScope } = getEffectiveBinarySetting(backendStore, workspace, serviceId);
  if (!enabled) {
    return { path: '', source: 'disabled', enabled: false, customPath, overrideScope };
  }
  if (customPath) {
    if (!/[\r\n\0]/.test(customPath) && path.isAbsolute(customPath) && (await isRegularFileAsync(customPath))) {
      return { path: customPath, source: 'custom', enabled: true, customPath, overrideScope };
    }
    return { path: '', source: 'custom-missing', enabled: true, customPath, overrideScope };
  }
  for (const cand of spec.candidates) {
    const found = await findSystemBinaryAsync(cand, searchRoot || workspace?.projectRoot || '');
    if (found) {
      return { path: found, source: 'path', enabled: true, customPath: '', overrideScope };
    }
  }
  return { path: '', source: 'missing', enabled: true, customPath: '', overrideScope };
}

function probeExecutableVersionAsync(binPath, versionArgs = ['--version'], timeoutMs = 4000) {
  return new Promise((resolve) => {
    execFile(
      binPath,
      versionArgs,
      { shell: false, windowsHide: true, timeout: timeoutMs, maxBuffer: 64 * 1024, env: buildSafeChildEnv() },
      (err, stdout, stderr) => {
        const raw = `${stdout || ''}\n${stderr || ''}`.trim();
        const firstLine = raw.split(/\r?\n/).map(s => s.trim()).find(Boolean) || '';
        if (err) {
          return resolve({ ok: false, version: firstLine, error: err.message || 'Probe failed' });
        }
        resolve({ ok: true, version: firstLine.slice(0, 120), error: '' });
      }
    );
  });
}

async function probeServiceBinaryAsync(backendStore, workspace, serviceId) {
  const spec = SERVICE_BINARY_CATALOG[serviceId];
  if (!spec) return null;
  const resolved = await resolveServiceBinaryDetailedAsync(backendStore, workspace, serviceId, workspace?.projectRoot || '');
  const base = {
    id: spec.id,
    label: spec.label,
    description: spec.description,
    enabled: resolved.enabled,
    customPath: resolved.customPath || '',
    overrideScope: resolved.overrideScope || 'global',
    source: resolved.source,
    path: resolved.path || '',
    available: false,
    version: '',
    error: ''
  };
  if (!resolved.enabled) {
    return base;
  }
  if (!resolved.path) {
    base.error = resolved.source === 'custom-missing'
      ? `Custom binary not found: ${resolved.customPath}`
      : 'Not found on system PATH';
    return base;
  }
  const probe = await probeExecutableVersionAsync(resolved.path, spec.versionArgs);
  base.available = probe.ok;
  base.version = probe.version;
  base.error = probe.error;
  return base;
}

async function validatePublicHttpsTargetAsync(rawUrl) {
  let u;
  try { u = new URL(rawUrl); } catch {
    throw codedError('VALIDATION_ERROR', 'Invalid URL');
  }
  if (u.protocol !== 'https:') {
    throw codedError('SSRF_BLOCKED', 'Only https:// URLs are allowed');
  }
  if (u.username || u.password) {
    throw codedError('SSRF_BLOCKED', 'URLs with embedded credentials are not allowed');
  }
  if (isPrivateHost(u.hostname)) {
    throw codedError('SSRF_BLOCKED', 'Blocked private/internal host');
  }
  let addrs;
  try {
    addrs = await dns.promises.lookup(u.hostname, { all: true });
  } catch (err) {
    throw codedError('DNS_LOOKUP_FAILED', `DNS lookup failed: ${err.message}`);
  }
  if (!addrs || !addrs.length || addrs.some(a => isPrivateHost(a.address))) {
    throw codedError('SSRF_BLOCKED', 'Blocked host resolving to private/internal IP');
  }
  return u;
}

function doHttpRequestAsync(endpointUrl, { method = 'GET', headers = {}, body = null, timeoutMs = 20000, maxBytes = 1024 * 1024, allowLoopback = false } = {}) {
  return new Promise((resolve, reject) => {
    let u;
    try { u = new URL(endpointUrl); } catch {
      return reject(codedError('VALIDATION_ERROR', 'Invalid provider endpoint URL'));
    }
    const isHttp = u.protocol === 'http:';
    const isHttps = u.protocol === 'https:';
    if (!isHttps && !(isHttp && allowLoopback && isLoopbackHost(u.hostname))) {
      return reject(codedError('SSRF_BLOCKED', 'External provider endpoint must use https:// (or opted-in loopback http://)'));
    }
    if (!allowLoopback && isPrivateHost(u.hostname)) {
      return reject(codedError('SSRF_BLOCKED', 'External provider endpoint points to a private/internal host'));
    }
    const bodyBuf = body != null ? Buffer.from(typeof body === 'string' ? body : JSON.stringify(body), 'utf8') : null;
    const reqHeaders = {
      'User-Agent': 'Ricogate-MCP/0.0.30',
      ...headers,
      ...(bodyBuf ? { 'Content-Length': String(bodyBuf.length) } : {})
    };
    const mod = isHttp ? http : https;
    let settled = false;
    const finish = (err, val) => {
      if (settled) return;
      settled = true;
      if (err) reject(err);
      else resolve(val);
    };
    const req = mod.request(endpointUrl, { method, headers: reqHeaders, timeout: timeoutMs }, (res) => {
      const chunks = [];
      let total = 0;
      res.on('data', (d) => {
        const buf = Buffer.isBuffer(d) ? d : Buffer.from(d);
        total += buf.length;
        if (total > maxBytes) {
          req.destroy();
          return finish(codedError('RESPONSE_TOO_LARGE', 'External provider response exceeded size limit'));
        }
        chunks.push(buf);
      });
      res.on('end', () => {
        finish(null, {
          statusCode: res.statusCode || 0,
          contentType: String(res.headers['content-type'] || 'text/markdown'),
          body: Buffer.concat(chunks).toString('utf8')
        });
      });
      res.on('error', (err) => finish(err));
    });
    req.on('timeout', () => {
      req.destroy();
      finish(codedError('FETCH_TIMEOUT', 'External web provider request timed out'));
    });
    req.on('error', (err) => finish(err));
    if (bodyBuf) req.write(bodyBuf);
    req.end();
  });
}

function getEffectiveWebProvider(backendStore, workspace) {
  const globalWp = backendStore?.getState?.()?.services?.webProvider || {
    provider: 'builtin',
    apiKey: '',
    endpointUrl: '',
    authHeader: '',
    allowLoopbackEndpoint: false,
    fallbackToBuiltin: true
  };
  const wsPref = workspace?.backendOverrides?.webProvider || 'inherit';
  const provider = (wsPref && wsPref !== 'inherit') ? wsPref : (globalWp.provider || 'builtin');
  return { ...globalWp, provider, overrideScope: (wsPref && wsPref !== 'inherit') ? 'workspace' : 'global' };
}

async function fetchViaExternalProviderAsync(backendStore, workspace, rawUrl, { onLog = () => {}, requestFn = doHttpRequestAsync, validateTargetFn = validatePublicHttpsTargetAsync } = {}) {
  const cfg = getEffectiveWebProvider(backendStore, workspace);
  if (!cfg.provider || cfg.provider === 'builtin') return null;

  // SECURITY INVARIANT: Always run full SSRF pre-validation on the target URL first
  const targetUrlObj = await validateTargetFn(rawUrl);
  const targetUrl = targetUrlObj.toString();

  try {
    if (cfg.provider === 'jina') {
      const headers = { Accept: 'text/markdown' };
      if (cfg.apiKey) headers.Authorization = `Bearer ${cfg.apiKey}`;
      const res = await requestFn(`https://r.jina.ai/${targetUrl}`, { method: 'GET', headers });
      if (res.statusCode >= 400) throw new Error(`Jina Reader HTTP ${res.statusCode}`);
      return { statusCode: res.statusCode, contentType: 'text/markdown', finalUrl: targetUrl, body: res.body, provider: 'jina' };
    }

    if (cfg.provider === 'firecrawl') {
      if (!cfg.apiKey) throw new Error('Firecrawl API key not configured');
      const res = await requestFn('https://api.firecrawl.dev/v1/scrape', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${cfg.apiKey}` },
        body: { url: targetUrl, formats: ['markdown'] }
      });
      if (res.statusCode >= 400) throw new Error(`Firecrawl HTTP ${res.statusCode}`);
      let bodyText = res.body;
      try {
        const parsed = JSON.parse(res.body);
        bodyText = parsed?.data?.markdown || parsed?.data?.content || parsed?.markdown || res.body;
      } catch {}
      return { statusCode: 200, contentType: 'text/markdown', finalUrl: targetUrl, body: String(bodyText || ''), provider: 'firecrawl' };
    }

    if (cfg.provider === 'tavily') {
      if (!cfg.apiKey) throw new Error('Tavily API key not configured');
      const res = await requestFn('https://api.tavily.com/extract', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${cfg.apiKey}` },
        body: { urls: [targetUrl] }
      });
      if (res.statusCode >= 400) throw new Error(`Tavily HTTP ${res.statusCode}`);
      let bodyText = res.body;
      try {
        const parsed = JSON.parse(res.body);
        const first = Array.isArray(parsed?.results) ? parsed.results[0] : null;
        bodyText = first?.raw_content || first?.content || res.body;
      } catch {}
      return { statusCode: 200, contentType: 'text/markdown', finalUrl: targetUrl, body: String(bodyText || ''), provider: 'tavily' };
    }

    if (cfg.provider === 'custom') {
      if (!cfg.endpointUrl) throw new Error('Custom web provider endpointUrl is not configured');
      const headers = { Accept: 'text/markdown, text/plain, application/json' };
      if (cfg.apiKey) headers.Authorization = `Bearer ${cfg.apiKey}`;
      if (cfg.authHeader) {
        const idx = cfg.authHeader.indexOf(':');
        if (idx > 0) {
          headers[cfg.authHeader.slice(0, idx).trim()] = cfg.authHeader.slice(idx + 1).trim();
        }
      }
      const isTemplate = cfg.endpointUrl.includes('{{url}}');
      const urlToHit = isTemplate
        ? cfg.endpointUrl.replace(/\{\{url\}\}/g, encodeURIComponent(targetUrl))
        : cfg.endpointUrl;
      const res = await requestFn(urlToHit, {
        method: isTemplate ? 'GET' : 'POST',
        headers: isTemplate ? headers : { ...headers, 'Content-Type': 'application/json' },
        body: isTemplate ? null : { url: targetUrl },
        allowLoopback: !!cfg.allowLoopbackEndpoint
      });
      if (res.statusCode >= 400) throw new Error(`Custom provider HTTP ${res.statusCode}`);
      let bodyText = res.body;
      if (/application\/json/i.test(res.contentType)) {
        try {
          const parsed = JSON.parse(res.body);
          bodyText = parsed?.markdown || parsed?.content || parsed?.text || parsed?.data?.markdown || res.body;
        } catch {}
      }
      return { statusCode: 200, contentType: 'text/markdown', finalUrl: targetUrl, body: String(bodyText || ''), provider: 'custom' };
    }
  } catch (err) {
    if (err && (err.code === 'SSRF_BLOCKED' || err.code === 'VALIDATION_ERROR' || err.code === 'DNS_LOOKUP_FAILED')) {
      throw err;
    }
    if (cfg.fallbackToBuiltin !== false) {
      onLog('warn', `Backend web provider "${cfg.provider}" failed (${err.message}); falling back to built-in fetch_url`);
      return null;
    }
    throw codedError('BACKEND_WEB_ERROR', `External web provider "${cfg.provider}" failed: ${err.message}`);
  }
  return null;
}

function createWorkspaceBackendBridge({ backendStore, workspace, onLog = () => {} }) {
  return {
    resolveServiceBinaryAsync: async (serviceId, searchRoot) => {
      const res = await resolveServiceBinaryDetailedAsync(backendStore, workspace, serviceId, searchRoot);
      return res.path || '';
    },
    fetchWebContent: async (rawUrl) => {
      return await fetchViaExternalProviderAsync(backendStore, workspace, rawUrl, { onLog });
    },
    clearBinaryCache: clearBinaryLookupCache
  };
}

module.exports = {
  SERVICE_BINARY_CATALOG,
  getEffectiveBinarySetting,
  resolveServiceBinaryDetailedAsync,
  probeServiceBinaryAsync,
  getEffectiveWebProvider,
  validatePublicHttpsTargetAsync,
  fetchViaExternalProviderAsync,
  createWorkspaceBackendBridge
};
