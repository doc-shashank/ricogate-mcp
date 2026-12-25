'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const {
  MAX_SNAPSHOTS,
  MAX_SNAPSHOT_TOTAL_BYTES,
  formatBytesShort,
  createSnapshotStore
} = require('../../server/snapshots');
const { createPathGuard, sha256Buf } = require('../../server/security');
const { createTempDir, writeFiles } = require('../helpers/workspace');
const { assertRejectsCode } = require('../helpers/assertions');

function makeStore(t, files = {}) {
  const dir = createTempDir(t, 'rgmcp-snap-');
  writeFiles(dir, files);
  let activeRoot = dir;
  const logs = [];
  const pathGuard = createPathGuard({
    getProjectRoot: () => activeRoot,
    isSkipJail: () => false,
    isDisableShell: () => true,
    isProtectSecrets: () => true
  });
  const store = createSnapshotStore({
    pathGuard,
    getProjectRoot: () => activeRoot,
    pushServerLog: (lvl, src, msg) => logs.push({ lvl, src, msg })
  });
  return {
    dir,
    store,
    logs,
    setRoot: (r) => { activeRoot = r; }
  };
}

describe('snapshot store unit behavior', () => {
  it('formats short byte sizes and enforces ring-buffer count and byte ceilings', (t) => {
    assert.equal(formatBytesShort(512), '512 B');
    assert.equal(formatBytesShort(2048), '2.0 KB');
    assert.equal(formatBytesShort(3 * 1024 * 1024), '3.0 MB');

    const { dir, store } = makeStore(t, { 'a.txt': 'v1\n' });
    const abs = path.join(dir, 'a.txt');

    // Evicts oldest entries beyond MAX_SNAPSHOTS
    for (let i = 1; i <= MAX_SNAPSHOTS + 5; i++) {
      store.recordCallSnapshot(i, 'write_file', [{
        kind: 'file', abs, rel: 'a.txt', existed: true,
        prevBuf: Buffer.from(`v${i}\n`), postHash: sha256Buf(Buffer.from('cur\n'))
      }]);
    }
    assert.equal(store.getSnapshotMeta(1).canRevert, false);
    assert.equal(store.getSnapshotMeta(5).canRevert, false);
    assert.equal(store.getSnapshotMeta(6).canRevert, true);
    assert.equal(store.getSnapshotMeta(MAX_SNAPSHOTS + 5).canRevert, true);

    // Single snapshot exceeding MAX_SNAPSHOT_TOTAL_BYTES records unavailableReason
    store.recordCallSnapshot(999, 'write_file', [{
      kind: 'file', abs, rel: 'a.txt', existed: true,
      prevBuf: Buffer.alloc(MAX_SNAPSHOT_TOTAL_BYTES + 1024),
      postHash: sha256Buf(Buffer.from('x'))
    }]);
    const bigMeta = store.getSnapshotMeta(999);
    assert.equal(bigMeta.canRevert, false);
    assert.match(bigMeta.revertNote, /ring buffer limit/);

    store.clearSnapshots();
    assert.equal(store.getSnapshotMeta(MAX_SNAPSHOTS + 5).canRevert, false);
  });

  it('rejects missing, unavailable, double-reverted, root-mismatched, and invalid entryIndices reverts', async (t) => {
    const otherDir = createTempDir(t, 'rgmcp-snap-other-');
    const { dir, store, setRoot } = makeStore(t, { 'f1.txt': 'after-1\n', 'f2.txt': 'after-2\n' });
    const abs1 = path.join(dir, 'f1.txt');
    const abs2 = path.join(dir, 'f2.txt');

    await assert.rejects(() => store.revertCallSnapshotAsync(404), { statusCode: 404 });

    store.recordCallSnapshot(10, 'write_file', [], 'Too large to snapshot');
    await assert.rejects(() => store.revertCallSnapshotAsync(10), { statusCode: 400 });

    store.recordCallSnapshot(20, 'write_files', [
      { kind: 'file', abs: abs1, rel: 'f1.txt', existed: true, prevBuf: Buffer.from('before-1\n'), postHash: sha256Buf(Buffer.from('after-1\n')) },
      { kind: 'file', abs: abs2, rel: 'f2.txt', existed: true, prevBuf: Buffer.from('before-2\n'), postHash: sha256Buf(Buffer.from('after-2\n')) }
    ]);

    // Invalid entryIndices cases
    await assert.rejects(() => store.revertCallSnapshotAsync(20, false, { entryIndices: [] }), { statusCode: 400 });
    await assert.rejects(() => store.revertCallSnapshotAsync(20, false, { entryIndices: [-1] }), { statusCode: 400 });
    await assert.rejects(() => store.revertCallSnapshotAsync(20, false, { entryIndices: [9] }), { statusCode: 400 });
    await assert.rejects(() => store.revertCallSnapshotAsync(20, false, { entryIndices: [0.5] }), { statusCode: 400 });

    // Project root mismatch blocks revert
    setRoot(otherDir);
    await assert.rejects(() => store.revertCallSnapshotAsync(20, false), /active project folder changed/i);
    setRoot(dir);

    // Partial revert deduplicates indices, rejects re-reverting same entry, and marks full revert when complete
    const p1 = await store.revertCallSnapshotAsync(20, false, { entryIndices: [0, 0] });
    assert.equal(p1.partial, true);
    assert.equal(fs.readFileSync(abs1, 'utf8'), 'before-1\n');
    await assert.rejects(() => store.revertCallSnapshotAsync(20, false, { entryIndices: [0] }), /already reverted/i);

    const p2 = await store.revertCallSnapshotAsync(20, false, { entryIndices: [1] });
    assert.equal(p2.partial, false);
    assert.equal(fs.readFileSync(abs2, 'utf8'), 'before-2\n');
    await assert.rejects(() => store.revertCallSnapshotAsync(20, false), /already reverted/i);
  });

  it('reverts move snapshots and detects move conflicts', async (t) => {
    const { dir, store } = makeStore(t, { 'dst.txt': 'moved-payload\n' });
    const srcAbs = path.join(dir, 'src.txt');
    const dstAbs = path.join(dir, 'dst.txt');

    store.recordCallSnapshot(30, 'move_file', [{
      kind: 'move',
      srcAbs,
      dstAbs,
      srcRel: 'src.txt',
      dstRel: 'dst.txt',
      postHash: sha256Buf(Buffer.from('moved-payload\n'))
    }]);

    // External tamper at dst triggers 409 SNAPSHOT_CONFLICT
    fs.writeFileSync(dstAbs, 'tampered\n');
    await assertRejectsCode(() => store.revertCallSnapshotAsync(30, false), 'SNAPSHOT_CONFLICT', { statusCode: 409, conflict: true });

    // Restore expected post-move content -> clean revert moves file back
    fs.writeFileSync(dstAbs, 'moved-payload\n');
    const res = await store.revertCallSnapshotAsync(30, false);
    assert.equal(res.partial, false);
    assert.equal(fs.readFileSync(srcAbs, 'utf8'), 'moved-payload\n');
    assert.equal(fs.existsSync(dstAbs), false);
  });

  it('aggregates changed files across multiple calls, generates session diffs, and supports per-file rollback with conflict checks', async (t) => {
    const { dir, store } = makeStore(t, { 'app.js': 'v2\n' });
    const appAbs = path.join(dir, 'app.js');
    const newAbs = path.join(dir, 'created.txt');
    fs.writeFileSync(newAbs, 'fresh\n');

    store.recordCallSnapshot(41, 'edit_files', [{
      kind: 'file', abs: appAbs, rel: 'app.js', existed: true,
      prevBuf: Buffer.from('v0\n'), postHash: sha256Buf(Buffer.from('v1\n'))
    }]);
    store.recordCallSnapshot(42, 'edit_files', [{
      kind: 'file', abs: appAbs, rel: 'app.js', existed: true,
      prevBuf: Buffer.from('v1\n'), postHash: sha256Buf(Buffer.from('v2\n'))
    }]);
    store.recordCallSnapshot(43, 'write_files', [{
      kind: 'file', abs: newAbs, rel: 'created.txt', existed: false,
      prevBuf: null, postHash: sha256Buf(Buffer.from('fresh\n'))
    }]);

    const files = store.listChangedFiles();
    assert.equal(files.length, 2);
    const appRec = files.find(f => f.rel === 'app.js');
    const newRec = files.find(f => f.rel === 'created.txt');
    assert.equal(appRec.status, 'modified');
    assert.equal(appRec.callCount, 2);
    assert.deepEqual(appRec.callIds, [42, 41]);
    assert.equal(newRec.status, 'created');

    // Session diff spans earliest pre-state (v0) to current disk state (v2)
    const diff = await store.getFileDiffAsync('app.js');
    assert.equal(diff.beforeText, 'v0\n');
    assert.equal(diff.afterText, 'v2\n');
    assert.equal(diff.canRevert, true);

    // External modification triggers 409 conflict unless force=true
    fs.writeFileSync(appAbs, 'external-tamper\n');
    await assertRejectsCode(() => store.revertFileAsync('app.js', false), 'SNAPSHOT_CONFLICT', { statusCode: 409, conflict: true });

    // Force revert restores earliest v0 content and marks both calls reverted
    const forced = await store.revertFileAsync('app.js', true);
    assert.deepEqual(forced.revertedCalls, [41, 42]);
    assert.equal(fs.readFileSync(appAbs, 'utf8'), 'v0\n');
    assert.equal(store.getSnapshotMeta(41).reverted, true);
    assert.equal(store.getSnapshotMeta(42).reverted, true);

    // Reverting a created file deletes it cleanly
    await store.revertFileAsync('created.txt', false);
    assert.equal(fs.existsSync(newAbs), false);
    assert.equal(store.listChangedFiles().every(f => f.reverted && !f.canRevert), true);
  });
});
