'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');

const { createBackendStore } = require('../../server/backends/backend-store');
const {
  resolveServiceBinaryDetailedAsync,
  fetchViaExternalProviderAsync
} = require('../../server/backends/services');
const { createTempDir } = require('../helpers/workspace');
const { assertRejectsCode } = require('../helpers/assertions');

describe('Backend Services store, secret redaction, and Tier-2 SSRF + fallback', () => {
  it('persists backends.json, registers secrets for redaction, and masks keys in public state', (t) => {
    const home = createTempDir(t, 'rgmcp-be-home-');
    const redactedSecrets = [];
    const store = createBackendStore({
      ricogateMcpHome: home,
      registerRedactSecret: (s) => redactedSecrets.push(s)
    });

    store.updateGlobalServices({
      binaries: { rg: { enabled: false } },
      webProvider: {
        provider: 'firecrawl',
        apiKey: 'fc_super_secret_key_9876',
        fallbackToBuiltin: true
      }
    });

    assert.ok(fs.existsSync(store.filePath));
    assert.ok(redactedSecrets.includes('fc_super_secret_key_9876'));

    const pub = store.getPublicState();
    assert.equal(pub.services.binaries.rg.enabled, false);
    assert.equal(pub.services.webProvider.provider, 'firecrawl');
    assert.equal(pub.services.webProvider.hasApiKey, true);
    assert.equal(pub.services.webProvider.apiKeyHint, '••••9876');
    assert.equal(JSON.stringify(pub).includes('fc_super_secret_key_9876'), false);

    // Reload from disk verifies persistence & re-registration
    const reloadedSecrets = [];
    const store2 = createBackendStore({
      ricogateMcpHome: home,
      registerRedactSecret: (s) => reloadedSecrets.push(s)
    });
    assert.equal(store2.getState().services.binaries.rg.enabled, false);
    assert.equal(store2.getState().services.webProvider.apiKey, 'fc_super_secret_key_9876');
    assert.ok(reloadedSecrets.includes('fc_super_secret_key_9876'));
  });

  it('respects workspace binary overrides and disables resolution cleanly when toggled off', async (t) => {
    const home = createTempDir(t, 'rgmcp-be-bin-');
    const store = createBackendStore({ ricogateMcpHome: home });
    const ws = {
      projectRoot: home,
      backendOverrides: {
        binaries: { rg: { enabled: false } },
        webProvider: 'inherit'
      }
    };
    const res = await resolveServiceBinaryDetailedAsync(store, ws, 'rg', home);
    assert.equal(res.enabled, false);
    assert.equal(res.source, 'disabled');
    assert.equal(res.path, '');
  });

  it('blocks private/SSRF targets before calling Tier-2 web provider and falls back cleanly on provider errors', async (t) => {
    const home = createTempDir(t, 'rgmcp-be-web-');
    const store = createBackendStore({ ricogateMcpHome: home });
    store.updateGlobalServices({
      webProvider: {
        provider: 'jina',
        apiKey: 'jina_key_123456',
        fallbackToBuiltin: true
      }
    });

    let externalCalled = false;
    await assertRejectsCode(
      () => fetchViaExternalProviderAsync(store, { backendOverrides: { webProvider: 'inherit' } }, 'https://127.0.0.1/secret', {
        requestFn: async () => { externalCalled = true; return { statusCode: 200, contentType: 'text/markdown', body: 'ok' }; }
      }),
      'SSRF_BLOCKED'
    );
    assert.equal(externalCalled, false, 'External provider must never be called for private/loopback targets');

    // Public target with mocked DNS validation + failing provider -> returns null (graceful fallback)
    const warnings = [];
    const fallbackRes = await fetchViaExternalProviderAsync(
      store,
      { backendOverrides: { webProvider: 'inherit' } },
      'https://example.com/docs',
      {
        validateTargetFn: async (u) => new URL(u),
        requestFn: async () => ({ statusCode: 502, contentType: 'text/plain', body: 'Bad Gateway' }),
        onLog: (lvl, msg) => warnings.push({ lvl, msg })
      }
    );
    assert.equal(fallbackRes, null);
    assert.ok(warnings.some(w => w.lvl === 'warn' && /falling back/i.test(w.msg)));

    // Successful provider response returns markdown with provider tag
    const okRes = await fetchViaExternalProviderAsync(
      store,
      { backendOverrides: { webProvider: 'inherit' } },
      'https://example.com/docs',
      {
        validateTargetFn: async (u) => new URL(u),
        requestFn: async () => ({ statusCode: 200, contentType: 'text/markdown', body: '# Hello Docs' })
      }
    );
    assert.equal(okRes.provider, 'jina');
    assert.equal(okRes.body, '# Hello Docs');
  });
});
