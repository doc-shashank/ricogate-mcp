'use strict';

// Single source of truth for structured tool-call summary tokens shared by both
// the server (plain text + dashboard payload) and the browser dashboard (HTML spans).
// Token shapes: { t: 'v'|'r'|'file'|'sp'|'range'|'add'|'del'|'detach'|'badge'|'err'|'plain', s: string }.

function _sumIsDot(v) {
  const s = String(v || '').trim();
  return !s || s === '.' || s === './';
}

function _sumClip(str, max) {
  const s = String(str ?? '').replace(/\s+/g, ' ').trim();
  if (!max || s.length <= max) return s;
  return s.slice(0, Math.max(1, max - 1)).trimEnd() + '…';
}

function _sumBaseOf(p) {
  const s = String(p || '').replace(/\\/g, '/').replace(/\/+$/, '');
  if (!s) return '(unknown)';
  const parts = s.split('/');
  return parts[parts.length - 1] || s;
}

function _sumDirOf(p) {
  const parts = String(p || '').replace(/\\/g, '/').split('/');
  parts.pop();
  return parts.length ? parts.join('/') : '.';
}

function _sumDetachedLabel(jobId) {
  const s = String(jobId || '').trim();
  if (!s) return 'job';
  const m = /^job#(\d+)$/i.exec(s);
  if (m) return 'job#' + m[1];
  return /^\d+$/.test(s) ? ('job#' + s) : s;
}

function _sumLineRange(start, end, total) {
  const s = start ?? 1;
  const e = end ?? total ?? 'end';
  return String(s) === String(e) ? ('L' + s) : ('L' + s + '–' + e);
}

function _sumIsBatchTool(tool) {
  return tool === 'batch' || tool === 'batch_read';
}

function buildCallSummaryTokens(tool, argsObj, metaObj, fallbackSummary) {
  const name = String(tool || '');
  const a = (argsObj && typeof argsObj === 'object') ? argsObj : {};
  const m = (metaObj && typeof metaObj === 'object') ? metaObj : {};
  const tokens = [];
  const push = (t, s) => {
    if (s !== undefined && s !== null && s !== '') tokens.push({ t, s: String(s) });
  };
  const v = (s) => push('v', s);
  const r = (s) => push('r', s);
  const file = (s) => push('file', s);
  const sp = () => tokens.push({ t: 'sp', s: ' ' });
  const range = (s) => push('range', s);
  const add = (s) => push('add', s);
  const del = (s) => push('del', s);

  switch (name) {
    case 'project_summary': {
      const p = m.path || a.path || '.';
      v('Checked project summary');
      if (!_sumIsDot(p)) r(': ' + p);
      break;
    }
    case 'list_directory': {
      const p = m.path || a.path || '.';
      v('Listed Folders');
      if (!_sumIsDot(p)) r(': ' + p);
      break;
    }
    case 'find_files': {
      const pat = m.pattern ?? a.pattern ?? '';
      const cnt = m.matchCount != null ? ' (' + m.matchCount + ' match' + (m.matchCount === 1 ? '' : 'es') + ')' : '';
      v('Found Files');
      r((pat ? ': ' + pat : '') + cnt);
      break;
    }
    case 'git': {
      const act = m.action || a.action || '';
      if (act === 'status') { v('Checked Git status'); break; }
      if (act === 'branches') { v('Listed Git branches'); break; }
      if (act === 'diff') {
        const p = m.path || a.path || '';
        const flags = [((m.staged ?? a.staged) ? 'staged' : ''), ((m.stat_only ?? a.stat_only) ? 'stat' : '')].filter(Boolean);
        const suffix = (!_sumIsDot(p) && p ? ': ' + _sumBaseOf(p) : '') + (flags.length ? ' (' + flags.join(', ') + ')' : '');
        v('Checked Git diff');
        if (suffix) r(suffix);
        break;
      }
      if (act === 'log') {
        const p = m.path || a.path || '';
        const lim = m.limit ?? a.limit ?? 20;
        v('Checked Git log');
        r(' for last ' + lim + ' entries' + (!_sumIsDot(p) && p ? ' (' + _sumBaseOf(p) + ')' : ''));
        break;
      }
      if (act === 'show') {
        const cnt = m.commitCount != null ? Number(m.commitCount) : 1;
        v('Checked recent git commits');
        r(': ' + cnt + ' ' + (cnt === 1 ? 'entry' : 'entries'));
        break;
      }
      v('Git');
      if (act) r(': ' + act);
      break;
    }
    case 'background_job': {
      const act = m.action || a.action || '';
      if (act === 'start') {
        const id = m.id ? _sumDetachedLabel(m.id) : '';
        const cmd = _sumClip(m.command ?? a.command ?? '', 70);
        if (id) {
          v('Started ' + id);
          if (cmd) r(': ' + cmd);
        } else {
          v('Started job');
          if (cmd) r(': ' + cmd);
        }
        break;
      }
      if (act === 'stop') { v('Stopped'); r(' ' + _sumDetachedLabel(m.id ?? a.id ?? '(unknown)')); break; }
      v('Background job');
      if (act) r(': ' + act);
      break;
    }
    case 'check_jobs': {
      const rawId = m.id ?? a.id;
      const id = (rawId !== undefined && rawId !== null && rawId !== '') ? rawId : '';
      if (id !== '') {
        v('Checked job status');
        r(' for ' + _sumDetachedLabel(id));
        break;
      }
      v('Listed jobs');
      if (m.count === 0) r(': 0 found');
      else if (m.count != null) r(': ' + m.count + ' found');
      break;
    }
    case 'read_files': {
      const items = Array.isArray(m.files) && m.files.length
        ? m.files
        : (Array.isArray(m.paths) && m.paths.length
          ? m.paths.map(p => ({ path: p }))
          : (Array.isArray(a.ranges)
            ? a.ranges.map(x => ({
                path: x?.path || a.path,
                startLine: x?.start_line,
                endLine: x?.end_line,
                ranged: x?.start_line != null || x?.end_line != null || x?.symbol != null || x?.index != null
              })).filter(x => x.path)
            : (Array.isArray(a.paths)
              ? a.paths.map(p => ({
                  path: p,
                  startLine: a.start_line,
                  endLine: a.end_line,
                  ranged: a.start_line != null || a.end_line != null || a.symbol != null || a.index != null
                }))
              : (a.path
                ? [{ path: a.path, startLine: m.startLine ?? a.start_line, endLine: m.endLine ?? a.end_line, totalLines: m.totalLines, ranged: !!(m.ranged || a.start_line != null || a.end_line != null || a.symbol != null || a.index != null) }]
                : []))));
      if (items.length === 1) {
        const it = items[0];
        v('Read');
        sp();
        file(_sumBaseOf(it.path || '?'));
        if (it.mode !== 'skeleton' && (it.startLine != null || it.endLine != null)) {
          sp();
          range(_sumLineRange(it.startLine, it.endLine, it.totalLines ?? m.totalLines));
        }
        break;
      }
      v('Read ' + items.length + ' file' + (items.length === 1 ? '' : 's'));
      if (items.length) {
        r(': ');
        const shown = items.slice(0, 3);
        for (let i = 0; i < shown.length; i++) {
          if (i > 0) r(', ');
          const it = shown[i];
          file(_sumBaseOf(it.path || '?'));
          if (it.mode !== 'skeleton' && it.startLine != null && it.endLine != null) {
            sp();
            range(_sumLineRange(it.startLine, it.endLine, null));
          }
        }
        if (items.length > 3) r(', +' + (items.length - 3) + ' more');
      }
      break;
    }
    case 'file_outline': {
      const list = Array.isArray(m.paths) && m.paths.length
        ? m.paths
        : (Array.isArray(a.paths) && a.paths.length ? a.paths : null);
      v('Checked outline');
      if (list) {
        const shown = list.slice(0, 3).map(_sumBaseOf).join(', ');
        const more = list.length > 3 ? ', +' + (list.length - 3) + ' more' : '';
        r(' of ' + list.length + ' file' + (list.length === 1 ? '' : 's') + ': ' + shown + more);
      } else {
        r(' of ');
        file(_sumBaseOf(m.path || a.path || '(unknown)'));
      }
      break;
    }
    case 'lsp': {
      const act = m.action || a.action || 'query';
      const p = m.path || a.path || '';
      v('LSP ' + act);
      if (act === 'workspace_symbols') {
        const q = _sumClip(m.query ?? a.query ?? '', 40);
        if (q) r(': "' + q + '"');
      } else if (p && !_sumIsDot(p)) {
        r(' ');
        file(_sumBaseOf(p));
        const ln = m.line || a.line;
        if (ln != null) { sp(); range('L' + ln); }
      }
      if (act === 'diagnostics' && m.errorCount != null) {
        r(' (' + m.errorCount + ' err)');
      }
      break;
    }
    case 'search_files': {
      const q = _sumClip(m.query ?? a.query ?? '', 60);
      const p = m.path || a.path || '.';
      const scopePart = _sumIsDot(p) ? '' : ' in ' + p;
      const cnt = m.matchCount != null ? ' (' + m.matchCount + ' match' + (m.matchCount === 1 ? '' : 'es') + ')' : '';
      v('Searched');
      r(' "' + q + '"' + scopePart + cnt);
      break;
    }
    case 'fetch_url': {
      const raw = String(m.url || a.url || '');
      let disp = raw;
      try { const u = new URL(raw); disp = u.host + (u.pathname === '/' ? '' : u.pathname); } catch {}
      v('Browsed');
      r(' ' + _sumClip(disp, 90));
      break;
    }
    case 'write_files': {
      const metaFiles = Array.isArray(m.files) ? m.files : [];
      if (metaFiles.length === 1) {
        const f0 = metaFiles[0] || {};
        const isOverwrite = f0.created === false;
        v(isOverwrite ? 'Overwrote' : 'Created');
        sp();
        file(_sumBaseOf(f0.path || '(unknown)'));
        const adds = Number(f0.addedLines ?? (isOverwrite ? m.addedLines : (f0.lines ?? m.addedLines)) ?? 0);
        const dels = Number(f0.removedLines ?? (isOverwrite ? m.removedLines : 0) ?? 0);
        if (isOverwrite && (adds > 0 || dels > 0)) {
          if (adds > 0) { sp(); add('+' + adds); }
          if (dels > 0) { sp(); del('-' + dels); }
        } else if (!isOverwrite && adds > 0) {
          sp();
          add('+' + adds);
        } else if (f0.lines != null && Number(f0.lines) > 0) {
          sp();
          add('+' + f0.lines);
        }
        break;
      }
      const list = (metaFiles.length
        ? metaFiles.map(x => x.path)
        : (Array.isArray(a.files) ? a.files.map(x => x?.path).filter(Boolean) : (a.path ? [a.path] : []))).map(_sumBaseOf);
      const createdCount = m.createdCount != null
        ? Number(m.createdCount)
        : metaFiles.filter(f => f && f.created !== false).length;
      const overwrittenCount = m.overwrittenCount != null
        ? Number(m.overwrittenCount)
        : metaFiles.filter(f => f && f.created === false).length;
      if (list.length === 1) {
        v(overwrittenCount > 0 ? 'Overwrote' : (createdCount > 0 ? 'Created' : 'Wrote'));
        sp();
        file(list[0]);
      } else {
        let countPrefix = '';
        if (overwrittenCount > 0 && createdCount === 0) {
          v('Overwrote ' + list.length + ' files');
        } else if (createdCount > 0 && overwrittenCount === 0) {
          v('Created ' + list.length + ' files');
        } else if (createdCount > 0 && overwrittenCount > 0) {
          v('Wrote ' + list.length + ' files');
          countPrefix = ' (' + createdCount + ' new, ' + overwrittenCount + ' overwritten)';
        } else {
          v('Wrote ' + list.length + ' files');
        }
        const preview = list.slice(0, 3).join(', ') + (list.length > 3 ? ' +' + (list.length - 3) + ' more' : '');
        const tail = countPrefix + (preview ? ': ' + preview : '');
        if (tail) r(tail);
      }
      const totalAdds = m.addedLines != null
        ? Number(m.addedLines)
        : metaFiles.reduce((s, f) => s + Number(f?.addedLines ?? (f?.created !== false ? f?.lines : 0) ?? 0), 0);
      const totalDels = m.removedLines != null
        ? Number(m.removedLines)
        : metaFiles.reduce((s, f) => s + Number(f?.removedLines ?? 0), 0);
      if (totalAdds > 0) { sp(); add('+' + totalAdds); }
      if (totalDels > 0) { sp(); del('-' + totalDels); }
      break;
    }
    case 'edit_files': {
      const list = (Array.isArray(m.files)
        ? m.files.map(x => x.path)
        : (Array.isArray(a.edits) ? [...new Set(a.edits.map(x => x?.path || a.path).filter(Boolean))] : (a.path ? [a.path] : []))).map(_sumBaseOf);
      const adds = Number(m.addedLines || 0);
      const dels = Number(m.removedLines || 0);
      v('Edited');
      if (list.length === 1) {
        sp();
        file(list[0]);
      } else {
        const label = list.length + ' files' + (list.length ? ': ' + list.slice(0, 3).join(', ') + (list.length > 3 ? ' +' + (list.length - 3) + ' more' : '') : '');
        r(' ' + label);
      }
      if (adds > 0) { sp(); add('+' + adds); }
      if (dels > 0) { sp(); del('-' + dels); }
      break;
    }
    case 'move_file': {
      const from = m.from || a.from || '?';
      const to = m.to || a.to || '?';
      const oldDir = _sumDirOf(from);
      const newDir = _sumDirOf(to);
      const oldBase = _sumBaseOf(from);
      const newBase = _sumBaseOf(to);
      if (m.renamed || oldDir === newDir) {
        v('Renamed');
        sp();
        file(oldBase);
        r(' to ');
        file(newBase);
      } else {
        v('Moved');
        sp();
        file(oldBase);
        r(' from ' + oldDir + ' to ' + newDir);
      }
      break;
    }
    case 'execute_command': {
      const cmd = _sumClip(m.command ?? a.command ?? '', 80);
      v('Ran Command');
      if (cmd) r(': ' + cmd);
      break;
    }
    case 'delete_file':
      v('Deleted');
      sp();
      file(_sumBaseOf(m.path || a.path || '(unknown)'));
      break;
    case 'run_preset': {
      const presetName = m.name || a.name || '(unknown)';
      v('Ran preset');
      r(': ' + presetName);
      break;
    }
    case 'set_project':
      v('Switched project');
      r(': ' + (m.project || a.path || ''));
      break;
    case 'dotnet_build': {
      const target = m.target || a.target || '';
      const cfg = m.configuration || a.configuration || '';
      const bits = [target ? _sumBaseOf(target) : '', cfg].filter(Boolean).join(' · ');
      v('dotnet build');
      if (bits) r(' (' + bits + ')');
      break;
    }
    case 'dotnet_test': {
      const target = m.target || a.target || '';
      const filt = m.filter || a.filter || '';
      const bits = [target ? _sumBaseOf(target) : '', filt ? 'filter: ' + _sumClip(filt, 40) : ''].filter(Boolean).join(' · ');
      v('dotnet test');
      if (bits) r(' (' + bits + ')');
      break;
    }
    case 'dotnet_format': {
      const target = m.target || a.target || '';
      const ver = (m.verifyNoChanges ?? a.verify_no_changes) ? 'verify' : '';
      const bits = [target ? _sumBaseOf(target) : '', ver].filter(Boolean).join(' · ');
      v('dotnet format');
      if (bits) r(' (' + bits + ')');
      break;
    }
    case 'dotnet_project': {
      const act = m.action || a.action || 'project';
      const target = m.target || a.target || '';
      v('dotnet ' + act);
      if (target) r(' (' + _sumBaseOf(target) + ')');
      break;
    }
    case 'cargo_check': {
      const pkg = m.package || a.package || '';
      const rel = (m.release ?? a.release) ? 'release' : '';
      const bits = [pkg, rel].filter(Boolean).join(' · ');
      v('cargo check');
      if (bits) r(' (' + bits + ')');
      break;
    }
    case 'cargo_build': {
      const pkg = m.package || a.package || m.bin || a.bin || '';
      const rel = (m.release ?? a.release) ? 'release' : '';
      const bits = [pkg, rel].filter(Boolean).join(' · ');
      v('cargo build');
      if (bits) r(' (' + bits + ')');
      break;
    }
    case 'cargo_test': {
      const pkg = m.package || a.package || '';
      const filt = m.filter || a.filter || '';
      const bits = [pkg, filt ? 'filter: ' + _sumClip(filt, 40) : ''].filter(Boolean).join(' · ');
      v('cargo test');
      if (bits) r(' (' + bits + ')');
      break;
    }
    case 'cargo_lint': {
      const act = m.action || a.action || 'clippy';
      const pkg = m.package || a.package || '';
      v('cargo ' + act);
      if (pkg) r(' (' + pkg + ')');
      break;
    }
    case 'node_script': {
      if (m.listOnly || a.list_only) {
        v('Listed scripts');
        if (m.count != null) r(' (' + m.count + ')');
        break;
      }
      const pm = m.packageManager || 'npm';
      const script = m.script || a.script || '(script)';
      v(pm + ' run');
      r(' ' + script);
      break;
    }
    case 'node_test': {
      const runner = m.runner || a.runner || 'node';
      const pat = m.testNamePattern || a.test_name_pattern || '';
      const label = runner === 'pm' ? ((m.packageManager || 'npm') + ' test') : 'node --test';
      v(label);
      if (pat) r(' (' + _sumClip(pat, 35) + ')');
      break;
    }
    case 'node_typecheck': {
      const proj = m.project || a.project || '';
      v('tsc --noEmit');
      if (proj) r(' (' + _sumBaseOf(proj) + ')');
      break;
    }
    case 'python_test': {
      const k = m.kExpr || a.k_expr || '';
      const ps = Array.isArray(m.paths) && m.paths.length ? m.paths.map(_sumBaseOf).slice(0, 2).join(', ') : '';
      const bits = [ps, k ? '-k ' + _sumClip(k, 35) : ''].filter(Boolean).join(' · ');
      v('pytest');
      if (bits) r(' (' + bits + ')');
      break;
    }
    case 'python_lint': {
      const act = m.action || a.action || 'check';
      const fix = (m.fix ?? a.fix) ? ' --fix' : '';
      v('ruff ' + act);
      if (fix) r(fix);
      break;
    }
    case 'python_typecheck': {
      const tc = m.tool || a.tool || 'pyright';
      v(tc);
      break;
    }
    case 'available_paths': {
      const cnt = m.count != null ? Number(m.count) : null;
      v('Listed CLI paths');
      if (cnt != null) r(' (' + cnt + ')');
      break;
    }
    case 'execute': {
      const id = m.identifier || a.identifier || '(unknown)';
      const act = m.action || a.action || 'run';
      if (act && act !== 'run') {
        v('CLI ' + id);
        r(' · ' + act);
        break;
      }
      const preview = a.command
        ? _sumClip(String(a.command).split(/\r?\n/)[0], 60)
        : (Array.isArray(a.args) && a.args.length ? _sumClip(a.args.join(' '), 60) : '');
      const modeTag = m.mode === 'repl' ? ' [REPL]' : '';
      v('CLI ' + id);
      r(modeTag + (preview ? ': ' + preview : ''));
      break;
    }
    case 'batch_read':
    case 'batch': {
      const stepItems = Array.isArray(m.stepSummaries) && m.stepSummaries.length
        ? m.stepSummaries
        : (Array.isArray(a.calls) && a.calls.length
          ? a.calls.map(c => ({
              tool: c?.tool || '',
              argsObj: (c && typeof c.arguments === 'object' && c.arguments) ? c.arguments : null,
              meta: null,
              summary: ''
            }))
          : []);
      const toolsList = Array.isArray(m.tools)
        ? m.tools
        : stepItems.map(x => x?.tool).filter(Boolean);
      const n = m.totalCount != null ? m.totalCount : (stepItems.length || toolsList.length);
      let preview = '';
      if (stepItems.length) {
        const allReadFiles = stepItems.every(st => st && st.tool === 'read_files');
        if (allReadFiles) {
          const names = [];
          const seen = new Set();
          for (const st of stepItems) {
            const stMeta = (st.meta && typeof st.meta === 'object') ? st.meta : {};
            const stArgs = (st.argsObj && typeof st.argsObj === 'object') ? st.argsObj : {};
            const candidates = Array.isArray(stMeta.files) && stMeta.files.length
              ? stMeta.files.map(f => f?.path)
              : (Array.isArray(stMeta.paths) && stMeta.paths.length
                ? stMeta.paths
                : (Array.isArray(stArgs.ranges) && stArgs.ranges.length
                  ? stArgs.ranges.map(x => x?.path || stArgs.path)
                  : (Array.isArray(stArgs.paths) && stArgs.paths.length
                    ? stArgs.paths
                    : (stArgs.path ? [stArgs.path] : []))));
            for (const p of candidates) {
              if (!p) continue;
              const base = _sumBaseOf(p);
              if (!seen.has(base)) {
                seen.add(base);
                names.push(base);
              }
            }
          }
          if (names.length) {
            preview = 'Read ' + names.slice(0, 3).join(', ') + (names.length > 3 ? ', +' + (names.length - 3) + ' more' : '');
          }
        }
        if (!preview) {
          const stepLabels = [];
          for (const st of stepItems) {
            if (!st) continue;
            let lbl = '';
            if (st.tool && !_sumIsBatchTool(st.tool) && (st.argsObj || st.meta)) {
              lbl = summaryTokensToText(buildCallSummaryTokens(st.tool, st.argsObj, st.meta, st.summary));
            } else if (st.summary) {
              lbl = String(st.summary);
            } else if (st.tool) {
              lbl = String(st.tool);
            }
            if (lbl) stepLabels.push(_sumClip(lbl, 40));
          }
          if (stepLabels.length) {
            preview = stepLabels.slice(0, 3).join(', ') + (stepLabels.length > 3 ? ', +' + (stepLabels.length - 3) + ' more' : '');
          }
        }
      }
      if (!preview && toolsList.length) {
        preview = toolsList.slice(0, 4).join(', ') + (toolsList.length > 4 ? ', +' + (toolsList.length - 4) + ' more' : '');
      }
      const adds = Number(m.addedLines || 0);
      const dels = Number(m.removedLines || 0);
      const label = name === 'batch_read' ? 'Batch Read' : 'Batch';
      v(label);
      r(' (' + n + (preview ? ': ' + preview : (' call' + (n === 1 ? '' : 's'))) + ')');
      if (adds > 0) { sp(); add('+' + adds); }
      if (dels > 0) { sp(); del('-' + dels); }
      break;
    }
    default:
      push('plain', fallbackSummary || name || 'tool');
      break;
  }

  if (m.detached && !_sumIsBatchTool(name)) {
    const dest = m.jobId ? _sumDetachedLabel(m.jobId) : 'background job';
    r(' · ');
    if (m.coalesced) {
      push('badge', 'Coalesced → ' + dest);
    } else {
      push('detach', 'Dispatched to ' + dest);
    }
  } else if (m.idempotent) {
    r(' · ');
    push('badge', 'Idempotent');
  } else if (m.cached) {
    r(' · ');
    push('badge', 'Cached');
  } else if (m.coalesced) {
    r(' · ');
    push('badge', 'Coalesced');
  }
  return tokens;
}

function extractConciseErrorReason(errorStr) {
  const raw = String(errorStr || '').trim();
  if (!raw) return 'Error';
  const cleaned = raw.replace(/^Error:s*/i, '').trim();
  const firstLine = cleaned.split(/\r?\n/).map(s => s.trim()).find(Boolean) || cleaned;
  if (/\bFILE_EXISTS\b|already exists\. Use edit_files/i.test(cleaned)) {
    return 'file already exists';
  }
  const multiMatch = /matched (\d+) times/i.exec(firstLine);
  if (multiMatch) {
    return 'old_text matched ' + multiMatch[1] + ' times';
  }
  if (/old_text not found/i.test(firstLine)) {
    return 'old_text not found';
  }
  if (/^Rate limited:/i.test(firstLine)) {
    return 'rate limited';
  }
  if (/^Stale pre-edit command/i.test(firstLine)) {
    return 'stale pre-edit command running';
  }
  if (/Secret Guard/i.test(firstLine)) {
    return 'blocked by Secret Guard';
  }
  if (/Read-only mode/i.test(firstLine)) {
    return 'read-only mode';
  }
  if (/Shell is off/i.test(firstLine)) {
    return 'shell disabled';
  }
  if (/timed out/i.test(firstLine)) {
    return 'timed out';
  }
  const exitMatch = /\bexit(?:ed with)?\s*(?:code\s*)?(-?\d+)\b|\(exit\s+(-?\d+)\)/i.exec(firstLine);
  if (exitMatch) {
    const code = exitMatch[1] ?? exitMatch[2];
    return 'exit ' + code;
  }
  const stripped = firstLine.replace(/\s*Closest region on disk[\s\S]*$/i, '').trim();
  return _sumClip(stripped || firstLine, 80);
}

const _ERROR_VERB_REWRITES = [
  [/^Read\b/, 'Tried Reading'],
  [/^Edited\b/, 'Tried Editing'],
  [/^Created\b/, 'Tried Creating'],
  [/^Overwrote\b/, 'Tried Overwriting'],
  [/^Wrote\b/, 'Tried Writing'],
  [/^Deleted\b/, 'Tried Deleting'],
  [/^Moved\b/, 'Tried Moving'],
  [/^Renamed\b/, 'Tried Renaming'],
  [/^Searched\b/, 'Tried Searching'],
  [/^Browsed\b/, 'Tried Browsing'],
  [/^Listed\b/, 'Tried Listing'],
  [/^Found\b/, 'Tried Finding'],
  [/^Checked\b/, 'Tried Checking'],
  [/^Started\b/, 'Tried Starting'],
  [/^Stopped\b/, 'Tried Stopping'],
  [/^Ran\b/, 'Tried Running'],
  [/^Switched\b/, 'Tried Switching'],
  [/^Batch Read\b/, 'Tried Batch Reading'],
  [/^Batch\b/, 'Tried Running Batch'],
  [/^Background job\b/, 'Tried Running background job']
];

function _toAttemptedVerb(label) {
  const s = String(label || '').trim();
  if (!s) return 'Tried Running';
  if (/^Tried\b/i.test(s)) return s;
  for (const [re, rep] of _ERROR_VERB_REWRITES) {
    if (re.test(s)) return s.replace(re, rep);
  }
  return 'Tried Running ' + s;
}

function buildErrorSummaryTokens(tool, argsObj, metaObj, errorStr, fallbackSummary) {
  const reason = extractConciseErrorReason(errorStr);
  const name = String(tool || '').trim();
  if (!name) {
    return [{ t: 'err', s: reason }];
  }
  const m = (metaObj && typeof metaObj === 'object') ? metaObj : {};
  const base = buildCallSummaryTokens(name, argsObj, m, fallbackSummary);
  if (!base.length) {
    return [{ t: 'v', s: _toAttemptedVerb(name) }, { t: 'r', s: ' — ' }, { t: 'err', s: reason }];
  }
  const attempted = base.map((tok, idx) => {
    if (idx === 0 && tok && (tok.t === 'v' || tok.t === 'plain')) {
      return { t: 'v', s: _toAttemptedVerb(tok.s) };
    }
    return tok;
  });
  return [...attempted, { t: 'r', s: ' — ' }, { t: 'err', s: reason }];
}

function summaryTokensToText(tokens) {
  if (!Array.isArray(tokens)) return '';
  return tokens.map(tok => (tok && tok.s != null) ? String(tok.s) : '').join('');
}

if (typeof module !== 'undefined' && module.exports) {
  module.exports = {
    buildCallSummaryTokens,
    buildErrorSummaryTokens,
    extractConciseErrorReason,
    summaryTokensToText
  };
}
