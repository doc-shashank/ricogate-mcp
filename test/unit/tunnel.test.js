'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { EventEmitter } = require('node:events');

const {
  TAILSCALE_FUNNEL_PORTS,
  parseTailscaleFunnelStatus,
  isCloudflareQuicUdpError,
  isBenignCloudflareStreamCancel,
  extractCloudflareRetryAfter,
  friendlyCloudflareMessage,
  extractCloudflaredSha256,
  createTunnelManager
} = require('../../server/tunnel');
const { createTempDir } = require('../helpers/workspace');

function makeMockProc(pid = 4242) {
  const proc = new EventEmitter();
  proc.pid = pid;
  proc.stdout = new EventEmitter();
  proc.stderr = new EventEmitter();
  proc.killed = false;
  proc.kill = () => { proc.killed = true; };
  return proc;
}

function makeTunnelHarness(t, opts = {}) {
  const homeDir = createTempDir(t, 'rgmcp-tun-unit-');
  const pidFile = path.join(homeDir, 'server.pid');
  let config = { ...(opts.config || {}) };
  const logs = [];
  const stateChanges = [];
  let token = 'persistent_token_123456';

  const mgr = createTunnelManager({
    ricogateMcpHome: homeDir,
    pidFile,
    port: 2107,
    loadConfig: () => config,
    saveConfig: (patch) => { config = { ...config, ...patch }; },
    getProjectRoot: () => homeDir,
    realpathOrAncestor: (p) => p,
    getToken: () => token,
    getIncludeTokenInLink: () => false,
    pushServerLog: (lvl, src, msg) => logs.push({ lvl, src, msg }),
    origConsoleWarn: () => {},
    origConsoleError: () => {},
    onStateChanged: (reason) => stateChanges.push(reason),
    spawnFn: opts.spawnFn,
    spawnSyncFn: opts.spawnSyncFn,
    execFileFn: opts.execFileFn || ((_f, _a, _o, cb) => cb(Object.assign(new Error('mock execFile not configured'), { code: 'ENOENT' }), '', '')),
    ensureCloudflaredFn: opts.ensureCloudflaredFn === undefined ? (async () => '/mock/cloudflared') : opts.ensureCloudflaredFn,
    env: opts.env || {}
  });

  t.after(() => mgr.stopTunnel());
  return { mgr, homeDir, pidFile, logs, stateChanges, getConfig: () => config, getToken: () => token };
}

describe('tunnel error classification', () => {
  it('classifies QUIC/UDP failures and formats actionable messages', () => {
    assert.equal(isCloudflareQuicUdpError('ERR Serve tunnel error error="timeout: no recent network activity"'), true);
    assert.equal(isCloudflareQuicUdpError('ERR Failed to dial a quic connection error="failed to dial to edge with quic"'), true);
    assert.equal(isCloudflareQuicUdpError('failed to dial to edge with quic: wsasendto: unreachable network'), true);
    assert.equal(isCloudflareQuicUdpError('Registered tunnel connection connIndex=0'), false);

    assert.match(friendlyCloudflareMessage('Failed to dial a quic connection'), /HTTP\/2 protocol/);
    assert.match(friendlyCloudflareMessage('wsasendto: unreachable network'), /HTTP\/2 protocol/);
    assert.match(friendlyCloudflareMessage('Serve tunnel error'), /HTTP\/2 protocol/);
    assert.match(friendlyCloudflareMessage('dial tcp 198.41.192.1:7844: i/o timeout'), /internet or firewall/);

    assert.equal(isBenignCloudflareStreamCancel('2026-12-22T06:31:22Z ERR error="stream 121 canceled by remote with error code 0" connIndex=0'), true);
    assert.equal(isBenignCloudflareStreamCancel('2026-12-22T06:31:22Z ERR Request failed error="stream 121 canceled by remote with error code 0"'), true);
    assert.equal(isBenignCloudflareStreamCancel('2026-12-22T06:31:22Z ERR error="stream 121 canceled by remote with error code 2"'), false);

    // Retry-After extraction and rate-limit formatting
    assert.equal(extractCloudflareRetryAfter('429 Too Many Requests; Retry-After: 45'), '45s');
    assert.equal(extractCloudflareRetryAfter('429 Too Many Requests, retry after 2m30s'), '2m 30s');
    assert.equal(extractCloudflareRetryAfter('Retrying in 1m0s'), '1m');
    assert.equal(extractCloudflareRetryAfter('error code: 1015 - please try again in 90 seconds'), '1m 30s');
    assert.match(friendlyCloudflareMessage('429 Too Many Requests; Retry-After: 45'), /retry after 45s/i);
    assert.match(friendlyCloudflareMessage('error code: 1015'), /rate-limited/i);

    // Protocol-aware messaging & download checksum matching & harmless UDP buffer warnings
    assert.doesNotMatch(friendlyCloudflareMessage('Serve tunnel error', { protocol: 'http2' }), /try HTTP\/2/);
    assert.match(friendlyCloudflareMessage('Could not verify SHA-256 checksum for cloudflared-windows-amd64.exe'), /Failed to download cloudflared/);
    assert.equal(
      isCloudflareQuicUdpError('WRN failed to sufficiently increase receive buffer size. See https://github.com/quic-go/quic-go/wiki/UDP-Buffer-Sizes'),
      false
    );
    assert.match(
      friendlyCloudflareMessage('WRN failed to sufficiently increase receive buffer size (UDP-Buffer-Sizes)', { exitedAfterReady: true }),
      /tunnel dropped/i
    );
  });
});

describe('createTunnelManager lifecycle', () => {
  it('captures Cloudflare quick-tunnel URL from stderr, writes PID file, and falls back from QUIC to HTTP/2', async (t) => {
    const spawned = [];
    const spawnFn = (bin, args) => {
      const proc = makeMockProc(5000 + spawned.length);
      spawned.push({ bin, args, proc });
      return proc;
    };

    const { mgr, pidFile } = makeTunnelHarness(t, { spawnFn, env: { RICOGATE_MCP_TUNNEL: 'cloudflare' } });
    await mgr.startTunnel('cloudflare');

    assert.equal(spawned.length, 1);
    assert.deepEqual(spawned[0].args, ['tunnel', '--url', 'http://127.0.0.1:2107']);
    assert.ok(fs.existsSync(pidFile));
    const pidRec = JSON.parse(fs.readFileSync(pidFile, 'utf8'));
    assert.equal(pidRec.tunnelPid, 5000);

    // Emit two QUIC/UDP failures before URL acquisition -> triggers automatic HTTP/2 retry
    spawned[0].proc.stderr.emit('data', 'ERR Failed to dial a quic connection\n');
    spawned[0].proc.stderr.emit('data', 'ERR Serve tunnel error error="timeout"\n');
    await new Promise(r => setImmediate(r));
    await new Promise(r => setImmediate(r));

    assert.equal(spawned[0].proc.killed, true);
    assert.equal(spawned.length, 2);
    assert.ok(spawned[1].args.includes('--protocol') && spawned[1].args.includes('http2'));

    // Second process emits the trycloudflare.com URL
    spawned[1].proc.stderr.emit('data', 'INF |  https://demo-unit-123.trycloudflare.com  |\n');
    assert.equal(mgr.getPublicUrl('cloudflare'), 'https://demo-unit-123.trycloudflare.com');
    assert.equal(mgr.getProviderState('cloudflare').active, true);

    mgr.stopTunnel();
    assert.equal(spawned[1].proc.killed, true);
    mgr.clearPidFile();
    assert.equal(fs.existsSync(pidFile), false);
  });

  it('starts Tailscale Funnel using execFileFn and persists lastFunnelHost', async (t) => {
    const calls = [];
    const execFileFn = (file, args, _opts, cb) => {
      calls.push({ file, args });
      if (args[0] === 'funnel' && args[1] === '--bg') return cb(null, '', '');
      if (args[0] === 'status' && args[1] === '--json') {
        return cb(null, JSON.stringify({ Self: { DNSName: 'mybox.tailnet.ts.net.' } }), '');
      }
      if (args[0] === 'funnel' && args.includes('off')) return cb(null, '', '');
      return cb(new Error('unexpected call'));
    };

    const { mgr, getConfig } = makeTunnelHarness(t, { execFileFn, env: { RICOGATE_MCP_TUNNEL: 'funnel' } });
    await mgr.startTunnel('funnel');

    assert.equal(mgr.getPublicUrl('funnel'), 'https://mybox.tailnet.ts.net');
    assert.equal(getConfig().lastFunnelHost, 'mybox.tailnet.ts.net');

    await mgr.setTunnel('none');
    assert.equal(mgr.getProviderState('funnel').active, false);
    assert.ok(calls.some(c => c.file === 'tailscale' && c.args.includes('off')));
  });

  it('reports error state cleanly when Tailscale CLI is unavailable', async (t) => {
    const execFileFn = (_file, _args, _opts, cb) => cb(Object.assign(new Error('spawn tailscale ENOENT'), { code: 'ENOENT' }), '', '');
    const { mgr } = makeTunnelHarness(t, { execFileFn, env: { RICOGATE_MCP_TUNNEL: 'none' } });

    await mgr.startTunnel('funnel');
    const st = mgr.getProviderState('funnel');
    assert.equal(st.active, false);
    assert.equal(st.url, '');
    assert.equal(st.severity, 'error');
    assert.equal(st.errorCode, 'TAILSCALE_NOT_INSTALLED');
    assert.match(st.error, /Tailscale is not installed/i);
    assert.equal(st.error.includes('ENOENT'), false);
  });

  it('findSystemTailscale ignores binaries inside projectRoot and accepts safe PATH binaries', (t) => {
    const safeBinDir = createTempDir(t, 'rgmcp-ts-safepath-');
    const projDir = createTempDir(t, 'rgmcp-ts-proj-');
    const exeName = process.platform === 'win32' ? 'tailscale.exe' : 'tailscale';
    const safeBin = path.join(safeBinDir, exeName);
    const hijackBin = path.join(projDir, exeName);
    fs.writeFileSync(safeBin, 'stub');
    fs.writeFileSync(hijackBin, 'stub');

    const homeDir = createTempDir(t, 'rgmcp-ts-home-');
    const mgr = createTunnelManager({
      ricogateMcpHome: homeDir,
      pidFile: path.join(homeDir, 'server.pid'),
      port: 2107,
      loadConfig: () => ({}),
      saveConfig: () => {},
      getProjectRoot: () => projDir,
      realpathOrAncestor: (p) => p,
      getToken: () => 'persistent_token_123456',
      getIncludeTokenInLink: () => false,
      pushServerLog: () => {},
      origConsoleWarn: () => {},
      origConsoleError: () => {},
      env: { RICOGATE_MCP_TUNNEL: 'none', PATH: `${projDir}${path.delimiter}${safeBinDir}` }
    });
    t.after(() => mgr.stopTunnel());

    const found = mgr.findSystemTailscale();
    assert.equal(fs.realpathSync(found).toLowerCase(), fs.realpathSync(safeBin).toLowerCase());
  });

  it('extractCloudflaredSha256 parses GitHub release asset digests and release-body checksums', () => {
    const shaA = 'a'.repeat(64);
    const shaB = 'b'.repeat(64);
    const shaC = 'c'.repeat(64);

    assert.deepEqual(
      extractCloudflaredSha256({
        assets: [{ name: 'cloudflared-linux-amd64', browser_download_url: 'https://example.com/cf', digest: `sha256:${shaA.toUpperCase()}` }]
      }, 'cloudflared-linux-amd64'),
      { url: 'https://example.com/cf', sha256: shaA }
    );

    assert.deepEqual(
      extractCloudflaredSha256({
        assets: [{ name: 'cloudflared-windows-amd64.exe', browser_download_url: 'https://example.com/cf.exe' }],
        body: `Checksums:\ncloudflared-windows-amd64.exe: ${shaB}\n`
      }, 'cloudflared-windows-amd64.exe'),
      { url: 'https://example.com/cf.exe', sha256: shaB }
    );

    assert.deepEqual(
      extractCloudflaredSha256({
        body: `${shaC}  cloudflared-darwin-arm64.tgz\n`
      }, 'cloudflared-darwin-arm64.tgz'),
      { url: '', sha256: shaC }
    );

    assert.deepEqual(extractCloudflaredSha256({ body: 'no hashes here' }, 'cloudflared-linux-amd64'), { url: '', sha256: '' });
  });

  it('findSystemCloudflared ignores binaries inside projectRoot and accepts safe PATH binaries', (t) => {
    const safeBinDir = createTempDir(t, 'rgmcp-cf-safepath-');
    const projDir = createTempDir(t, 'rgmcp-cf-proj-');
    const exeName = process.platform === 'win32' ? 'cloudflared.exe' : 'cloudflared';
    const stubPayload = Buffer.alloc(120 * 1024, 0x41);

    const safeBin = path.join(safeBinDir, exeName);
    const hijackBin = path.join(projDir, exeName);
    fs.writeFileSync(safeBin, stubPayload);
    fs.writeFileSync(hijackBin, stubPayload);

    const probed = [];
    const homeDir = createTempDir(t, 'rgmcp-cf-home-');
    const mgr = createTunnelManager({
      ricogateMcpHome: homeDir,
      pidFile: path.join(homeDir, 'server.pid'),
      port: 2107,
      loadConfig: () => ({}),
      saveConfig: () => {},
      getProjectRoot: () => projDir,
      realpathOrAncestor: (p) => p,
      getToken: () => 'persistent_token_123456',
      getIncludeTokenInLink: () => false,
      pushServerLog: () => {},
      origConsoleWarn: () => {},
      origConsoleError: () => {},
      spawnSyncFn: (bin) => {
        probed.push(bin);
        return { status: 0 };
      },
      env: { RICOGATE_MCP_TUNNEL: 'none', PATH: `${projDir}${path.delimiter}${safeBinDir}` }
    });
    t.after(() => mgr.stopTunnel());

    const found = mgr.findSystemCloudflared();
    assert.equal(fs.realpathSync(found).toLowerCase(), fs.realpathSync(safeBin).toLowerCase());
    assert.equal(probed.some(p => p.toLowerCase().includes(path.basename(projDir).toLowerCase())), false);
  });

  it('supports protocol switch, dual sync, and downgrades benign error code 0 stream cancels to info', async (t) => {
    const spawned = [];
    const spawnFn = (bin, args) => {
      const proc = makeMockProc(6000 + spawned.length);
      spawned.push({ bin, args, proc });
      return proc;
    };
    const execFileFn = (_file, args, _opts, cb) => {
      if (args[0] === 'funnel' && args[1] === '--bg') return cb(null, '', '');
      if (args[0] === 'status' && args[1] === '--json') {
        return cb(null, JSON.stringify({ Self: { DNSName: 'dual.tailnet.ts.net.' } }), '');
      }
      if (args[0] === 'funnel' && args.includes('off')) return cb(null, '', '');
      return cb(null, '', '');
    };

    const { mgr, logs, getToken, getConfig } = makeTunnelHarness(t, {
      spawnFn,
      execFileFn,
      env: { RICOGATE_MCP_TUNNEL: 'none' }
    });

    await mgr.startProvider('cloudflare');
    assert.equal(getToken(), 'persistent_token_123456');

    // Benign remote stream cancel with error code 0 must log as info (not error)
    spawned[0].proc.stderr.emit('data', '2026-12-22T06:31:22Z ERR Request failed error="stream 121 canceled by remote with error code 0" connIndex=0\n');
    const cancelLog = logs.find(l => l.msg.includes('stream 121 canceled by remote with error code 0'));
    assert.ok(cancelLog, 'Expected stream cancel line to be logged');
    assert.equal(cancelLog.lvl, 'info');

    // Switching protocol to http2 persists config and reconnects active provider
    await mgr.setCloudflareProtocol('http2');
    assert.equal(getConfig().cloudflareProtocol, 'http2');
    assert.equal(spawned.length, 2);
    assert.ok(spawned[1].args.includes('http2'));

    // Dual sync enables both cloudflare and funnel simultaneously
    await mgr.syncProviders(['cloudflare', 'funnel']);
    assert.equal(mgr.getTunnelMode(), 'both');
    assert.equal(mgr.getPublicUrl('funnel'), 'https://dual.tailnet.ts.net');

    await mgr.stopProvider('cloudflare');
    assert.equal(getToken(), 'persistent_token_123456');
  });

  it('fails closed when tailscale funnel --bg exits non-zero even if tailscale status --json returns a valid DNSName', async (t) => {
    const execFileFn = (_file, args, _opts, cb) => {
      if (args[0] === 'funnel' && args[1] === '--bg') {
        const err = new Error('Command failed');
        err.stderr = 'Funnel not enabled on tailnet';
        return cb(err, '', 'Funnel not enabled on tailnet');
      }
      if (args[0] === 'status' && args[1] === '--json') {
        return cb(null, JSON.stringify({ Self: { DNSName: 'dead-funnel.tailnet.ts.net.' } }), '');
      }
      return cb(null, '', '');
    };

    const { mgr } = makeTunnelHarness(t, { execFileFn, env: { RICOGATE_MCP_TUNNEL: 'none' } });
    await mgr.startTunnel('funnel');

    const st = mgr.getProviderState('funnel');
    assert.equal(st.active, false);
    assert.equal(st.url, '');
    assert.equal(st.severity, 'error');
    assert.equal(st.errorCode, 'FUNNEL_FAILED');
    assert.match(st.error, /Funnel not enabled on tailnet/);
    assert.equal(mgr.getPublicUrl('funnel'), '');
  });

  it('marks Cloudflare tunnel inactive on launch failure, process error, and unexpected exit (before or after ready)', async (t) => {
    // 1. ensureCloudflaredFn rejection fails closed
    const { mgr: mgrFail } = makeTunnelHarness(t, {
      ensureCloudflaredFn: async () => { throw new Error('download failed'); },
      env: { RICOGATE_MCP_TUNNEL: 'none' }
    });
    await assert.rejects(() => mgrFail.startProvider('cloudflare'), /download failed/);
    assert.equal(mgrFail.getProviderState('cloudflare').active, false);

    // 2. Process error marks inactive
    let proc1;
    const { mgr: mgrErr } = makeTunnelHarness(t, {
      spawnFn: () => { proc1 = makeMockProc(7001); return proc1; },
      env: { RICOGATE_MCP_TUNNEL: 'none' }
    });
    await mgrErr.startProvider('cloudflare');
    assert.equal(mgrErr.getProviderState('cloudflare').active, true);
    proc1.emit('error', new Error('ENOENT'));
    assert.equal(mgrErr.getProviderState('cloudflare').active, false);
    assert.equal(mgrErr.getActiveProviders().includes('cloudflare'), false);

    // 3. Process exit after becoming ready clears url AND marks inactive
    let proc2;
    const { mgr: mgrExit } = makeTunnelHarness(t, {
      spawnFn: () => { proc2 = makeMockProc(7002); return proc2; },
      env: { RICOGATE_MCP_TUNNEL: 'none' }
    });
    await mgrExit.startProvider('cloudflare');
    proc2.stderr.emit('data', 'https://live-drop-test.trycloudflare.com\n');
    assert.equal(mgrExit.getProviderState('cloudflare').active, true);
    assert.equal(mgrExit.getProviderState('cloudflare').url, 'https://live-drop-test.trycloudflare.com');
    proc2.emit('exit', 1, null);
    assert.equal(mgrExit.getProviderState('cloudflare').active, false);
    assert.equal(mgrExit.getProviderState('cloudflare').url, '');
    assert.equal(mgrExit.getActiveProviders().includes('cloudflare'), false);
  });

  it('surfaces live Cloudflare 429 Retry-After, preserves it across trailing warnings, and avoids stale startup warning misclassification', async (t) => {
    let proc1;
    const { mgr } = makeTunnelHarness(t, {
      spawnFn: () => { proc1 = makeMockProc(7101); return proc1; },
      env: { RICOGATE_MCP_TUNNEL: 'none' }
    });
    await mgr.startProvider('cloudflare');

    // Harmless UDP buffer warning followed by 429 + Retry-After + trailing generic warning
    proc1.stderr.emit('data', 'WRN failed to sufficiently increase receive buffer size (see quic-go/wiki/UDP-Buffer-Sizes)\n');
    proc1.stderr.emit('data', 'ERR failed to request quick Tunnel: status 429 Too Many Requests (Retry-After: 90)\n');
    assert.equal(mgr.getProviderState('cloudflare').severity, 'warn');
    assert.match(mgr.getProviderState('cloudflare').error, /retry after 1m 30s/i);

    // Trailing WRN should NOT overwrite the 429 + Retry-After diagnosis on exit
    proc1.stderr.emit('data', 'WRN Thank you for trying Cloudflare Tunnel.\n');
    proc1.emit('exit', 1, null);
    const st1 = mgr.getProviderState('cloudflare');
    assert.equal(st1.active, false);
    assert.equal(st1.severity, 'error');
    assert.match(st1.error, /retry after 1m 30s/i);

    // Next start: harmless startup UDP warning + ready + transient origin refusal -> clears on Registered tunnel connection, and clean drop reports tunnel dropped
    let proc2;
    const { mgr: mgr2 } = makeTunnelHarness(t, {
      spawnFn: () => { proc2 = makeMockProc(7102); return proc2; },
      env: { RICOGATE_MCP_TUNNEL: 'none' }
    });
    await mgr2.startProvider('cloudflare');
    // Live DNS/network startup warning surfaces before URL acquisition, then clears once ready
    proc2.stderr.emit('data', 'ERR dial tcp: lookup api.trycloudflare.com: no such host\n');
    assert.equal(mgr2.getProviderState('cloudflare').severity, 'warn');
    assert.match(mgr2.getProviderState('cloudflare').error, /internet or firewall/i);
    proc2.stderr.emit('data', 'WRN failed to sufficiently increase receive buffer size (see quic-go/wiki/UDP-Buffer-Sizes)\n');
    proc2.stderr.emit('data', 'INF | https://clean-drop-test.trycloudflare.com |\n');
    assert.equal(mgr2.getProviderState('cloudflare').error, '');
    proc2.stderr.emit('data', 'ERR Unable to reach the origin service: dial tcp 127.0.0.1:2107: connect: connection refused\n');
    assert.equal(mgr2.getProviderState('cloudflare').severity, 'error');
    proc2.stderr.emit('data', 'INF Registered tunnel connection connIndex=0\n');
    assert.equal(mgr2.getProviderState('cloudflare').error, '');

    proc2.emit('exit', 1, null);
    assert.match(mgr2.getProviderState('cloudflare').error, /tunnel dropped/i);
  });

  it('auto-selects next free Tailscale Funnel port, guards occupied/all-occupied conflicts, and detects external snatching', async (t) => {
    assert.deepEqual(TAILSCALE_FUNNEL_PORTS, [443, 8443, 10000]);

    // 1. parseTailscaleFunnelStatus distinguishes self vs other vs free ports
    const parsed = parseTailscaleFunnelStatus({
      Web: {
        'loq.tailnet.ts.net:443': { Handlers: { '/': { Proxy: 'http://127.0.0.1:2077' } } },
        'loq.tailnet.ts.net:8443': { Handlers: { '/': { Proxy: 'http://127.0.0.1:2107' } } }
      },
      AllowFunnel: { 'loq.tailnet.ts.net:443': true, 'loq.tailnet.ts.net:8443': true }
    }, 2107);
    assert.equal(parsed.known, true);
    assert.equal(parsed.dnsName, 'loq.tailnet.ts.net');
    assert.equal(parsed.ports.find(p => p.port === 443).state, 'other');
    assert.equal(parsed.ports.find(p => p.port === 8443).state, 'self');
    assert.equal(parsed.ports.find(p => p.port === 10000).state, 'free');

    // 2. Auto port selection skips occupied 443 and claims 8443
    let funnelStatusJson = {
      Web: { 'mybox.tailnet.ts.net:443': { Handlers: { '/': { Proxy: 'http://127.0.0.1:2077' } } } },
      AllowFunnel: { 'mybox.tailnet.ts.net:443': true }
    };
    const tsCalls = [];
    const execFileFn = (_file, args, _opts, cb) => {
      tsCalls.push(args);
      if (args[0] === 'funnel' && args[1] === 'status') {
        return cb(null, JSON.stringify(funnelStatusJson), '');
      }
      if (args[0] === 'funnel' && args[1] === '--bg') {
        const httpsArg = args.find(a => a.startsWith('--https='));
        const boundP = httpsArg ? Number(httpsArg.split('=')[1]) : 443;
        const targetPort = Number(args[args.length - 1]);
        funnelStatusJson.Web[`mybox.tailnet.ts.net:${boundP}`] = { Handlers: { '/': { Proxy: `http://127.0.0.1:${targetPort}` } } };
        funnelStatusJson.AllowFunnel[`mybox.tailnet.ts.net:${boundP}`] = true;
        return cb(null, '', '');
      }
      if (args[0] === 'status' && args[1] === '--json') {
        return cb(null, JSON.stringify({ Self: { DNSName: 'mybox.tailnet.ts.net.' } }), '');
      }
      if (args[0] === 'funnel' && args.includes('off')) {
        return cb(null, '', '');
      }
      return cb(new Error('unexpected args: ' + args.join(' ')));
    };

    const { mgr } = makeTunnelHarness(t, { execFileFn, env: { RICOGATE_MCP_TUNNEL: 'none' } });
    const startRes = await mgr.startProvider('funnel');
    assert.equal(startRes.ok, true);
    assert.equal(startRes.port, 8443);
    assert.equal(mgr.getPublicUrl('funnel'), 'https://mybox.tailnet.ts.net:8443');
    assert.equal(mgr.getProviderState('funnel').funnelPort, 8443);

    // 3. Selecting occupied port 443 without allowInterrupt returns FUNNEL_PORT_OCCUPIED without overwriting
    const conflictRes = await mgr.setTailscaleFunnelPort(443, { allowInterrupt: false });
    assert.equal(conflictRes.ok, false);
    assert.equal(conflictRes.code, 'FUNNEL_PORT_OCCUPIED');
    assert.equal(conflictRes.port, 443);
    assert.equal(mgr.getProviderState('funnel').funnelPort, 8443);

    // 4. External takeover of 8443 is detected by checkFunnelOwnership() -> sets FUNNEL_SNATCHED + alert
    funnelStatusJson.Web['mybox.tailnet.ts.net:8443'] = { Handlers: { '/': { Proxy: 'http://127.0.0.1:9999' } } };
    const watchRes = await mgr.checkFunnelOwnership();
    assert.equal(watchRes.snatched, true);
    assert.equal(watchRes.alert.port, 8443);
    assert.equal(watchRes.alert.reason, 'replaced');
    assert.equal(mgr.getProviderState('funnel').active, false);
    assert.equal(mgr.getProviderState('funnel').errorCode, 'FUNNEL_SNATCHED');
    assert.ok(mgr.getProviderState('funnel').snatched);
    mgr.acknowledgeFunnelAlert('snatched');
    assert.equal(mgr.getProviderState('funnel').snatched, null);

    // 5. When all 3 ports (443, 8443, 10000) are occupied by others, auto-start returns FUNNEL_ALL_PORTS_OCCUPIED until allowInterrupt: true
    funnelStatusJson = {
      Web: {
        'mybox.tailnet.ts.net:443': { Handlers: { '/': { Proxy: 'http://127.0.0.1:2077' } } },
        'mybox.tailnet.ts.net:8443': { Handlers: { '/': { Proxy: 'http://127.0.0.1:3000' } } },
        'mybox.tailnet.ts.net:10000': { Handlers: { '/': { Proxy: 'http://127.0.0.1:4000' } } }
      },
      AllowFunnel: {
        'mybox.tailnet.ts.net:443': true,
        'mybox.tailnet.ts.net:8443': true,
        'mybox.tailnet.ts.net:10000': true
      }
    };
    const allOcc = await mgr.startProvider('funnel');
    assert.equal(allOcc.ok, false);
    assert.equal(allOcc.code, 'FUNNEL_ALL_PORTS_OCCUPIED');
    assert.ok(mgr.getProviderState('funnel').allOccupied);

    const forced = await mgr.startProvider('funnel', { allowInterrupt: true });
    assert.equal(forced.ok, true);
    assert.equal(forced.port, 443);
    assert.equal(mgr.getPublicUrl('funnel'), 'https://mybox.tailnet.ts.net');

    // 6. Manual pinned port snatch includes configuredPort and does not silently shift away; starting on an occupied manual port sets portConflict alert
    await mgr.setTailscaleFunnelPort(10000, { allowInterrupt: true });
    assert.equal(mgr.getTailscaleFunnelPort(), 10000);
    assert.equal(mgr.getActiveFunnelPort(), 10000);
    funnelStatusJson.Web['mybox.tailnet.ts.net:10000'] = { Handlers: { '/': { Proxy: 'http://127.0.0.1:7777' } } };
    const manualSnatch = await mgr.checkFunnelOwnership();
    assert.equal(manualSnatch.snatched, true);
    assert.equal(manualSnatch.alert.port, 10000);
    assert.equal(manualSnatch.alert.configuredPort, 10000);
    assert.equal(mgr.getActiveFunnelPort(), null);
    assert.equal(mgr.getTailscaleFunnelPort(), 10000);

    const manualConflictStart = await mgr.startProvider('funnel');
    assert.equal(manualConflictStart.ok, false);
    assert.equal(manualConflictStart.code, 'FUNNEL_PORT_OCCUPIED');
    assert.ok(mgr.getProviderState('funnel').portConflict);
    assert.equal(mgr.getProviderState('funnel').portConflict.port, 10000);
    mgr.acknowledgeFunnelAlert('portConflict');
    assert.equal(mgr.getProviderState('funnel').portConflict, null);
  });

  it('treats empty funnel status output as unknown and debounces transient disabled misses', async (t) => {
    const emptyParsed = parseTailscaleFunnelStatus('', 2107);
    assert.equal(emptyParsed.known, false);

    let funnelStatusJson = {
      Web: { 'mybox.tailnet.ts.net:443': { Handlers: { '/': { Proxy: 'http://127.0.0.1:2107' } } } },
      AllowFunnel: { 'mybox.tailnet.ts.net:443': true }
    };
    const execFileFn = (_file, args, _opts, cb) => {
      if (args[0] === 'funnel' && args[1] === 'status') {
        return cb(null, JSON.stringify(funnelStatusJson), '');
      }
      if (args[0] === 'funnel' && args[1] === '--bg') return cb(null, '', '');
      if (args[0] === 'status' && args[1] === '--json') {
        return cb(null, JSON.stringify({ Self: { DNSName: 'mybox.tailnet.ts.net.' } }), '');
      }
      if (args[0] === 'funnel' && args.includes('off')) return cb(null, '', '');
      return cb(new Error('unexpected args: ' + args.join(' ')));
    };

    const { mgr } = makeTunnelHarness(t, { execFileFn, env: { RICOGATE_MCP_TUNNEL: 'none' } });
    const started = await mgr.startProvider('funnel');
    assert.equal(started.ok, true);

    // Transient empty Funnel table (e.g. daemon reload) must not disconnect on 1st or 2nd miss
    funnelStatusJson = { Web: {}, AllowFunnel: {} };
    const miss1 = await mgr.checkFunnelOwnership();
    assert.equal(miss1.snatched, false);
    assert.equal(miss1.transient, true);
    const miss2 = await mgr.checkFunnelOwnership();
    assert.equal(miss2.snatched, false);
    assert.equal(miss2.transient, true);
    assert.equal(mgr.getProviderState('funnel').active, true);

    // 3rd consecutive miss confirms disabled
    const miss3 = await mgr.checkFunnelOwnership();
    assert.equal(miss3.snatched, true);
    assert.equal(miss3.alert.reason, 'disabled');
    assert.equal(mgr.getProviderState('funnel').active, false);
  });

  it('reports and uninstalls managed cloudflared binary when present on disk', async (t) => {
    const { mgr, homeDir } = makeTunnelHarness(t, { env: { RICOGATE_MCP_TUNNEL: 'none' } });
    assert.equal(mgr.getManagedCloudflaredStatus().managedInstalled, false);
    const binDir = path.join(homeDir, 'bin');
    fs.mkdirSync(binDir, { recursive: true });
    const cfName = process.platform === 'win32' ? 'cloudflared.exe' : 'cloudflared';
    const cfPath = path.join(binDir, cfName);
    fs.writeFileSync(cfPath, 'stub-binary');
    const st = mgr.getManagedCloudflaredStatus();
    assert.equal(st.managedInstalled, true);
    assert.equal(st.path, cfPath);
    const rmRes = await mgr.uninstallManagedCloudflaredAsync();
    assert.equal(rmRes.removed, true);
    assert.equal(fs.existsSync(cfPath), false);
    assert.equal(mgr.getManagedCloudflaredStatus().managedInstalled, false);
  });
});
