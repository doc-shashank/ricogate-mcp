'use strict';

const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');
const { isSensitiveRelPath, buildSafeChildEnv, codedError } = require('../../security');
const {
  SKIP_DIRS,
  MAX_WALK_FILES,
  MAX_WALK_DEPTH,
  NOISY_SEARCH_BASENAMES,
  LOCKFILE_EXCLUDES,
  canonPathKey,
  isNoisySearchFile,
  globToRegExp,
  readTextFileAsync
} = require('../shared/fs-helpers');
const { formatBytesShort, safePrefix, escapeRegExpStr } = require('../shared/output');
const { runGit } = require('./git');

function execSearchProcess(bin, args, cwd, env, timeoutMs = 10000, killJob = null, signal = null) {
  if (signal?.aborted) {
    return Promise.resolve({ exitCode: -1, stdout: '', timedOut: false, cappedBuf: false, aborted: true });
  }
  const terminateChild = (child) => {
    if (typeof killJob === 'function') killJob({ pid: child.pid });
    else { try { child.kill(); } catch {} }
  };
  return new Promise((resolve) => {
    const child = spawn(bin, args, {
      cwd,
      env,
      shell: false,
      windowsHide: true,
      detached: process.platform !== 'win32'
    });
    const chunks = [];
    let totalBytes = 0;
    const MAX_BUF = 4 * 1024 * 1024;
    let cappedBuf = false;
    let didTimeout = false;
    let didAbort = false;
    let settled = false;
    let forceTimer = null;
    const onAbort = () => {
      didAbort = true;
      terminateChild(child);
      forceTimer = setTimeout(() => {
        try { child.stdout?.destroy(); } catch {}
        done({ exitCode: -1, stdout: Buffer.concat(chunks, totalBytes).toString('utf8'), timedOut: didTimeout, cappedBuf, aborted: true });
      }, 500);
      forceTimer.unref();
    };
    const done = (res) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (forceTimer) clearTimeout(forceTimer);
      if (signal) { try { signal.removeEventListener('abort', onAbort); } catch {} }
      resolve(res);
    };
    if (signal) signal.addEventListener('abort', onAbort, { once: true });
    child.stdout.on('data', (d) => {
      if (cappedBuf) return;
      const buf = Buffer.isBuffer(d) ? d : Buffer.from(d);
      if (totalBytes + buf.length > MAX_BUF) {
        chunks.push(buf.subarray(0, Math.max(0, MAX_BUF - totalBytes)));
        totalBytes = MAX_BUF;
        cappedBuf = true;
        terminateChild(child);
        return;
      }
      chunks.push(buf);
      totalBytes += buf.length;
    });
    child.stderr.resume();
    const timer = setTimeout(() => {
      didTimeout = true;
      terminateChild(child);
      forceTimer = setTimeout(() => {
        try { child.stdout?.destroy(); } catch {}
        done({ exitCode: -1, stdout: Buffer.concat(chunks, totalBytes).toString('utf8'), timedOut: true, cappedBuf, aborted: didAbort });
      }, 1500);
      forceTimer.unref();
    }, timeoutMs);
    child.on('close', (code) => done({ exitCode: code, stdout: Buffer.concat(chunks, totalBytes).toString('utf8'), timedOut: didTimeout, cappedBuf, aborted: didAbort }));
    child.on('error', () => done({ exitCode: -1, stdout: '', timedOut: false, cappedBuf: false, aborted: didAbort, spawnErr: true }));
  });
}

function getMountedExtraRoots(deps) {
  return typeof deps.getExtraRoots === 'function' ? (deps.getExtraRoots() || []) : [];
}

function isRootPathArg(p) {
  return !p || p === '.' || p === './';
}

function formatExtraRootsNotSearchedHint(extraRoots) {
  return `extra roots not searched (${extraRoots.map(r => '@' + r.alias).join(', ')}); pass path: "@alias" or all_roots: true`;
}

async function resolveRootTargetsAsync(deps, baseAbs, includeExtraRoots) {
  const rootTargets = [{ targetAbs: baseAbs, targetRel: deps.pathGuard.relOf(baseAbs) }];
  if (!includeExtraRoots) return rootTargets;
  for (const er of getMountedExtraRoots(deps)) {
    if (!er || !er.alias || !er.path) continue;
    try {
      const rawStat = await fs.promises.stat(er.path);
      if (!rawStat.isDirectory()) continue;
      const erAbs = deps.pathGuard.resolveInProject('@' + er.alias);
      const erStat = await fs.promises.stat(erAbs);
      if (!erStat.isDirectory()) continue;
      rootTargets.push({ targetAbs: erAbs, targetRel: deps.pathGuard.relOf(erAbs) });
    } catch {}
  }
  return rootTargets;
}

function createSkippedDirChecker(targetRel) {
  const cleanTarget = String(targetRel || '').replace(/\\/g, '/').replace(/^\/+|\/+$/g, '');
  const targetSegments = new Set(cleanTarget && cleanTarget !== '.' ? cleanTarget.split('/').filter(Boolean) : []);
  const hasSkippedDirSegment = (rel) => {
    const fullNorm = String(rel || '').replace(/\\/g, '/');
    const fullParts = fullNorm.split('/');
    for (let i = 0; i < fullParts.length - 1; i++) {
      if (fullParts[i] === '.git') return true;
    }
    let checkRel = fullNorm;
    if (cleanTarget && cleanTarget !== '.' && checkRel.startsWith(cleanTarget + '/')) {
      checkRel = checkRel.slice(cleanTarget.length + 1);
    }
    const parts = checkRel.split('/');
    for (let i = 0; i < parts.length - 1; i++) {
      if (SKIP_DIRS.has(parts[i])) return true;
    }
    return false;
  };
  return { targetSegments, hasSkippedDirSegment };
}

function compileExcludePatterns(raw) {
  if (raw === undefined || raw === null || raw === '') return [];
  const list = Array.isArray(raw) ? raw : [raw];
  const matchers = [];
  for (const item of list.slice(0, 25)) {
    if (typeof item !== 'string') continue;
    const pat = item.trim();
    if (!pat) continue;
    if (/[*?]/.test(pat)) {
      matchers.push({ raw: pat, re: globToRegExp(pat), needle: '' });
    } else {
      matchers.push({ raw: pat, re: null, needle: pat.toLowerCase() });
    }
  }
  return matchers;
}

function matchesExcludePatterns(rel, excludeMatchers) {
  if (!excludeMatchers || !excludeMatchers.length) return false;
  const normRel = String(rel || '').replace(/\\/g, '/');
  const name = path.posix.basename(normRel);
  const relLower = normRel.toLowerCase();
  for (const m of excludeMatchers) {
    if (m.re) {
      if (m.re.test(normRel) || m.re.test(name)) return true;
    } else if (relLower.includes(m.needle)) {
      return true;
    }
  }
  return false;
}

function buildWalkDirExcluder(deps, excludeMatchers, protectSecrets) {
  if ((!excludeMatchers || !excludeMatchers.length) && !protectSecrets) return null;
  return (fullDir, relPosix, dirName) => {
    const cleanRel = String(relPosix || dirName || '').replace(/\\/g, '/').replace(/^\/+|\/+$/g, '');
    if (protectSecrets && (isSensitiveRelPath(cleanRel) || isSensitiveRelPath(dirName) || deps.pathGuard.isSensitivePath(fullDir))) {
      return false; // Let file-level check count skippedSecrets accurately rather than silently dropping
    }
    if (!excludeMatchers || !excludeMatchers.length) return false;
    const relWithSlash = cleanRel ? `${cleanRel}/` : '';
    const nameLower = String(dirName || '').toLowerCase();
    const relLower = cleanRel.toLowerCase();
    for (const m of excludeMatchers) {
      if (m.re) {
        if (m.re.test(cleanRel) || m.re.test(relWithSlash) || m.re.test(dirName) || m.re.test(`${cleanRel}/_`)) {
          return true;
        }
      } else if (m.needle) {
        if (relLower.includes(m.needle) || nameLower === m.needle || `${relLower}/`.includes(m.needle)) {
          return true;
        }
      }
    }
    return false;
  };
}

async function resolveSearchBinaryAsync(deps, serviceId, searchRoot) {
  if (deps.backends && typeof deps.backends.resolveServiceBinaryAsync === 'function') {
    return await deps.backends.resolveServiceBinaryAsync(serviceId, searchRoot);
  }
  return await deps.runner.findSystemBinaryAsync(serviceId, searchRoot);
}

function isSameOrChildPath(candidateAbs, parentAbs) {
  const cKey = canonPathKey(path.resolve(candidateAbs));
  const pKey = canonPathKey(path.resolve(parentAbs));
  if (cKey === pKey) return true;
  const sep = pKey.endsWith(path.sep) ? '' : path.sep;
  return cKey.startsWith(pKey + sep);
}

function parseGitmodulesPaths(content) {
  const out = [];
  for (const rawLine of String(content || '').split(/\r?\n/)) {
    const m = rawLine.match(/^\s*path\s*=\s*(.+?)\s*$/i);
    if (!m) continue;
    let val = m[1].trim();
    if (val.startsWith('"') && val.endsWith('"') && val.length >= 2) {
      val = val.slice(1, -1).replace(/\\(.)/g, '$1');
    } else {
      const commentIdx = val.search(/\s+[#;]/);
      if (commentIdx >= 0) val = val.slice(0, commentIdx).trim();
    }
    if (val) out.push(val);
  }
  return out;
}

async function hasGitMarkerAsync(dirAbs) {
  try {
    await fs.promises.stat(path.join(dirAbs, '.git'));
    return true;
  } catch {
    return false;
  }
}

async function findGitRepoRootForTargetAsync(targetAbs, searchRoot, skipJail) {
  const resolvedRoot = path.resolve(searchRoot);
  const rootKey = canonPathKey(resolvedRoot);
  let cur = path.resolve(targetAbs || searchRoot);
  try {
    const st = await fs.promises.stat(cur);
    if (!st.isDirectory()) cur = path.dirname(cur);
  } catch {
    cur = resolvedRoot;
  }
  for (let i = 0; i < 32; i++) {
    if (await hasGitMarkerAsync(cur)) return cur;
    if (!skipJail && canonPathKey(cur) === rootKey) return '';
    const parent = path.dirname(cur);
    if (!parent || parent === cur) return '';
    if (!skipJail && !isSameOrChildPath(parent, resolvedRoot)) return '';
    cur = parent;
  }
  return '';
}

async function collectGitSubmoduleScopesAsync(primaryGitRoot, targetAbs, searchRoot, { maxDepth = 4 } = {}) {
  const resolvedTarget = path.resolve(targetAbs || searchRoot);
  try {
    const st = await fs.promises.stat(resolvedTarget);
    if (!st.isDirectory()) return { scopes: [], submoduleDirs: new Set() };
  } catch {
    return { scopes: [], submoduleDirs: new Set() };
  }

  const scopes = [];
  const submoduleDirs = new Set();
  const visited = new Set([canonPathKey(path.resolve(primaryGitRoot))]);

  async function scanRepo(repoRoot, depth) {
    if (depth > maxDepth) return;
    let raw;
    try {
      raw = await fs.promises.readFile(path.join(repoRoot, '.gitmodules'), 'utf8');
    } catch {
      return;
    }
    for (const subRel of parseGitmodulesPaths(raw)) {
      const subAbs = path.resolve(repoRoot, subRel);
      const subKey = canonPathKey(subAbs);
      if (visited.has(subKey)) continue;
      if (!isSameOrChildPath(subAbs, repoRoot) || !isSameOrChildPath(subAbs, searchRoot)) continue;
      submoduleDirs.add(subKey);
      if (!isSameOrChildPath(subAbs, resolvedTarget)) continue;
      let subSt;
      try {
        subSt = await fs.promises.stat(subAbs);
      } catch {
        continue;
      }
      if (!subSt.isDirectory()) continue;
      if (!(await hasGitMarkerAsync(subAbs))) continue;
      visited.add(subKey);
      scopes.push({ repoRoot: subAbs, scopeTargetAbs: subAbs });
      await scanRepo(subAbs, depth + 1);
    }
  }

  await scanRepo(path.resolve(primaryGitRoot), 0);
  return { scopes, submoduleDirs };
}

const GIT_ERE_UNSUPPORTED_RE = /\\([dDsSwWbB]|[1-9])|\(\?/;

function prepareRgContext(deps, targetAbs, targetRel) {
  const { pathGuard } = deps;
  const owning = (typeof pathGuard.rootOf === 'function' ? pathGuard.rootOf(targetAbs) : null);
  const searchRoot = owning ? owning.canonicalPath : pathGuard.realpathOrAncestor(deps.getProjectRoot());
  const env = buildSafeChildEnv();
  if (!deps.isSkipJail()) env.GIT_CEILING_DIRECTORIES = path.dirname(searchRoot);
  const { targetSegments, hasSkippedDirSegment } = createSkippedDirChecker(targetRel);
  const relFromSearchRoot = targetAbs ? path.relative(searchRoot, targetAbs).split(path.sep).join('/') : '.';
  const rgTarget = (!relFromSearchRoot || relFromSearchRoot === '.' || relFromSearchRoot.startsWith('..')) ? '.' : relFromSearchRoot;
  return { owning, searchRoot, env, targetSegments, hasSkippedDirSegment, rgTarget };
}

function appendCommonRgExcludes(rgArgs, targetSegments, excludeMatchers) {
  rgArgs.push('--glob', '!**/.git/**');
  for (const d of SKIP_DIRS) {
    if (d !== '.git' && !targetSegments.has(d)) rgArgs.push('--glob', `!**/${d}/**`);
  }
  for (const ex of excludeMatchers) {
    if (ex.re && !ex.raw.startsWith('@') && !ex.raw.startsWith('!')) {
      rgArgs.push('--iglob', `!${ex.raw}`);
    }
  }
}

function formatSearchNotes({
  matchCapNote = '',
  charCapNote = '',
  starvedFiles = 0,
  nextOffset = null,
  paginationNote = '',
  skippedSecrets = 0,
  cappedBuf = false,
  cappedBufMsg = 'search output buffer capped — pass path or file_pattern to narrow',
  truncated = false,
  timedOut = false,
  timedOutMsg = 'search timed out; results may be incomplete',
  aborted = false,
  extraNote = ''
}) {
  const notes = [];
  if (paginationNote) notes.push(paginationNote);
  if (matchCapNote) notes.push(matchCapNote);
  if (charCapNote) notes.push(charCapNote);
  if (starvedFiles > 0) {
    const offsetHint = nextOffset != null ? `pass offset=${nextOffset} to continue, or ` : '';
    notes.push(`${starvedFiles} more matching file${starvedFiles === 1 ? '' : 's'} omitted — ${offsetHint}narrow path or file_pattern`);
  }
  if (skippedSecrets > 0) notes.push(`skipped ${skippedSecrets} protected secret file${skippedSecrets === 1 ? '' : 's'}`);
  if (cappedBuf) notes.push(cappedBufMsg);
  if (truncated) notes.push(`scan reached ${MAX_WALK_FILES}-file / depth-${MAX_WALK_DEPTH} limit; results may be incomplete`);
  if (timedOut) notes.push(timedOutMsg);
  if (aborted) notes.push('search aborted; results may be incomplete');
  if (extraNote) notes.push(extraNote);
  return notes.length ? `\n\n[note: ${notes.join('; ')}]` : '';
}

async function runAcrossRoots(deps, { pathArg, allRoots, signal = null, runTiers = null, runRg = null, runGit = null, runJs }) {
  const base = deps.pathGuard.resolveInProject(pathArg || '.');
  deps.pathGuard.assertNotSensitive(base);
  let baseStat;
  try {
    baseStat = await fs.promises.stat(base);
  } catch (err) {
    throw deps.fs.wrapFsErr(err, pathArg || '.');
  }
  const isDir = baseStat.isDirectory();
  const extraRoots = getMountedExtraRoots(deps);
  const searchingAllRoots = !!allRoots && isRootPathArg(pathArg) && extraRoots.length > 0;
  const extraRootsHint = (!allRoots && isRootPathArg(pathArg) && extraRoots.length > 0)
    ? formatExtraRootsNotSearchedHint(extraRoots)
    : '';
  const rootTargets = isDir
    ? await resolveRootTargetsAsync(deps, base, searchingAllRoots)
    : [{ targetAbs: base, targetRel: deps.pathGuard.relOf(base) }];

  const tiers = Array.isArray(runTiers)
    ? runTiers.filter(fn => typeof fn === 'function')
    : [runRg, runGit].filter(fn => typeof fn === 'function');

  const rootResults = await Promise.all(rootTargets.map(async (rt) => {
    if (isDir) {
      for (const tierFn of tiers) {
        const fast = await tierFn(rt);
        if (fast) return fast;
      }
    }
    return await runJs(rt, isDir);
  }));

  let skippedSecrets = 0;
  let timedOut = false;
  let cappedBuf = false;
  let truncated = false;
  let aborted = !!(signal?.aborted);
  const backends = new Set();
  for (const rr of rootResults) {
    backends.add(rr.backend);
    skippedSecrets += rr.skippedSecrets || 0;
    if (rr.timedOut) timedOut = true;
    if (rr.cappedBuf) cappedBuf = true;
    if (rr.truncated) truncated = true;
    if (rr.aborted) aborted = true;
  }
  return {
    base,
    targetRel: deps.pathGuard.relOf(base),
    isDir,
    searchingAllRoots,
    extraRootsHint,
    rootResults,
    skippedSecrets,
    timedOut,
    cappedBuf,
    truncated,
    aborted,
    backendName: backends.size === 1 ? [...backends][0] : 'mixed'
  };
}

function formatSearchFileGroups(fileMap, { query, targetRel, ctx, files_only, offset = 0, maxMatches, maxMatchesPerFile, maxOutputChars, skippedSecretCount, timedOut, cappedBuf, truncated = false, aborted = false, backendName, extraNote = '', allRoots = false }) {
  const entriesWithMatches = [...fileMap.entries()].filter(([, e]) => e && e.matchCount > 0);
  const totalMatchingFiles = entriesWithMatches.length;
  const slicedEntries = offset > 0 ? entriesWithMatches.slice(offset) : entriesWithMatches;
  const matchedPaths = slicedEntries.slice(0, 200).map(([rel]) => rel);
  let matchCount = 0;
  let charCapped = false;
  let displayedFiles = 0;
  const sep = files_only ? '\n' : '\n\n';
  const buildNote = (isCharCapped, dispFiles) => {
    const starved = Math.max(0, slicedEntries.length - dispFiles);
    return formatSearchNotes({
      matchCapNote: matchCount >= maxMatches ? `results capped at ${maxMatches} matches` : '',
      charCapNote: isCharCapped ? `output capped at ${maxOutputChars.toLocaleString('en-US')} chars — pass path, file_pattern, or files_only:true to narrow` : '',
      starvedFiles: starved,
      nextOffset: starved > 0 ? offset + dispFiles : null,
      skippedSecrets: skippedSecretCount,
      cappedBuf,
      truncated,
      timedOut,
      aborted,
      extraNote
    });
  };

  if (offset > 0 && offset >= totalMatchingFiles && totalMatchingFiles > 0) {
    const note = buildNote(false, 0);
    return {
      text: `No more matching files (offset ${offset} >= ${totalMatchingFiles} total matching file${totalMatchingFiles === 1 ? '' : 's'}).${note}`,
      meta: { query, path: targetRel, matchCount: 0, totalMatchingFiles, matchedPaths: [], offset, backend: backendName, filesOnly: !!files_only, ...(allRoots ? { allRoots: true } : {}) }
    };
  }

  const blocks = [];
  let totalChars = 0;
  const bodyBudget = Math.max(0, maxOutputChars - buildNote(true, 0).length);

  for (const [rel, entry] of slicedEntries) {
    if (matchCount >= maxMatches || charCapped) break;
    const remainingMatches = maxMatches - matchCount;
    const fileCap = Math.min(maxMatchesPerFile, remainingMatches);
    const takeMatches = Math.min(entry.matchCount, fileCap);
    const perFileTruncated = entry.matchCount > takeMatches && takeMatches === maxMatchesPerFile && maxMatchesPerFile < remainingMatches;

    let block;
    if (files_only) {
      const shownCnt = perFileTruncated ? entry.matchCount : takeMatches;
      block = `${rel} (${shownCnt} match${shownCnt === 1 ? '' : 'es'})`;
    } else {
      const outLines = [`=== ${rel} ===`];
      const shownMatchLines = entry.rows.filter(r => r.isMatch).slice(0, takeMatches).map(r => r.lineNum);
      const shownMatchSet = new Set(shownMatchLines);
      const visibleRows = ctx > 0
        ? entry.rows.filter(r => shownMatchLines.some(m => r.lineNum >= m - ctx && r.lineNum <= m + ctx))
        : entry.rows.filter(r => shownMatchSet.has(r.lineNum));
      let prevLineNum = -1;
      for (const row of visibleRows) {
        if (ctx > 0 && prevLineNum >= 0 && row.lineNum > prevLineNum + 1) outLines.push('--');
        const sepChar = ctx > 0 ? (shownMatchSet.has(row.lineNum) ? ':' : '-') : ':';
        const text = ctx > 0 ? row.text.trimEnd().slice(0, 200) : row.text.trim().slice(0, 200);
        outLines.push(`${row.lineNum}${sepChar} ${text}`);
        prevLineNum = row.lineNum;
      }
      if (perFileTruncated) {
        const extra = entry.matchCount - takeMatches;
        outLines.push(`  ... (+${extra} more match${extra === 1 ? '' : 'es'} in ${rel}; narrow path or query)`);
      }
      block = outLines.join('\n');
    }

    const addLen = (blocks.length ? sep.length : 0) + block.length;
    if (totalChars + addLen > bodyBudget) {
      if (blocks.length === 0 && bodyBudget > 0) {
        const trimmed = safePrefix(block, bodyBudget);
        if (trimmed) {
          blocks.push(trimmed);
          totalChars = trimmed.length;
          matchCount += takeMatches;
          displayedFiles++;
        }
      }
      charCapped = true;
      break;
    }
    matchCount += takeMatches;
    blocks.push(block);
    totalChars += addLen;
    displayedFiles++;
  }

  const starved = Math.max(0, slicedEntries.length - displayedFiles);
  const note = buildNote(charCapped, displayedFiles);
  let bodyText = blocks.length ? blocks.join(sep) : 'No matches.';
  if (!files_only && charCapped && starved > 0 && (totalMatchingFiles > 35 || maxOutputChars <= 15000)) {
    const remEntries = slicedEntries.slice(displayedFiles);
    const remSummaryLines = remEntries.slice(0, 40).map(([rel, entry]) => `${rel} (${entry.matchCount})`);
    if (remEntries.length > 40) remSummaryLines.push(`+${remEntries.length - 40} more files`);
    const pivotBlock = `\n\n[Remaining ${starved} matching file(s) summary — pass files_only:true or offset=${offset + displayedFiles}:]\n${remSummaryLines.join(', ')}`;
    if (bodyText.length + pivotBlock.length + note.length <= maxOutputChars) {
      bodyText += pivotBlock;
    } else {
      const availForBody = Math.max(0, maxOutputChars - note.length - pivotBlock.length);
      if (availForBody >= 1200) {
        bodyText = safePrefix(bodyText, availForBody) + pivotBlock;
      }
    }
  }
  const finalText = (bodyText.length + note.length > maxOutputChars)
    ? safePrefix(bodyText, Math.max(0, maxOutputChars - note.length)) + note
    : bodyText + note;
  return {
    text: finalText,
    meta: {
      query,
      path: targetRel,
      matchCount,
      totalMatchingFiles,
      matchedPaths,
      backend: backendName,
      filesOnly: !!files_only,
      ...(offset > 0 ? { offset } : {}),
      ...(starved > 0 ? { nextOffset: offset + displayedFiles } : {}),
      ...(allRoots ? { allRoots: true } : {})
    }
  };
}

async function collectRgSearchRootAsync(deps, { targetAbs, targetRel, query, case_insensitive, regex, ctx, files_only, filePattern, fileRe, fileNeedle, excludeMatchers = [], protectSecrets, signal = null }) {
  if (signal?.aborted) {
    return { fileMap: new Map(), skippedSecrets: 0, timedOut: false, cappedBuf: false, truncated: false, aborted: true, backend: 'rg' };
  }
  const { pathGuard } = deps;
  const { owning, searchRoot, env, targetSegments, hasSkippedDirSegment, rgTarget } = prepareRgContext(deps, targetAbs, targetRel);
  const rgBin = await resolveSearchBinaryAsync(deps, 'rg', searchRoot);
  if (!rgBin) return null;

  const matchesFileFilter = (rel) => {
    if (matchesExcludePatterns(rel, excludeMatchers)) return false;
    if (!fileRe && !fileNeedle) return true;
    const name = path.posix.basename(rel);
    return fileRe ? (fileRe.test(rel) || fileRe.test(name)) : rel.toLowerCase().includes(fileNeedle);
  };

  const rgArgs = ['--json', '--hidden', '--no-messages', '--max-filesize', '2M', '--max-depth', String(MAX_WALK_DEPTH)];
  appendCommonRgExcludes(rgArgs, targetSegments, excludeMatchers);
  for (const noisy of NOISY_SEARCH_BASENAMES) rgArgs.push('--glob', `!${noisy}`);
  rgArgs.push('--glob', '!*.min.js', '--glob', '!*.min.css', '--glob', '!*.map', '--glob', '!*.bundle.js');
  if (filePattern && /[*?]/.test(filePattern)) {
    const rgGlob = (owning && !owning.isPrimary && owning.alias)
      ? filePattern.replace(new RegExp(`^@${escapeRegExpStr(owning.alias)}/`, 'i'), '')
      : filePattern;
    if (rgGlob) rgArgs.push('--iglob', rgGlob);
  }
  if (case_insensitive) rgArgs.push('-i');
  if (!regex) rgArgs.push('-F');
  if (ctx > 0 && !files_only) rgArgs.push('-C', String(ctx));
  rgArgs.push('--', query, rgTarget);

  const res = await execSearchProcess(rgBin, rgArgs, searchRoot, env, 10000, deps.runner.killJob, signal);
  if (res.spawnErr || !(res.exitCode === 0 || res.exitCode === 1 || res.cappedBuf || res.timedOut || res.aborted)) {
    return null;
  }

  const fileMap = new Map();
  const skippedSecretFiles = new Set();
  for (const rawLine of res.stdout.split('\n')) {
    if (!rawLine || rawLine[0] !== '{') continue;
    let ev;
    try { ev = JSON.parse(rawLine); } catch { continue; }
    if (ev.type !== 'match' && ev.type !== 'context') continue;
    const rawPath = ev.data?.path?.text;
    const lineNum = ev.data?.line_number;
    const lineText = String(ev.data?.lines?.text ?? '').replace(/\r?\n$/, '');
    if (!rawPath || !Number.isInteger(lineNum)) continue;
    const absHit = path.resolve(searchRoot, rawPath);
    const rel = pathGuard.relOf(absHit);
    if (hasSkippedDirSegment(rel)) continue;
    if (protectSecrets && (isSensitiveRelPath(rel) || isSensitiveRelPath(rawPath) || pathGuard.isSensitivePath(absHit))) {
      skippedSecretFiles.add(rel);
      continue;
    }
    if (isNoisySearchFile(rel) || !matchesFileFilter(rel)) continue;
    let entry = fileMap.get(rel);
    if (!entry) {
      entry = { abs: absHit, matchCount: 0, rows: [] };
      fileMap.set(rel, entry);
    }
    const isMatch = ev.type === 'match';
    if (isMatch) entry.matchCount++;
    entry.rows.push({ lineNum, text: lineText, isMatch });
  }
  if (res.cappedBuf && fileMap.size === 0) return null;
  return { fileMap, skippedSecrets: skippedSecretFiles.size, timedOut: res.timedOut, cappedBuf: res.cappedBuf, truncated: false, aborted: !!res.aborted, backend: 'rg' };
}

async function collectGitSearchRootAsync(deps, { targetAbs, targetRel, query, case_insensitive, regex, ctx, files_only, fileRe, fileNeedle, excludeMatchers = [], searchRe, needle, protectSecrets, signal = null }) {
  if (signal?.aborted) {
    return { fileMap: new Map(), skippedSecrets: 0, timedOut: false, cappedBuf: false, truncated: false, aborted: true, backend: 'git' };
  }
  if (regex && GIT_ERE_UNSUPPORTED_RE.test(query)) return null;
  const { pathGuard } = deps;
  const { searchRoot, env, targetSegments, hasSkippedDirSegment } = prepareRgContext(deps, targetAbs, targetRel);
  const primaryGitRoot = await findGitRepoRootForTargetAsync(targetAbs, searchRoot, deps.isSkipJail());
  if (!primaryGitRoot) return null;
  const gitBin = await resolveSearchBinaryAsync(deps, 'git', searchRoot);
  if (!gitBin) return null;

  const matchesFileFilter = (rel) => {
    if (matchesExcludePatterns(rel, excludeMatchers)) return false;
    if (!fileRe && !fileNeedle) return true;
    const name = path.posix.basename(rel);
    return fileRe ? (fileRe.test(rel) || fileRe.test(name)) : rel.toLowerCase().includes(fileNeedle);
  };

  const { scopes: subScopes } = await collectGitSubmoduleScopesAsync(primaryGitRoot, targetAbs, searchRoot);
  const scopes = [{ repoRoot: primaryGitRoot, scopeTargetAbs: targetAbs }];
  for (const sc of subScopes) {
    const subRel = pathGuard.relOf(sc.repoRoot);
    if (hasSkippedDirSegment(subRel)) continue;
    if (matchesExcludePatterns(subRel, excludeMatchers)) continue;
    if (protectSecrets && (isSensitiveRelPath(subRel) || pathGuard.isSensitivePath(sc.repoRoot))) continue;
    scopes.push(sc);
  }

  const fileMap = new Map();
  const skippedSecretFiles = new Set();
  let timedOut = false;
  let cappedBuf = false;
  let aborted = false;

  for (const { repoRoot, scopeTargetAbs } of scopes) {
    if (signal?.aborted) { aborted = true; break; }
    const relFromRepo = scopeTargetAbs ? path.relative(repoRoot, scopeTargetAbs).split(path.sep).join('/') : '.';
    const gitTarget = (!relFromRepo || relFromRepo === '.' || relFromRepo.startsWith('..')) ? '.' : relFromRepo;

    const gitArgs = ['grep', '-n', '-I', '--untracked', '--no-color', '-z'];
    if (case_insensitive) gitArgs.push('-i');
    gitArgs.push(regex ? '-E' : '-F');
    if (ctx > 0 && !files_only) gitArgs.push('-C', String(ctx));
    gitArgs.push('-e', query, '--', gitTarget);
    for (const d of SKIP_DIRS) {
      if (d !== '.git' && !targetSegments.has(d)) {
        gitArgs.push(`:(exclude)${d}`, `:(exclude)*/${d}/*`);
      }
    }
    for (const lockEx of LOCKFILE_EXCLUDES) {
      gitArgs.push(lockEx.startsWith(':!') ? `:(exclude)${lockEx.slice(2)}` : lockEx);
    }
    gitArgs.push(':(exclude)*.bundle.js');

    const res = await execSearchProcess(gitBin, gitArgs, repoRoot, env, 10000, deps.runner.killJob, signal);
    if (res.spawnErr || !(res.exitCode === 0 || res.exitCode === 1 || res.cappedBuf || res.timedOut || res.aborted)) {
      return null;
    }
    if (res.timedOut) timedOut = true;
    if (res.cappedBuf) cappedBuf = true;
    if (res.aborted) aborted = true;

    for (const rawLine of res.stdout.split('\n')) {
      if (!rawLine || rawLine === '--' || rawLine === '--\r') continue;
      const nul1 = rawLine.indexOf('\0');
      if (nul1 < 1) continue;
      const nul2 = rawLine.indexOf('\0', nul1 + 1);
      if (nul2 < nul1 + 2) continue;
      const rawPath = rawLine.slice(0, nul1);
      const lineNum = Number.parseInt(rawLine.slice(nul1 + 1, nul2), 10);
      if (!Number.isInteger(lineNum) || lineNum < 1) continue;
      const lineText = rawLine.slice(nul2 + 1).replace(/\r$/, '');
      const absHit = path.resolve(repoRoot, rawPath);
      const rel = pathGuard.relOf(absHit);
      if (hasSkippedDirSegment(rel)) continue;
      if (protectSecrets && (isSensitiveRelPath(rel) || isSensitiveRelPath(rawPath) || pathGuard.isSensitivePath(absHit))) {
        skippedSecretFiles.add(rel);
        continue;
      }
      if (isNoisySearchFile(rel) || !matchesFileFilter(rel)) continue;
      let entry = fileMap.get(rel);
      if (!entry) {
        entry = { abs: absHit, matchCount: 0, rows: [] };
        fileMap.set(rel, entry);
      }
      const isMatch = (ctx === 0 || files_only)
        ? true
        : (searchRe
          ? searchRe.test(lineText)
          : (case_insensitive ? lineText.toLowerCase().includes(needle) : lineText.includes(needle)));
      if (isMatch) entry.matchCount++;
      entry.rows.push({ lineNum, text: lineText, isMatch });
    }
    if (timedOut || aborted) break;
  }
  if (cappedBuf && fileMap.size === 0) return null;
  return { fileMap, skippedSecrets: skippedSecretFiles.size, timedOut, cappedBuf, truncated: false, aborted, backend: 'git' };
}

const JS_SEARCH_CONCURRENCY = 10;

async function collectJsSearchRootAsync(deps, {
  targetAbs,
  isDir,
  case_insensitive,
  ctx,
  files_only = false,
  offset = 0,
  maxMatches = 200,
  maxMatchesPerFile = 20,
  fileRe,
  fileNeedle,
  excludeMatchers = [],
  searchRe,
  needle,
  protectSecrets,
  deadline,
  signal = null
}) {
  const excludeDir = isDir ? buildWalkDirExcluder(deps, excludeMatchers, protectSecrets) : null;
  const walkRes = isDir
    ? await deps.fs.walkFiles(targetAbs, null, 0, true, signal, { deadline, excludeDir })
    : { files: [targetAbs], truncated: false, aborted: !!signal?.aborted, timedOut: false };

  let skippedSecretCount = 0;
  let timedOut = !!walkRes.timedOut;
  let aborted = !!walkRes.aborted;

  const candidates = [];
  const seenRels = new Set();
  for (const f of walkRes.files) {
    if (signal?.aborted) { aborted = true; break; }
    if (Date.now() > deadline) { timedOut = true; break; }
    const rel = deps.pathGuard.relOf(f);
    if (seenRels.has(rel)) continue;
    seenRels.add(rel);
    if (protectSecrets && (isSensitiveRelPath(rel) || deps.pathGuard.isSensitivePath(f))) {
      skippedSecretCount++;
      continue;
    }
    if (isDir && (isNoisySearchFile(rel) || matchesExcludePatterns(rel, excludeMatchers))) continue;
    if (fileRe || fileNeedle) {
      const name = path.basename(f);
      const ok = fileRe ? (fileRe.test(rel) || fileRe.test(name)) : rel.toLowerCase().includes(fileNeedle);
      if (!ok) continue;
    }
    candidates.push({ abs: f, rel });
  }

  const results = new Array(candidates.length);
  let nextIdx = 0;
  let earlyStop = false;
  let matchedFiles = 0;
  let collectedCappedMatches = 0;
  const effPerFileCap = isDir ? maxMatchesPerFile : maxMatches;
  const minFilesForStop = files_only
    ? Math.max(offset + maxMatches + 1, offset + 250)
    : Math.max(offset + 25, 40);

  const worker = async () => {
    while (true) {
      if (earlyStop) return;
      if (signal?.aborted) { aborted = true; return; }
      if (Date.now() > deadline) { timedOut = true; return; }
      const idx = nextIdx++;
      if (idx >= candidates.length) return;
      const { abs: f, rel } = candidates[idx];
      let text;
      try { text = await readTextFileAsync(f, 2 * 1024 * 1024); } catch { continue; }
      if (signal?.aborted) { aborted = true; return; }
      const quickHit = searchRe
        ? searchRe.test(text)
        : (case_insensitive ? text.toLowerCase().includes(needle) : text.includes(needle));
      if (!quickHit) continue;
      const lines = text.replace(/\r\n/g, '\n').split('\n');
      const matchedIdx = [];
      for (let i = 0; i < lines.length; i++) {
        if (searchRe && lines[i].length > 10000) continue;
        const lineHit = searchRe
          ? searchRe.test(lines[i])
          : (case_insensitive ? lines[i].toLowerCase().includes(needle) : lines[i].includes(needle));
        if (lineHit) matchedIdx.push(i);
      }
      if (!matchedIdx.length) continue;
      const matchSet = new Set(matchedIdx);
      const rows = [];
      if (ctx === 0) {
        for (const i of matchedIdx) rows.push({ lineNum: i + 1, text: lines[i], isMatch: true });
      } else {
        const visible = new Set();
        for (const i of matchedIdx) {
          for (let j = Math.max(0, i - ctx); j <= Math.min(lines.length - 1, i + ctx); j++) visible.add(j);
        }
        for (const i of [...visible].sort((a, b) => a - b)) {
          rows.push({ lineNum: i + 1, text: lines[i], isMatch: matchSet.has(i) });
        }
      }
      results[idx] = { rel, entry: { abs: f, matchCount: matchedIdx.length, rows } };
      matchedFiles++;
      if (matchedFiles > offset) {
        collectedCappedMatches += Math.min(matchedIdx.length, effPerFileCap);
      }
      if (files_only) {
        if (matchedFiles >= minFilesForStop) earlyStop = true;
      } else if (matchedFiles >= minFilesForStop && collectedCappedMatches >= maxMatches * 2) {
        earlyStop = true;
      }
    }
  };

  if (candidates.length > 0 && !aborted && !timedOut) {
    const workerCount = Math.min(JS_SEARCH_CONCURRENCY, candidates.length);
    await Promise.all(Array.from({ length: workerCount }, () => worker()));
  }

  const fileMap = new Map();
  for (let i = 0; i < results.length; i++) {
    const item = results[i];
    if (item) fileMap.set(item.rel, item.entry);
  }

  return { fileMap, skippedSecrets: skippedSecretCount, timedOut, cappedBuf: false, truncated: !!walkRes.truncated, aborted, backend: 'js' };
}

function toFastLexicalRel(searchRoot, owning, absHit, rawPath) {
  let relPosix;
  if (absHit) {
    relPosix = path.relative(searchRoot, absHit).split(path.sep).join('/');
  } else {
    relPosix = String(rawPath || '').replace(/\\/g, '/').replace(/^\.\//, '');
  }
  if (owning && owning.alias && !relPosix.startsWith('..')) {
    return relPosix && relPosix !== '.' ? `@${owning.alias}/${relPosix}` : `@${owning.alias}`;
  }
  return relPosix;
}

async function collectFdFindFilesRootAsync(deps, { targetAbs, targetRel, re, needle, excludeMatchers = [], protectSecrets, signal = null }) {
  if (!deps.backends || typeof deps.backends.resolveServiceBinaryAsync !== 'function') return null;
  if (signal?.aborted) {
    return { hits: [], skippedSecrets: 0, truncated: false, timedOut: false, cappedBuf: false, aborted: true, backend: 'fd' };
  }
  const { pathGuard } = deps;
  const { owning, searchRoot, env, targetSegments, hasSkippedDirSegment, rgTarget } = prepareRgContext(deps, targetAbs, targetRel);
  const fdBin = await deps.backends.resolveServiceBinaryAsync('fd', searchRoot);
  if (!fdBin) return null;

  const fdArgs = ['--type', 'f', '--hidden', '--print0', '--max-depth', String(MAX_WALK_DEPTH)];
  fdArgs.push('--exclude', '.git');
  for (const d of SKIP_DIRS) {
    if (d !== '.git' && !targetSegments.has(d)) fdArgs.push('--exclude', d);
  }
  for (const ex of excludeMatchers) {
    if (ex.re && !ex.raw.startsWith('@') && !ex.raw.startsWith('!')) {
      fdArgs.push('--exclude', ex.raw);
    }
  }
  fdArgs.push('.', rgTarget);

  const res = await execSearchProcess(fdBin, fdArgs, searchRoot, env, 10000, deps.runner.killJob, signal);
  if (res.spawnErr || !(res.exitCode === 0 || res.exitCode === 1 || res.cappedBuf || res.timedOut || res.aborted)) {
    return null;
  }

  const hits = [];
  let skippedSecrets = 0;
  const seen = new Set();
  for (const rawPath of res.stdout.split('\0')) {
    if (!rawPath) continue;
    const absHit = path.resolve(searchRoot, rawPath);
    const key = canonPathKey(absHit);
    if (seen.has(key)) continue;
    seen.add(key);
    const lexRel = toFastLexicalRel(searchRoot, owning, absHit, rawPath);
    if (hasSkippedDirSegment(lexRel)) continue;
    if (protectSecrets && (isSensitiveRelPath(lexRel) || isSensitiveRelPath(rawPath))) {
      skippedSecrets++;
      continue;
    }
    if (matchesExcludePatterns(lexRel, excludeMatchers)) continue;
    const name = path.posix.basename(lexRel);
    const matched = re ? (re.test(lexRel) || re.test(name)) : lexRel.toLowerCase().includes(needle);
    if (!matched) continue;
    const rel = pathGuard.relOf(absHit);
    if (hasSkippedDirSegment(rel) || matchesExcludePatterns(rel, excludeMatchers)) continue;
    if (protectSecrets && (isSensitiveRelPath(rel) || pathGuard.isSensitivePath(absHit))) {
      skippedSecrets++;
      continue;
    }
    hits.push(rel);
  }
  return { hits, skippedSecrets, truncated: false, timedOut: res.timedOut, cappedBuf: res.cappedBuf, aborted: !!res.aborted, backend: 'fd' };
}

async function collectRgFindFilesRootAsync(deps, { targetAbs, targetRel, re, needle, excludeMatchers = [], protectSecrets, signal = null }) {
  if (signal?.aborted) {
    return { hits: [], skippedSecrets: 0, truncated: false, timedOut: false, cappedBuf: false, aborted: true, backend: 'rg' };
  }
  const { pathGuard } = deps;
  const { owning, searchRoot, env, targetSegments, hasSkippedDirSegment, rgTarget } = prepareRgContext(deps, targetAbs, targetRel);
  const rgBin = await resolveSearchBinaryAsync(deps, 'rg', searchRoot);
  if (!rgBin) return null;

  const rgArgs = ['--files', '--hidden', '--no-messages', '--null'];
  appendCommonRgExcludes(rgArgs, targetSegments, excludeMatchers);
  rgArgs.push(rgTarget);

  const res = await execSearchProcess(rgBin, rgArgs, searchRoot, env, 10000, deps.runner.killJob, signal);
  if (res.spawnErr || !(res.exitCode === 0 || res.exitCode === 1 || res.cappedBuf || res.timedOut || res.aborted)) {
    return null;
  }

  const hits = [];
  let skippedSecrets = 0;
  const seen = new Set();
  for (const rawPath of res.stdout.split('\0')) {
    if (!rawPath) continue;
    const absHit = path.resolve(searchRoot, rawPath);
    const key = canonPathKey(absHit);
    if (seen.has(key)) continue;
    seen.add(key);
    const lexRel = toFastLexicalRel(searchRoot, owning, absHit, rawPath);
    if (hasSkippedDirSegment(lexRel)) continue;
    if (protectSecrets && (isSensitiveRelPath(lexRel) || isSensitiveRelPath(rawPath))) {
      skippedSecrets++;
      continue;
    }
    if (matchesExcludePatterns(lexRel, excludeMatchers)) continue;
    const name = path.posix.basename(lexRel);
    const matched = re ? (re.test(lexRel) || re.test(name)) : lexRel.toLowerCase().includes(needle);
    if (!matched) continue;
    const rel = pathGuard.relOf(absHit);
    if (hasSkippedDirSegment(rel) || matchesExcludePatterns(rel, excludeMatchers)) continue;
    if (protectSecrets && (isSensitiveRelPath(rel) || pathGuard.isSensitivePath(absHit))) {
      skippedSecrets++;
      continue;
    }
    hits.push(rel);
  }
  return { hits, skippedSecrets, truncated: false, timedOut: res.timedOut, cappedBuf: res.cappedBuf, aborted: !!res.aborted, backend: 'rg' };
}

async function collectGitFindFilesRootAsync(deps, { targetAbs, targetRel, re, needle, excludeMatchers = [], protectSecrets, signal = null }) {
  if (signal?.aborted) {
    return { hits: [], skippedSecrets: 0, truncated: false, timedOut: false, cappedBuf: false, aborted: true, backend: 'git' };
  }
  const { pathGuard } = deps;
  const { owning, searchRoot, env, hasSkippedDirSegment } = prepareRgContext(deps, targetAbs, targetRel);
  const primaryGitRoot = await findGitRepoRootForTargetAsync(targetAbs, searchRoot, deps.isSkipJail());
  if (!primaryGitRoot) return null;
  const gitBin = await resolveSearchBinaryAsync(deps, 'git', searchRoot);
  if (!gitBin) return null;

  const { scopes: subScopes, submoduleDirs } = await collectGitSubmoduleScopesAsync(primaryGitRoot, targetAbs, searchRoot);
  const scopes = [{ repoRoot: primaryGitRoot, scopeTargetAbs: targetAbs }];
  for (const sc of subScopes) {
    const subRel = pathGuard.relOf(sc.repoRoot);
    if (hasSkippedDirSegment(subRel)) continue;
    if (matchesExcludePatterns(subRel, excludeMatchers)) continue;
    if (protectSecrets && (isSensitiveRelPath(subRel) || pathGuard.isSensitivePath(sc.repoRoot))) continue;
    scopes.push(sc);
  }

  const hits = [];
  let skippedSecrets = 0;
  const seen = new Set();
  let timedOut = false;
  let cappedBuf = false;
  let aborted = false;

  for (const { repoRoot, scopeTargetAbs } of scopes) {
    if (signal?.aborted) { aborted = true; break; }
    const relFromRepo = scopeTargetAbs ? path.relative(repoRoot, scopeTargetAbs).split(path.sep).join('/') : '.';
    const gitTarget = (!relFromRepo || relFromRepo === '.' || relFromRepo.startsWith('..')) ? '.' : relFromRepo;

    const gitArgs = ['ls-files', '-z', '--cached', '--others', '--exclude-standard', '--', gitTarget];
    const res = await execSearchProcess(gitBin, gitArgs, repoRoot, env, 10000, deps.runner.killJob, signal);
    if (res.spawnErr || !(res.exitCode === 0 || res.cappedBuf || res.timedOut || res.aborted)) {
      return null;
    }
    if (res.timedOut) timedOut = true;
    if (res.cappedBuf) cappedBuf = true;
    if (res.aborted) aborted = true;

    for (const rawPath of res.stdout.split('\0')) {
      if (!rawPath) continue;
      const absHit = path.resolve(repoRoot, rawPath);
      const key = canonPathKey(absHit);
      if (submoduleDirs.has(key)) continue;
      if (seen.has(key)) continue;
      seen.add(key);
      const lexRel = toFastLexicalRel(searchRoot, owning, absHit, rawPath);
      if (hasSkippedDirSegment(lexRel)) continue;
      if (protectSecrets && (isSensitiveRelPath(lexRel) || isSensitiveRelPath(rawPath))) {
        skippedSecrets++;
        continue;
      }
      if (matchesExcludePatterns(lexRel, excludeMatchers)) continue;
      const name = path.posix.basename(lexRel);
      const matched = re ? (re.test(lexRel) || re.test(name)) : lexRel.toLowerCase().includes(needle);
      if (!matched) continue;
      const rel = pathGuard.relOf(absHit);
      if (hasSkippedDirSegment(rel) || matchesExcludePatterns(rel, excludeMatchers)) continue;
      if (protectSecrets && (isSensitiveRelPath(rel) || pathGuard.isSensitivePath(absHit))) {
        skippedSecrets++;
        continue;
      }
      hits.push(rel);
    }
    if (timedOut || aborted) break;
  }
  return { hits, skippedSecrets, truncated: false, timedOut, cappedBuf, aborted, backend: 'git' };
}

const tools = [
  {
    name: 'list_directory',
    friendlyName: 'List Directory',
    summary: 'List files and subdirectories in a folder with compact sizes (or inspect a single file\'s metadata).',
    keepProjectRoot: true,
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    formatSummary(a, m, { isDot }) {
      const p = m.path || a.path || '.';
      return isDot(p) ? 'Listed Folders' : `Listed Folders: ${p}`;
    },
    category: 'File Read',
    description: 'List files and folders in a project directory in compact format (dirs/, files with short sizes). Optionally pass depth (1-4, default 1) for a recursive tree view (skips node_modules/.git/dist/etc.). Passing a single file path returns its size, type, and timestamps.',
    inputSchema: {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'Optional relative folder (or file) path (defaults to project root ".").' },
        depth: { type: 'number', description: 'Optional recursion depth from 1 to 4 (default 1).' }
      }
    },
    async run({ path: p, depth }, _ctx, deps) {
      if (depth !== undefined && (!Number.isInteger(depth) || depth < 1 || depth > 4)) {
        throw codedError('VALIDATION_ERROR', 'depth must be an integer between 1 and 4');
      }
      const abs = deps.pathGuard.resolveInProject(p || '.');
      deps.pathGuard.assertNotSensitive(abs);
      const d = depth !== undefined ? depth : 1;
      const rel = deps.pathGuard.relOf(abs);
      let st;
      try {
        st = await fs.promises.stat(abs);
      } catch (err) {
        if (err && err.code === 'ENOENT') throw new Error(`Not found: ${p || '.'}.${await deps.fs.suggestNearbyFilesAsync(abs)}`);
        throw deps.fs.wrapFsErr(err, rel);
      }
      if (!st.isDirectory()) {
        const modified = st.mtime.toISOString();
        const created = st.birthtime.toISOString();
        return {
          text: `File: ${rel}\nType: file\nSize: ${formatBytesShort(st.size)} (${st.size} bytes)\nModified: ${modified}\nCreated: ${created}`,
          meta: { path: rel, type: 'file', size: st.size, modified, created }
        };
      }
      const extraRoots = getMountedExtraRoots(deps);
      const extraSection = (isRootPathArg(p) && extraRoots.length > 0)
        ? `\n\nMounted extra folders (use path "@<alias>" to inspect):\n` + extraRoots.map(r => `- @${r.alias} -> ${r.path} [${r.readOnly ? 'read-only' : 'read-write'}]`).join('\n')
        : '';
      const protectSecrets = deps.isProtectSecrets();
      const lines = await deps.fs.listDirectoryTreeAsync(abs, d, d === 1 ? Infinity : undefined, {
        isSensitive: protectSecrets ? (full, name) => isSensitiveRelPath(name) || deps.pathGuard.isSensitivePath(full) : null,
        skipIgnored: d > 1
      });
      const header = d === 1 ? `Directory: ${rel}` : `Directory: ${rel} (depth ${d})`;
      return {
        text: `${header}\n\n${lines.join('\n') || '(empty)'}${extraSection}`,
        meta: { path: rel, depth: d, count: lines.length }
      };
    }
  },
  {
    name: 'search_files',
    friendlyName: 'Search Files',
    summary: 'Search file contents across the project with optional regex and filters.',
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    formatSummary(a, m, { isDot }) {
      const q = String(m.query ?? a.query ?? '').slice(0, 60);
      const p = m.path || a.path || '.';
      const scopePart = isDot(p) ? '' : ` in ${p}`;
      const cnt = m.matchCount != null ? ` (${m.matchCount} match${m.matchCount === 1 ? '' : 'es'})` : '';
      return `Searched "${q}"${scopePart}${cnt}`;
    },
    category: 'File Read',
    description: 'Search file contents across the project (uses ripgrep when available with JS fallback; respects .gitignore and skips build/lock/minified/binary files and protected secrets). Results are grouped by file with up to 15 context_lines.',
    inputSchema: {
      type: 'object',
      properties: {
        query: { type: 'string', minLength: 1, description: 'Text or regex pattern to search for.' },
        path: { type: 'string', description: 'Optional relative subdirectory or single file path to scope the search.' },
        case_insensitive: { type: 'boolean', description: 'Match without regard to letter case.' },
        regex: { type: 'boolean', description: 'Treat query as a regular expression (max 250 chars; unsafe backtracking patterns rejected).' },
        file_pattern: { type: 'string', description: 'Optional filename glob (e.g. "*.cs") or path substring filter.' },
        exclude_pattern: {
          type: 'array',
          maxItems: 25,
          items: { type: 'string', minLength: 1 },
          description: 'Optional list of globs or path substrings (up to 25) to exclude from results (e.g. ["*.test.js", "fixtures/**"]).'
        },
        context_lines: { type: 'number', description: 'Optional surrounding context lines (integer 0–15, default 0).' },
        files_only: { type: 'boolean', description: 'Return only matching file paths and match counts.' },
        offset: { type: 'integer', minimum: 0, description: 'Optional 0-based matching-file offset for paginating large search results (default 0).' },
        all_roots: { type: 'boolean', description: 'When true and path is omitted or ".", search primary project root AND all mounted extra folders (default false).' }
      },
      required: ['query']
    },
    async run({ query, path: p, case_insensitive, regex, file_pattern, exclude_pattern, context_lines, files_only, offset = 0, all_roots }, callCtx, deps) {
      if (typeof query !== 'string' || !query.length) {
        throw codedError('VALIDATION_ERROR', 'query must be a non-empty string');
      }
      if (context_lines !== undefined && (!Number.isInteger(context_lines) || context_lines < 0 || context_lines > 15)) {
        throw codedError('VALIDATION_ERROR', 'context_lines must be an integer between 0 and 15');
      }
      let searchRe = null;
      if (regex) {
        if (query.length > 250) throw codedError('VALIDATION_ERROR', 'Regex query too long (limit 250 chars)');
        if (/\((?:[^()\\]|\\.)*[*+?]\s*\)[*+{]|\((?:[^()\\]|\\.)*\|(?:[^()\\]|\\.)*\)[*+{]/.test(query)) {
          throw codedError('VALIDATION_ERROR', 'Unsafe regex pattern rejected (nested quantifiers can cause catastrophic backtracking)');
        }
        try { searchRe = new RegExp(query, case_insensitive ? 'i' : ''); }
        catch (e) { throw codedError('VALIDATION_ERROR', `Invalid regex: ${e.message}`); }
      }
      const needle = case_insensitive ? query.toLowerCase() : query;
      const ctx = context_lines !== undefined ? context_lines : 0;
      let fileRe = null;
      let fileNeedle = '';
      if (file_pattern) {
        const fp = String(file_pattern);
        if (/[*?]/.test(fp)) fileRe = globToRegExp(fp);
        else fileNeedle = fp.toLowerCase();
      }
      const protectSecrets = deps.isProtectSecrets();
      const excludeMatchers = compileExcludePatterns(exclude_pattern);
      const MAX_MATCHES = 200;
      const MAX_SEARCH_OUTPUT_CHARS = 25000;
      const deadline = Date.now() + 10000;

      const signal = callCtx?.signal || null;
      const run = await runAcrossRoots(deps, {
        pathArg: p,
        allRoots: all_roots,
        signal,
        runTiers: [
          (rt) => collectRgSearchRootAsync(deps, {
            targetAbs: rt.targetAbs,
            targetRel: rt.targetRel,
            query,
            case_insensitive: !!case_insensitive,
            regex: !!regex,
            ctx,
            files_only: !!files_only,
            filePattern: file_pattern ? String(file_pattern) : '',
            fileRe,
            fileNeedle,
            excludeMatchers,
            protectSecrets,
            signal
          }),
          (rt) => collectGitSearchRootAsync(deps, {
            targetAbs: rt.targetAbs,
            targetRel: rt.targetRel,
            query,
            case_insensitive: !!case_insensitive,
            regex: !!regex,
            ctx,
            files_only: !!files_only,
            fileRe,
            fileNeedle,
            excludeMatchers,
            searchRe,
            needle,
            protectSecrets,
            signal
          })
        ],
        runJs: (rt, isDir) => collectJsSearchRootAsync(deps, {
          targetAbs: rt.targetAbs,
          isDir,
          case_insensitive: !!case_insensitive,
          ctx,
          files_only: !!files_only,
          offset,
          maxMatches: MAX_MATCHES,
          maxMatchesPerFile: isDir ? 20 : MAX_MATCHES,
          fileRe,
          fileNeedle,
          excludeMatchers,
          searchRe,
          needle,
          protectSecrets,
          deadline,
          signal
        })
      });

      const mergedMap = new Map();
      for (const rr of run.rootResults) {
        for (const [rel, entry] of rr.fileMap.entries()) {
          if (!mergedMap.has(rel)) mergedMap.set(rel, entry);
        }
      }
      const optCfg = typeof deps.getOptimizerConfig === 'function' ? deps.getOptimizerConfig() : null;
      const isEconomy = optCfg?.budgetMode === 'economy';
      const effMaxMatches = isEconomy ? 100 : MAX_MATCHES;
      const effMaxOutputChars = isEconomy ? 12000 : MAX_SEARCH_OUTPUT_CHARS;
      return formatSearchFileGroups(mergedMap, {
        query,
        targetRel: run.targetRel,
        ctx,
        files_only: !!files_only,
        offset,
        maxMatches: effMaxMatches,
        maxMatchesPerFile: run.isDir ? 20 : effMaxMatches,
        maxOutputChars: effMaxOutputChars,
        skippedSecretCount: run.skippedSecrets,
        timedOut: run.timedOut,
        cappedBuf: run.cappedBuf,
        truncated: run.truncated,
        aborted: run.aborted,
        backendName: run.backendName,
        extraNote: run.extraRootsHint,
        allRoots: run.searchingAllRoots
      });
    }
  },
  {
    name: 'find_files',
    friendlyName: 'Find Files by Name',
    summary: 'Find files by filename or wildcard path pattern.',
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    formatSummary(a, m) {
      const pat = String(m.pattern ?? a.pattern ?? '').slice(0, 60);
      const cnt = m.matchCount != null ? ` (${m.matchCount} match${m.matchCount === 1 ? '' : 'es'})` : '';
      return pat ? `Found Files: ${pat}${cnt}` : `Found Files${cnt}`;
    },
    category: 'File Read',
    description: 'Find files by name or path (unlike search_files, which searches contents; uses ripgrep when available with JS fallback). Supports * and ? wildcards (case-insensitive) and exclude_pattern.',
    inputSchema: {
      type: 'object',
      properties: {
        pattern: { type: 'string', minLength: 1, description: 'Filename glob (e.g. "*.test.js") or case-insensitive path substring.' },
        path: { type: 'string', description: 'Optional relative subdirectory to search within (defaults to ".").' },
        exclude_pattern: {
          type: 'array',
          maxItems: 25,
          items: { type: 'string', minLength: 1 },
          description: 'Optional list of globs or path substrings (up to 25) to exclude from results (e.g. ["*.test.js", "fixtures/**"]).'
        },
        limit: { type: 'number', description: 'Optional max results to return (integer 1–500, default 200).' },
        offset: { type: 'integer', minimum: 0, description: 'Optional 0-based result offset for paginating large file lists (default 0).' },
        all_roots: { type: 'boolean', description: 'When true and path is omitted or ".", search primary project root AND all mounted extra folders (default false).' },
        compact: { type: 'boolean', description: 'Group paths by parent directory ("dir/: a.js, b.js"; defaults to true in Economy mode).' }
      },
      required: ['pattern']
    },
    async run({ pattern, path: p, exclude_pattern, limit, offset = 0, all_roots, compact }, callCtx, deps) {
      if (!String(pattern).trim()) throw codedError('VALIDATION_ERROR', 'pattern must be a non-empty string');
      if (limit !== undefined && (!Number.isInteger(limit) || limit < 1 || limit > 500)) {
        throw codedError('VALIDATION_ERROR', 'limit must be an integer between 1 and 500');
      }
      const cap = limit !== undefined ? limit : 200;
      const re = /[*?]/.test(String(pattern)) ? globToRegExp(pattern) : null;
      const needle = String(pattern).toLowerCase();
      const excludeMatchers = compileExcludePatterns(exclude_pattern);
      const protectSecrets = deps.isProtectSecrets();
      const signal = callCtx?.signal || null;
      const deadline = Date.now() + 10000;

      const run = await runAcrossRoots(deps, {
        pathArg: p,
        allRoots: all_roots,
        signal,
        runTiers: [
          (rt) => collectFdFindFilesRootAsync(deps, {
            targetAbs: rt.targetAbs,
            targetRel: rt.targetRel,
            re,
            needle,
            excludeMatchers,
            protectSecrets,
            signal
          }),
          (rt) => collectRgFindFilesRootAsync(deps, {
            targetAbs: rt.targetAbs,
            targetRel: rt.targetRel,
            re,
            needle,
            excludeMatchers,
            protectSecrets,
            signal
          }),
          (rt) => collectGitFindFilesRootAsync(deps, {
            targetAbs: rt.targetAbs,
            targetRel: rt.targetRel,
            re,
            needle,
            excludeMatchers,
            protectSecrets,
            signal
          })
        ],
        runJs: async (rt, isDir) => {
          const excludeDir = isDir ? buildWalkDirExcluder(deps, excludeMatchers, protectSecrets) : null;
          const walk = isDir
            ? await deps.fs.walkFiles(rt.targetAbs, null, 0, true, signal, { deadline, excludeDir })
            : { files: [rt.targetAbs], truncated: false, aborted: !!signal?.aborted, timedOut: false };
          const hits = [];
          let skippedSecrets = 0;
          let timedOut = !!walk.timedOut;
          for (const f of walk.files) {
            if (signal?.aborted) break;
            if (Date.now() > deadline) { timedOut = true; break; }
            const rel = deps.pathGuard.relOf(f);
            if (protectSecrets && (isSensitiveRelPath(rel) || deps.pathGuard.isSensitivePath(f))) {
              skippedSecrets++;
              continue;
            }
            if (matchesExcludePatterns(rel, excludeMatchers)) continue;
            const name = path.basename(f);
            if (re ? (re.test(rel) || re.test(name)) : rel.toLowerCase().includes(needle)) hits.push(rel);
          }
          return { hits, skippedSecrets, truncated: walk.truncated, timedOut, cappedBuf: false, aborted: !!walk.aborted || !!signal?.aborted, backend: 'js' };
        }
      });

      const allHits = [];
      const seenHits = new Set();
      for (const rr of run.rootResults) {
        for (const h of rr.hits) {
          const key = canonPathKey(h);
          if (!seenHits.has(key)) {
            seenHits.add(key);
            allHits.push(h);
          }
        }
      }

      const totalMatches = allHits.length;
      const hits = allHits.slice(offset, offset + cap);
      const hasMore = offset + hits.length < totalMatches;
      const paginationNote = hasMore
        ? `showing ${offset + 1}-${offset + hits.length} of ${totalMatches} matches — pass offset=${offset + hits.length} to continue`
        : '';

      const note = formatSearchNotes({
        paginationNote,
        skippedSecrets: run.skippedSecrets,
        truncated: run.truncated,
        cappedBuf: run.cappedBuf,
        cappedBufMsg: 'file list output buffer capped — pass path or a narrower pattern',
        timedOut: run.timedOut,
        timedOutMsg: 'file search timed out; results may be incomplete',
        aborted: run.aborted,
        extraNote: run.extraRootsHint
      });
      const optCfg = typeof deps.getOptimizerConfig === 'function' ? deps.getOptimizerConfig() : null;
      const useCompact = compact !== undefined ? !!compact : (optCfg?.budgetMode === 'economy');
      const flatListText = hits.join('\n');
      let renderedList = flatListText;
      let findSavings = null;
      if (useCompact && hits.length > 0) {
        const groups = new Map();
        for (const h of hits) {
          const norm = String(h).replace(/\\/g, '/');
          const idx = norm.lastIndexOf('/');
          const dir = idx >= 0 ? norm.slice(0, idx) + '/' : './';
          const name = idx >= 0 ? norm.slice(idx + 1) : norm;
          if (!groups.has(dir)) groups.set(dir, []);
          groups.get(dir).push(name);
        }
        const groupedText = [...groups.entries()].map(([d, files]) => `${d}: ${files.join(', ')}`).join('\n');
        if (groupedText.length < flatListText.length) {
          renderedList = groupedText;
          findSavings = { rawChars: flatListText.length, sentChars: groupedText.length, compactor: 'findGroup' };
        }
      }
      const body = hits.length
        ? `${hits.length} match(es):\n` + renderedList
        : (offset > 0 && totalMatches > 0 ? `No more matches (offset ${offset} >= ${totalMatches} total).` : 'No matches.');
      return {
        text: body + note,
        meta: {
          pattern,
          path: run.targetRel,
          matchCount: hits.length,
          totalMatches,
          matches: hits.slice(0, 200),
          truncated: !!run.truncated,
          backend: run.backendName,
          ...(useCompact ? { compact: true } : {}),
          ...(offset > 0 ? { offset } : {}),
          ...(hasMore ? { nextOffset: offset + hits.length } : {}),
          ...(run.searchingAllRoots ? { allRoots: true } : {}),
          ...(findSavings ? { _tokenSavings: findSavings } : {})
        }
      };
    }
  },
  {
    name: 'project_summary',
    friendlyName: 'Project Summary',
    summary: 'Get a one-shot overview: project path, manifests, scripts, tree, and git status.',
    keepProjectRoot: true,
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    formatSummary(a, m, { isDot }) {
      const p = m.path || a.path || '.';
      return isDot(p) ? 'Checked project summary' : `Checked project summary: ${p}`;
    },
    category: 'File Read',
    description: 'Get a one-shot overview of the project (or a specific subdirectory / @alias root): workspace path, detected manifests, package.json script commands, 2-level directory tree, and git status.',
    inputSchema: {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'Optional relative subdirectory or mounted @alias root to summarize (defaults to project root ".").' }
      },
      additionalProperties: false
    },
    async run({ path: p } = {}, _ctx, deps) {
      const targetAbs = deps.pathGuard.resolveInProject(p || '.');
      deps.pathGuard.assertNotSensitive(targetAbs);
      const rel = deps.pathGuard.relOf(targetAbs);
      let targetStat;
      try {
        targetStat = await fs.promises.stat(targetAbs);
      } catch (err) {
        throw deps.fs.wrapFsErr(err, p || '.');
      }
      if (!targetStat.isDirectory()) {
        throw codedError('VALIDATION_ERROR', `Not a directory: ${rel}`);
      }
      const protectSecrets = deps.isProtectSecrets();
      const treeLines = await deps.fs.listDirectoryTreeAsync(targetAbs, 2, 80, {
        isSensitive: protectSecrets ? (full, name) => isSensitiveRelPath(name) || deps.pathGuard.isSensitivePath(full) : null
      });
      const { notes: manifests, pkgScripts } = await deps.fs.detectProjectManifestsAsync(targetAbs);
      const git = await runGit(deps, ['status', '--short', '--branch'], 30000, targetAbs);
      const extraRoots = getMountedExtraRoots(deps);
      const sections = [
        isRootPathArg(p) ? `Project: ${targetAbs}` : `Project: ${targetAbs} (scope: ${rel})`
      ];
      if (isRootPathArg(p) && extraRoots.length > 0) {
        sections.push(`Mounted extra folders:\n${extraRoots.map(r => `- @${r.alias}: ${r.path} (${r.readOnly ? 'read-only' : 'read-write'})`).join('\n')}`);
      }
      try {
        const agentsReq = isRootPathArg(p)
          ? 'AGENTS.md'
          : `${String(p).replace(/[\\/]+$/, '')}/AGENTS.md`;
        const agentsAbs = deps.pathGuard.resolveInProject(agentsReq);
        const agentsBlocked = protectSecrets && (isSensitiveRelPath('AGENTS.md') || deps.pathGuard.isSensitivePath(agentsAbs));
        if (!agentsBlocked) {
          const agentsStat = await fs.promises.stat(agentsAbs);
          if (agentsStat.isFile()) {
            const agentsRel = deps.pathGuard.relOf(agentsAbs);
            let lineLabel = '';
            if (agentsStat.size <= 512 * 1024) {
              try {
                const agentsText = await readTextFileAsync(agentsAbs, 512 * 1024);
                const lineCount = agentsText ? agentsText.split(/\r?\n/).length : 0;
                lineLabel = `${lineCount} line${lineCount === 1 ? '' : 's'}, `;
              } catch {}
            }
            sections.push(`Agent instructions: ${agentsRel} (${lineLabel}${formatBytesShort(agentsStat.size)}) — read before making changes`);
          }
        }
      } catch {}
      if (manifests.length) sections.push(`Detected stack / manifests:\n${manifests.map(m => '- ' + m).join('\n')}`);

      if (pkgScripts) {
        const scriptEntries = Object.entries(pkgScripts).filter(([, cmd]) => typeof cmd === 'string');
        if (scriptEntries.length > 0) {
          const shown = scriptEntries.slice(0, 15).map(([k, cmd]) => {
            const safeCmd = deps.redactSecrets(cmd.replace(/\s+/g, ' ').trim());
            return `- ${k}: ${safeCmd.length > 120 ? safePrefix(safeCmd, 117) + '...' : safeCmd}`;
          });
          if (scriptEntries.length > 15) shown.push(`- (+${scriptEntries.length - 15} more scripts)`);
          sections.push(`Scripts (package.json):\n${shown.join('\n')}`);
        }
      }

      sections.push(`Git:\n${git.output.split('\n').slice(0, 20).join('\n') || '(not a git repo / clean)'}`);
      sections.push(`Tree (depth 2, max 80 entries):\n${treeLines.join('\n') || '(empty)'}`);
      let duplicateFilenameGroups = 0;
      if (isRootPathArg(p) && deps.filenameIndex && typeof deps.filenameIndex.getSummaryReportAsync === 'function') {
        try {
          const idxRep = await deps.filenameIndex.getSummaryReportAsync({ maxGroups: 20, maxPathsPerGroup: 5, signal: _ctx?.signal });
          if (idxRep && idxRep.totalFiles > 0) {
            duplicateFilenameGroups = idxRep.duplicateGroupCount;
            const lines = [
              `Short-name addressing: ${idxRep.uniqueCount} unique filename(s) can be passed directly to read/edit tools without full paths.`
            ];
            if (idxRep.shownGroups.length > 0) {
              lines.push(`Duplicate filenames requiring parent paths (${idxRep.duplicateGroupCount} group${idxRep.duplicateGroupCount === 1 ? '' : 's'}):`);
              for (const g of idxRep.shownGroups) {
                const parts = g.files.map((f) => f.shortPath);
                const moreInGrp = g.totalInGroup > g.files.length ? ` (+${g.totalInGroup - g.files.length} more)` : '';
                lines.push(`- ${g.basename}: ${parts.join(', ')}${moreInGrp}`);
              }
              if (idxRep.omittedGroups > 0) {
                lines.push(`- (+${idxRep.omittedGroups} more duplicate filename group${idxRep.omittedGroups === 1 ? '' : 's'})`);
              }
            }
            sections.push(lines.join('\n'));
          }
        } catch {}
      }
      return {
        text: sections.join('\n\n'),
        meta: { path: rel, extraRoots: extraRoots.length, ...(duplicateFilenameGroups ? { duplicateFilenameGroups } : {}) }
      };
    }
  }
];

module.exports = {
  tools,
  execSearchProcess,
  compileExcludePatterns,
  collectGitSearchRootAsync,
  collectGitFindFilesRootAsync,
  collectJsSearchRootAsync
};
