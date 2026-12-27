'use strict';

const fs = require('fs');
const path = require('path');
const { execFile } = require('child_process');
const { HttpError, buildSafeChildEnv, isSensitiveRelPath } = require('./security');
const { canonPathKey } = require('./tools/shared/fs-helpers');
const { findSystemBinaryAsync } = require('./tools/shared/process-resolver');

const GIT_STATUS_TTL_MS = 2500;
const MAX_DIFF_CHARS = 65536;

function normRelKey(rel) {
  const cleaned = String(rel || '').replace(/\\/g, '/').replace(/^\.\//, '');
  return process.platform === 'win32' ? cleaned.toLowerCase() : cleaned;
}

function isLikelyBinaryBuf(buf) {
  if (!buf || !buf.length) return false;
  const len = Math.min(buf.length, 8192);
  for (let i = 0; i < len; i++) {
    if (buf[i] === 0) return true;
  }
  return false;
}

function runGitCommandAsync(gitBin, args, cwd, { timeoutMs = 8000, maxBuffer = 8 * 1024 * 1024, input = null, encoding = 'utf8' } = {}) {
  return new Promise((resolve) => {
    const env = buildSafeChildEnv();
    const opts = { cwd, env, windowsHide: true, timeout: timeoutMs, maxBuffer, encoding };
    const child = execFile(gitBin, args, opts, (err, stdout, stderr) => {
      if (err) {
        return resolve({
          ok: false,
          code: typeof err.code === 'number' ? err.code : 1,
          stdout: stdout || (encoding === 'buffer' ? Buffer.alloc(0) : ''),
          stderr: String(stderr || err.message || '')
        });
      }
      resolve({
        ok: true,
        code: 0,
        stdout: stdout || (encoding === 'buffer' ? Buffer.alloc(0) : ''),
        stderr: String(stderr || '')
      });
    });
    if (input != null && child.stdin) {
      try {
        child.stdin.write(input);
        child.stdin.end();
      } catch {}
    }
  });
}

async function findUpstreamGitRootAsync(projectRoot) {
  if (!projectRoot) return '';
  let cur = path.resolve(projectRoot);
  for (let i = 0; i < 32; i++) {
    try {
      await fs.promises.stat(path.join(cur, '.git'));
      return cur;
    } catch {}
    const parent = path.dirname(cur);
    if (!parent || parent === cur) return '';
    cur = parent;
  }
  return '';
}

function parsePorcelainZ(rawStdout) {
  const out = [];
  const tokens = String(rawStdout || '').split('\0');
  for (let i = 0; i < tokens.length; i++) {
    const tok = tokens[i];
    if (!tok || tok.length < 4) continue;
    const x = tok[0];
    const y = tok[1];
    if (tok[2] !== ' ') continue;
    const firstPath = tok.slice(3);
    let srcPath = '';
    let dstPath = firstPath;
    if (x === 'R' || x === 'C' || y === 'R' || y === 'C') {
      srcPath = tokens[i + 1] || '';
      i++;
    }
    out.push({ x, y, dstPath, srcPath });
  }
  return out;
}

function mapPorcelainStatus(x, y) {
  if (x === '?' && y === '?') return { status: 'created', kind: 'file', untracked: true };
  if (x === 'R' || y === 'R') return { status: 'moved', kind: 'move', untracked: false };
  if (x === 'A' && y !== 'D') return { status: 'created', kind: 'file', untracked: false };
  if (x === 'D' || y === 'D') return { status: 'deleted', kind: 'file', untracked: false };
  return { status: 'modified', kind: 'file', untracked: false };
}

function createGitChangedFilesTracker({
  pathGuard,
  snapshots,
  getProjectRoot,
  isProtectSecrets = () => true,
  backends = null,
  onChanged = () => {},
  now = Date.now
}) {
  let cache = {
    rootKey: '',
    mode: 'snapshot',
    gitRoot: '',
    files: null,
    sig: '',
    ts: 0
  };
  let refreshInFlight = null;

  function invalidate() {
    cache.ts = 0;
    cache.rootKey = '';
    cache.files = null;
    cache.sig = '';
  }

  async function resolveGitContextAsync() {
    const projectRoot = getProjectRoot();
    if (!projectRoot) return null;
    const gitRoot = await findUpstreamGitRootAsync(projectRoot);
    if (!gitRoot) return null;
    const gitBin = (backends && typeof backends.resolveServiceBinaryAsync === 'function')
      ? await backends.resolveServiceBinaryAsync('git', projectRoot)
      : await findSystemBinaryAsync('git', projectRoot);
    if (!gitBin) return null;
    const relSubdir = path.relative(gitRoot, projectRoot).split(path.sep).join('/');
    const scopeArg = (!relSubdir || relSubdir === '.') ? '.' : relSubdir;
    return { projectRoot, gitRoot, gitBin, scopeArg };
  }

  async function checkGitIgnoredSetAsync(gitCtx, repoRels) {
    const ignored = new Set();
    if (!repoRels.length) return ignored;
    const res = await runGitCommandAsync(
      gitCtx.gitBin,
      ['check-ignore', '-z', '--stdin'],
      gitCtx.gitRoot,
      { input: repoRels.join('\0') + '\0' }
    );
    if (res.stdout) {
      for (const p of String(res.stdout).split('\0')) {
        if (p) ignored.add(normRelKey(p));
      }
    }
    return ignored;
  }

  function toProjectRel(projectRoot, gitRoot, repoRel) {
    const abs = path.resolve(gitRoot, repoRel);
    const rel = path.relative(projectRoot, abs).split(path.sep).join('/');
    if (!rel || rel === '.' || rel === '..' || rel.startsWith('../') || path.isAbsolute(rel)) {
      return null;
    }
    return { abs, rel };
  }

  async function computeChangedFilesAsync() {
    const projectRoot = getProjectRoot();
    const snapFiles = (snapshots && typeof snapshots.listChangedFiles === 'function')
      ? snapshots.listChangedFiles()
      : [];
    if (!projectRoot) {
      return { mode: 'snapshot', gitRoot: '', files: snapFiles };
    }
    const gitCtx = await resolveGitContextAsync();
    if (!gitCtx) {
      return { mode: 'snapshot', gitRoot: '', files: snapFiles };
    }

    const stRes = await runGitCommandAsync(
      gitCtx.gitBin,
      ['status', '--porcelain=v1', '-z', '-uall', '--', gitCtx.scopeArg],
      gitCtx.gitRoot
    );
    if (!stRes.ok) {
      return { mode: 'snapshot', gitRoot: '', files: snapFiles };
    }

    const protectSecrets = !!isProtectSecrets();
    const snapByKey = new Map();
    for (const s of snapFiles) {
      if (s && s.rel) snapByKey.set(normRelKey(s.rel), s);
    }

    const merged = [];
    const seenKeys = new Set();
    const entries = parsePorcelainZ(stRes.stdout);

    for (const e of entries) {
      const mapped = toProjectRel(projectRoot, gitCtx.gitRoot, e.dstPath);
      if (!mapped) continue;
      const { abs, rel } = mapped;
      if (protectSecrets && (isSensitiveRelPath(rel) || pathGuard.isSensitivePath(abs))) continue;
      const key = normRelKey(rel);
      if (seenKeys.has(key)) continue;
      seenKeys.add(key);

      const info = mapPorcelainStatus(e.x, e.y);
      let srcRel = '';
      if (e.srcPath) {
        const mappedSrc = toProjectRel(projectRoot, gitCtx.gitRoot, e.srcPath);
        srcRel = mappedSrc ? mappedSrc.rel : e.srcPath;
      }
      const snap = snapByKey.get(key) || null;
      merged.push({
        rel,
        kind: info.kind,
        srcRel,
        dstRel: info.kind === 'move' ? rel : '',
        status: info.status,
        canRevert: true,
        reverted: false,
        gitTracked: true,
        gitIgnored: false,
        untracked: !!info.untracked,
        source: snap ? 'both' : 'git',
        callCount: snap ? snap.callCount : 0,
        callIds: snap ? snap.callIds : [],
        latestCallId: snap ? snap.latestCallId : 0,
        earliestCallId: snap ? snap.earliestCallId : 0,
        latestTool: snap ? snap.latestTool : 'git',
        latestTs: snap ? snap.latestTs : ''
      });
    }

    // Check snapshot entries that are not in git status (gitignored edits or @alias mounted roots)
    const nonGitSnapCandidates = [];
    const repoRelBySnapKey = new Map();
    for (const s of snapFiles) {
      if (!s || !s.rel) continue;
      const key = normRelKey(s.rel);
      if (seenKeys.has(key)) continue;
      if (s.reverted) continue;
      if (s.rel.startsWith('@')) {
        merged.push({ ...s, gitTracked: false, gitIgnored: false, source: 'snapshot' });
        seenKeys.add(key);
        continue;
      }
      const abs = path.resolve(projectRoot, s.rel);
      if (protectSecrets && (isSensitiveRelPath(s.rel) || pathGuard.isSensitivePath(abs))) continue;
      const repoRel = path.relative(gitCtx.gitRoot, abs).split(path.sep).join('/');
      if (repoRel && !repoRel.startsWith('..') && !path.isAbsolute(repoRel)) {
        nonGitSnapCandidates.push({ snap: s, key, repoRel });
        repoRelBySnapKey.set(key, repoRel);
      }
    }

    if (nonGitSnapCandidates.length > 0) {
      const ignoredSet = await checkGitIgnoredSetAsync(gitCtx, nonGitSnapCandidates.map(c => c.repoRel));
      for (const c of nonGitSnapCandidates) {
        const isIgn = ignoredSet.has(normRelKey(c.repoRel));
        if (isIgn) {
          merged.push({
            ...c.snap,
            gitTracked: false,
            gitIgnored: true,
            source: 'snapshot'
          });
          seenKeys.add(c.key);
        }
      }
    }

    merged.sort((a, b) => {
      if (a.canRevert !== b.canRevert) return a.canRevert ? -1 : 1;
      if ((a.latestCallId || 0) !== (b.latestCallId || 0)) return (b.latestCallId || 0) - (a.latestCallId || 0);
      return a.rel.localeCompare(b.rel, undefined, { sensitivity: 'base' });
    });

    return { mode: 'git', gitRoot: gitCtx.gitRoot, files: merged };
  }

  function refreshAsync({ notify = true } = {}) {
    const projectRoot = getProjectRoot();
    const rootKey = projectRoot ? canonPathKey(projectRoot) : '';
    if (refreshInFlight) return refreshInFlight;
    refreshInFlight = computeChangedFilesAsync().then((res) => {
      const nextSig = JSON.stringify([res.mode, (res.files || []).map(f => [f.rel, f.status, f.canRevert ? 1 : 0, f.gitIgnored ? 1 : 0, f.callCount || 0])]);
      const changed = nextSig !== cache.sig || cache.rootKey !== rootKey;
      cache = {
        rootKey,
        mode: res.mode,
        gitRoot: res.gitRoot,
        files: res.files,
        sig: nextSig,
        ts: now()
      };
      if (notify && changed) {
        try { onChanged(); } catch {}
      }
      return res;
    }).catch(() => {
      const fallback = (snapshots && typeof snapshots.listChangedFiles === 'function') ? snapshots.listChangedFiles() : [];
      return { mode: 'snapshot', gitRoot: '', files: fallback };
    }).finally(() => {
      refreshInFlight = null;
    });
    return refreshInFlight;
  }

  function getCachedView() {
    const projectRoot = getProjectRoot();
    const rootKey = projectRoot ? canonPathKey(projectRoot) : '';
    const stale = !cache.files || cache.rootKey !== rootKey || (now() - cache.ts) >= GIT_STATUS_TTL_MS;
    if (stale && projectRoot) {
      refreshAsync({ notify: true });
    }
    if (cache.files && cache.rootKey === rootKey) {
      return { mode: cache.mode, files: cache.files };
    }
    const snapFiles = (snapshots && typeof snapshots.listChangedFiles === 'function')
      ? snapshots.listChangedFiles()
      : [];
    return { mode: 'snapshot', files: snapFiles };
  }

  async function getFileDiffAsync(relPath, { redactSecrets = (s) => String(s ?? '') } = {}) {
    const projectRoot = getProjectRoot();
    if (!projectRoot) throw new HttpError(400, 'No active project folder');
    const abs = pathGuard.resolveInProject(relPath);
    pathGuard.assertNotSensitive(abs);
    const rel = pathGuard.relOf(abs);

    const gitCtx = !rel.startsWith('@') ? await resolveGitContextAsync() : null;
    if (gitCtx) {
      const repoRel = path.relative(gitCtx.gitRoot, abs).split(path.sep).join('/');
      if (repoRel && !repoRel.startsWith('..') && !path.isAbsolute(repoRel)) {
        const ignSet = await checkGitIgnoredSetAsync(gitCtx, [repoRel]);
        if (ignSet.has(normRelKey(repoRel))) {
          const snapDiff = await snapshots.getFileDiffAsync(rel, { redactSecrets });
          return { ...snapDiff, gitTracked: false, gitIgnored: true, source: 'snapshot' };
        }

        const headRes = await runGitCommandAsync(
          gitCtx.gitBin,
          ['show', `HEAD:${repoRel}`],
          gitCtx.gitRoot,
          { encoding: 'buffer', maxBuffer: 4 * 1024 * 1024 }
        );
        const hasHead = headRes.ok;
        const beforeBuf = hasHead && Buffer.isBuffer(headRes.stdout) ? headRes.stdout : Buffer.alloc(0);

        let afterBuf = Buffer.alloc(0);
        let existsNow = false;
        try {
          afterBuf = await fs.promises.readFile(abs);
          existsNow = true;
        } catch {}

        const binary = isLikelyBinaryBuf(beforeBuf) || isLikelyBinaryBuf(afterBuf);
        let status = 'modified';
        if (!hasHead && existsNow) status = 'created';
        else if (hasHead && !existsNow) status = 'deleted';

        if (binary) {
          return {
            rel,
            kind: 'file',
            status,
            canRevert: true,
            reverted: false,
            binary: true,
            truncated: false,
            existsNow,
            beforeText: '',
            afterText: '',
            gitTracked: true,
            gitIgnored: false,
            source: 'git'
          };
        }

        const rawBefore = beforeBuf.toString('utf8');
        const rawAfter = afterBuf.toString('utf8');
        const truncated = rawBefore.length > MAX_DIFF_CHARS || rawAfter.length > MAX_DIFF_CHARS;
        const beforeText = redactSecrets(rawBefore.slice(0, MAX_DIFF_CHARS));
        const afterText = redactSecrets(rawAfter.slice(0, MAX_DIFF_CHARS));

        return {
          rel,
          kind: 'file',
          status,
          canRevert: hasHead || existsNow,
          reverted: false,
          binary: false,
          truncated,
          existsNow,
          beforeText,
          afterText,
          gitTracked: true,
          gitIgnored: false,
          source: 'git'
        };
      }
    }

    return await snapshots.getFileDiffAsync(relPath, { redactSecrets });
  }

  async function revertFileAsync(relPath, force = false) {
    const projectRoot = getProjectRoot();
    if (!projectRoot) throw new HttpError(400, 'No active project folder');
    const abs = pathGuard.resolveInProject(relPath, { write: true });
    pathGuard.assertNotSensitive(abs);
    const rel = pathGuard.relOf(abs);

    const gitCtx = !rel.startsWith('@') ? await resolveGitContextAsync() : null;
    if (gitCtx) {
      const repoRel = path.relative(gitCtx.gitRoot, abs).split(path.sep).join('/');
      if (repoRel && !repoRel.startsWith('..') && !path.isAbsolute(repoRel)) {
        const ignSet = await checkGitIgnoredSetAsync(gitCtx, [repoRel]);
        if (ignSet.has(normRelKey(repoRel))) {
          const res = await snapshots.revertFileAsync(rel, force);
          invalidate();
          await refreshAsync({ notify: false });
          return { ...res, gitIgnored: true };
        }

        // Check whether this path is the destination of a staged/unstaged rename
        let renameSrcRepoRel = '';
        const stRes = await runGitCommandAsync(
          gitCtx.gitBin,
          ['status', '--porcelain=v1', '-z', '-uall', '--', gitCtx.scopeArg],
          gitCtx.gitRoot
        );
        if (stRes.ok && stRes.stdout) {
          const targetKey = normRelKey(repoRel);
          for (const e of parsePorcelainZ(stRes.stdout)) {
            if ((e.x === 'R' || e.y === 'R') && e.srcPath && normRelKey(e.dstPath) === targetKey) {
              renameSrcRepoRel = e.srcPath;
              break;
            }
          }
        }

        if (renameSrcRepoRel) {
          const resetRes = await runGitCommandAsync(
            gitCtx.gitBin,
            ['reset', 'HEAD', '--', repoRel, renameSrcRepoRel],
            gitCtx.gitRoot
          );
          if (!resetRes.ok) {
            await runGitCommandAsync(gitCtx.gitBin, ['rm', '--cached', '--force', '--', repoRel], gitCtx.gitRoot);
          }
          const coSrc = await runGitCommandAsync(
            gitCtx.gitBin,
            ['checkout', 'HEAD', '--', renameSrcRepoRel],
            gitCtx.gitRoot
          );
          if (!coSrc.ok) {
            throw new HttpError(400, `Git revert failed: ${coSrc.stderr.trim() || 'unable to restore renamed source from HEAD'}`);
          }
          try {
            await fs.promises.unlink(abs);
          } catch (err) {
            if (!err || err.code !== 'ENOENT') {
              throw new HttpError(400, `Could not remove renamed destination file: ${err?.message || err}`);
            }
          }
          invalidate();
          await refreshAsync({ notify: false });
          return { rel, reverted: true, source: 'git', revertedToHead: true, restoredFromRename: renameSrcRepoRel };
        }

        const inHead = await runGitCommandAsync(
          gitCtx.gitBin,
          ['cat-file', '-e', `HEAD:${repoRel}`],
          gitCtx.gitRoot
        );
        if (inHead.ok) {
          const co = await runGitCommandAsync(
            gitCtx.gitBin,
            ['checkout', 'HEAD', '--', repoRel],
            gitCtx.gitRoot
          );
          if (!co.ok) {
            throw new HttpError(400, `Git revert failed: ${co.stderr.trim() || 'unable to checkout HEAD'}`);
          }
        } else {
          const resetRes = await runGitCommandAsync(gitCtx.gitBin, ['reset', 'HEAD', '--', repoRel], gitCtx.gitRoot);
          if (!resetRes.ok) {
            await runGitCommandAsync(gitCtx.gitBin, ['rm', '--cached', '--force', '--', repoRel], gitCtx.gitRoot);
          }
          try {
            await fs.promises.unlink(abs);
          } catch (err) {
            if (!err || err.code !== 'ENOENT') {
              throw new HttpError(400, `Could not remove untracked file: ${err?.message || err}`);
            }
          }
        }
        invalidate();
        await refreshAsync({ notify: false });
        return { rel, reverted: true, source: 'git', revertedToHead: inHead.ok };
      }
    }

    const res = await snapshots.revertFileAsync(relPath, force);
    invalidate();
    return res;
  }

  return {
    invalidate,
    refreshAsync,
    getCachedView,
    getFileDiffAsync,
    revertFileAsync
  };
}

module.exports = {
  GIT_STATUS_TTL_MS,
  parsePorcelainZ,
  findUpstreamGitRootAsync,
  createGitChangedFilesTracker
};
