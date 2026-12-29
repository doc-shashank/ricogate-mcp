'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const { createTempDir, writeFiles } = require('../helpers/workspace');
const { spawnServerProcess } = require('../helpers/server');
const { writeCliFixtures } = require('../helpers/fixtures');

function isPidAlive(pid) {
  if (!pid || pid <= 0) return false;
  try { process.kill(pid, 0); return true; } catch { return false; }
}

async function waitForPidExit(pid, timeoutMs = 4000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (!isPidAlive(pid)) return true;
    await new Promise(r => setTimeout(r, 50));
  }
  return !isPidAlive(pid);
}

describe('CLI server process E2E smoke tests', () => {
  it('boots via server.js entrypoint, binds port 0, serves dashboard and MCP, writes PID file, and shuts down cleanly', async (t) => {
    const homeDir = createTempDir(t, 'rgmcp-e2e-home-');
    const workDir = createTempDir(t, 'rgmcp-e2e-work-');
    writeFiles(workDir, { 'hello.txt': 'from-e2e-process\n' });

    const token = 'e2e_smoke_master_token_123456';
    const proc = await spawnServerProcess(t, {
      entry: 'server.js',
      args: [workDir, '--port', '0', '--no-tunnel'],
      env: {
        RICOGATE_MCP_HOME: homeDir,
        RICOGATE_MCP_TOKEN: token,
        RICOGATE_MCP_TOKEN_EXPLICIT: '1',
        RICOGATE_MCP_TUNNEL: 'none'
      }
    });

    const { baseUrl, port } = await proc.waitUntilListening();
    assert.ok(port > 0);

    // Dashboard serves HTML with injected version & admin secret
    const dashRes = await fetch(`${baseUrl}/`);
    assert.equal(dashRes.status, 200);
    const html = await dashRes.text();
    assert.equal(html.includes('__RICOGATE_MCP_VERSION__'), false);
    assert.match(html, /<meta name="ricogate-mcp-admin" content="[a-f0-9]{64}">/);

    // PID file records live server PID
    const pidFile = path.join(homeDir, 'server.pid');
    assert.equal(fs.existsSync(pidFile), true);
    const pidRec = JSON.parse(fs.readFileSync(pidFile, 'utf8'));
    assert.equal(pidRec.serverPid, proc.child.pid);

    // MCP tools/call works end-to-end over HTTP
    const rpcRes = await fetch(`${baseUrl}/mcp`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'read_files', arguments: { path: 'hello.txt' } } })
    });
    assert.equal(rpcRes.status, 200);
    const rpcJson = await rpcRes.json();
    assert.equal(rpcJson.result.isError, false);
    assert.match(rpcJson.result.content[0].text, /from-e2e-process/);

    await proc.stop();
    assert.equal(await waitForPidExit(proc.child.pid), true);
  });

  it('terminates spawned child REPL processes when server/index.js shuts down or switches profiles', async (t) => {
    const homeDir = createTempDir(t, 'rgmcp-e2e-repl-home-');
    const workDir = createTempDir(t, 'rgmcp-e2e-repl-work-');
    const fixDir = createTempDir(t, 'rgmcp-e2e-repl-fix-');
    const { replScript } = writeCliFixtures(fixDir);

    const token = 'e2e_repl_master_token_123456';
    const proc = await spawnServerProcess(t, {
      entry: 'server/index.js',
      args: [workDir, '--port', '0', '--no-tunnel'],
      env: {
        RICOGATE_MCP_HOME: homeDir,
        RICOGATE_MCP_TOKEN: token,
        RICOGATE_MCP_TOKEN_EXPLICIT: '1',
        RICOGATE_MCP_TUNNEL: 'none'
      }
    });

    const { baseUrl } = await proc.waitUntilListening();
    const html = await (await fetch(`${baseUrl}/`)).text();
    const adminSecret = html.match(/<meta name="ricogate-mcp-admin" content="([^"]+)">/)?.[1];
    assert.ok(adminSecret);
    const adminHeaders = { 'Content-Type': 'application/json', 'X-Ricogate-Mcp-Admin': adminSecret };

    const customCliId = 'ctm22000001';
    await fetch(`${baseUrl}/api/profiles/save`, {
      method: 'POST',
      headers: adminHeaders,
      body: JSON.stringify({
        profile: {
          id: customCliId, name: 'CLI Sandbox - Fork', description: 'Modified from CLI Sandbox profile', kind: 'cli_restricted', shellPolicy: 'disabled',
          readOnlyOverride: 'inherit', toolPolicy: { mode: 'all_except_disabled', tools: [] },
          cliTools: [{ identifier: 'e2erepl', executablePath: process.execPath, mode: 'repl', defaultArgs: [replScript], promptPattern: '^mock>\\s*$', idleTimeoutMs: 250, exitCommand: 'exit' }]
        }
      })
    });
    await fetch(`${baseUrl}/api/profiles/activate`, {
      method: 'POST',
      headers: adminHeaders,
      body: JSON.stringify({ id: customCliId })
    });

    const callRes = await fetch(`${baseUrl}/call`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
      body: JSON.stringify({ name: 'execute', arguments: { identifier: 'e2erepl', command: 'pid' } })
    });
    assert.equal(callRes.status, 200);
    const replPid = Number(String((await callRes.json()).result || '').match(/PID:(\d+)/)?.[1]);
    assert.ok(replPid > 0 && isPidAlive(replPid));

    // Switching profile must terminate the child REPL OS process
    await fetch(`${baseUrl}/api/profiles/activate`, {
      method: 'POST',
      headers: adminHeaders,
      body: JSON.stringify({ id: 'default' })
    });
    assert.equal(await waitForPidExit(replPid), true, 'Child REPL process must exit on profile switch');

    await proc.stop();
  });

  it('preserves saved Default Workspace primaryRoot when started without an explicit folder argument', async (t) => {
    const homeDir = createTempDir(t, 'rgmcp-e2e-defroot-home-');
    const savedDir = createTempDir(t, 'rgmcp-e2e-defroot-saved-');
    const fallbackDir = createTempDir(t, 'rgmcp-e2e-defroot-fallback-');
    writeFiles(savedDir, { 'marker.txt': 'SAVED_PRIMARY_ROOT_OK\n' });
    writeFiles(fallbackDir, { 'marker.txt': 'WRONG_FALLBACK_ROOT\n' });

    fs.writeFileSync(path.join(homeDir, 'workspaces.json'), JSON.stringify({
      version: 1,
      workspaces: [
        {
          id: 'default',
          name: 'Default Workspace',
          primaryRoot: savedDir,
          extraRoots: []
        }
      ]
    }, null, 2), 'utf8');

    const token = 'e2e_defroot_master_token_123456';
    const proc = await spawnServerProcess(t, {
      entry: 'server/index.js',
      args: ['--port', '0', '--no-tunnel'],
      env: {
        RICOGATE_MCP_HOME: homeDir,
        RICOGATE_MCP_TOKEN: token,
        RICOGATE_MCP_TOKEN_EXPLICIT: '1',
        RICOGATE_MCP_TUNNEL: 'none',
        RICOGATE_MCP_PROJECT: fallbackDir,
        RICOGATE_MCP_PROJECT_EXPLICIT: '0'
      }
    });

    const { baseUrl } = await proc.waitUntilListening();
    const rpcRes = await fetch(`${baseUrl}/mcp`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'read_files', arguments: { path: 'marker.txt' } } })
    });
    assert.equal(rpcRes.status, 200);
    const rpcJson = await rpcRes.json();
    assert.equal(rpcJson.result.isError, false);
    assert.match(rpcJson.result.content[0].text, /SAVED_PRIMARY_ROOT_OK/);

    await proc.stop();
  });

  it('supervises in-place Full Restart over IPC via ricogate-mcp.js and supports status/stop CLI subcommands', async (t) => {
    const net = require('node:net');
    const { spawnSync } = require('node:child_process');
    const homeDir = createTempDir(t, 'rgmcp-e2e-sup-home-');
    const workDir = createTempDir(t, 'rgmcp-e2e-sup-work-');
    writeFiles(workDir, { 'sup.txt': 'SUPERVISOR_OK\n' });

    const freePort = await new Promise((resolve, reject) => {
      const s = net.createServer();
      s.once('error', reject);
      s.listen(0, '127.0.0.1', () => {
        const p = s.address().port;
        s.close(() => resolve(p));
      });
    });

    const token = 'e2e_sup_master_token_123456';
    const proc = await spawnServerProcess(t, {
      entry: 'ricogate-mcp.js',
      args: [workDir, '--port', String(freePort), '--no-tunnel', '--no-open'],
      env: {
        RICOGATE_MCP_HOME: homeDir,
        RICOGATE_MCP_TOKEN: token
      }
    });

    const { baseUrl } = await proc.waitUntilListening();
    const pidFile = path.join(homeDir, 'server.pid');
    assert.equal(fs.existsSync(pidFile), true);
    const pidBefore = JSON.parse(fs.readFileSync(pidFile, 'utf8'));
    assert.equal(pidBefore.supervisorPid, proc.child.pid);
    assert.ok(pidBefore.serverPid > 0 && pidBefore.serverPid !== proc.child.pid);

    // Trigger Full Restart from admin API
    const htmlBefore = await (await fetch(`${baseUrl}/`)).text();
    const adminSecret = htmlBefore.match(/<meta name="ricogate-mcp-admin" content="([^"]+)">/)?.[1];
    assert.ok(adminSecret);

    const restartRes = await fetch(`${baseUrl}/api/restart`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Ricogate-Mcp-Admin': adminSecret },
      body: JSON.stringify({ mode: 'hard' })
    });
    assert.equal(restartRes.status, 200);

    // Wait for supervisor to respawn a NEW serverPid while keeping the SAME supervisorPid
    let pidAfter = null;
    const deadline = Date.now() + 10000;
    while (Date.now() < deadline) {
      try {
        const rec = JSON.parse(fs.readFileSync(pidFile, 'utf8'));
        if (rec && rec.serverPid && rec.serverPid !== pidBefore.serverPid && isPidAlive(rec.serverPid)) {
          const probe = await fetch(`${baseUrl}/`);
          if (probe.ok) {
            pidAfter = rec;
            break;
          }
        }
      } catch {}
      await new Promise(r => setTimeout(r, 100));
    }
    assert.ok(pidAfter, 'Supervisor should respawn a new server process after Full Restart');
    assert.equal(pidAfter.supervisorPid, proc.child.pid, 'Supervisor PID must remain the same across Full Restart');
    assert.notEqual(pidAfter.serverPid, pidBefore.serverPid, 'Server child PID must change after Full Restart');

    // CLI `status` reports running
    const statusRun = spawnSync(process.execPath, [path.resolve(__dirname, '..', '..', 'ricogate-mcp.js'), 'status'], {
      env: { ...process.env, RICOGATE_MCP_HOME: homeDir },
      encoding: 'utf8',
      windowsHide: true
    });
    assert.equal(statusRun.status, 0);
    assert.match(statusRun.stdout, /Ricogate MCP is running/i);

    // CLI `stop` cleanly stops the running supervisor + server
    const stopRun = spawnSync(process.execPath, [path.resolve(__dirname, '..', '..', 'ricogate-mcp.js'), 'stop'], {
      env: { ...process.env, RICOGATE_MCP_HOME: homeDir },
      encoding: 'utf8',
      windowsHide: true
    });
    assert.equal(stopRun.status, 0);
    assert.equal(await waitForPidExit(pidAfter.serverPid, 5000), true, 'Server PID should exit after CLI stop');
    assert.equal(await waitForPidExit(proc.child.pid, 5000), true, 'Supervisor PID should exit after CLI stop');
  });

  it('hands off port to headless standby on dashboard shutdown and respawns server on POST /api/start', async (t) => {
    const net = require('node:net');
    const { spawnSync } = require('node:child_process');
    const homeDir = createTempDir(t, 'rgmcp-e2e-standby-home-');
    const workDir = createTempDir(t, 'rgmcp-e2e-standby-work-');
    writeFiles(workDir, { 'standby-check.txt': 'RESPAWNED_FROM_STANDBY_OK\n' });

    const freePort = await new Promise((resolve, reject) => {
      const s = net.createServer();
      s.once('error', reject);
      s.listen(0, '127.0.0.1', () => {
        const p = s.address().port;
        s.close(() => resolve(p));
      });
    });

    const token = 'e2e_standby_master_token_123456';
    const proc = await spawnServerProcess(t, {
      entry: 'ricogate-mcp.js',
      args: [workDir, '--port', String(freePort), '--no-tunnel', '--no-open'],
      env: {
        RICOGATE_MCP_HOME: homeDir,
        RICOGATE_MCP_TOKEN: token
      }
    });

    t.after(() => {
      try {
        spawnSync(process.execPath, [path.resolve(__dirname, '..', '..', 'ricogate-mcp.js'), 'stop'], {
          env: { ...process.env, RICOGATE_MCP_HOME: homeDir },
          windowsHide: true,
          stdio: 'ignore'
        });
      } catch {}
    });

    const { baseUrl } = await proc.waitUntilListening();
    const htmlBefore = await (await fetch(`${baseUrl}/`)).text();
    const adminSecret = htmlBefore.match(/<meta name="ricogate-mcp-admin" content="([^"]+)">/)?.[1];
    assert.ok(adminSecret);

    // Trigger dashboard shutdown (which hands off port to headless standby)
    const shutRes = await fetch(`${baseUrl}/api/shutdown`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Ricogate-Mcp-Admin': adminSecret },
      body: '{}'
    });
    assert.equal(shutRes.status, 200);
    const shutJson = await shutRes.json();
    assert.equal(shutJson.standby, true);

    // Non-headless supervisor exits cleanly
    assert.equal(await waitForPidExit(proc.child.pid, 5000), true, 'Original non-headless supervisor must exit on shutdown');

    // Wait for standby listener to bind the same port and report { stopped: true }
    let standbyReady = false;
    const standbyDeadline = Date.now() + 8000;
    while (Date.now() < standbyDeadline) {
      try {
        const res = await fetch(`${baseUrl}/api/dashboard`, {
          headers: { 'X-Ricogate-Mcp-Admin': adminSecret }
        });
        if (res.ok) {
          const data = await res.json();
          if (data && data.stopped && data.standby) {
            standbyReady = true;
            break;
          }
        }
      } catch {}
      await new Promise(r => setTimeout(r, 120));
    }
    assert.equal(standbyReady, true, 'Standby listener should bind the port after main server shutdown');

    // Trigger POST /api/start from standby -> respawns real Ricogate MCP server on the same port
    const startRes = await fetch(`${baseUrl}/api/start`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Ricogate-Mcp-Admin': adminSecret },
      body: '{}'
    });
    assert.equal(startRes.status, 200);

    let respawnedOk = false;
    const respawnDeadline = Date.now() + 12000;
    while (Date.now() < respawnDeadline) {
      try {
        const rpcRes = await fetch(`${baseUrl}/mcp`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
          body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'read_files', arguments: { path: 'standby-check.txt' } } })
        });
        if (rpcRes.status === 200) {
          const rpcJson = await rpcRes.json();
          if (rpcJson?.result?.content?.[0]?.text?.includes('RESPAWNED_FROM_STANDBY_OK')) {
            respawnedOk = true;
            break;
          }
        }
      } catch {}
      await new Promise(r => setTimeout(r, 150));
    }
    assert.equal(respawnedOk, true, 'Main Ricogate MCP server should respawn cleanly from standby POST /api/start');

    // Clean up respawned headless server via CLI stop
    const stopRun = spawnSync(process.execPath, [path.resolve(__dirname, '..', '..', 'ricogate-mcp.js'), 'stop'], {
      env: { ...process.env, RICOGATE_MCP_HOME: homeDir },
      encoding: 'utf8',
      windowsHide: true
    });
    assert.equal(stopRun.status, 0);
  });

  it('supports --help/-h and --version/-v CLI flags without booting the server', () => {
    const { spawnSync } = require('node:child_process');
    const cli = path.resolve(__dirname, '..', '..', 'ricogate-mcp.js');
    const pkgVersion = JSON.parse(fs.readFileSync(path.resolve(__dirname, '..', '..', 'package.json'), 'utf8')).version;
    const verRe = new RegExp(`^ricogate-mcp v${pkgVersion.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\b`);
    const verRun = spawnSync(process.execPath, [cli, '--version'], { encoding: 'utf8', windowsHide: true });
    assert.equal(verRun.status, 0);
    assert.match(verRun.stdout, verRe);

    const shortVer = spawnSync(process.execPath, [cli, '-v'], { encoding: 'utf8', windowsHide: true });
    assert.equal(shortVer.status, 0);
    assert.match(shortVer.stdout, verRe);

    const helpRun = spawnSync(process.execPath, [cli, '--help'], { encoding: 'utf8', windowsHide: true });
    assert.equal(helpRun.status, 0);
    assert.match(helpRun.stdout, /Usage:/);
    assert.match(helpRun.stdout, /--port <n>/);
    assert.match(helpRun.stdout, /-v, --version/);
  });
});
