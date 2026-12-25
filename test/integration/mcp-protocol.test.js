'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const { startTestServer } = require('../helpers/server');
const { createGitRepo, createTempDir, writeFiles } = require('../helpers/workspace');
const { assertMcpToolOk, assertMcpToolError, assertNoHostPathLeak, assertNoSecretLeak } = require('../helpers/assertions');
const { requireCapability } = require('../helpers/capabilities');

describe('MCP protocol validation, sessions, prompts/resources, idempotency, and streaming (in-process)', () => {
  it('validates initialize protocolVersion and enforces Mcp-Session-Id lifecycle', async (t) => {
    const app = await startTestServer(t);

    const badVer = await app.mcp('initialize', { protocolVersion: '1999-01-01' });
    assert.equal(badVer.status, 200);
    assert.equal(badVer.data.error.code, -32602);
    assert.equal(badVer.headers.get('mcp-session-id'), null);

    const missingParams = await app.mcp('initialize', undefined, { rawBody: { jsonrpc: '2.0', id: 2, method: 'initialize' } });
    assert.equal(missingParams.data.error.code, -32602);

    const goodInit = await app.mcp('initialize', { protocolVersion: '2025-03-26' });
    assert.equal(goodInit.data.result.protocolVersion, '2025-03-26');
    const sid = goodInit.headers.get('mcp-session-id');
    assert.ok(sid && sid.length >= 16);

    assert.equal((await app.mcp('tools/list', {}, { sessionId: sid })).status, 200);

    const bogus = await app.mcp('tools/list', {}, { sessionId: 'bogus_sid_xyz' });
    assert.equal(bogus.status, 404);
    assert.equal(bogus.data.error.code, -32001);

    assert.equal((await fetch(`${app.baseUrl}/mcp`, {
      method: 'DELETE',
      headers: { Authorization: `Bearer ${app.masterToken}`, 'Mcp-Session-Id': 'bogus_sid_xyz' }
    })).status, 404);

    assert.equal((await fetch(`${app.baseUrl}/mcp`, {
      method: 'DELETE',
      headers: { Authorization: `Bearer ${app.masterToken}`, 'Mcp-Session-Id': sid }
    })).status, 200);

    assert.equal((await app.mcp('ping', {}, { sessionId: sid })).status, 404);
  });

  it('hardens schema validation, isError semantics, secret-free move hints, embedded credential redaction, and invalid /messages sessionId', async (t) => {
    const app = await startTestServer(t, {
      enableShell: true,
      files: {
        'package.json': JSON.stringify({ name: 'proto-test', version: '1.0.0' }),
        'safe_sibling.txt': 'safe content\n',
        '.env': 'SECRET_KEY=top_secret\n',
        'private.key': 'KEYDATA\n'
      }
    });

    assert.equal((await app.mcp('tools/list', { unknown: true })).data.error.code, -32602);

    // Type coercion & unexpected args
    assertMcpToolError(await app.mcp('tools/call', { name: 'read_files', arguments: { path: ['package.json'] } }), /expected string/);
    assertMcpToolError(await app.mcp('tools/call', { name: 'git', arguments: { action: 'status', foo: 'bar' } }), /Unexpected argument/);

    // Partial vs total read_files failure
    const rfPartial = assertMcpToolOk(await app.mcp('tools/call', { name: 'read_files', arguments: { paths: ['package.json', 'missing.txt'] } }));
    assertNoHostPathLeak(rfPartial, [app.workDir]);
    assertMcpToolError(await app.mcp('tools/call', { name: 'read_files', arguments: { paths: ['m1.txt', 'm2.txt'] } }));

    // Non-zero command exit code -> isError: true
    assertMcpToolError(await app.mcp('tools/call', { name: 'execute_command', arguments: { command: `"${process.execPath}" -e "process.exit(7)"` } }), /Exit code: 7/);

    // Invalid numeric/empty bounds
    assertMcpToolError(await app.mcp('tools/call', { name: 'execute_command', arguments: { command: '   ' } }));
    assertMcpToolError(await app.mcp('tools/call', { name: 'execute_command', arguments: { command: 'echo hi', timeout_ms: -10 } }));
    assertMcpToolError(await app.mcp('tools/call', { name: 'find_files', arguments: { pattern: '*.txt', limit: 0 } }));
    assertMcpToolError(await app.mcp('tools/call', { name: 'list_directory', arguments: { depth: -1 } }));
    assertMcpToolError(await app.mcp('tools/call', { name: 'list_directory', arguments: { depth: 99 } }));
    assertMcpToolError(await app.mcp('tools/call', { name: 'write_files', arguments: { files: [] } }));
    assertMcpToolError(await app.mcp('tools/call', { name: 'edit_files', arguments: { edits: [] } }));

    // fetch_url never echoes embedded credentials
    const credErr = assertMcpToolError(await app.mcp('tools/call', { name: 'fetch_url', arguments: { url: 'https://alice:secretpass@example.com/' } }), /embedded credentials/i);
    assertNoSecretLeak(credErr, ['secretpass']);

    // move_file missing source reports safe hints without secrets or host path
    const moveErr = assertMcpToolError(await app.mcp('tools/call', { name: 'move_file', arguments: { from: 'safe_missing.txt', to: 'dest.txt' } }), /Not found/);
    assert.match(moveErr, /safe_sibling\.txt/);
    assertNoSecretLeak(moveErr, ['.env', 'private.key']);
    assertNoHostPathLeak(moveErr, [app.workDir]);

    // POST /messages with invalid sessionId returns 404 without executing tool
    const badMsg = await fetch(`${app.baseUrl}/messages?sessionId=nonexistent_sse_id`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${app.masterToken}` },
      body: JSON.stringify({ jsonrpc: '2.0', id: 99, method: 'tools/call', params: { name: 'write_files', arguments: { files: [{ path: 'should_not_exist.txt', content: 'no' }] } } })
    });
    assert.equal(badMsg.status, 404);
    assert.equal(fs.existsSync(path.join(app.workDir, 'should_not_exist.txt')), false);
  });

  it('exposes prompts and resources with Secret Guard and enforces git error reporting', async (t) => {
    if (!requireCapability(t, 'git')) return;
    const { dir } = createGitRepo(t, {
      'package.json': JSON.stringify({ name: 'proto-git', version: '1.0.0' }),
      'safe_sibling.txt': 'safe content\n'
    });
    fs.writeFileSync(path.join(dir, '.env'), 'SECRET=top_secret\n');

    const app = await startTestServer(t, { projectRoot: dir });
    const init = await app.mcp('initialize', { protocolVersion: '2025-03-26' });
    const sid = init.headers.get('mcp-session-id');
    assert.ok(init.data.result.capabilities.prompts);
    assert.ok(init.data.result.capabilities.resources);

    assertMcpToolError(await app.mcp('tools/call', { name: 'git', arguments: { action: 'show', ref: 'no_such_ref_999' } }, { sessionId: sid }));

    const pList = await app.mcp('prompts/list', {}, { sessionId: sid });
    assert.ok(pList.data.result.prompts.some(p => p.name === 'review-diff'));
    const pGet = await app.mcp('prompts/get', { name: 'find-bugs', arguments: { path: 'safe_sibling.txt' } }, { sessionId: sid });
    assert.match(pGet.data.result.messages[0].content.text, /safe_sibling\.txt/);

    const rList = await app.mcp('resources/list', {}, { sessionId: sid });
    assert.ok(rList.data.result.resources.some(r => r.uri === 'ricogatemcp://workspace/summary'));
    assert.ok(rList.data.result.resources.some(r => r.name === 'package.json'));

    const rTpl = await app.mcp('resources/templates/list', {}, { sessionId: sid });
    assert.equal(rTpl.data.result.resourceTemplates[0].uriTemplate, 'ricogatemcp://workspace/file/{path}');

    const rReadOk = await app.mcp('resources/read', { uri: 'ricogatemcp://workspace/file/safe_sibling.txt' }, { sessionId: sid });
    assert.match(rReadOk.data.result.contents[0].text, /safe content/);

    const rReadSecret = await app.mcp('resources/read', { uri: 'ricogatemcp://workspace/file/.env' }, { sessionId: sid });
    assert.ok(rReadSecret.data.error);
    assert.match(rReadSecret.data.error.message, /Secret Guard/);
  });

  it('supports JSON-RPC batching, idempotent edit_file retries, soft-detach, client disconnect promotion, and SSE progress notifications', async (t) => {
    const app = await startTestServer(t, {
      enableShell: true,
      files: { 'dedup.txt': 'alpha\nbeta\ngamma\n', 'safe.txt': 'safe\n' }
    });
    const init = await app.mcp('initialize', { protocolVersion: '2025-03-26' });
    const sid = init.headers.get('mcp-session-id');

    // JSON-RPC array batch
    const batchRes = await app.mcp(null, null, {
      sessionId: sid,
      rawBody: [
        { jsonrpc: '2.0', id: 210, method: 'ping' },
        { jsonrpc: '2.0', id: 211, method: 'tools/call', params: { name: 'read_files', arguments: { path: 'safe.txt' } } }
      ]
    });
    assert.equal(batchRes.status, 200);
    assert.equal(Array.isArray(batchRes.data), true);
    assert.equal(batchRes.data.length, 2);

    // Duplicate JSON-RPC id replay returns cached result; new-id repeat reports already-applied hint
    const e1 = await app.mcp('tools/call', { name: 'edit_files', arguments: { path: 'dedup.txt', edits: [{ old_text: 'beta', new_text: 'BETA_1' }] } }, { sessionId: sid, id: 301 });
    assertMcpToolOk(e1);
    const e1Replay = await app.mcp('tools/call', { name: 'edit_files', arguments: { path: 'dedup.txt', edits: [{ old_text: 'beta', new_text: 'BETA_1' }] } }, { sessionId: sid, id: 301 });
    assert.match(assertMcpToolOk(e1Replay), /Edited dedup\.txt/);
    const e1NewId = await app.mcp('tools/call', { name: 'edit_files', arguments: { path: 'dedup.txt', edits: [{ old_text: 'beta', new_text: 'BETA_1' }] } }, { sessionId: sid, id: 302 });
    assert.match(assertMcpToolOk(e1NewId), /Idempotent retry/);
    const e1Bad = await app.mcp('tools/call', { name: 'edit_files', arguments: { path: 'dedup.txt', edits: [{ old_text: 'nonexistent_token_xyz', new_text: 'Z' }] } }, { sessionId: sid, id: 3020 });
    assertMcpToolError(e1Bad, /old_text not found/);

    // Soft-detach slow execute_command to background_job
    const slowOut = assertMcpToolOk(await app.mcp('tools/call', {
      name: 'execute_command',
      arguments: {
        command: `"${process.execPath}" -e "console.log('DETACH_BEGIN'); setTimeout(()=>{}, 1500)"`,
        detach_after_ms: 200,
        timeout_ms: 10000
      }
    }, { sessionId: sid, id: 303 }));
    const detachedId = slowOut.match(/job#\d+/)?.[0];
    assert.ok(detachedId);
    await app.mcp('tools/call', { name: 'background_job', arguments: { action: 'stop', id: detachedId } }, { sessionId: sid, id: 304 });

    // Client disconnect promotes in-flight command to background_job
    const abortCtrl = new AbortController();
    setTimeout(() => abortCtrl.abort(), 200);
    await assert.rejects(fetch(`${app.baseUrl}/mcp`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${app.masterToken}`, 'Mcp-Session-Id': sid },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 305,
        method: 'tools/call',
        params: {
          name: 'execute_command',
          arguments: { command: `"${process.execPath}" -e "setTimeout(()=>{}, 8000)"`, detach_after_ms: 15000, timeout_ms: 15000 }
        }
      }),
      signal: abortCtrl.signal
    }));
    await new Promise(r => setTimeout(r, 150));
    const activeJobs = assertMcpToolOk(await app.mcp('tools/call', { name: 'background_job', arguments: { action: 'list', active_only: true } }, { sessionId: sid, id: 306 }));
    const orphanId = activeJobs.match(/job#\d+/)?.[0];
    assert.ok(orphanId);
    await app.mcp('tools/call', { name: 'background_job', arguments: { action: 'stop', id: orphanId } }, { sessionId: sid, id: 307 });

    // notifications/progress SSE receipt for valid progressToken, ignored for invalid object progressToken
    const progRes = await fetch(`${app.baseUrl}/mcp`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream', Authorization: `Bearer ${app.masterToken}`, 'Mcp-Session-Id': sid },
      body: JSON.stringify({
        jsonrpc: '2.0', id: 308, method: 'tools/call',
        params: { name: 'read_files', arguments: { path: 'dedup.txt' }, _meta: { progressToken: 'tok-ack-1' } }
      })
    });
    assert.equal(progRes.status, 200);
    assert.match(progRes.headers.get('content-type') || '', /text\/event-stream/i);
    const progBody = await progRes.text();
    assert.match(progBody, /"method":"notifications\/progress"/);
    assert.match(progBody, /"progressToken":"tok-ack-1"/);

    const badProgRes = await fetch(`${app.baseUrl}/mcp`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream', Authorization: `Bearer ${app.masterToken}`, 'Mcp-Session-Id': sid },
      body: JSON.stringify({
        jsonrpc: '2.0', id: 309, method: 'tools/call',
        params: { name: 'read_files', arguments: { path: 'dedup.txt' }, _meta: { progressToken: { invalid: true } } }
      })
    });
    const badProgBody = await badProgRes.text();
    assert.equal(badProgBody.includes('"method":"notifications/progress"'), false);
    assert.match(badProgBody, /"id":309/);
  });

  it('rejects empty batch arrays and JSON primitives on POST /mcp and POST /messages and refreshes SSE lastActivity on ping', async (t) => {
    const app = await startTestServer(t);

    // POST /mcp rejects [] and non-object JSON primitives with HTTP 400 and JSON-RPC -32600
    for (const rawBody of ['[]', '"hello"', '42', 'null']) {
      const r = await fetch(`${app.baseUrl}/mcp`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${app.masterToken}` },
        body: rawBody
      });
      assert.equal(r.status, 400, `Expected 400 for POST /mcp body=${rawBody}`);
      const j = await r.json();
      assert.equal(j.error?.code, -32600);
    }

    // Open legacy /sse stream to test POST /messages validation and lastActivity refresh
    const sse = await app.openSse('/sse', { headers: { Authorization: `Bearer ${app.masterToken}` } });
    const ep = await sse.nextEvent('endpoint', 3000);
    const epUrl = new URL(ep.data, app.baseUrl);
    const sessionId = epUrl.searchParams.get('sessionId');
    assert.ok(sessionId);

    // POST /messages rejects batch arrays and primitives with -32600
    for (const rawBody of ['[{"jsonrpc":"2.0","id":1,"method":"ping"}]', '[]', '"str"', '123']) {
      const r = await fetch(`${app.baseUrl}${ep.data}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: rawBody
      });
      assert.equal(r.status, 400, `Expected 400 for POST /messages body=${rawBody}`);
      const j = await r.json();
      assert.equal(j.error?.code, -32600);
    }

    // POST /messages ping refreshes sseSessionMeta.lastActivity
    const defWs = app.srv.workspaceManager.getDefaultWorkspace();
    const meta = defWs.sseSessionMeta.get(sessionId);
    assert.ok(meta);
    meta.lastActivity = Date.now() - 60_000;
    const beforeTs = meta.lastActivity;

    const pingRes = await fetch(`${app.baseUrl}${ep.data}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 77, method: 'ping' })
    });
    assert.equal(pingRes.status, 202);
    const msgEv = await sse.nextEvent('message', 3000);
    assert.equal(msgEv.json?.id, 77);
    assert.ok(meta.lastActivity > beforeTs, 'Expected sseSessionMeta.lastActivity to update on ping');
  });

  it('auto-supplies AGENTS.md across initialize (pointer, inline with redaction/truncation, off), extra roots, and project_summary', async (t) => {
    const extraDir = createTempDir(t, 'rgmcp-agents-extra-');
    writeFiles(extraDir, {
      'AGENTS.md': '# Extra Root Rules\nAlways keep extra docs synced.\n'
    });
    const longBody = '# Project AGENTS Guide\nToken guard: MASTER_SECRET_PLACEHOLDER\n' + 'Rule line with 😀 emoji. '.repeat(700);
    const app = await startTestServer(t, {
      files: {
        'AGENTS.md': longBody,
        'README.md': '# Demo\n'
      }
    });
    // Inject actual masterToken near the top of AGENTS.md to prove inline mode redacts secrets before truncation
    const agentsPath = path.join(app.workDir, 'AGENTS.md');
    fs.writeFileSync(agentsPath, fs.readFileSync(agentsPath, 'utf8').replace('MASTER_SECRET_PLACEHOLDER', app.masterToken), 'utf8');
    const mountRes = await app.admin('/api/workspaces/roots/add', {
      method: 'POST',
      body: { alias: 'docs', path: extraDir, readOnly: true }
    });
    assert.equal(mountRes.status, 200);

    // 1. Default mode ('pointer'): compact reference + extra root [has AGENTS.md]
    const initPtr = await app.mcp('initialize', { protocolVersion: '2025-03-26' });
    const instrPtr = initPtr.data.result.instructions;
    assert.match(instrPtr, /read_files\(path: "AGENTS\.md"\)/);
    assert.match(instrPtr, /@docs \[read-only\] \[has AGENTS\.md\]/);
    assert.equal(instrPtr.includes('<workspace_agents_md'), false);

    // 2. project_summary highlights AGENTS.md with line count & size
    const sumRes = await app.callTool('project_summary', {});
    assert.equal(sumRes.status, 200);
    assert.match(sumRes.data.result, /Agent instructions: AGENTS\.md \(\d+ lines, .+?\)/);

    // 3. Inline mode ('inline'): embeds truncated, secret-redacted AGENTS.md inside <workspace_agents_md>
    await app.admin('/api/settings', { method: 'POST', body: { agentsMdMode: 'inline' } });
    const initInline = await app.mcp('initialize', { protocolVersion: '2025-03-26' });
    const instrInline = initInline.data.result.instructions;
    assert.match(instrInline, /<workspace_agents_md path="AGENTS.md">/);
    assert.match(instrInline, /# Project AGENTS Guide/);
    assert.match(instrInline, /truncated at 12,000 chars/);
    assertNoSecretLeak(instrInline, [app.masterToken]);
    assert.equal(instrInline.includes('\uFFFD'), false);

    // 4. Off mode ('off'): omits AGENTS.md from initialize instructions completely
    await app.admin('/api/settings', { method: 'POST', body: { agentsMdMode: 'off' } });
    const initOff = await app.mcp('initialize', { protocolVersion: '2025-03-26' });
    const instrOff = initOff.data.result.instructions;
    assert.equal(instrOff.includes('AGENTS.md'), false);
    assert.equal(instrOff.includes('<workspace_agents_md'), false);
  });

  it('coalesces cross-ID duplicate reads, concurrent background_job status polls, and idempotent edit_files replays with badge metadata', async (t) => {
    const app = await startTestServer(t, {
      enableShell: true,
      files: { 'note.txt': 'hello\nworld\n' }
    });
    const init = await app.mcp('initialize', { protocolVersion: '2025-03-26' });
    const sid = init.headers.get('mcp-session-id');

    // 1. Cross-ID duplicate read_files within 3s hits cache and records coalesced+cached telemetry badge
    const r1 = assertMcpToolOk(await app.mcp('tools/call', { name: 'read_files', arguments: { path: 'note.txt' } }, { sessionId: sid, id: 501 }));
    assert.match(r1, /hello/);
    const r2 = assertMcpToolOk(await app.mcp('tools/call', { name: 'read_files', arguments: { path: 'note.txt' } }, { sessionId: sid, id: 502 }));
    assert.match(r2, /hello/);

    const dash1 = (await app.admin('/api/dashboard')).data;
    const cachedEntry = dash1.recentCalls[0];
    assert.equal(cachedEntry.tool, 'read_files');
    assert.equal(cachedEntry.meta?.coalesced, true);
    assert.equal(cachedEntry.meta?.cached, true);
    assert.match(cachedEntry.summary, /Cached/);

    // 2. Mutation immediately invalidates read cache so subsequent read sees fresh content
    const ed1 = assertMcpToolOk(await app.mcp('tools/call', { name: 'edit_files', arguments: { path: 'note.txt', edits: [{ old_text: 'world', new_text: 'WORLD_2' }] } }, { sessionId: sid, id: 503 }));
    assert.match(ed1, /Edited note\.txt/);
    const r3 = assertMcpToolOk(await app.mcp('tools/call', { name: 'read_files', arguments: { path: 'note.txt' } }, { sessionId: sid, id: 504 }));
    assert.match(r3, /WORLD_2/);

    // 3. Cross-ID duplicate edit_files recovers idempotently with meta.idempotent and zero delta
    const ed2 = assertMcpToolOk(await app.mcp('tools/call', { name: 'edit_files', arguments: { path: 'note.txt', edits: [{ old_text: 'world', new_text: 'WORLD_2' }] } }, { sessionId: sid, id: 505 }));
    assert.match(ed2, /Idempotent retry/);
    const dash2 = (await app.admin('/api/dashboard')).data;
    const idemEntry = dash2.recentCalls[0];
    assert.equal(idemEntry.tool, 'edit_files');
    assert.equal(idemEntry.meta?.idempotent, true);
    assert.match(idemEntry.summary, /Idempotent/);

    // 4. Concurrent background_job(action: "status") polls with different JSON-RPC IDs coalesce cleanly
    const startOut = assertMcpToolOk(await app.mcp('tools/call', {
      name: 'background_job',
      arguments: { action: 'start', command: `"${process.execPath}" -e "setTimeout(() => console.log('POLL_DONE'), 450)"` }
    }, { sessionId: sid, id: 506 }));
    const jobId = startOut.match(/job#\d+/)?.[0];
    assert.ok(jobId);

    const [p1, p2] = await Promise.all([
      app.mcp('tools/call', { name: 'background_job', arguments: { action: 'status', id: jobId, wait_ms: 4000 } }, { sessionId: sid, id: 507 }),
      app.mcp('tools/call', { name: 'background_job', arguments: { action: 'status', id: jobId, wait_ms: 4000 } }, { sessionId: sid, id: 508 })
    ]);
    assert.match(assertMcpToolOk(p1), /POLL_DONE/);
    assert.match(assertMcpToolOk(p2), /POLL_DONE/);

    const dash3 = (await app.admin('/api/dashboard')).data;
    const statusCalls = dash3.recentCalls.filter(c => c.tool === 'background_job' && c.meta?.action === 'status');
    assert.equal(statusCalls.length, 2);
    assert.equal(statusCalls.some(c => c.meta?.coalesced === true), true);
  });

  it('serves official Ricogate icons, advertises serverInfo.icons, tracks connected provider, and allows 250-char search_files regex', async (t) => {
    const app = await startTestServer(t, {
      files: { 'src.txt': 'alpha_token_123\n' }
    });

    const init = await app.mcp('initialize', {
      protocolVersion: '2025-11-25',
      clientInfo: { name: 'Gemini', version: '1.0' }
    });
    assert.equal(init.status, 200);
    const icons = init.data?.result?.serverInfo?.icons;
    assert.ok(Array.isArray(icons) && icons.length >= 1, 'Expected serverInfo.icons in initialize response');
    assert.ok(icons.some(i => i.mimeType === 'image/png' && /^data:image\/png;base64,/.test(i.src)), 'Expected PNG icon data URI');

    // Public icon endpoints return valid PNG, SVG, and ICO payloads
    const pngRes = await fetch(`${app.baseUrl}/icon.png`);
    assert.equal(pngRes.status, 200);
    assert.equal(pngRes.headers.get('content-type'), 'image/png');
    const pngBuf = Buffer.from(await pngRes.arrayBuffer());
    assert.deepEqual([...pngBuf.subarray(0, 4)], [137, 80, 78, 71]);

    const svgRes = await fetch(`${app.baseUrl}/icon.svg`);
    assert.equal(svgRes.status, 200);
    assert.match(svgRes.headers.get('content-type') || '', /image\/svg\+xml/);
    assert.match(await svgRes.text(), /<svg\b/);

    const icoRes = await fetch(`${app.baseUrl}/favicon.ico`);
    assert.equal(icoRes.status, 200);
    assert.equal(icoRes.headers.get('content-type'), 'image/x-icon');

    // Connected provider shows up in workspace summary on dashboard
    const dash = (await app.admin('/api/dashboard')).data;
    const defWsSummary = (dash.workspaces || []).find(w => w.id === 'default');
    assert.ok(defWsSummary && Array.isArray(defWsSummary.connectedProviders));
    assert.equal(defWsSummary.connectedProviders.some(p => p.id === 'gemini' && p.label === 'Gemini'), true);

    // Regex character limit raised from 200 to 250
    const sid = init.headers.get('mcp-session-id');
    const re220 = 'alpha_token_123|' + 'x'.repeat(204);
    assert.equal(re220.length, 220);
    const ok220 = assertMcpToolOk(await app.mcp('tools/call', { name: 'search_files', arguments: { query: re220, regex: true } }, { sessionId: sid, id: 601 }));
    assert.match(ok220, /alpha_token_123/);

    const re251 = 'a'.repeat(251);
    assertMcpToolError(await app.mcp('tools/call', { name: 'search_files', arguments: { query: re251, regex: true } }, { sessionId: sid, id: 602 }), /limit 250 chars/);
  });

  it('supports Claude connector interoperability: negotiates future protocolVersion, serves suffixed OAuth discovery, and keeps modern Streamable HTTP GET /mcp free of legacy endpoint frames', async (t) => {
    const app = await startTestServer(t);

    // 1. Unauthenticated 401 includes resource_metadata and scope="mcp"
    const probe401 = await fetch(`${app.baseUrl}/w/ws_default/mcp`, { method: 'POST' });
    assert.equal(probe401.status, 401);
    const wwwAuth = probe401.headers.get('www-authenticate') || '';
    assert.match(wwwAuth, /resource_metadata="[^"]+\/\.well-known\/oauth-protected-resource\/w\/ws_default\/mcp"/);
    assert.match(wwwAuth, /scope="mcp"/);

    // 2. /mcp-suffixed OAuth authorization server discovery routes resolve with 200 JSON
    for (const discPath of [
      '/.well-known/oauth-authorization-server/mcp',
      '/.well-known/openid-configuration/mcp',
      '/.well-known/oauth-authorization-server/w/ws_default/mcp',
      '/.well-known/openid-configuration/w/ws_default/mcp'
    ]) {
      const r = await fetch(`${app.baseUrl}${discPath}`);
      assert.equal(r.status, 200, `Expected 200 for ${discPath}`);
      const meta = await r.json();
      assert.ok(meta.authorization_endpoint && meta.token_endpoint && meta.registration_endpoint);
    }

    // 3. Future protocolVersion negotiates down to 2025-11-25 instead of -32602
    const futureInit = await app.mcp('initialize', {
      protocolVersion: '2026-06-01',
      clientInfo: { name: 'Claude', version: '2.0' }
    });
    assert.equal(futureInit.status, 200);
    assert.equal(futureInit.data.result.protocolVersion, '2025-11-25');
    const sid = futureInit.headers.get('mcp-session-id');
    assert.ok(sid);

    // 4. Older 2025-03-26 initialize omits 2025-11-25-only fields (icons / websiteUrl)
    const oldInit = await app.mcp('initialize', { protocolVersion: '2025-03-26' });
    assert.equal(oldInit.data.result.protocolVersion, '2025-03-26');
    assert.equal(oldInit.data.result.serverInfo.icons, undefined);
    assert.equal(oldInit.data.result.serverInfo.websiteUrl, undefined);
    assert.equal(oldInit.data.result.serverInfo.title, undefined);

    // 5. notifications/initialized returns 202 with Mcp-Session-Id header
    const notifRes = await fetch(`${app.baseUrl}/mcp`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${app.masterToken}`,
        'Mcp-Session-Id': sid
      },
      body: JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' })
    });
    assert.equal(notifRes.status, 202);
    assert.equal(notifRes.headers.get('mcp-session-id'), sid);

    // 6. Modern Streamable HTTP GET /mcp does NOT emit legacy "event: endpoint" frame
    const ctrl = new AbortController();
    const sseRes = await fetch(`${app.baseUrl}/mcp`, {
      method: 'GET',
      headers: {
        Accept: 'text/event-stream',
        Authorization: `Bearer ${app.masterToken}`,
        'Mcp-Session-Id': sid,
        'MCP-Protocol-Version': '2025-11-25'
      },
      signal: ctrl.signal
    });
    assert.equal(sseRes.status, 200);
    const reader = sseRes.body.getReader();
    const firstChunk = await reader.read();
    ctrl.abort();
    const chunkText = Buffer.from(firstChunk.value || []).toString('utf8');
    assert.equal(chunkText.includes('event: endpoint'), false, 'Modern Streamable HTTP GET /mcp must not emit legacy event: endpoint');
  });
});
