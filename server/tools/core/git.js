'use strict';

const fs = require('fs');
const path = require('path');
const { execFile } = require('child_process');
const { isSensitiveRelPath, buildSafeChildEnv, codedError } = require('../../security');
const { LOCKFILE_EXCLUDES } = require('../shared/fs-helpers');
const { safePrefix } = require('../shared/output');

const MAX_GIT_OUTPUT_CHARS = 25000;

function formatGitOutput(rawOut, { emptyFallback, truncHint, sensitiveCount = 0, maxChars = MAX_GIT_OUTPUT_CHARS }) {
  const cap = Math.max(1000, Math.floor(Number(maxChars) || MAX_GIT_OUTPUT_CHARS));
  let out = rawOut || emptyFallback;
  const secretNote = sensitiveCount > 0
    ? `\n\n[note: omitted ${sensitiveCount} protected secret file(s)]`
    : '';
  const truncNote = `\n\n[output truncated at ${cap.toLocaleString('en-US')} chars — ${truncHint}]`;
  if (out.length + secretNote.length > cap) {
    out = safePrefix(out, Math.max(0, cap - secretNote.length - truncNote.length)) + secretNote + truncNote;
  } else {
    out = out + secretNote;
  }
  return out;
}

/**
 * Run-length encodes `git blame --date=short` output by grouping consecutive lines
 * sharing the same commit hash, author, and date under a single header.
 */
function formatRleGitBlame(rawBlame) {
  const s = String(rawBlame || '');
  if (!s) return s;
  const lines = s.split(/\r?\n/);
  const blameRe = /^(\^?[0-9a-f]{6,40})(?:\s+[^\s(]+)?\s+\((.+?)\s+(\d{4}-\d{2}-\d{2})\s+(\d+)\)\s?(.*)$/;
  const out = [];
  let prevKey = '';
  let parsedAny = false;
  for (const line of lines) {
    const m = blameRe.exec(line);
    if (!m) {
      prevKey = '';
      out.push(line);
      continue;
    }
    parsedAny = true;
    const hash = m[1].slice(0, 8);
    const author = m[2].trim();
    const date = m[3];
    const lineNum = m[4];
    const code = m[5];
    const key = `${hash}|${author}|${date}`;
    if (key !== prevKey) {
      out.push(`${hash} (${author} ${date}):`);
      prevKey = key;
    }
    out.push(`  ${lineNum}| ${code}`);
  }
  if (!parsedAny) return s;
  const candidate = out.join('\n');
  return candidate.length < s.length ? candidate : s;
}

function toSecretExcludes(sensitivePaths) {
  return sensitivePaths.map(sp => `:(literal,exclude)${sp}`);
}

function secretGuardError(relPath) {
  return codedError(
    'SECRET_GUARD',
    `Access to sensitive file "${relPath}" is blocked by Secret Guard. Ask the user to disable "Protect Secrets" in the Ricogate MCP dashboard if needed.`
  );
}

function validateGitRef(raw, fieldName = 'ref') {
  const s = String(raw ?? '').trim();
  if (!s || s.startsWith('-') || s.includes('\0') || /[\r\n]/.test(s)) {
    throw codedError('VALIDATION_ERROR', `Invalid git ${fieldName}`);
  }
  return s;
}

function validateSingleLineFilter(raw, fieldName, { trim = false } = {}) {
  if (raw === undefined) return '';
  const s = String(raw);
  if (trim ? !s.trim() : s.length === 0) return '';
  if (/[\r\n\0]/.test(s) || s.length > 200) {
    throw codedError('VALIDATION_ERROR', `${fieldName} must be a single-line string <= 200 chars`);
  }
  return trim ? s.trim() : s;
}

function parsePositiveInt(raw, fieldName) {
  if (raw === undefined) return null;
  if (!Number.isInteger(raw) || raw < 1) {
    throw codedError('VALIDATION_ERROR', `${fieldName} must be a positive integer`);
  }
  return raw;
}

async function runGit(deps, gitArgs, timeoutMs = 30000, cwd = deps.getProjectRoot()) {
  const safeArgs = ['--no-pager', '-c', 'core.pager=cat', '-c', 'core.fsmonitor=false', '-c', 'diff.external=', ...gitArgs];
  const env = buildSafeChildEnv();
  const projectRoot = deps.getProjectRoot();
  if (!deps.isSkipJail()) {
    const owning = typeof deps.pathGuard.rootOf === 'function' ? deps.pathGuard.rootOf(cwd) : null;
    const ceilingRoot = owning ? owning.canonicalPath : deps.pathGuard.realpathOrAncestor(projectRoot);
    env.GIT_CEILING_DIRECTORIES = path.dirname(ceilingRoot);
  }
  let gitBin = 'git';
  if (deps.backends && typeof deps.backends.resolveServiceBinaryAsync === 'function') {
    try {
      const resolved = await deps.backends.resolveServiceBinaryAsync('git', cwd);
      if (resolved) gitBin = resolved;
    } catch {}
  }
  return await new Promise((resolve) => {
    execFile(gitBin, safeArgs, { cwd, shell: false, windowsHide: true, timeout: timeoutMs, maxBuffer: 10 * 1024 * 1024, env }, (err, stdout, stderr) => {
      if (err && err.code === 'ENOENT') return resolve({ exitCode: -1, output: 'git not found on this machine', stdout: '' });
      resolve({
        exitCode: err ? (typeof err.code === 'number' ? err.code : -1) : 0,
        output: ((stdout || '') + (stderr || '')).trim(),
        stdout: stdout || ''
      });
    });
  });
}

/**
 * Parses `git ... --name-status -z` output and returns any unique touched
 * file paths (including rename/copy source and destination) matching Secret Guard.
 */
function findSensitiveGitPaths(nameStatusOutput) {
  const tokens = String(nameStatusOutput || '').split('\0');
  const sensitive = new Set();
  for (let i = 0; i < tokens.length; i++) {
    let tok = tokens[i];
    if (!tok) continue;
    if (tok.includes('\n')) tok = tok.split(/\r?\n/).pop();
    tok = tok.trim();
    if (!tok) continue;
    if (/^[RC]\d*$/.test(tok)) {
      const p1 = tokens[++i] || '';
      const p2 = tokens[++i] || '';
      if ((p1 && isSensitiveRelPath(p1)) || (p2 && isSensitiveRelPath(p2))) {
        if (p1) sensitive.add(p1);
        if (p2) sensitive.add(p2);
      }
    } else if (/^[MADTUX]\d*$/.test(tok)) {
      const p = tokens[++i] || '';
      if (p && isSensitiveRelPath(p)) sensitive.add(p);
    }
  }
  return [...sensitive];
}

function unquoteGitPath(raw) {
  if (!raw.startsWith('"') || !raw.endsWith('"')) return raw;
  return raw.slice(1, -1).replace(/\\(.)/g, '$1');
}

function parseDiffGitPaths(headerLine) {
  const rest = headerLine.slice('diff --git '.length);
  const quoted = rest.match(/^"a\/((?:[^"\\]|\\.)+)"\s+"b\/((?:[^"\\]|\\.)+)"$/);
  if (quoted) {
    return [unquoteGitPath('"' + quoted[1] + '"'), unquoteGitPath('"' + quoted[2] + '"')];
  }
  const plain = rest.match(/^a\/(.+?)\s+b\/(.+)$/);
  if (plain) return [plain[1], plain[2]];
  return [];
}

/**
 * Defense-in-depth redactor that removes any `diff --git` patch section touching
 * a Secret-Guard-protected file path.
 */
function redactSensitiveDiffOutput(diffText, extraPaths = []) {
  const extraSet = new Set(extraPaths);
  const lines = String(diffText || '').split('\n');
  const out = [];
  let skipping = false;
  for (const line of lines) {
    if (line.startsWith('diff --git ')) {
      const paths = parseDiffGitPaths(line);
      skipping = paths.some(p => extraSet.has(p) || isSensitiveRelPath(p));
    }
    if (!skipping) out.push(line);
  }
  return out.join('\n').trim();
}

function extractRevPathSpec(rev) {
  const s = String(rev || '');
  const stageMatch = s.match(/^:[0-3]:(.*)$/);
  if (stageMatch) return { hasExplicitPath: true, rawPath: stageMatch[1] };
  // `:/msg` is git commit-message search syntax, not `<rev>:<path>`
  if (s.startsWith(':/')) return { hasExplicitPath: false, rawPath: '' };
  const colonIdx = s.indexOf(':');
  if (colonIdx >= 0) {
    return { hasExplicitPath: true, rawPath: s.slice(colonIdx + 1) };
  }
  return { hasExplicitPath: false, rawPath: '' };
}

const tools = [
    {
      name: 'git',

      friendlyName: "Git",

      summary: "Run read-only git operations (status, diff, log, show, blame, branches).",

      annotations: {"readOnlyHint":true,"destructiveHint":false,"idempotentHint":true,"openWorldHint":false},

      isPolicyHidden({ hasGitRepo }) {
        return hasGitRepo === false;
      },

      formatSummary(a, m, { isDot, fileNameOf }) {
      const act = m.action || a.action || '';
      if (act === 'status') return 'Checked Git status';
      if (act === 'branches') return 'Listed Git branches';
      if (act === 'diff') {
        const p = m.path || a.path || '';
        const base = m.base || a.base || '';
        const ref = m.ref || a.ref || '';
        const range = base && ref ? `${base}..${ref}` : (base || ref);
        const flags = [range, ((m.staged ?? a.staged) ? 'staged' : ''), ((m.stat_only ?? a.stat_only) ? 'stat' : '')].filter(Boolean);
        return `Checked Git diff${!isDot(p) && p ? ': ' + fileNameOf(p) : ''}${flags.length ? ` (${flags.join(', ')})` : ''}`;
      }
      if (act === 'log') {
        const p = m.path || a.path || '';
        const lim = m.limit ?? a.limit ?? 20;
        const filt = [((m.grep || a.grep) ? `grep: "${String(m.grep || a.grep).slice(0, 30)}"` : ''), ((m.search || a.search) ? `-S "${String(m.search || a.search).slice(0, 30)}"` : '')].filter(Boolean).join(', ');
        return `Checked Git log for last ${lim} entries${!isDot(p) && p ? ' (' + fileNameOf(p) + ')' : ''}${filt ? ` [${filt}]` : ''}`;
      }
      if (act === 'blame') {
        const p = m.path || a.path || '';
        const s = m.startLine ?? a.start_line;
        const e = m.endLine ?? a.end_line;
        const span = s != null ? ` #${s}${e != null ? '-' + e : ''}` : '';
        return `Checked Git blame${!isDot(p) && p ? ': ' + fileNameOf(p) : ''}${span}`;
      }
      if (act === 'show') {
        const cnt = m.commitCount != null ? Number(m.commitCount) : 1;
        return `Checked recent git commits : ${cnt} ${cnt === 1 ? 'entry' : 'entries'}`;
      }
      return `Git${act ? ': ' + act : ''}`;

      },
      category: 'Git',
      description: 'Read-only git inspection (project root or nested repo via repo_path): status, diff, log, show, blame, branches.',
      inputSchema: {
        type: 'object',
        properties: {
          action: { type: 'string', enum: ['status', 'diff', 'log', 'show', 'blame', 'branches'], description: 'Git action to run.' },
          repo_path: { type: 'string', description: 'Relative path to a nested repo/submodule (default project root).' },
          path: { type: 'string', description: 'Relative file/folder filter (diff/log; required for blame).' },
          staged: { type: 'boolean', description: 'Show staged (--cached) diff (exclusive with base/ref).' },
          stat_only: { type: 'boolean', description: 'Return --stat summary only (diff).' },
          base: { type: 'string', description: 'Base ref/range for diff (combine with ref for base..ref).' },
          limit: { type: 'number', description: 'Max commits for log (1–100, default 20).' },
          grep: { type: 'string', description: 'Case-insensitive commit-message filter (--grep) for log.' },
          search: { type: 'string', description: 'Pickaxe filter (-S) for log.' },
          ref: { type: 'string', description: 'Target commit/branch/rev (show default HEAD; optional for diff/blame).' },
          patch: { type: 'boolean', description: 'Include full commit patch (show).' },
          start_line: { type: 'number', description: '1-based start line for blame (-L).' },
          end_line: { type: 'number', description: '1-based end line for blame (-L, >= start_line).' },
          context_lines: { type: 'integer', minimum: 0, maximum: 10, description: 'Unified diff context lines (-U<n>; default 1 in Economy, 3 otherwise).' }
        },
        required: ['action']
      },
      async run({ action, repo_path, path: p, staged, stat_only, base, limit, grep, search, ref, patch, start_line, end_line, context_lines }, _ctx, deps) {
        const optCfg = typeof deps.getOptimizerConfig === 'function' ? deps.getOptimizerConfig() : null;
        const isEconomy = optCfg?.budgetMode === 'economy';
        const isFullMode = optCfg?.budgetMode === 'full';
        const effMaxGitChars = isEconomy ? 15000 : MAX_GIT_OUTPUT_CHARS;
        let repoAbs = deps.getProjectRoot();
        let repoRel = '.';
        if (repo_path !== undefined && String(repo_path).trim()) {
          repoAbs = deps.pathGuard.resolveInProject(repo_path);
          let st;
          try {
            st = await fs.promises.stat(repoAbs);
          } catch (err) {
            throw deps.fs.wrapFsErr(err, repo_path);
          }
          if (!st.isDirectory()) throw codedError('VALIDATION_ERROR', `repo_path is not a directory: ${repo_path}`);
          repoRel = deps.pathGuard.relOf(repoAbs);
        }
        const repoCanon = deps.pathGuard.realpathOrAncestor(repoAbs);
        const resolveRepoFilterPath = (rawP) => {
          if (String(rawP).includes('\0')) throw codedError('VALIDATION_ERROR', 'Invalid path');
          const cand = path.isAbsolute(String(rawP))
            ? deps.pathGuard.resolveInProject(rawP)
            : deps.pathGuard.resolveInProject(path.join(repoAbs, String(rawP)));
          const relRepo = path.relative(repoCanon, cand).split(path.sep).join('/');
          if (relRepo === '..' || relRepo.startsWith('../') || path.isAbsolute(relRepo) || relRepo.startsWith(':')) {
            throw codedError('VALIDATION_ERROR', `Path escapes repository "${repoRel}": ${rawP}`);
          }
          return { abs: cand, relRepo: (relRepo === '' || relRepo === '.') ? '.' : relRepo, relProj: deps.pathGuard.relOf(cand) };
        };

        const assertRepoPathNotSensitive = (resolvedP) => {
          if (!resolvedP) return;
          deps.pathGuard.assertNotSensitive(resolvedP.abs);
          if (deps.isProtectSecrets() && (isSensitiveRelPath(resolvedP.relRepo) || isSensitiveRelPath(resolvedP.relProj))) {
            throw secretGuardError(resolvedP.relProj);
          }
        };

        if (action === 'status') {
          const res = await runGit(deps, ['status', '--short', '--branch'], 30000, repoAbs);
          if (res.exitCode !== 0) throw new Error(res.output || 'git status failed');
          return { text: res.output || '(clean)', meta: { action: 'status', repoPath: repoRel } };
        }
        if (action === 'branches') {
          const res = await runGit(deps, ['branch', '-a', '--no-color'], 30000, repoAbs);
          if (res.exitCode !== 0) throw new Error(res.output || 'git branch failed');
          return { text: res.output || '(no branches)', meta: { action: 'branches', repoPath: repoRel } };
        }
        if (action === 'diff') {
          const cleanBase = (base !== undefined && String(base).trim()) ? validateGitRef(base, 'base') : '';
          const cleanRef = (ref !== undefined && String(ref).trim()) ? validateGitRef(ref, 'ref') : '';
          if (staged && (cleanBase || cleanRef)) {
            throw codedError('VALIDATION_ERROR', 'staged cannot be combined with base or ref');
          }
          const diffRefArgs = [cleanBase, cleanRef].filter(Boolean);

          const resolvedP = p ? resolveRepoFilterPath(p) : null;
          const rel = resolvedP ? resolvedP.relRepo : '';
          assertRepoPathNotSensitive(resolvedP);

          const gargs = ['diff', '--no-ext-diff', '--no-textconv'];
          if (staged) gargs.push('--cached');
          if (stat_only) {
            gargs.push('--stat');
          } else {
            const effCtx = context_lines !== undefined ? context_lines : (isEconomy ? 1 : 3);
            if (effCtx !== 3) gargs.push(`-U${effCtx}`);
          }
          gargs.push(...diffRefArgs);

          let sensitivePaths = [];
          if (deps.isProtectSecrets()) {
            const scanArgs = ['diff', '--name-status', '-z'];
            if (staged) scanArgs.push('--cached');
            scanArgs.push(...diffRefArgs, '--', '.');
            const scanRes = await runGit(deps, scanArgs, 30000, repoAbs);
            if (scanRes.exitCode === 0) {
              sensitivePaths = findSensitiveGitPaths(scanRes.stdout);
            }
          }

          const secretExcludes = toSecretExcludes(sensitivePaths);
          const pathFilterArgs = rel
            ? ['--', rel, ...secretExcludes]
            : ['--', '.', ...LOCKFILE_EXCLUDES, ...secretExcludes];
          gargs.push(...pathFilterArgs);

          const diffRes = await runGit(deps, gargs, 30000, repoAbs);
          if (diffRes.exitCode !== 0) throw new Error(diffRes.output || 'git diff failed');
          let rawOut = deps.isProtectSecrets()
            ? redactSensitiveDiffOutput(diffRes.output, sensitivePaths)
            : diffRes.output;
          if (!stat_only && rawOut.length > effMaxGitChars) {
            const statArgs = ['diff', '--no-ext-diff', '--no-textconv', '--stat'];
            if (staged) statArgs.push('--cached');
            statArgs.push(...diffRefArgs, ...pathFilterArgs);
            const statRes = await runGit(deps, statArgs, 15000, repoAbs);
            if (statRes.exitCode === 0 && statRes.output) {
              const safeStat = deps.isProtectSecrets()
                ? redactSensitiveDiffOutput(statRes.output, sensitivePaths)
                : statRes.output;
              const cappedStat = safeStat.length > 4000 ? safePrefix(safeStat, 4000) + '\n[... diffstat truncated]' : safeStat;
              rawOut = `[Diffstat overview — full patch exceeds ${effMaxGitChars.toLocaleString('en-US')} char cap:]\n${cappedStat}\n\n[Truncated patch:]\n${rawOut}`;
            }
          }
          const out = formatGitOutput(rawOut, {
            emptyFallback: '(no diff)',
            truncHint: 'pass path or stat_only:true to narrow down',
            sensitiveCount: sensitivePaths.length,
            maxChars: effMaxGitChars
          });
          return {
            text: out,
            meta: {
              action: 'diff',
              repoPath: repoRel,
              path: rel || '',
              staged: !!staged,
              stat_only: !!stat_only,
              ...(cleanBase ? { base: cleanBase } : {}),
              ...(cleanRef ? { ref: cleanRef } : {})
            }
          };
        }
        if (action === 'log') {
          if (limit !== undefined && (!Number.isInteger(limit) || limit < 1 || limit > 100)) {
            throw codedError('VALIDATION_ERROR', 'limit must be an integer between 1 and 100');
          }
          const cleanGrep = validateSingleLineFilter(grep, 'grep', { trim: true });
          const cleanSearch = validateSingleLineFilter(search, 'search');
          const n = limit !== undefined ? limit : 20;
          const gargs = ['log', '--oneline', '--decorate', '-n', String(n)];
          if (cleanGrep) gargs.push('--regexp-ignore-case', `--grep=${cleanGrep}`);
          if (cleanSearch) gargs.push('-S', cleanSearch);
          const resolvedP = p ? resolveRepoFilterPath(p) : null;
          const rel = resolvedP ? resolvedP.relRepo : '';
          if (cleanSearch) assertRepoPathNotSensitive(resolvedP);
          if (rel) gargs.push('--', rel);
          const logRes = await runGit(deps, gargs, 30000, repoAbs);
          if (logRes.exitCode !== 0) throw new Error(logRes.output || 'git log failed');
          return {
            text: logRes.output || '(no commits yet)',
            meta: {
              action: 'log',
              repoPath: repoRel,
              limit: n,
              path: rel || '',
              ...(cleanGrep ? { grep: cleanGrep } : {}),
              ...(cleanSearch ? { search: cleanSearch } : {})
            }
          };
        }
        if (action === 'blame') {
          if (!p || !String(p).trim()) {
            throw codedError('VALIDATION_ERROR', 'path is required for action="blame"');
          }
          const resolvedP = resolveRepoFilterPath(p);
          assertRepoPathNotSensitive(resolvedP);
          const cleanRef = (ref !== undefined && String(ref).trim()) ? validateGitRef(ref, 'ref') : '';
          const sLine = parsePositiveInt(start_line, 'start_line');
          const eLine = parsePositiveInt(end_line, 'end_line');
          if (sLine !== null && eLine !== null && eLine < sLine) {
            throw codedError('VALIDATION_ERROR', 'end_line must be >= start_line');
          }
          const gargs = ['blame', '--date=short'];
          if (sLine !== null || eLine !== null) {
            gargs.push('-L', `${sLine ?? 1},${eLine ?? ''}`);
          }
          if (cleanRef) gargs.push(cleanRef);
          gargs.push('--', resolvedP.relRepo);
          const blameRes = await runGit(deps, gargs, 30000, repoAbs);
          if (blameRes.exitCode !== 0) throw new Error(blameRes.output || `git blame failed for "${resolvedP.relRepo}"`);
          const rawBlame = blameRes.output || '';
          const compactedBlame = (!isFullMode && rawBlame) ? formatRleGitBlame(rawBlame) : rawBlame;
          const blameSavings = compactedBlame.length < rawBlame.length
            ? { rawChars: rawBlame.length, sentChars: compactedBlame.length, compactor: 'gitCompact' }
            : null;
          const out = formatGitOutput(compactedBlame, {
            emptyFallback: '(empty)',
            truncHint: 'pass start_line/end_line to narrow down',
            maxChars: effMaxGitChars
          });
          return {
            text: out,
            meta: {
              action: 'blame',
              repoPath: repoRel,
              path: resolvedP.relRepo,
              ...(cleanRef ? { ref: cleanRef } : {}),
              ...(sLine !== null ? { startLine: sLine } : {}),
              ...(eLine !== null ? { endLine: eLine } : {}),
              ...(blameSavings ? { _tokenSavings: blameSavings } : {})
            }
          };
        }
        if (action === 'show') {
          const rev = validateGitRef(ref === undefined ? 'HEAD' : ref, 'ref');

          let sensitivePaths = [];
          if (deps.isProtectSecrets()) {
            const { hasExplicitPath, rawPath } = extractRevPathSpec(rev);
            const typeRes = await runGit(deps, ['cat-file', '-t', rev], 30000, repoAbs);
            const objType = typeRes.exitCode === 0 ? typeRes.stdout.trim() : '';
            if (hasExplicitPath && objType !== 'commit' && objType !== 'tag') {
              const normPath = rawPath.replace(/^(\.\/|\/)+/, '');
              const projNorm = normPath ? deps.pathGuard.relOf(path.resolve(repoAbs, normPath)) : '';
              if (normPath && (isSensitiveRelPath(normPath) || (projNorm && isSensitiveRelPath(projNorm)))) {
                throw secretGuardError(normPath);
              }
            }
            if ((objType === 'blob' || objType === 'tree') && !hasExplicitPath) {
              throw codedError('SECRET_GUARD', `Viewing raw git ${objType} object "${rev}" without a path is blocked by Secret Guard.`);
            }
            if (objType === 'tree') {
              const treeRes = await runGit(deps, ['ls-tree', '-r', '--name-only', '-z', rev], 30000, repoAbs);
              if (treeRes.exitCode === 0) {
                const entries = treeRes.stdout.split('\0').filter(Boolean);
                const basePrefix = hasExplicitPath ? rawPath.replace(/^(\.\/|\/)+/, '').replace(/\/+$/, '') : '';
                for (const entry of entries) {
                  const fullRel = basePrefix ? `${basePrefix}/${entry}` : entry;
                  const projRel = deps.pathGuard.relOf(path.resolve(repoAbs, fullRel));
                  if (isSensitiveRelPath(fullRel) || isSensitiveRelPath(projRel)) {
                    throw codedError('SECRET_GUARD', `Viewing git tree "${rev}" containing protected secret file "${fullRel}" is blocked by Secret Guard.`);
                  }
                }
              }
            }
            // Always scan commits/tags regardless of hasExplicitPath (e.g. HEAD@{2026-01-01 00:00:00} or HEAD^{/fix:})
            if (!objType || objType === 'commit' || objType === 'tag') {
              const scanRes = await runGit(deps, ['show', '--format=', '--name-status', '-m', '-z', rev], 30000, repoAbs);
              if (scanRes.exitCode === 0) {
                sensitivePaths = findSensitiveGitPaths(scanRes.stdout);
              }
            }
          }

          const gargs = ['show', '--no-ext-diff', '--no-textconv', '--format=fuller', '--stat'];
          if (patch) gargs.push('-p');
          gargs.push(rev);
          if (sensitivePaths.length > 0) {
            gargs.push('--', '.', ...toSecretExcludes(sensitivePaths));
          }
          const showRes = await runGit(deps, gargs, 30000, repoAbs);
          if (showRes.exitCode !== 0) {
            throw new Error(showRes.output || `git show failed for ref "${rev}"`);
          }
          const commitMatches = showRes.stdout.match(/^commit [0-9a-f]{40,}/gm);
          const commitCount = (commitMatches && commitMatches.length) || 1;
          const rawOut = deps.isProtectSecrets()
            ? redactSensitiveDiffOutput(showRes.output, sensitivePaths)
            : showRes.output;
          const out = formatGitOutput(rawOut, {
            emptyFallback: '(no output)',
            truncHint: 'pass patch:false to see diffstat only',
            sensitiveCount: sensitivePaths.length
          });
          return {
            text: out,
            meta: { action: 'show', repoPath: repoRel, ref: rev, patch: !!patch, commitCount }
          };
        }
        throw codedError('VALIDATION_ERROR', `Invalid action: ${action}`);
      }
    },
];

module.exports = {
  tools,
  runGit,
  findSensitiveGitPaths,
  unquoteGitPath,
  parseDiffGitPaths,
  redactSensitiveDiffOutput,
  extractRevPathSpec
};
