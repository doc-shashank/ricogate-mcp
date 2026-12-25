'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');

const { startTestServer } = require('../helpers/server');
const { assertMcpToolOk } = require('../helpers/assertions');

describe('Dispatch auto-override / set_project block and native MCP Context Footprint', () => {
  it('auto-overrides profile restrictions in /api/dispatch and unconditionally blocks set_project even with skipJail', async (t) => {
    const app = await startTestServer(t, {
      skipJail: true,
      files: { 'hello.txt': 'hello world\n' }
    });

    // Switch to a custom profile with empty allowlist so normal tools are profile-blocked
    const createProf = await app.admin('/api/profiles/save', {
      method: 'POST',
      body: {
        profile: {
          id: 'strict-empty',
          name: 'Strict Empty',
          kind: 'custom',
          shellPolicy: 'disabled',
          readOnlyOverride: 'force_read_only',
          toolPolicy: { mode: 'allowlist', tools: [] }
        }
      }
    });
    assert.equal(createProf.status, 200);
    const profId = createProf.data.profile.id;
    const actRes = await app.admin('/api/profiles/activate', { method: 'POST', body: { id: profId } });
    assert.equal(actRes.status, 200);

    // Manual dispatch auto-overrides active profile without needing overrideProfile flag
    const dispOk = await app.admin('/api/dispatch', {
      method: 'POST',
      body: { tool: 'read_files', arguments: { path: 'hello.txt' } }
    });
    assert.equal(dispOk.status, 200);
    assert.equal(dispOk.data.ok, true);
    assert.match(dispOk.data.text, /hello world/);

    // set_project is ALWAYS forbidden via /api/dispatch even when skipJail is ON
    const dispBlocked = await app.admin('/api/dispatch', {
      method: 'POST',
      body: { tool: 'set_project', arguments: { path: app.workDir } }
    });
    assert.equal(dispBlocked.status, 400);
    assert.equal(dispBlocked.data.ok, false);
    assert.equal(dispBlocked.data.code, 'DISPATCH_FORBIDDEN');
  });

  it('tracks MCP Context Footprint per session across initialize, tools/list, tools/call, and resources/read', async (t) => {
    const app = await startTestServer(t, {
      files: { 'notes.txt': 'Alpha beta gamma delta epsilon '.repeat(40) }
    });

    // Initialize session 1
    const initRes = await app.mcp('initialize', {
      protocolVersion: '2025-03-26',
      clientInfo: { name: 'Claude Web', version: '1.0' }
    });
    assert.equal(initRes.status, 200);
    const sid = initRes.headers.get('mcp-session-id');
    assert.ok(sid);

    // Fetch tools/list and execute read_files + resources/read
    const listRes = await app.mcp('tools/list', {}, { sessionId: sid, id: 2 });
    assert.equal(listRes.status, 200);
    assertMcpToolOk(await app.mcp('tools/call', { name: 'read_files', arguments: { path: 'notes.txt' } }, { sessionId: sid, id: 3 }));
    const resRead = await app.mcp('resources/read', { uri: 'ricogatemcp://workspace/summary' }, { sessionId: sid, id: 4 });
    assert.equal(resRead.status, 200);

    const dash = (await app.admin('/api/dashboard')).data;
    const fp = dash.contextFootprint;
    assert.ok(fp && fp.aggregate && Array.isArray(fp.sessions));
    assert.equal(fp.sessions.length, 1);
    const s = fp.sessions[0];
    assert.equal(s.sessionId, sid);
    assert.equal(s.active, true);
    assert.equal(s.provider, 'claude');
    assert.ok(s.initTokens > 0);
    assert.ok(s.toolsListTokens > 0);
    assert.ok(s.toolRequestTokens > 0);
    assert.ok(s.toolResponseTokens > 0);
    assert.ok(s.promptsResourcesTokens > 0);
    assert.equal(s.toolCallCount, 1);
    assert.equal(s.topTools[0].tool, 'read_files');
    assert.equal(fp.aggregate.totalTokens, s.totalTokens);
  });
});
