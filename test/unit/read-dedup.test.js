'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const { sha256Text, createReadDedup } = require('../../server/telemetry/read-dedup');

describe('Session read deduplication cache', () => {
  it('returns hit only when session, slice, mode, and sha256 match, and invalidates on modification', () => {
    const dedup = createReadDedup();
    const sha1 = sha256Text('line1\nline2\n');
    const sha2 = sha256Text('line1\nline2-edited\n');

    assert.equal(dedup.check({ sessionId: 's1', canonPath: '/a.js', startLine: 1, endLine: 2, mode: 'full', sha256: sha1 }).hit, false);
    dedup.record({ sessionId: 's1', canonPath: '/a.js', startLine: 1, endLine: 2, mode: 'full', sha256: sha1, callId: 7, lineCount: 2, charCount: 400 });

    const hit = dedup.check({ sessionId: 's1', canonPath: '/a.js', startLine: 1, endLine: 2, mode: 'full', sha256: sha1 });
    assert.equal(hit.hit, true);
    assert.equal(hit.prevCallId, 7);
    assert.equal(hit.savedChars, 400);

    // Different session misses
    assert.equal(dedup.check({ sessionId: 's2', canonPath: '/a.js', startLine: 1, endLine: 2, mode: 'full', sha256: sha1 }).hit, false);

    // Changed file hash misses and evicts stale entry
    assert.equal(dedup.check({ sessionId: 's1', canonPath: '/a.js', startLine: 1, endLine: 2, mode: 'full', sha256: sha2 }).hit, false);

    // Explicit invalidateFile clears across sessions
    dedup.record({ sessionId: 's1', canonPath: '/b.js', startLine: 1, endLine: 10, mode: 'full', sha256: sha1, callId: 9, lineCount: 10, charCount: 200 });
    dedup.invalidateFile('/b.js');
    assert.equal(dedup.check({ sessionId: 's1', canonPath: '/b.js', startLine: 1, endLine: 10, mode: 'full', sha256: sha1 }).hit, false);
  });

  it('enforces LRU eviction limits for sessions and entries', () => {
    const dedup = createReadDedup({ maxSessions: 2, maxEntriesPerSession: 2 });
    const sha = sha256Text('abc');

    dedup.record({ sessionId: 's1', canonPath: '/1.js', startLine: 1, endLine: 1, sha256: sha, callId: 1, lineCount: 1, charCount: 10 });
    dedup.record({ sessionId: 's1', canonPath: '/2.js', startLine: 1, endLine: 1, sha256: sha, callId: 2, lineCount: 1, charCount: 10 });
    dedup.record({ sessionId: 's1', canonPath: '/3.js', startLine: 1, endLine: 1, sha256: sha, callId: 3, lineCount: 1, charCount: 10 });
    assert.equal(dedup.check({ sessionId: 's1', canonPath: '/1.js', startLine: 1, endLine: 1, sha256: sha }).hit, false);
    assert.equal(dedup.check({ sessionId: 's1', canonPath: '/3.js', startLine: 1, endLine: 1, sha256: sha }).hit, true);

    dedup.record({ sessionId: 's2', canonPath: '/a.js', startLine: 1, endLine: 1, sha256: sha, callId: 4, lineCount: 1, charCount: 10 });
    dedup.record({ sessionId: 's3', canonPath: '/a.js', startLine: 1, endLine: 1, sha256: sha, callId: 5, lineCount: 1, charCount: 10 });
    // s1 was oldest session -> evicted
    assert.equal(dedup.check({ sessionId: 's1', canonPath: '/3.js', startLine: 1, endLine: 1, sha256: sha }).hit, false);
    assert.equal(dedup.size(), 2);
  });
});
