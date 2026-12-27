'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');

const {
  estimateTokens,
  createContextFootprint
} = require('../../server/telemetry/context-footprint');

describe('MCP Context Footprint tracker', () => {
  it('estimates tokens via UTF-8 byte/4 heuristic and tracks per-session + aggregate totals', () => {
    assert.equal(estimateTokens(''), 0);
    assert.equal(estimateTokens('12345678'), 2);
    assert.equal(estimateTokens({ a: 'hello' }), Math.ceil(Buffer.byteLength('{"a":"hello"}', 'utf8') / 4));

    const fp = createContextFootprint();
    fp.recordInitialize('sess_alpha_1111', { clientName: 'Claude Desktop' }, { instructions: 'Read AGENTS.md first.' });
    fp.recordToolsList('sess_alpha_1111', [{ name: 'read_files', description: 'Read text files' }]);
    fp.recordToolCall('sess_alpha_1111', 'read_files', { path: 'a.js' }, 'x'.repeat(400), false);
    fp.recordToolCall('sess_alpha_1111', 'search_files', { query: 'foo' }, 'y'.repeat(1200), false);
    fp.recordOtherPayload('sess_alpha_1111', 'prompts/get', { name: 'review-diff' }, { messages: [{ content: { text: 'z'.repeat(200) } }] });

    fp.recordInitialize('sess_beta_2222', { clientName: 'Gemini' }, { instructions: 'Hi' });
    fp.recordToolCall('sess_beta_2222', 'read_files', { path: 'b.js' }, 'w'.repeat(800), false);

    const snap = fp.getSnapshot(new Set(['sess_alpha_1111']));
    assert.equal(snap.sessions.length, 2);
    assert.equal(snap.sessions[0].sessionId, 'sess_alpha_1111');
    assert.equal(snap.sessions[0].active, true);
    assert.equal(snap.sessions[0].provider, 'claude');
    assert.equal(snap.sessions[1].sessionId, 'sess_beta_2222');
    assert.equal(snap.sessions[1].active, false);
    assert.equal(snap.sessions[1].provider, 'gemini');

    assert.ok(snap.aggregate.initTokens > 0);
    assert.ok(snap.aggregate.toolsListTokens > 0);
    assert.ok(snap.aggregate.toolRequestTokens > 0);
    assert.ok(snap.aggregate.toolResponseTokens >= 600);
    assert.ok(snap.aggregate.promptsResourcesTokens > 0);
    assert.equal(snap.aggregate.toolCallCount, 3);
    assert.equal(snap.aggregate.topTools[0].tool, 'read_files'); // 400+800 = 1200 chars (~300 tok) + 2 reqs > 1200 chars + 1 req
    assert.equal(snap.sessions[0].topTools[0].tool, 'search_files');

    fp.reset();
    const afterReset = fp.getSnapshot();
    assert.equal(afterReset.sessions.length, 0);
    assert.equal(afterReset.aggregate.totalTokens, 0);
  });

  it('tracks savedTokens, savingsPct, savingsBySource, and advisories across sessions', () => {
    const fp = createContextFootprint();
    fp.recordInitialize('sess_opt', { clientName: 'Claude' }, { instructions: 'x'.repeat(9000) });
    fp.recordToolCall('sess_opt', 'execute_command', { command: 'npm test' }, 'a'.repeat(400), false, {}, {
      rawChars: 4400,
      sentChars: 400,
      compactor: 'builtin'
    });
    fp.recordToolCall('sess_opt', 'fetch_url', { url: 'https://example.com' }, 'b'.repeat(200), false, {}, {
      rawChars: 1000,
      sentChars: 200,
      compactor: 'webClean'
    });
    const snap = fp.getSnapshot(new Set(['sess_opt']));
    assert.equal(snap.aggregate.savedTokens, 1200);
    assert.equal(snap.aggregate.savingsBySource.builtin, 1000);
    assert.equal(snap.aggregate.savingsBySource.webClean, 200);
    assert.ok(snap.aggregate.savingsPct > 80);
    assert.ok(snap.aggregate.advisories.some(a => a.id === 'init_bloat'));
  });

  it('rotates chat segments on idle-gap orientation or manual startNewChatSegment and exposes latestSessionId', () => {
    let fakeNow = 1_700_000_000_000;
    const fp = createContextFootprint({ now: () => fakeNow, chatIdleGapMs: 10 * 60_000 });
    fp.recordInitialize('sess_chat', { clientName: 'Claude' }, { instructions: 'Hi' });
    fp.recordToolCall('sess_chat', 'read_files', { path: 'a.js' }, 'x'.repeat(400), false);
    let snap = fp.getSnapshot(new Set(['sess_chat']));
    assert.equal(snap.sessions.length, 1);
    assert.equal(snap.latestSessionId, 'sess_chat');

    // Advance clock past idle gap and send orientation call -> archives chat #1 and starts fresh active segment
    fakeNow += 15 * 60_000;
    fp.recordToolCall('sess_chat', 'project_summary', {}, 'summary', false);
    snap = fp.getSnapshot(new Set(['sess_chat']));
    assert.equal(snap.sessions.length, 2);
    assert.equal(snap.latestSessionId, 'sess_chat');
    assert.equal(snap.sessions[0].sessionId, 'sess_chat');
    assert.equal(snap.sessions[0].toolCallCount, 1);
    assert.equal(snap.sessions[1].sessionId, 'sess_chat#chat1');
    assert.equal(snap.sessions[1].archivedSegment, true);
    assert.equal(snap.sessions[1].active, false);

    // Manual new chat segment reset archives current active segment
    const res = fp.startNewChatSegment();
    assert.equal(res.reset, true);
    assert.equal(res.archivedKey, 'sess_chat#chat2');
    snap = fp.getSnapshot(new Set(['sess_chat']));
    assert.equal(snap.sessions.length, 2);
    assert.ok(snap.sessions.every(s => s.archivedSegment === true));
  });
});
