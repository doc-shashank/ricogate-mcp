'use strict';

const crypto = require('crypto');

const MAX_DEDUP_SESSIONS = 40;
const MAX_ENTRIES_PER_SESSION = 200;

function sha256Text(text) {
  return crypto.createHash('sha256').update(String(text ?? ''), 'utf8').digest('hex');
}

function makeSliceKey(canonPath, startLine, endLine, mode = 'full') {
  return `${canonPath}|${mode || 'full'}|${startLine}|${endLine}`;
}

function createReadDedup({ now = Date.now, maxSessions = MAX_DEDUP_SESSIONS, maxEntriesPerSession = MAX_ENTRIES_PER_SESSION } = {}) {
  const sessions = new Map(); // sessionId -> Map<sliceKey, { canonPath, sha256, callId, lineCount, charCount, ts }>

  function touchSession(sessionId) {
    const key = String(sessionId || '').trim();
    if (!key) return null;
    let map = sessions.get(key);
    if (map) {
      // Refresh LRU position
      sessions.delete(key);
      sessions.set(key, map);
      return map;
    }
    map = new Map();
    sessions.set(key, map);
    while (sessions.size > maxSessions) {
      const oldest = sessions.keys().next().value;
      if (oldest === undefined) break;
      sessions.delete(oldest);
    }
    return map;
  }

  function check({ sessionId, canonPath, startLine, endLine, mode = 'full', sha256 }) {
    const key = String(sessionId || '').trim();
    if (!key || !canonPath || !sha256) return { hit: false };
    const map = sessions.get(key);
    if (!map) return { hit: false };
    const sliceKey = makeSliceKey(canonPath, startLine, endLine, mode);
    const entry = map.get(sliceKey);
    if (!entry) return { hit: false };
    if (entry.sha256 !== sha256) {
      map.delete(sliceKey);
      return { hit: false };
    }
    // Refresh entry LRU position
    map.delete(sliceKey);
    map.set(sliceKey, { ...entry, ts: now() });
    return {
      hit: true,
      prevCallId: entry.callId,
      lineCount: entry.lineCount,
      savedChars: entry.charCount
    };
  }

  function record({ sessionId, canonPath, startLine, endLine, mode = 'full', sha256, callId, lineCount, charCount }) {
    const map = touchSession(sessionId);
    if (!map || !canonPath || !sha256) return;
    const sliceKey = makeSliceKey(canonPath, startLine, endLine, mode);
    map.delete(sliceKey);
    map.set(sliceKey, {
      canonPath,
      sha256,
      callId: callId ?? 0,
      lineCount: Number(lineCount) || 0,
      charCount: Number(charCount) || 0,
      ts: now()
    });
    while (map.size > maxEntriesPerSession) {
      const oldest = map.keys().next().value;
      if (oldest === undefined) break;
      map.delete(oldest);
    }
  }

  function invalidateFile(canonPath) {
    if (!canonPath) return;
    for (const map of sessions.values()) {
      for (const [k, entry] of map.entries()) {
        if (entry.canonPath === canonPath) map.delete(k);
      }
    }
  }

  function clear() {
    sessions.clear();
  }

  function size() {
    let total = 0;
    for (const map of sessions.values()) total += map.size;
    return total;
  }

  return {
    check,
    record,
    invalidateFile,
    clear,
    size
  };
}

module.exports = {
  MAX_DEDUP_SESSIONS,
  MAX_ENTRIES_PER_SESSION,
  sha256Text,
  createReadDedup
};
