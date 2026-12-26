'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');

const { startTestServer } = require('../helpers/server');
const { assertMcpToolOk, assertMcpToolError } = require('../helpers/assertions');

describe('check_jobs (read-only) and background_job (start/stop strict split)', () => {
  it('allows mcp:read OAuth tokens and Read-Only mode to inspect jobs via check_jobs while rejecting status/list on background_job', async (t) => {
    const app = await startTestServer(t, { enableShell: true });
    const fullGrant = await app.obtainOAuthToken({ scope: 'mcp' });
    const readGrant = await app.obtainOAuthToken({ scope: 'mcp:read' });

    // Start a short background job with full scope
    const startCmd = `"${process.execPath}" -e "console.log('JOB_HELLO'); setTimeout(() => console.log('JOB_DONE'), 400);"`;
    const startedText = assertMcpToolOk(await app.mcp('tools/call', {
      name: 'background_job',
      arguments: { action: 'start', command: startCmd }
    }, { bearer: fullGrant.token.access_token }));
    const idMatch = startedText.match(/Started (job#\d+)/);
    assert.ok(idMatch, `Expected job id in: ${startedText}`);
    const jobId = idMatch[1];

    // background_job strictly rejects status & list actions
    assertMcpToolError(
      await app.mcp('tools/call', { name: 'background_job', arguments: { action: 'status', id: jobId } }, { bearer: fullGrant.token.access_token }),
      /must be one of|Invalid action/i
    );
    assertMcpToolError(
      await app.mcp('tools/call', { name: 'background_job', arguments: { action: 'list' } }, { bearer: fullGrant.token.access_token }),
      /must be one of|Invalid action/i
    );

    // mcp:read token can list and inspect via check_jobs (wait_ms defaults to 0 for instant check)
    const listText = assertMcpToolOk(await app.mcp('tools/call', {
      name: 'check_jobs',
      arguments: {}
    }, { bearer: readGrant.token.access_token }));
    assert.match(listText, new RegExp(jobId));

    const instantStatus = assertMcpToolOk(await app.mcp('tools/call', {
      name: 'check_jobs',
      arguments: { id: jobId }
    }, { bearer: readGrant.token.access_token }));
    assert.match(instantStatus, new RegExp(`^${jobId}:`));

    // Bare integer and numeric string IDs resolve to job#<n> on check_jobs
    const jobNum = Number(jobId.replace(/^job#/, ''));
    const numericStatus = assertMcpToolOk(await app.mcp('tools/call', {
      name: 'check_jobs',
      arguments: { id: jobNum }
    }, { bearer: readGrant.token.access_token }));
    assert.match(numericStatus, new RegExp(`^${jobId}:`));

    const stringNumStatus = assertMcpToolOk(await app.mcp('tools/call', {
      name: 'check_jobs',
      arguments: { id: String(jobNum) }
    }, { bearer: readGrant.token.access_token }));
    assert.match(stringNumStatus, new RegExp(`^${jobId}:`));

    // Optional wait_ms waits for exit and returns output tail
    const waitedStatus = assertMcpToolOk(await app.mcp('tools/call', {
      name: 'check_jobs',
      arguments: { id: jobNum, wait_ms: 4000 }
    }, { bearer: readGrant.token.access_token }));
    assert.match(waitedStatus, /JOB_HELLO/);
    assert.match(waitedStatus, /JOB_DONE/);

    // background_job(action: "stop") also accepts a bare numeric id
    const longCmd = `"${process.execPath}" -e "setTimeout(() => {}, 10000);"`;
    const startedLong = assertMcpToolOk(await app.mcp('tools/call', {
      name: 'background_job',
      arguments: { action: 'start', command: longCmd }
    }, { bearer: fullGrant.token.access_token }));
    const longMatch = startedLong.match(/Started job#(\d+)/);
    assert.ok(longMatch, `Expected job id in: ${startedLong}`);
    const longNum = Number(longMatch[1]);
    const stoppedText = assertMcpToolOk(await app.mcp('tools/call', {
      name: 'background_job',
      arguments: { action: 'stop', id: longNum }
    }, { bearer: fullGrant.token.access_token }));
    assert.match(stoppedText, new RegExp(`Stopped job#${longNum}`));

    // Read-Only mode still permits check_jobs while blocking background_job
    await app.admin('/api/settings', { method: 'POST', body: { readOnly: true } });
    const roList = assertMcpToolOk(await app.mcp('tools/call', {
      name: 'check_jobs',
      arguments: {}
    }, { bearer: readGrant.token.access_token }));
    assert.match(roList, new RegExp(jobId));

    assertMcpToolError(
      await app.mcp('tools/call', { name: 'background_job', arguments: { action: 'start', command: 'echo no' } }, { bearer: fullGrant.token.access_token }),
      /read-only/i
    );
  });
});
