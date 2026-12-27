'use strict';

const fs = require('fs');
const path = require('path');
const { execFile } = require('child_process');
const { codedError, buildSafeChildEnv, isSensitiveRelPath } = require('../../security');
const { SKIP_DIRS, MAX_WALK_FILES, canonPathKey } = require('./fs-helpers');
const { findSystemBinaryAsync } = require('./process-resolver');

const INDEX_TTL_MS = 15_000;
const MAX_INDEX_FILES = Math.max(MAX_WALK_FILES || 5000, 15000);

function normKey(s) {
  const clean = String(s || '').replace(/\\/g, '/');
  return process.platform === 'win32' ? clean.toLowerCase() : clean;
}

function hasSkippedSegment(relPosix) {
  const segs = String(relPosix || '').split('/');
  for (let i = 0; i < segs.length - 1; i++) {
    if (SKIP_DIRS.has(segs[i])) return true;
  }
  return false;
}

/**
 * Given a list of relative POSIX paths sharing the same basename, compute the
 * shortest parent-qualified suffix (walking up to the workspace root) that
 * uniquely identifies each file within the group.
 */
function computeMinimalDisambiguatedPaths(relPaths) {
  const items = relPaths.map((rel) => {
    const clean = String(rel).replace(/\\/g, '/');
    const segs = clean.split('/').filter(Boolean);
    return { rel: clean, segs };
  });
  return items.map((item, idx) => {
    let chosen = item.rel;
    for (let take = 2; take <= item.segs.length; take++) {
      const cand = item.segs.slice(-take).join('/');
      const candKey = normKey(cand);
      let collides = false;
      for (let j = 0; j < items.length; j++) {
        if (j === idx) continue;
        const other = items[j];
        if (other.segs.length >= take) {
          const otherCand = other.segs.slice(-take).join('/');
          if (normKey(otherCand) === candKey) {
            collides = true;
            break;
          }
        }
      }
      if (!collides) {
        chosen = cand;
        break;
      }
    }
    return { rel: item.rel, shortPath: chosen };
  });
}

async function listFilesViaGitAsync(projectRoot, gitBin, signal) {
  return new Promise((resolve) => {
    if (signal?.aborted) return resolve(null);
    const env = buildSafeChildEnv();
    let settled = false;
    const finish = (val) => {
      if (settled) return;
      settled = true;
      resolve(val);
    };
    const child = execFile(
      gitBin,
      ['ls-files', '-z', '--cached', '--others', '--exclude-standard'],
      { cwd: projectRoot, env, windowsHide: true, timeout: 8000, maxBuffer: 8 * 1024 * 1024 },
      (err, stdout) => {
        if (err) return finish(null);
        const out = [];
        for (const raw of String(stdout || '').split('\0')) {
          if (!raw) continue;
          const rel = raw.replace(/\\/g, '/').replace(/^\.\//, '');
          if (!rel || hasSkippedSegment(rel)) continue;
          out.push(rel);
          if (out.length >= MAX_INDEX_FILES) break;
        }
        finish(out);
      }
    );
    if (signal) {
      const onAbort = () => {
        try { child.kill(); } catch {}
        finish(null);
      };
      if (signal.aborted) onAbort();
      else signal.addEventListener('abort', onAbort, { once: true });
    }
  });
}

function shouldSkipShortLookup(rawPath) {
  const s = String(rawPath || '').trim();
  if (!s) return true;
  if (s === '.' || s === '..') return true;
  if (s.includes('\0')) return true;
  if (s.startsWith('@') || s.startsWith('/') || s.startsWith('\\')) return true;
  if (s.startsWith('./') || s.startsWith('.\\') || s.startsWith('../') || s.startsWith('..\\')) return true;
  if (/^[A-Za-z]:/.test(s)) return true;
  const segs = s.replace(/\\/g, '/').split('/');
  if (segs.includes('..') || segs.includes('.')) return true;
  return false;
}

function createFilenameIndex({
  pathGuard,
  fsHelpers,
  getProjectRoot,
  isProtectSecrets = () => true,
  backends = null,
  now = Date.now
}) {
  let cached = null;
  let inFlight = null;
  let cacheGen = 0;

  function invalidate() {
    cacheGen++;
    cached = null;
    inFlight = null;
  }

  async function buildIndexAsync(projectRoot, protectSecrets, signal) {
    let relFiles = null;
    try {
      await fs.promises.stat(path.join(projectRoot, '.git'));
      const gitBin = (backends && typeof backends.resolveServiceBinaryAsync === 'function')
        ? await backends.resolveServiceBinaryAsync('git', projectRoot)
        : await findSystemBinaryAsync('git', projectRoot);
      if (gitBin) {
        relFiles = await listFilesViaGitAsync(projectRoot, gitBin, signal);
      }
    } catch {}

    if (!Array.isArray(relFiles)) {
      const walk = await fsHelpers.walkFiles(projectRoot, null, 0, true, signal);
      relFiles = [];
      for (const abs of walk.files || []) {
        const rel = path.relative(projectRoot, abs).split(path.sep).join('/');
        if (!rel || rel.startsWith('..') || hasSkippedSegment(rel)) continue;
        relFiles.push(rel);
        if (relFiles.length >= MAX_INDEX_FILES) break;
      }
    }

    const byBasename = new Map();
    const allFiles = [];
    const seen = new Set();
    for (const rel of relFiles) {
      const clean = String(rel).replace(/\\/g, '/').replace(/^\.\//, '');
      if (!clean || clean.startsWith('..') || hasSkippedSegment(clean)) continue;
      if (protectSecrets && isSensitiveRelPath(clean)) continue;
      const rk = normKey(clean);
      if (seen.has(rk)) continue;
      seen.add(rk);
      allFiles.push(clean);
      const base = path.posix.basename(clean);
      const bk = normKey(base);
      let list = byBasename.get(bk);
      if (!list) {
        list = [];
        byBasename.set(bk, list);
      }
      list.push(clean);
    }

    for (const list of byBasename.values()) {
      list.sort((a, b) => a.localeCompare(b));
    }

    const duplicateGroups = [];
    let uniqueCount = 0;
    for (const list of byBasename.values()) {
      if (list.length === 1) {
        uniqueCount++;
      } else if (list.length > 1) {
        duplicateGroups.push({
          basename: path.posix.basename(list[0]),
          files: computeMinimalDisambiguatedPaths(list)
        });
      }
    }
    duplicateGroups.sort((a, b) => a.basename.localeCompare(b.basename));

    return {
      rootKey: canonPathKey(projectRoot),
      projectRoot,
      protectSecrets,
      builtAt: now(),
      allFiles,
      byBasename,
      uniqueCount,
      duplicateGroups
    };
  }

  async function ensureIndexAsync({ signal = null } = {}) {
    const projectRoot = getProjectRoot();
    if (!projectRoot) return null;
    const rootKey = canonPathKey(projectRoot);
    const protectSecrets = !!isProtectSecrets();
    if (
      cached &&
      cached.rootKey === rootKey &&
      cached.protectSecrets === protectSecrets &&
      (now() - cached.builtAt) < INDEX_TTL_MS
    ) {
      return cached;
    }
    if (inFlight && inFlight.rootKey === rootKey && inFlight.protectSecrets === protectSecrets) {
      return inFlight.promise;
    }
    const gen = cacheGen;
    const promise = buildIndexAsync(projectRoot, protectSecrets, signal).then((res) => {
      if (gen === cacheGen && res) cached = res;
      return res;
    }).finally(() => {
      if (inFlight && inFlight.promise === promise) inFlight = null;
    });
    inFlight = { rootKey, protectSecrets, promise };
    return promise;
  }

  function filterSafeMatches(matches, projectRoot, protectSecrets) {
    if (!protectSecrets) return matches;
    const out = [];
    for (const rel of matches) {
      if (isSensitiveRelPath(rel)) continue;
      const abs = path.resolve(projectRoot, rel);
      if (pathGuard.isSensitivePath(abs)) continue;
      out.push(rel);
    }
    return out;
  }

  async function resolveShortPathAsync(rawPath, { signal = null } = {}) {
    if (typeof rawPath !== 'string' || shouldSkipShortLookup(rawPath)) {
      return rawPath;
    }
    const cleaned = rawPath.trim().replace(/\\/g, '/');
    const protectSecrets = !!isProtectSecrets();
    if (protectSecrets && isSensitiveRelPath(cleaned)) {
      return rawPath;
    }

    // Prefer an exact literal file/directory if it already exists in the workspace
    try {
      const literalAbs = pathGuard.resolveInProject(rawPath);
      try {
        await fs.promises.stat(literalAbs);
        return rawPath;
      } catch {}
    } catch {
      return rawPath;
    }

    const idx = await ensureIndexAsync({ signal });
    if (!idx) return rawPath;

    let rawMatches = [];
    if (!cleaned.includes('/')) {
      rawMatches = idx.byBasename.get(normKey(cleaned)) || [];
    } else {
      const suffixNeedle = '/' + normKey(cleaned);
      const exactNeedle = normKey(cleaned);
      for (const rel of idx.allFiles) {
        const rk = normKey(rel);
        if (rk === exactNeedle || rk.endsWith(suffixNeedle)) {
          rawMatches.push(rel);
        }
      }
    }

    if (!rawMatches.length) return rawPath;
    const safeMatches = filterSafeMatches(rawMatches, idx.projectRoot, protectSecrets);
    if (safeMatches.length === 0) return rawPath;
    if (safeMatches.length === 1) return safeMatches[0];

    const disambiguated = computeMinimalDisambiguatedPaths(safeMatches);
    const listed = disambiguated.slice(0, 15).map((d) => d.rel);
    const more = disambiguated.length > 15 ? ` (+${disambiguated.length - 15} more)` : '';
    throw codedError(
      'AMBIGUOUS_FILENAME',
      `Filename "${rawPath}" is not unique (${safeMatches.length} matching files). Specify a fuller path: ${listed.join(', ')}${more}`,
      { filename: rawPath, matches: safeMatches }
    );
  }

  async function getSummaryReportAsync({ maxGroups = 20, maxPathsPerGroup = 5, signal = null } = {}) {
    const idx = await ensureIndexAsync({ signal });
    if (!idx) return null;
    const protectSecrets = !!isProtectSecrets();
    const safeGroups = [];
    for (const grp of idx.duplicateGroups) {
      const safeFiles = grp.files.filter((f) => {
        if (!protectSecrets) return true;
        if (isSensitiveRelPath(f.rel)) return false;
        return !pathGuard.isSensitivePath(path.resolve(idx.projectRoot, f.rel));
      });
      if (safeFiles.length > 1) {
        safeGroups.push({
          basename: grp.basename,
          files: safeFiles.slice(0, maxPathsPerGroup),
          totalInGroup: safeFiles.length
        });
      }
    }
    return {
      totalFiles: idx.allFiles.length,
      uniqueCount: idx.uniqueCount,
      duplicateGroupCount: safeGroups.length,
      shownGroups: safeGroups.slice(0, maxGroups),
      omittedGroups: Math.max(0, safeGroups.length - maxGroups)
    };
  }

  function prewarm() {
    ensureIndexAsync().catch(() => {});
  }

  return {
    invalidate,
    prewarm,
    ensureIndexAsync,
    resolveShortPathAsync,
    getSummaryReportAsync
  };
}

module.exports = {
  INDEX_TTL_MS,
  computeMinimalDisambiguatedPaths,
  createFilenameIndex
};
