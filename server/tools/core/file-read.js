'use strict';

const fs = require('fs');
const { codedError } = require('../../security');
const {
  MAX_READ_BYTES,
  MAX_READ_FILES_BATCH,
  MAX_READ_FILES_TOTAL_BYTES,
  canonPathKey,
  bufferToUtf8Text,
  readTextFileAsync,
  extractFileOutline,
  findOutlineSymbol
} = require('../shared/fs-helpers');
const { formatBytesShort, safePrefix, sanitizeFsError, allocateWaterFillingBudget } = require('../shared/output');
const { extractAstOutlineAsync, buildSkeletonContent, foldLongLines } = require('../shared/ast-outline');
const { sha256Text } = require('../../telemetry/read-dedup');

function parsePositiveLineNum(v, fallback) {
  if (v === undefined || v === null) return fallback;
  const n = Math.floor(Number(v));
  if (!Number.isFinite(n) || n < 1) {
    throw codedError('VALIDATION_ERROR', 'start_line and end_line must be positive integers');
  }
  return n;
}

function parsePositivePageIndex(v) {
  if (v === undefined || v === null) return null;
  const n = Number(v);
  if (!Number.isInteger(n) || n < 1) {
    throw codedError('VALIDATION_ERROR', 'index must be a positive integer (>= 1)');
  }
  return n;
}

/**
 * Pack 1-based line-numbered content (`N|line`) strictly within a character budget.
 */
function formatBudgetedLineSlice({ lines, start, end, maxLines = Infinity, maxChars, buildBlock, buildEmptyTruncated }) {
  const fullBudget = Math.max(0, maxChars - buildBlock([], end, 0, false).length);
  const truncOverhead = buildBlock([], end, 0, true).length;
  const outLines = [];
  let charCount = 0;
  let actualEnd = start - 1;
  let capped = false;

  for (let ln = start; ln <= end; ln++) {
    if (outLines.length >= maxLines) { capped = true; break; }
    const formatted = `${ln}|${lines[ln - 1]}`;
    const nextChars = charCount + (outLines.length ? 1 : 0) + formatted.length;
    if (nextChars > fullBudget) {
      capped = true;
      if (outLines.length === 0) {
        const room = Math.max(0, maxChars - truncOverhead);
        if (room > 0) {
          outLines.push(room > 1 ? safePrefix(formatted, room - 1) + '…' : safePrefix(formatted, room));
          charCount = outLines[0].length;
          actualEnd = ln;
        }
      }
      break;
    }
    outLines.push(formatted);
    charCount = nextChars;
    actualEnd = ln;
  }

  if (!capped) {
    return { block: buildBlock(outLines, actualEnd, charCount, false), actualEnd: Math.max(start, actualEnd), capped: false };
  }

  let block = outLines.length ? buildBlock(outLines, actualEnd, charCount, true) : buildEmptyTruncated();
  while (block.length > maxChars && outLines.length > 1) {
    charCount -= outLines.pop().length + 1;
    actualEnd--;
    block = buildBlock(outLines, actualEnd, charCount, true);
  }
  if (block.length > maxChars && outLines.length === 1) {
    const room = Math.max(0, maxChars - buildBlock([''], actualEnd, 0, true).length);
    outLines[0] = room > 1 ? safePrefix(outLines[0], room - 1) + '…' : safePrefix(outLines[0], room);
    block = buildBlock(outLines, actualEnd, outLines[0].length, true);
  }
  if (block.length > maxChars) block = safePrefix(block, maxChars);
  return { block, actualEnd: Math.max(start, actualEnd), capped: true };
}

async function loadCachedTextFile(abs, rel, fileCache, state, { checkCumulative = false, rawPath = rel } = {}, deps) {
  const key = canonPathKey(abs);
  const existing = fileCache.get(key);
  if (existing) return existing;

  let text;
  let size = 0;
  try {
    const st = await fs.promises.stat(abs);
    if (st.isDirectory()) {
      const err = new Error('Path is a directory, not a file');
      err.code = 'EISDIR';
      throw err;
    }
    if (st.size > MAX_READ_BYTES) {
      throw codedError('FILE_TOO_LARGE', `File too large to read as text (${(st.size / 1048576).toFixed(1)} MB, limit 10 MB). Use search_files to locate specific lines.`);
    }
    if (checkCumulative && state.totalBytes + st.size > MAX_READ_FILES_TOTAL_BYTES) {
      throw new Error(`Cumulative read_files size limit (${MAX_READ_FILES_TOTAL_BYTES / 1048576} MB) exceeded`);
    }
    text = bufferToUtf8Text(await fs.promises.readFile(abs));
    size = st.size;
  } catch (err) {
    if (!checkCumulative) {
      if (err && err.code === 'ENOENT') {
        throw new Error(`Not found: ${rawPath}.${await deps.fs.suggestNearbyFilesAsync(abs)}`);
      }
      throw deps.fs.wrapFsErr(err, rel);
    }
    throw err;
  }

  state.totalBytes += size;
  const lines = text.replace(/\r\n/g, '\n').split('\n');
  const cached = { rel, abs, rawText: text, lines, total: lines.length };
  fileCache.set(key, cached);
  return cached;
}

function resolveSliceBounds(cached, item, pageSize = 350) {
  let effStart = item.start_line;
  let effEnd = item.end_line;
  let matchedSymbol = '';
  const pageIndex = parsePositivePageIndex(item.index);
  const hasSym = item.symbol !== undefined && String(item.symbol).trim() !== '';

  if (hasSym) {
    if (effStart != null || effEnd != null || pageIndex != null) {
      throw codedError('VALIDATION_ERROR', 'symbol cannot be combined with start_line, end_line, or index');
    }
    const { match, candidates } = findOutlineSymbol(cached.rawText, cached.abs, item.symbol);
    if (!match) {
      const hint = candidates.length ? ` Available symbols: ${candidates.join(', ')}` : '';
      throw codedError('SYMBOL_NOT_FOUND', `Symbol "${String(item.symbol).trim()}" not found in ${cached.rel}.${hint}`);
    }
    matchedSymbol = match.name;
    effStart = match.startLine;
    effEnd = match.endLine;
  }

  let totalPages = 0;
  if (pageIndex != null) {
    if (effStart != null || effEnd != null) {
      throw codedError('VALIDATION_ERROR', 'index cannot be combined with start_line or end_line');
    }
    totalPages = Math.max(1, Math.ceil(cached.total / pageSize));
    effStart = (pageIndex - 1) * pageSize + 1;
    effEnd = pageIndex * pageSize;
  }

  const ranged = effStart != null || effEnd != null;
  const hasExplicitEnd = item.end_line != null || hasSym;
  const start = parsePositiveLineNum(effStart, 1);
  const rawEnd = effEnd != null ? parsePositiveLineNum(effEnd, cached.total) : cached.total;
  if (effEnd != null && rawEnd < start) {
    throw codedError('VALIDATION_ERROR', 'end_line must be >= start_line');
  }
  const pastEof = start > cached.total;
  const end = pastEof ? start : Math.min(cached.total, rawEnd);
  return { start, end, ranged, hasExplicitEnd, pastEof, matchedSymbol, pageIndex, totalPages };
}

function normalizeReadItems({ path: topPath, start_line, end_line, symbol, index, paths, ranges }) {
  const hasTopPath = topPath !== undefined;
  const hasPaths = paths !== undefined;
  const hasRanges = ranges !== undefined;
  const hasSingleRange = start_line !== undefined || end_line !== undefined;
  const hasSymbol = symbol !== undefined && String(symbol).trim() !== '';
  const hasIndex = index !== undefined && index !== null;

  if (hasTopPath && (typeof topPath !== 'string' || !topPath.trim())) {
    throw codedError('VALIDATION_ERROR', 'path must be a non-empty string');
  }
  if (hasPaths && (hasTopPath || hasRanges)) {
    throw codedError('VALIDATION_ERROR', 'paths cannot be combined with path or ranges');
  }
  if (hasRanges && (hasSingleRange || hasSymbol || hasIndex)) {
    throw codedError('VALIDATION_ERROR', 'ranges cannot be combined with start_line, end_line, symbol, or index');
  }
  if (hasSymbol && (hasSingleRange || hasIndex)) {
    throw codedError('VALIDATION_ERROR', 'symbol cannot be combined with start_line, end_line, or index');
  }
  if (hasIndex && hasSingleRange) {
    throw codedError('VALIDATION_ERROR', 'index cannot be combined with start_line or end_line');
  }
  if (!hasTopPath && !hasPaths && !hasRanges) {
    throw codedError('VALIDATION_ERROR', 'Provide path, paths, or ranges');
  }

  const isSingle = hasTopPath && !hasRanges;
  const items = [];
  if (isSingle) {
    items.push({ path: topPath, start_line, end_line, symbol, index });
  } else if (hasRanges) {
    if (!Array.isArray(ranges) || ranges.length === 0) {
      throw codedError('VALIDATION_ERROR', 'ranges must be a non-empty array');
    }
    for (const r of ranges) {
      const itemPath = r && r.path !== undefined ? r.path : topPath;
      if (!r || typeof itemPath !== 'string' || !itemPath.trim()) {
        throw codedError('VALIDATION_ERROR', 'Each entry in ranges must have a non-empty string path (or set top-level path)');
      }
      items.push({ path: itemPath, start_line: r.start_line, end_line: r.end_line, symbol: r.symbol, index: r.index });
    }
  } else {
    if (!Array.isArray(paths) || paths.length === 0) {
      throw codedError('VALIDATION_ERROR', 'paths must be a non-empty array');
    }
    for (const p of paths) {
      if (typeof p !== 'string' || !p.trim()) {
        throw codedError('VALIDATION_ERROR', 'Each entry in paths must be a non-empty string');
      }
      items.push({ path: p, start_line, end_line, symbol, index });
    }
  }
  if (items.length > MAX_READ_FILES_BATCH) {
    throw codedError('VALIDATION_ERROR', `Too many files in read_files (limit ${MAX_READ_FILES_BATCH} per call)`);
  }
  return { items, isSingle };
}

function extractReadSummaryItems(a, m) {
  if (Array.isArray(m.files) && m.files.length) return m.files;
  if (Array.isArray(m.paths) && m.paths.length) return m.paths.map(p => ({ path: p }));
  if (Array.isArray(a.ranges)) {
    return a.ranges
      .map(r => ({
        path: r?.path || a.path,
        startLine: r?.start_line,
        endLine: r?.end_line,
        ranged: r?.start_line != null || r?.end_line != null || r?.symbol != null || r?.index != null
      }))
      .filter(x => x.path);
  }
  if (Array.isArray(a.paths)) {
    return a.paths.map(p => ({
      path: p,
      startLine: a.start_line,
      endLine: a.end_line,
      ranged: a.start_line != null || a.end_line != null || a.symbol != null || a.index != null
    }));
  }
  if (a.path) {
    return [{
      path: a.path,
      startLine: m.startLine ?? a.start_line,
      endLine: m.endLine ?? a.end_line,
      ranged: !!(m.ranged || a.start_line != null || a.end_line != null || a.symbol != null || a.index != null)
    }];
  }
  return [];
}

const tools = [
  {
    name: 'read_files',
    friendlyName: 'Read Files',
    summary: 'Read one or more UTF-8 text files, line ranges, pages, or symbols.',
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    formatSummary(a, m, { fileNameOf }) {
      const items = extractReadSummaryItems(a, m);
      if (items.length === 1) {
        const it = items[0];
        const p = fileNameOf(it.path || '(unknown)');
        if (it.mode !== 'skeleton' && (it.startLine != null || it.endLine != null)) {
          const s = it.startLine ?? 1;
          const e = it.endLine ?? it.totalLines ?? m.totalLines ?? 'end';
          return `Read ${p} #${s} - #${e}`;
        }
        return `Read ${p}`;
      }
      const parts = items.slice(0, 3).map(it => {
        const hasRange = it.mode !== 'skeleton' && it.startLine != null && it.endLine != null;
        return fileNameOf(it.path) + (hasRange ? ` #${it.startLine} - #${it.endLine}` : '');
      });
      const more = items.length > 3 ? `, +${items.length - 3} more` : '';
      return `Read ${items.length} file${items.length === 1 ? '' : 's'}${parts.length ? ' : ' + parts.join(', ') + more : ''}`;
    },
    category: 'File Read',
    description: 'Read UTF-8 text files in N|line format. Pass path (with optional start_line/end_line, index page, or symbol), paths: [...] (up to 20 files; may combine with start_line/end_line, index, or symbol), or ranges: [{ path?, start_line?, end_line?, index?, symbol? }] (up to 20 slices; top-level path is default).',
    inputSchema: {
      type: 'object',
      properties: {
        path: {
          type: 'string',
          minLength: 1,
          description: 'Relative file path (or default path for ranges).'
        },
        start_line: {
          type: 'number',
          description: '1-based start line (inclusive, with path or paths).'
        },
        end_line: {
          type: 'number',
          description: '1-based end line (inclusive, >= start_line, with path or paths).'
        },
        index: {
          type: 'integer',
          minimum: 1,
          description: '1-based page index for sequential chunked reading (page size matches the un-ranged cap: 350 lines default, 200 in Economy; e.g. index=2 reads lines 351-700). Mutually exclusive with start_line, end_line, and symbol.'
        },
        symbol: {
          type: 'string',
          minLength: 1,
          description: 'Symbol name (function/class/heading) resolved via file_outline (mutually exclusive with start_line/end_line/index).'
        },
        paths: {
          type: 'array',
          minItems: 1,
          maxItems: MAX_READ_FILES_BATCH,
          items: { type: 'string', minLength: 1 },
          description: 'Up to 20 relative file paths to read (exclusive with path/ranges; may combine with start_line/end_line, index, or symbol).'
        },
        ranges: {
          type: 'array',
          minItems: 1,
          maxItems: MAX_READ_FILES_BATCH,
          description: 'Up to 20 file slices to read (exclusive with paths/start_line/end_line/index/symbol).',
          items: {
            type: 'object',
            properties: {
              path: { type: 'string', minLength: 1, description: 'Relative file path (optional if top-level path is set).' },
              start_line: { type: 'number', description: '1-based start line (inclusive).' },
              end_line: { type: 'number', description: '1-based end line (inclusive).' },
              index: { type: 'integer', minimum: 1, description: '1-based page index (350 lines default / 200 Economy; exclusive with start_line/end_line/symbol).' },
              symbol: { type: 'string', minLength: 1, description: 'Symbol name via file_outline (exclusive with start_line/end_line/index).' }
            }
          }
        },
        mode: {
          type: 'string',
          enum: ['full', 'skeleton'],
          description: 'Read mode: "full" (default) or "skeleton" (imports + signatures with multi-line bodies elided).'
        },
        raw: {
          type: 'boolean',
          description: 'Disable automatic folding of very long (>600 char) lines.'
        },
        force: {
          type: 'boolean',
          description: 'Bypass session re-read deduplication and return full content.'
        }
      }
    },
    async run(args, ctx, deps) {
      const { items, isSingle } = normalizeReadItems(args);
      const readMode = args.mode === 'skeleton' ? 'skeleton' : 'full';
      const rawFlag = !!args.raw;
      const forceFlag = !!args.force;
      const optCfg = typeof deps.getOptimizerConfig === 'function' ? deps.getOptimizerConfig() : null;
      const isEconomy = optCfg?.budgetMode === 'economy';
      const isFullMode = optCfg?.budgetMode === 'full';
      const singleFullCap = isEconomy ? 12000 : 25000;
      const singleFullLines = isEconomy ? 200 : 350;
      const pageSize = singleFullLines;
      const useRereadDedup = !forceFlag && !!(optCfg && optCfg.rereadDedup) && !!(ctx && ctx.sessionId && deps.readDedup);
      const fileCache = new Map();
      const state = { totalBytes: 0 };
      const projectRoot = deps.getProjectRoot();
      const canonicalRoot = deps.pathGuard.realpathOrAncestor(projectRoot);
      const readPaths = [];
      const fileMetas = [];
      const entries = [];
      let successCount = 0;
      let failedCount = 0;
      let firstError = '';
      let savedFoldRawChars = 0;
      let savedFoldSentChars = 0;
      let savedDedupRawChars = 0;
      let savedDedupSentChars = 0;

      for (const item of items) {
        try {
          const resolvedItemPath = deps.filenameIndex
            ? await deps.filenameIndex.resolveShortPathAsync(item.path, { signal: ctx?.signal })
            : item.path;
          const abs = deps.pathGuard.resolveInProject(resolvedItemPath);
          deps.pathGuard.assertNotSensitive(abs);
          const rel = deps.pathGuard.relOf(abs);
          const cached = await loadCachedTextFile(abs, rel, fileCache, state, { checkCumulative: !isSingle, rawPath: item.path }, deps);
          const { start, end, ranged, hasExplicitEnd, pastEof, matchedSymbol, pageIndex, totalPages } = resolveSliceBounds(cached, item, pageSize);

          successCount++;
          readPaths.push(rel);
          const metaObj = {
            path: rel,
            startLine: start,
            endLine: end,
            totalLines: cached.total,
            ranged,
            ...(pageIndex != null ? { pageIndex, totalPages } : {}),
            ...(readMode === 'skeleton' ? { mode: 'skeleton' } : {}),
            ...(matchedSymbol ? { symbol: matchedSymbol } : {})
          };
          fileMetas.push(metaObj);

          if (pastEof) {
            const eofReason = pageIndex != null
              ? `requested page index ${pageIndex} (start_line ${start}) is past end of file; ${totalPages} page${totalPages === 1 ? '' : 's'} total`
              : `requested start_line ${start} is past end of file`;
            const block = isSingle
              ? `File: ${rel} (${cached.total} lines — ${eofReason})`
              : `===== ${rel} (${cached.total} lines — ${eofReason}) =====`;
            entries.push({ kind: 'fixed', block, fullLen: block.length, total: cached.total, ranged, matchedSym: matchedSymbol, pageIndex, totalPages, metaObj });
            continue;
          }

          const canonKey = canonPathKey(abs);
          const fileSha = (useRereadDedup || (optCfg && optCfg.rereadDedup && ctx && ctx.sessionId && deps.readDedup))
            ? sha256Text(cached.rawText)
            : '';

          if (useRereadDedup && fileSha) {
            const dedupHit = deps.readDedup.check({
              sessionId: ctx.sessionId,
              canonPath: canonKey,
              startLine: start,
              endLine: end,
              mode: readMode,
              sha256: fileSha
            });
            if (dedupHit.hit) {
              const lineCount = dedupHit.lineCount || Math.max(1, end - start + 1);
              if (readMode !== 'skeleton') {
                metaObj.endLine = Math.min(end, start + lineCount - 1);
              }
              const stub = `[Unchanged since call #${dedupHit.prevCallId} (${rel}, lines ${start}-${metaObj.endLine}, ${lineCount} lines). Pass force: true to re-read full content.]`;
              const block = isSingle ? stub : `===== ${rel} (unchanged) =====\n${stub}`;
              if (dedupHit.savedChars > block.length) {
                savedDedupRawChars += dedupHit.savedChars;
                savedDedupSentChars += block.length;
              }
              metaObj.deduplicated = true;
              entries.push({ kind: 'fixed', block, fullLen: block.length, total: cached.total, ranged, matchedSym: matchedSymbol, metaObj });
              continue;
            }
          }

          if (readMode === 'skeleton' && !ranged) {
            const astRes = await extractAstOutlineAsync(abs, cached.rawText, deps, { maxChars: Infinity }).catch(() => null);
            const skel = buildSkeletonContent(cached.rawText, abs, astRes ? astRes.spans : null);
            const hdr = isSingle
              ? `File: ${rel} (${cached.total} lines, skeleton view)`
              : `===== ${rel} (${cached.total} lines, skeleton view) =====`;
            const block = isSingle ? `${hdr}\n\n${skel.text}` : `${hdr}\n${skel.text}`;
            if (cached.rawText.length > skel.text.length) {
              savedFoldRawChars += cached.rawText.length;
              savedFoldSentChars += skel.text.length;
            }
            if (fileSha && ctx && ctx.sessionId && deps.readDedup) {
              deps.readDedup.record({
                sessionId: ctx.sessionId,
                canonPath: canonKey,
                startLine: start,
                endLine: end,
                mode: 'skeleton',
                sha256: fileSha,
                callId: ctx.callId,
                lineCount: cached.total,
                charCount: block.length
              });
            }
            entries.push({ kind: 'fixed', block, fullLen: block.length, total: cached.total, ranged: false, matchedSym: '', metaObj });
            continue;
          }

          let effLines = cached.lines;
          if (!rawFlag && !isFullMode && !ranged) {
            const folded = foldLongLines(cached.lines, { maxLineLen: 600 });
            if (folded.foldedChars > 0) {
              effLines = folded.lines;
              savedFoldRawChars += folded.foldedChars + 1;
              savedFoldSentChars += 1;
            }
          }

          let bodyLen = 0;
          for (let ln = start; ln <= end; ln++) {
            bodyLen += (ln > start ? 1 : 0) + String(ln).length + 1 + effLines[ln - 1].length;
          }
          entries.push({
            kind: 'file',
            rel,
            canonKey,
            fileSha,
            lines: effLines,
            total: cached.total,
            start,
            end,
            ranged,
            hasExplicitEnd,
            matchedSym: matchedSymbol,
            pageIndex,
            totalPages,
            metaObj,
            fullLen: (pageIndex != null ? 160 : 64) + rel.length + bodyLen,
            block: ''
          });
        } catch (e) {
          if (isSingle) throw e;
          failedCount++;
          const cleanErr = sanitizeFsError(e, item.path, projectRoot, canonicalRoot, deps.fs.getExtraRootsForRedaction());
          if (!firstError) firstError = cleanErr;
          const block = `===== ${item.path} =====\n[error] ${cleanErr}`;
          entries.push({ kind: 'fixed', block, fullLen: block.length });
        }
      }

      const singleEntry = isSingle ? entries[0] : null;
      const rangedCap = isEconomy ? 30000 : 60000;
      const rangedLines = isEconomy ? 500 : 1000;
      const useExpandedRangeCap = !!(singleEntry && singleEntry.hasExplicitEnd);
      const totalChars = isSingle ? (singleEntry && singleEntry.ranged ? rangedCap : singleFullCap) : rangedCap;
      const maxLines = isSingle ? (useExpandedRangeCap ? rangedLines : singleFullLines) : Infinity;
      const header = (!isSingle && failedCount > 0 && successCount > 0)
        ? `read_files: ${successCount} succeeded, ${failedCount} failed (see [error] entries below)\n\n`
        : '';
      const totalSepLen = entries.length > 1 ? (entries.length - 1) * 2 : 0;
      const initialBudget = Math.max(0, totalChars - header.length - totalSepLen);

      allocateWaterFillingBudget(entries, initialBudget, (e) => e.fullLen, (entry, share) => {
        if (entry.kind === 'fixed') {
          if (entry.block.length > share) entry.block = safePrefix(entry.block, share);
          return entry.block.length;
        }
        const { rel, lines, total, start, end, ranged, matchedSym, pageIndex, totalPages, metaObj } = entry;
        const symPrefix = matchedSym ? `symbol ${matchedSym}, ` : '';
        const symPart = matchedSym ? `, symbol ${matchedSym}` : '';
        const pagePrefix = pageIndex != null ? `page ${pageIndex}/${totalPages}, ` : '';
        const pagePart = pageIndex != null ? `, page ${pageIndex}/${totalPages}` : '';
        const { block, actualEnd } = formatBudgetedLineSlice({
          lines,
          start,
          end,
          maxLines,
          maxChars: share,
          buildBlock: (outLines, endLn, fileChars, isCapped) => {
            if (isSingle) {
              const hdr = (ranged || isCapped)
                ? `File: ${rel} (${symPrefix}${pagePrefix}lines ${start}-${endLn} of ${total})`
                : `File: ${rel} (${total} lines)`;
              let ftr = '';
              if (isCapped) {
                if (ranged) {
                  ftr = `\n\n[Showing lines ${start}-${endLn} of ${total} (capped at ${maxLines} lines / ${(totalChars / 1000).toFixed(0)} KB). Pass start_line=${endLn + 1} to continue.]`;
                } else {
                  const nextHint = (endLn === pageSize && endLn < total)
                    ? `Pass index=2 (or start_line=${endLn + 1})`
                    : `Pass start_line=${endLn + 1}`;
                  ftr = `\n\n[Showing lines ${start}-${endLn} of ${total}. ${nextHint} to read more, or use file_outline / search_files to jump to a specific symbol.]`;
                }
              } else if (pageIndex != null && endLn < total) {
                ftr = `\n\n[Showing page ${pageIndex}/${totalPages} (lines ${start}-${endLn} of ${total}). Pass index=${pageIndex + 1} to read the next page.]`;
              }
              return `${hdr}\n\n${outLines.join('\n')}${ftr}`;
            }
            const label = (ranged || isCapped) ? ` (lines ${start}-${endLn} of ${total}${symPart}${pagePart})` : ` (${total} lines)`;
            let note = '';
            if (isCapped) {
              note = `\n[truncated at ${formatBytesShort(fileChars)} — use read_files with start_line=${endLn + 1}]`;
            } else if (pageIndex != null && endLn < total) {
              note = `\n[page ${pageIndex}/${totalPages} — pass index=${pageIndex + 1} for next page]`;
            }
            return `===== ${rel}${label} =====\n${outLines.join('\n')}${note}`;
          },
          buildEmptyTruncated: () => isSingle
            ? `File: ${rel} (${symPrefix}${pagePrefix}lines ${start}-${start} of ${total})\n\n[truncated — pass start_line=${start} to continue]`
            : `===== ${rel} (lines ${start}-${start} of ${total}${symPart}${pagePart}) =====\n[truncated — use read_files with start_line=${start}]`
        });
        metaObj.endLine = actualEnd;
        entry.block = block;
        if (entry.fileSha && ctx && ctx.sessionId && deps.readDedup) {
          deps.readDedup.record({
            sessionId: ctx.sessionId,
            canonPath: entry.canonKey,
            startLine: start,
            endLine: end,
            mode: readMode,
            sha256: entry.fileSha,
            callId: ctx.callId,
            lineCount: Math.max(1, actualEnd - start + 1),
            charCount: block.length
          });
        }
        return entry.block.length;
      });

      const text = header + entries.map(e => e.block).join('\n\n');
      const tokenSavings = savedDedupRawChars > savedDedupSentChars
        ? { rawChars: savedDedupRawChars, sentChars: savedDedupSentChars, compactor: 'rereadDedup' }
        : (savedFoldRawChars > savedFoldSentChars
          ? { rawChars: savedFoldRawChars, sentChars: savedFoldSentChars, compactor: 'readFold' }
          : null);
      if (isSingle) {
        const fm = fileMetas[0];
        return {
          text,
          meta: {
            path: fm.path,
            paths: [fm.path],
            files: [fm],
            startLine: fm.startLine,
            endLine: fm.endLine,
            totalLines: singleEntry.total,
            ranged: fm.ranged,
            ...(fm.pageIndex != null ? { pageIndex: fm.pageIndex, totalPages: fm.totalPages } : {}),
            ...(readMode === 'skeleton' ? { mode: 'skeleton' } : {}),
            ...(fm.deduplicated ? { deduplicated: true } : {}),
            ...(fm.symbol ? { symbol: fm.symbol } : {}),
            ...(tokenSavings ? { _tokenSavings: tokenSavings } : {})
          }
        };
      }

      const allFailed = failedCount > 0 && successCount === 0;
      return {
        text,
        meta: {
          paths: readPaths.length ? readPaths : items.map(x => String(x.path)),
          files: fileMetas.length ? fileMetas : items.map(x => ({ path: String(x.path), startLine: x.start_line, endLine: x.end_line, ranged: x.start_line != null || x.end_line != null })),
          totalBytes: state.totalBytes,
          hadError: failedCount > 0,
          partialErrors: (failedCount > 0 && successCount > 0) ? failedCount : 0,
          skippedCount: 0,
          ...(tokenSavings ? { _tokenSavings: tokenSavings } : {})
        },
        isError: allFailed,
        error: allFailed ? firstError : ''
      };
    }
  },
  {
    name: 'file_outline',
    friendlyName: 'File Outline',
    summary: 'Extract functions, classes, exports, or headings with line numbers.',
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    formatSummary(a, m, { fileNameOf }) {
      const p = fileNameOf(m.path || a.path || '(unknown)');
      return `Checked outline of ${p}`;
    },
    category: 'File Read',
    description: 'Extract structural symbols (functions, classes, methods, exports, headings, or top-level JSON/YAML keys) with 1-based line numbers without reading the entire body. Pass optional query to filter symbols by case-insensitive substring. Use batch_read to outline multiple files in parallel.',
    inputSchema: {
      type: 'object',
      properties: {
        path: { type: 'string', minLength: 1, description: 'Relative path to a source or config file to outline.' },
        query: { type: 'string', minLength: 1, description: 'Optional case-insensitive substring filter applied to extracted symbols before output budgeting.' }
      },
      required: ['path']
    },
    async run({ path: p, query }, _ctx, deps) {
      if (typeof p !== 'string' || !p.trim()) {
        throw codedError('VALIDATION_ERROR', 'path must be a non-empty string');
      }
      const qTrim = query !== undefined ? String(query).trim() : '';
      const qNorm = qTrim.toLowerCase();

      const resolvedPath = deps.filenameIndex
        ? await deps.filenameIndex.resolveShortPathAsync(p, { signal: _ctx?.signal })
        : p;
      const abs = deps.pathGuard.resolveInProject(resolvedPath);
      deps.pathGuard.assertNotSensitive(abs);
      const rel = deps.pathGuard.relOf(abs);
      let rawText;
      try {
        rawText = await readTextFileAsync(abs);
      } catch (err) {
        if (err && err.code === 'ENOENT') throw new Error(`Not found: ${p}.${await deps.fs.suggestNearbyFilesAsync(abs)}`);
        throw deps.fs.wrapFsErr(err, rel);
      }

      const noteStr = '\n\n[note: outline capped at 200 symbols / 15 KB]';
      const totalLinesEst = rawText.replace(/\r\n/g, '\n').split('\n').length;
      const qSuffix = qNorm ? `, filter "${qTrim}"` : '';
      const headerEstLen = `Outline: ${rel} (200 symbols, ${totalLinesEst} lines${qSuffix})`.length;
      const bodyBudget = Math.max(0, 15000 - headerEstLen - 2 - noteStr.length);

      let result = null;
      let outlineBackend = 'regex';
      const astFull = await extractAstOutlineAsync(abs, rawText, deps, { maxChars: qNorm ? Infinity : bodyBudget }).catch(() => null);
      if (astFull && Array.isArray(astFull.symbols) && astFull.symbols.length > 0) {
        outlineBackend = 'ast-grep';
        if (!qNorm) {
          result = astFull;
        } else {
          const kept = [];
          let chars = 0;
          let truncated = false;
          for (const s of astFull.symbols) {
            if (!s.toLowerCase().includes(qNorm)) continue;
            const next = chars + (kept.length ? 1 : 0) + s.length;
            if (kept.length >= 200 || next > bodyBudget) { truncated = true; break; }
            kept.push(s);
            chars = next;
          }
          result = { symbols: kept, truncated, totalLines: astFull.totalLines };
        }
      }
      if (!result) {
        if (!qNorm) {
          result = extractFileOutline(rawText, abs, bodyBudget);
        } else {
          const full = extractFileOutline(rawText, abs, Infinity);
          const kept = [];
          let chars = 0;
          let truncated = false;
          for (const s of full.symbols) {
            if (!s.toLowerCase().includes(qNorm)) continue;
            const next = chars + (kept.length ? 1 : 0) + s.length;
            if (kept.length >= 200 || next > bodyBudget) { truncated = true; break; }
            kept.push(s);
            chars = next;
          }
          result = { symbols: kept, truncated, totalLines: full.totalLines };
        }
      }

      const { symbols, truncated, totalLines } = result;
      const emptyBody = qNorm ? `(no symbols matching "${qTrim}")` : '(no top-level symbols detected)';
      const header = `Outline: ${rel} (${symbols.length} symbol${symbols.length === 1 ? '' : 's'}, ${totalLines} lines${qSuffix})`;
      return {
        text: `${header}\n\n${symbols.length ? symbols.join('\n') : emptyBody}${truncated ? noteStr : ''}`,
        meta: { path: rel, symbolCount: symbols.length, totalLines, backend: outlineBackend, ...(qNorm ? { query: qTrim } : {}) }
      };
    }
  }
];

module.exports = { tools };
