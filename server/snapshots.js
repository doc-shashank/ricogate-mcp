'use strict';

const fs = require('fs');
const path = require('path');
const { HttpError, sha256Buf } = require('./security');
const { formatBytesShort } = require('./tools/shared/output');
const { canonPathKey, pathExists, movePathCrossDevice } = require('./tools/shared/fs-helpers');

const MAX_SNAPSHOTS = 30;
const MAX_SNAPSHOT_TOTAL_BYTES = 20 * 1024 * 1024;
const MAX_SINGLE_SNAPSHOT_BYTES = 5 * 1024 * 1024;

/**
 * In-memory snapshot ring buffer for 1-click Undo / Revert in the Call Detail Drawer.
 * All restore / conflict-check I/O runs asynchronously via fs.promises.
 */
function createSnapshotStore({ pathGuard, getProjectRoot, pushServerLog }) {
  const callSnapshots = new Map(); // callId -> { callId, ts, tool, projectRoot, totalBytes, reverted, revertedAt, unavailableReason, entries }

  function snapshotTotalBytes() {
    let sum = 0;
    for (const s of callSnapshots.values()) sum += s.totalBytes || 0;
    return sum;
  }

  function pruneCallSnapshots() {
    while (callSnapshots.size > MAX_SNAPSHOTS || snapshotTotalBytes() > MAX_SNAPSHOT_TOTAL_BYTES) {
      const oldestKey = callSnapshots.keys().next().value;
      if (oldestKey === undefined) break;
      callSnapshots.delete(oldestKey);
    }
  }

  function recordCallSnapshot(callId, tool, entries, unavailableReason = '') {
    if (!callId) return;
    const rawList = Array.isArray(entries) ? entries : [];
    const list = rawList.map(e => (e && typeof e === 'object' ? { ...e, reverted: false, revertedAt: null } : e));
    let bytes = 0;
    for (const e of list) {
      if (e && Buffer.isBuffer(e.prevBuf)) bytes += e.prevBuf.length;
    }
    if (!unavailableReason && bytes > MAX_SNAPSHOT_TOTAL_BYTES) {
      unavailableReason = `Snapshot skipped (${formatBytesShort(bytes)} exceeds ${formatBytesShort(MAX_SNAPSHOT_TOTAL_BYTES)} ring buffer limit)`;
    }
    callSnapshots.set(callId, {
      callId,
      ts: new Date().toISOString(),
      tool,
      projectRoot: getProjectRoot(),
      totalBytes: unavailableReason ? 0 : bytes,
      reverted: false,
      revertedAt: null,
      unavailableReason: unavailableReason || '',
      entries: unavailableReason ? [] : list
    });
    pruneCallSnapshots();
  }

  function canPartialRevertSnapshot(s) {
    return !!s && !s.unavailableReason && Array.isArray(s.entries) && s.entries.length > 1 && s.entries.every(e => e && e.kind === 'file');
  }

  function describeSnapshotEntry(e, idx) {
    if (!e || typeof e !== 'object') {
      return { index: idx, kind: 'unknown', rel: '', srcRel: '', dstRel: '', existed: false, actionLabel: 'Restore', reverted: false, revertedAt: null };
    }
    if (e.kind === 'move') {
      return {
        index: idx,
        kind: 'move',
        rel: e.dstRel || e.srcRel || '',
        srcRel: e.srcRel || '',
        dstRel: e.dstRel || '',
        existed: true,
        actionLabel: `Move back ${e.dstRel || '?'} → ${e.srcRel || '?'}`,
        reverted: !!e.reverted,
        revertedAt: e.revertedAt || null
      };
    }
    return {
      index: idx,
      kind: 'file',
      rel: e.rel || '',
      srcRel: '',
      dstRel: '',
      existed: !!e.existed,
      actionLabel: e.existed ? 'Restore previous content' : 'Remove created file',
      reverted: !!e.reverted,
      revertedAt: e.revertedAt || null
    };
  }

  function getSnapshotMeta(callId) {
    const s = callSnapshots.get(callId);
    if (!s) {
      return {
        canRevert: false,
        reverted: false,
        revertedAt: null,
        partialReverted: false,
        revertedCount: 0,
        totalEntryCount: 0,
        canPartialRevert: false,
        revertNote: '',
        entries: []
      };
    }
    const entries = (!s.unavailableReason && Array.isArray(s.entries)) ? s.entries : [];
    const totalEntryCount = entries.length;
    const revertedCount = entries.filter(e => e && e.reverted).length;
    const remainingCount = totalEntryCount - revertedCount;
    return {
      canRevert: !s.reverted && remainingCount > 0 && !s.unavailableReason,
      reverted: !!s.reverted,
      revertedAt: s.revertedAt || null,
      partialReverted: !s.reverted && revertedCount > 0,
      revertedCount,
      totalEntryCount,
      canPartialRevert: canPartialRevertSnapshot(s) && remainingCount > 0,
      revertNote: s.unavailableReason || '',
      entries: entries.map(describeSnapshotEntry)
    };
  }

  async function revertCallSnapshotAsync(callId, force = false, opts = {}) {
    const snap = callSnapshots.get(callId);
    if (!snap) throw new HttpError(404, 'No snapshot available for this call (it may have been evicted or is read-only)');
    if (snap.reverted) throw new HttpError(400, `Call #${callId} was already reverted at ${snap.revertedAt}`);
    if (snap.unavailableReason || !snap.entries || !snap.entries.length) {
      throw new HttpError(400, snap.unavailableReason || 'Snapshot is not revertible');
    }
    const projectRoot = getProjectRoot();
    if (snap.projectRoot !== projectRoot) {
      throw new HttpError(400, `Cannot revert call #${callId}: active project folder changed (was "${snap.projectRoot}")`);
    }

    const unrevIndices = [];
    for (let i = 0; i < snap.entries.length; i++) {
      if (!snap.entries[i].reverted) unrevIndices.push(i);
    }
    if (!unrevIndices.length) {
      throw new HttpError(400, `Call #${callId} has no remaining entries to revert`);
    }

    let selectedIndices = unrevIndices;
    if (opts && Array.isArray(opts.entryIndices)) {
      const seen = new Set();
      const cleaned = [];
      for (const rawIdx of opts.entryIndices) {
        const idx = Number(rawIdx);
        if (!Number.isInteger(idx) || idx < 0 || idx >= snap.entries.length) {
          throw new HttpError(400, `Invalid snapshot entry index: ${rawIdx}`);
        }
        if (seen.has(idx)) continue;
        seen.add(idx);
        if (snap.entries[idx].reverted) {
          throw new HttpError(400, `Snapshot entry #${idx} (${snap.entries[idx].rel || snap.entries[idx].dstRel || 'file'}) was already reverted`);
        }
        cleaned.push(idx);
      }
      if (!cleaned.length) {
        throw new HttpError(400, 'Select at least one file to revert');
      }
      cleaned.sort((a, b) => a - b);
      const isPartialSelection = cleaned.length < snap.entries.length;
      if (isPartialSelection && !canPartialRevertSnapshot(snap)) {
        throw new HttpError(400, 'Snapshots containing file moves must be reverted atomically');
      }
      selectedIndices = cleaned;
    }

    const selectedEntries = selectedIndices.map(i => snap.entries[i]);

    // Re-validate every target path against jail, Secret Guard & git-internal guards
    for (const e of selectedEntries) {
      if (e.kind === 'file') {
        pathGuard.resolveInProject(e.abs);
        if (typeof pathGuard.assertWritable === 'function') pathGuard.assertWritable(e.abs);
        pathGuard.assertNotSensitive(e.abs);
        pathGuard.assertNotGitInternal(e.abs);
      } else if (e.kind === 'move') {
        pathGuard.resolveInProject(e.srcAbs);
        pathGuard.resolveInProject(e.dstAbs);
        if (typeof pathGuard.assertWritable === 'function') {
          pathGuard.assertWritable(e.srcAbs);
          pathGuard.assertWritable(e.dstAbs);
        }
        pathGuard.assertNotSensitive(e.srcAbs);
        pathGuard.assertNotSensitive(e.dstAbs);
        pathGuard.assertNotGitInternal(e.srcAbs);
        pathGuard.assertNotGitInternal(e.dstAbs);
      }
    }

    // Conflict detection: verify file(s) on disk match post-call state unless force === true
    if (!force) {
      const conflicts = [];
      for (const e of selectedEntries) {
        if (e.supersededInBatch) continue;
        if (e.kind === 'file') {
          const existsNow = await pathExists(e.abs);
          if (e.postHash === null) {
            if (existsNow) conflicts.push(e.rel);
          } else {
            if (!existsNow) {
              conflicts.push(e.rel);
            } else {
              try {
                const curHash = sha256Buf(await fs.promises.readFile(e.abs));
                if (curHash !== e.postHash) conflicts.push(e.rel);
              } catch {
                conflicts.push(e.rel);
              }
            }
          }
        } else if (e.kind === 'move') {
          const checkSrc = !e.supersededSrcInBatch;
          const checkDst = !e.supersededDstInBatch;
          if (!checkSrc && !checkDst) continue;
          const isCaseOnlyWin32 = process.platform === 'win32' &&
            !!(e.srcAbs && e.dstAbs && canonPathKey(e.srcAbs) === canonPathKey(e.dstAbs));
          const dstExists = checkDst ? await pathExists(e.dstAbs) : true;
          const srcExists = (checkSrc && !isCaseOnlyWin32) ? await pathExists(e.srcAbs) : false;
          if ((checkDst && !dstExists) || (checkSrc && srcExists)) {
            conflicts.push(`${e.srcRel} → ${e.dstRel}`);
          } else if (checkDst && e.postHash) {
            try {
              const curHash = sha256Buf(await fs.promises.readFile(e.dstAbs));
              if (curHash !== e.postHash) conflicts.push(e.dstRel);
            } catch {
              conflicts.push(e.dstRel);
            }
          }
        }
      }
      if (conflicts.length) {
        const err = new HttpError(409, `File(s) modified after call #${callId}: ${conflicts.join(', ')}. Force revert?`, 'SNAPSHOT_CONFLICT');
        err.conflict = true;
        err.conflicts = conflicts;
        throw err;
      }
    }

    // Apply revert in reverse order
    const nowIso = new Date().toISOString();
    const revertedPaths = [];
    for (let i = selectedIndices.length - 1; i >= 0; i--) {
      const e = snap.entries[selectedIndices[i]];
      if (e.kind === 'file') {
        if (e.existed) {
          await fs.promises.mkdir(path.dirname(e.abs), { recursive: true });
          await fs.promises.writeFile(e.abs, e.prevBuf);
          revertedPaths.push(`restored ${e.rel}`);
        } else {
          if (await pathExists(e.abs)) {
            await fs.promises.unlink(e.abs);
            revertedPaths.push(`removed ${e.rel}`);
          } else {
            revertedPaths.push(`${e.rel} (already absent)`);
          }
        }
      } else if (e.kind === 'move') {
        if (await pathExists(e.dstAbs)) {
          await fs.promises.mkdir(path.dirname(e.srcAbs), { recursive: true });
          await movePathCrossDevice(e.dstAbs, e.srcAbs);
        }
        revertedPaths.push(`moved back ${e.dstRel} → ${e.srcRel}`);
      }
      e.reverted = true;
      e.revertedAt = nowIso;
    }

    const totalCount = snap.entries.length;
    const revertedCount = snap.entries.filter(e => e.reverted).length;
    const allReverted = revertedCount >= totalCount;
    if (allReverted) {
      snap.reverted = true;
      snap.revertedAt = nowIso;
    }
    if (pushServerLog) {
      const partialNote = !allReverted ? `, partial ${revertedCount}/${totalCount}` : '';
      pushServerLog('warn', 'server', `Reverted call #${callId} (${snap.tool}${force ? ', forced' : ''}${partialNote}): ${revertedPaths.join(', ')}`, { callId });
    }
    return {
      callId,
      revertedAt: nowIso,
      partial: !allReverted,
      revertedCount,
      totalCount,
      details: revertedPaths
    };
  }

  function normRelKey(rel) {
    const cleaned = String(rel || '').replace(/\\/g, '/').replace(/^\.\//, '');
    return process.platform === 'win32' ? cleaned.toLowerCase() : cleaned;
  }

  function listChangedFiles() {
    const projectRoot = getProjectRoot();
    const byKey = new Map();
    for (const snap of callSnapshots.values()) {
      if (!snap || snap.unavailableReason || snap.projectRoot !== projectRoot) continue;
      const entries = Array.isArray(snap.entries) ? snap.entries : [];
      for (let idx = 0; idx < entries.length; idx++) {
        const e = entries[idx];
        if (!e || typeof e !== 'object') continue;
        const rel = e.kind === 'move' ? (e.dstRel || e.srcRel || '') : (e.rel || '');
        if (!rel) continue;
        const key = normRelKey(rel);
        let rec = byKey.get(key);
        if (!rec) {
          rec = {
            rel,
            kind: e.kind === 'move' ? 'move' : 'file',
            srcRel: e.kind === 'move' ? (e.srcRel || '') : '',
            dstRel: e.kind === 'move' ? (e.dstRel || '') : '',
            existedInitially: e.kind === 'move' ? true : !!e.existed,
            deletedAtEnd: e.kind === 'file' ? (e.postHash === null) : false,
            activeCount: 0,
            totalCount: 0,
            callIds: [],
            latestCallId: snap.callId,
            earliestCallId: snap.callId,
            latestTool: snap.tool || '',
            latestTs: snap.ts || '',
            hasMove: e.kind === 'move'
          };
          byKey.set(key, rec);
        }
        rec.totalCount++;
        if (!e.reverted) rec.activeCount++;
        if (!rec.callIds.includes(snap.callId)) rec.callIds.push(snap.callId);
        if (e.kind === 'move') {
          rec.hasMove = true;
          rec.kind = 'move';
          rec.srcRel = e.srcRel || rec.srcRel;
          rec.dstRel = e.dstRel || rec.dstRel;
        }
        if (snap.callId >= rec.latestCallId) {
          rec.latestCallId = snap.callId;
          rec.latestTool = snap.tool || rec.latestTool;
          rec.latestTs = snap.ts || rec.latestTs;
          rec.deletedAtEnd = e.kind === 'file' ? (e.postHash === null) : false;
        }
        if (snap.callId < rec.earliestCallId) {
          rec.earliestCallId = snap.callId;
          rec.existedInitially = e.kind === 'move' ? true : !!e.existed;
        }
      }
    }
    const out = [];
    for (const rec of byKey.values()) {
      const canRevert = rec.activeCount > 0;
      const reverted = !canRevert;
      let status = 'modified';
      if (reverted) status = 'reverted';
      else if (rec.hasMove) status = 'moved';
      else if (!rec.existedInitially && !rec.deletedAtEnd) status = 'created';
      else if (rec.existedInitially && rec.deletedAtEnd) status = 'deleted';
      else status = 'modified';
      out.push({
        rel: rec.rel,
        kind: rec.kind,
        srcRel: rec.srcRel,
        dstRel: rec.dstRel,
        status,
        canRevert,
        reverted,
        callCount: rec.callIds.length,
        callIds: [...rec.callIds].sort((a, b) => b - a),
        latestCallId: rec.latestCallId,
        earliestCallId: rec.earliestCallId,
        latestTool: rec.latestTool,
        latestTs: rec.latestTs
      });
    }
    out.sort((a, b) => {
      if (a.canRevert !== b.canRevert) return a.canRevert ? -1 : 1;
      return b.latestCallId - a.latestCallId;
    });
    return out;
  }

  function findEntriesForRel(relPath) {
    const projectRoot = getProjectRoot();
    const targetKey = normRelKey(relPath);
    if (!targetKey) return [];
    const matches = [];
    for (const snap of callSnapshots.values()) {
      if (!snap || snap.unavailableReason || snap.projectRoot !== projectRoot) continue;
      const entries = Array.isArray(snap.entries) ? snap.entries : [];
      for (let idx = 0; idx < entries.length; idx++) {
        const e = entries[idx];
        if (!e || typeof e !== 'object') continue;
        const eRel = e.kind === 'move' ? (e.dstRel || e.srcRel || '') : (e.rel || '');
        if (eRel && normRelKey(eRel) === targetKey) {
          matches.push({ snap, entry: e, entryIndex: idx });
        }
      }
    }
    matches.sort((a, b) => (a.snap.callId - b.snap.callId) || (a.entryIndex - b.entryIndex));
    return matches;
  }

  async function getFileDiffAsync(relPath, opts = {}) {
    const cleanRel = String(relPath || '').trim();
    if (!cleanRel) throw new HttpError(400, 'File path is required');
    const matches = findEntriesForRel(cleanRel);
    if (!matches.length) throw new HttpError(404, `No session snapshot found for ${cleanRel}`);

    const activeMatches = matches.filter(m => !m.entry.reverted);
    const scopeMatches = activeMatches.length ? activeMatches : matches;
    const earliest = scopeMatches[0];
    const latest = scopeMatches[scopeMatches.length - 1];
    const targetAbs = latest.entry.kind === 'move'
      ? (latest.entry.dstAbs || latest.entry.srcAbs)
      : latest.entry.abs;

    if (targetAbs) {
      pathGuard.resolveInProject(targetAbs);
      pathGuard.assertNotSensitive(targetAbs);
    }

    const MAX_DIFF_PREVIEW_BYTES = 64 * 1024;
    const redactFn = typeof opts.redactSecrets === 'function' ? opts.redactSecrets : (s) => String(s ?? '');

    const existedBefore = earliest.entry.kind === 'move' ? true : !!earliest.entry.existed;
    let beforeBuf = Buffer.alloc(0);
    if (earliest.entry.kind === 'file' && existedBefore && Buffer.isBuffer(earliest.entry.prevBuf)) {
      beforeBuf = earliest.entry.prevBuf;
    }

    let existsNow = false;
    let afterBuf = Buffer.alloc(0);
    if (targetAbs && await pathExists(targetAbs)) {
      existsNow = true;
      try {
        afterBuf = await fs.promises.readFile(targetAbs);
      } catch {
        afterBuf = Buffer.alloc(0);
      }
    }

    if (earliest.entry.kind === 'move' && !beforeBuf.length && existsNow) {
      beforeBuf = afterBuf;
    }

    const isBin = (buf) => {
      const n = Math.min(buf.length, 4096);
      for (let i = 0; i < n; i++) {
        if (buf[i] === 0) return true;
      }
      return false;
    };
    const binary = isBin(beforeBuf) || isBin(afterBuf);
    let truncated = false;
    let beforeText = '';
    let afterText = '';
    if (!binary) {
      if (beforeBuf.length > MAX_DIFF_PREVIEW_BYTES) {
        truncated = true;
        beforeText = redactFn(beforeBuf.subarray(0, MAX_DIFF_PREVIEW_BYTES).toString('utf8'));
      } else {
        beforeText = redactFn(beforeBuf.toString('utf8'));
      }
      if (afterBuf.length > MAX_DIFF_PREVIEW_BYTES) {
        truncated = true;
        afterText = redactFn(afterBuf.subarray(0, MAX_DIFF_PREVIEW_BYTES).toString('utf8'));
      } else {
        afterText = redactFn(afterBuf.toString('utf8'));
      }
    }

    const callIds = [...new Set(matches.map(m => m.snap.callId))].sort((a, b) => b - a);
    const canRevert = activeMatches.length > 0;
    const status = !canRevert
      ? 'reverted'
      : (latest.entry.kind === 'move' ? 'moved' : (!existedBefore && existsNow ? 'created' : (existedBefore && !existsNow ? 'deleted' : 'modified')));

    return {
      rel: latest.entry.kind === 'move' ? (latest.entry.dstRel || latest.entry.srcRel || cleanRel) : (latest.entry.rel || cleanRel),
      kind: latest.entry.kind === 'move' ? 'move' : 'file',
      srcRel: latest.entry.kind === 'move' ? (latest.entry.srcRel || '') : '',
      dstRel: latest.entry.kind === 'move' ? (latest.entry.dstRel || '') : '',
      status,
      canRevert,
      existedBefore,
      existsNow,
      binary,
      truncated,
      beforeText,
      afterText,
      callIds,
      latestCallId: latest.snap.callId,
      latestTool: latest.snap.tool || '',
      latestTs: latest.snap.ts || ''
    };
  }

  async function revertFileAsync(relPath, force = false) {
    const cleanRel = String(relPath || '').trim();
    if (!cleanRel) throw new HttpError(400, 'File path is required');
    const matches = findEntriesForRel(cleanRel);
    const activeMatches = matches.filter(m => !m.entry.reverted);
    if (!activeMatches.length) {
      throw new HttpError(matches.length ? 400 : 404, matches.length ? `File "${cleanRel}" has already been reverted` : `No snapshot available for "${cleanRel}"`);
    }

    // If any active match is a move, delegate atomically to the snapshot's full revert (single-file moves)
    if (activeMatches.some(m => m.entry.kind === 'move')) {
      const latestMove = [...activeMatches].reverse().find(m => m.entry.kind === 'move');
      if (latestMove && latestMove.snap.entries.length === 1) {
        const res = await revertCallSnapshotAsync(latestMove.snap.callId, force);
        return { rel: cleanRel, revertedCalls: [latestMove.snap.callId], ...res };
      }
      throw new HttpError(400, `Move changes for "${cleanRel}" must be reverted atomically from call #${latestMove.snap.callId}`);
    }

    const earliest = activeMatches[0].entry;
    const latest = activeMatches[activeMatches.length - 1].entry;

    pathGuard.resolveInProject(earliest.abs);
    if (typeof pathGuard.assertWritable === 'function') pathGuard.assertWritable(earliest.abs);
    pathGuard.assertNotSensitive(earliest.abs);
    pathGuard.assertNotGitInternal(earliest.abs);

    // Conflict check against latest recorded postHash unless forced
    if (!force) {
      const existsNow = await pathExists(latest.abs);
      let conflicted = false;
      if (latest.postHash === null) {
        if (existsNow) conflicted = true;
      } else if (!existsNow) {
        conflicted = true;
      } else {
        try {
          const curHash = sha256Buf(await fs.promises.readFile(latest.abs));
          if (curHash !== latest.postHash) conflicted = true;
        } catch {
          conflicted = true;
        }
      }
      if (conflicted) {
        const err = new HttpError(409, `File modified outside tracked calls after #${activeMatches[activeMatches.length - 1].snap.callId}: ${latest.rel}. Force revert?`, 'SNAPSHOT_CONFLICT');
        err.conflict = true;
        err.conflicts = [latest.rel];
        throw err;
      }
    }

    // Restore earliest pre-state
    const nowIso = new Date().toISOString();
    let detailMsg = '';
    if (earliest.existed) {
      await fs.promises.mkdir(path.dirname(earliest.abs), { recursive: true });
      await fs.promises.writeFile(earliest.abs, earliest.prevBuf);
      detailMsg = `restored ${earliest.rel}`;
    } else {
      if (await pathExists(earliest.abs)) {
        await fs.promises.unlink(earliest.abs);
        detailMsg = `removed ${earliest.rel}`;
      } else {
        detailMsg = `${earliest.rel} (already absent)`;
      }
    }

    const touchedCallIds = [];
    for (const m of activeMatches) {
      m.entry.reverted = true;
      m.entry.revertedAt = nowIso;
      if (!touchedCallIds.includes(m.snap.callId)) touchedCallIds.push(m.snap.callId);
      const total = m.snap.entries.length;
      const rev = m.snap.entries.filter(x => x && x.reverted).length;
      if (rev >= total) {
        m.snap.reverted = true;
        m.snap.revertedAt = nowIso;
      }
    }

    if (pushServerLog) {
      pushServerLog('warn', 'server', `Reverted file ${earliest.rel} across ${touchedCallIds.length} call(s)${force ? ' (forced)' : ''}: ${detailMsg}`);
    }

    return {
      rel: earliest.rel,
      revertedAt: nowIso,
      revertedCalls: touchedCallIds,
      details: [detailMsg]
    };
  }

  function clearSnapshots() {
    callSnapshots.clear();
  }

  return {
    MAX_SINGLE_SNAPSHOT_BYTES,
    formatBytesShort,
    recordCallSnapshot,
    getSnapshotMeta,
    listChangedFiles,
    getFileDiffAsync,
    revertFileAsync,
    revertCallSnapshotAsync,
    clearSnapshots
  };
}

module.exports = {
  MAX_SNAPSHOTS,
  MAX_SNAPSHOT_TOTAL_BYTES,
  MAX_SINGLE_SNAPSHOT_BYTES,
  formatBytesShort,
  createSnapshotStore
};
