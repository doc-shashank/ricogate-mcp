'use strict';

const LEADING_TIMESTAMP_RE = /^(?:\[\d{2}:\d{2}:\d{2}(?:\.\d+)?\]|\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:?\d{2})?)\s+/;

/**
 * Losslessly collapses terminal carriage-return overwrites (spinners, progress bars)
 * while normalizing CRLF to LF.
 */
function collapseCarriageReturns(text) {
  const s = String(text ?? '').replace(/\r\n/g, '\n');
  if (!s.includes('\r')) return s;
  const lines = s.split('\n');
  const out = new Array(lines.length);
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (!line.includes('\r')) {
      out[i] = line;
      continue;
    }
    const frames = line.split('\r');
    let kept = '';
    for (let j = frames.length - 1; j >= 0; j--) {
      if (frames[j].trim().length > 0) {
        kept = frames[j];
        break;
      }
    }
    out[i] = kept;
  }
  return out.join('\n');
}

function normalizeRepeatKey(line) {
  const trimmedEnd = String(line ?? '').trimEnd();
  if (!trimmedEnd.trim()) return '';
  return trimmedEnd.replace(LEADING_TIMESTAMP_RE, '');
}

/**
 * Folds runs of >= minRepeats consecutive identical (or timestamp-normalized) non-empty lines.
 * Never inflates output if the marker would be longer than the folded lines.
 */
function foldRepeatedLines(text, { minRepeats = 4 } = {}) {
  const s = String(text ?? '');
  if (!s) return s;
  const threshold = Math.max(2, Math.floor(Number(minRepeats) || 4));
  const lines = s.split('\n');
  if (lines.length < threshold) return s;

  const out = [];
  let i = 0;
  while (i < lines.length) {
    const firstLine = lines[i];
    const key = normalizeRepeatKey(firstLine);
    if (!key) {
      out.push(firstLine);
      i++;
      continue;
    }
    let j = i + 1;
    while (j < lines.length && normalizeRepeatKey(lines[j]) === key) {
      j++;
    }
    const runLen = j - i;
    const marker = `[... repeated ${runLen - 1} more times]`;
    let runChars = 0;
    for (let k = i; k < j; k++) runChars += lines[k].length + 1;
    if (runLen >= threshold && (firstLine.length + 1 + marker.length + 1) < runChars) {
      out.push(firstLine);
      out.push(marker);
    } else {
      for (let k = i; k < j; k++) out.push(lines[k]);
    }
    i = j;
  }
  return out.join('\n');
}

/**
 * Collapses runs of 3+ consecutive newlines into a single blank line.
 */
function collapseExcessBlankLines(text) {
  const s = String(text ?? '');
  if (!s.includes('\n\n\n')) return s;
  return s.replace(/\n{3,}/g, '\n\n');
}

/**
 * Failure-first compactor for common test runners:
 * node --test (TAP & spec), pytest, cargo test, dotnet test/build, jest/vitest, go test.
 */
function compactTestOutput(text) {
  const s = String(text ?? '');
  if (!s || s.length < 180) return s;
  const lines = s.split('\n');
  if (lines.length < 6) return s;

  // 1. node --test (spec & TAP)
  const isNodeTest = lines.some(l => /^ℹ\s+(?:tests|pass|fail)\s+\d+/.test(l.trim()) || /^#\s+(?:tests|pass|fail)\s+\d+/.test(l.trim()));
  if (isNodeTest) {
    let passCount = 0;
    const isPassingNodeLine = (line) => {
      const t = line.trim();
      return /^✔\s+/.test(t) || /^ok\s+\d+\s+-/.test(t);
    };
    for (const l of lines) {
      if (isPassingNodeLine(l)) passCount++;
    }
    if (passCount >= 4) {
      const out = [];
      let skippedRun = 0;
      const flushSkipped = () => {
        if (skippedRun > 0) {
          out.push(`[... ${skippedRun} passing test(s) omitted]`);
          skippedRun = 0;
        }
      };
      for (let i = 0; i < lines.length; i++) {
        const line = lines[i];
        const t = line.trim();
        if (isPassingNodeLine(line)) {
          // Skip TAP YAML duration block immediately following a passing `ok N - ...`
          skippedRun++;
          if (/^ok\s+\d+\s+-/.test(t) && i + 1 < lines.length && /^\s+---\s*$/.test(lines[i + 1])) {
            let k = i + 2;
            while (k < lines.length && !/^\s+\.\.\.\s*$/.test(lines[k])) k++;
            if (k < lines.length) i = k;
          }
          continue;
        }
        // Drop empty passing suite header `▶ ...` if every child until matching `✔ ...` passed
        if (/^▶\s+/.test(t)) {
          let hasFail = false;
          let endIdx = -1;
          for (let k = i + 1; k < lines.length; k++) {
            const kt = lines[k].trim();
            if (/^✖\s+/.test(kt) || /^not ok\s+/.test(kt)) { hasFail = true; break; }
            if (/^✔\s+/.test(kt) && lines[k].search(/\S/) <= line.search(/\S/)) { endIdx = k; break; }
            if (/^ℹ\s+tests\s+/.test(kt)) break;
          }
          if (!hasFail && endIdx > i) {
            for (let k = i + 1; k <= endIdx; k++) {
              if (isPassingNodeLine(lines[k])) skippedRun++;
            }
            i = endIdx;
            continue;
          }
        }
        flushSkipped();
        out.push(line);
      }
      flushSkipped();
      const candidate = out.join('\n');
      if (candidate.length < s.length) return candidate;
    }
  }

  // 2. cargo test
  const isCargoTest = lines.some(l => /^test result:\s+(?:ok|FAILED)\./.test(l.trim()));
  if (isCargoTest) {
    let passCount = 0;
    for (const l of lines) {
      if (/^test\s+\S+\s+\.\.\.\s+ok\s*$/.test(l.trim())) passCount++;
    }
    if (passCount >= 4) {
      const out = [];
      let skipped = 0;
      const flush = () => {
        if (skipped > 0) {
          out.push(`[... ${skipped} passing rust test(s) omitted]`);
          skipped = 0;
        }
      };
      for (const l of lines) {
        if (/^test\s+\S+\s+\.\.\.\s+ok\s*$/.test(l.trim())) {
          skipped++;
          continue;
        }
        flush();
        out.push(l);
      }
      flush();
      const candidate = out.join('\n');
      if (candidate.length < s.length) return candidate;
    }
  }

  // 3. pytest
  const isPytest = lines.some(l => /^=+\s+.*(?:passed|failed|error).*in\s+[\d.]+s\s*=+$/.test(l.trim()));
  if (isPytest) {
    let passCount = 0;
    for (const l of lines) {
      if (/\s+PASSED(?:\s+\[\s*\d+%\])?\s*$/.test(l)) passCount++;
    }
    if (passCount >= 4) {
      const out = [];
      let skipped = 0;
      const flush = () => {
        if (skipped > 0) {
          out.push(`[... ${skipped} PASSED pytest item(s) omitted]`);
          skipped = 0;
        }
      };
      for (const l of lines) {
        if (/\s+PASSED(?:\s+\[\s*\d+%\])?\s*$/.test(l)) {
          skipped++;
          continue;
        }
        flush();
        out.push(l);
      }
      flush();
      const candidate = out.join('\n');
      if (candidate.length < s.length) return candidate;
    }
  }

  // 4. jest / vitest
  const isJestOrVitest = lines.some(l => /^(?:Test Suites:|Test Files\s+|Tests:\s+)/.test(l.trim()));
  if (isJestOrVitest) {
    const isPassLine = (l) => {
      const t = l.trim();
      return /^PASS\s+/.test(t) || /^[✓√✔]\s+/.test(t);
    };
    let passCount = 0;
    for (const l of lines) if (isPassLine(l)) passCount++;
    if (passCount >= 4) {
      const out = [];
      let skipped = 0;
      const flush = () => {
        if (skipped > 0) {
          out.push(`[... ${skipped} passing suite/test line(s) omitted]`);
          skipped = 0;
        }
      };
      for (const l of lines) {
        if (isPassLine(l)) { skipped++; continue; }
        flush();
        out.push(l);
      }
      flush();
      const candidate = out.join('\n');
      if (candidate.length < s.length) return candidate;
    }
  }

  // 5. go test
  const isGoTest = lines.some(l => /^(?:ok|FAIL)\s+\S+\s+(?:[\d.]+s|\(cached\))/.test(l.trim()) || /^---\s+(?:PASS|FAIL):/.test(l.trim()));
  if (isGoTest) {
    let passCount = 0;
    for (const l of lines) {
      if (/^---\s+PASS:\s+/.test(l.trim())) passCount++;
    }
    if (passCount >= 4) {
      const out = [];
      let skipped = 0;
      const flush = () => {
        if (skipped > 0) {
          out.push(`[... ${skipped} passing go test(s) omitted]`);
          skipped = 0;
        }
      };
      for (let i = 0; i < lines.length; i++) {
        const t = lines[i].trim();
        if (/^===\s+RUN\s+/.test(t) && i + 1 < lines.length && /^---\s+PASS:\s+/.test(lines[i + 1].trim())) {
          skipped++;
          i++;
          continue;
        }
        if (/^---\s+PASS:\s+/.test(t)) {
          skipped++;
          continue;
        }
        flush();
        out.push(lines[i]);
      }
      flush();
      const candidate = out.join('\n');
      if (candidate.length < s.length) return candidate;
    }
  }

  // 6. dotnet test / dotnet build boilerplate
  const isDotnet = lines.some(l => /Determining projects to restore|All projects are up-to-date for restore|Passed!\s+-\s+Failed:|Failed!\s+-\s+Failed:/.test(l));
  if (isDotnet) {
    const isNoise = (l) => {
      const t = l.trim();
      return /^Determining projects to restore/.test(t)
        || /^All projects are up-to-date for restore/.test(t)
        || /^Restored\s+.+\(\d+\s*ms\)/.test(t)
        || /^\S+\s+->\s+.+\.(?:dll|exe)\s*$/i.test(t)
        || /^Passed\s+\S+\s+\[/.test(t);
    };
    let noiseCount = 0;
    for (const l of lines) if (isNoise(l)) noiseCount++;
    if (noiseCount >= 3) {
      const out = [];
      let skipped = 0;
      const flush = () => {
        if (skipped > 0) {
          out.push(`[... ${skipped} dotnet restore/build/pass line(s) omitted]`);
          skipped = 0;
        }
      };
      for (const l of lines) {
        if (isNoise(l)) { skipped++; continue; }
        flush();
        out.push(l);
      }
      flush();
      const candidate = out.join('\n');
      if (candidate.length < s.length) return candidate;
    }
  }

  return s;
}

/**
 * Compacts verbose build/compiler/linter chatter:
 * - Cargo Downloading/Compiling crate lists
 * - Repeated identical tsc/eslint/ruff/clippy diagnostic messages
 */
function compactCompilerLintOutput(text) {
  const s = String(text ?? '');
  if (!s || s.length < 100) return s;
  const lines = s.split('\n');
  if (lines.length < 5) return s;

  let curLines = lines;

  // 1. Collapse Cargo Downloading / Downloaded / Compiling chains (>= 4 lines)
  const isCargoBuildLine = (l) => /^\s*(?:Downloading|Downloaded|Compiling|Checking|Fresh)\s+\S+\s+v\d+/.test(l);
  let cargoRun = 0;
  for (const l of curLines) if (isCargoBuildLine(l)) cargoRun++;
  if (cargoRun >= 4) {
    const out = [];
    let skipped = 0;
    const flush = () => {
      if (skipped >= 4) {
        out.push(`[cargo: processed ${skipped} crates]`);
      } else if (skipped > 0) {
        // Not a long run, keep original lines
        for (let k = out._pendingStart; k < out._pendingEnd; k++) out.push(curLines[k]);
      }
      skipped = 0;
    };
    let i = 0;
    while (i < curLines.length) {
      if (isCargoBuildLine(curLines[i])) {
        let j = i;
        while (j < curLines.length && isCargoBuildLine(curLines[j])) j++;
        const len = j - i;
        if (len >= 4) {
          out.push(`[cargo: processed ${len} crates]`);
        } else {
          for (let k = i; k < j; k++) out.push(curLines[k]);
        }
        i = j;
      } else {
        out.push(curLines[i]);
        i++;
      }
    }
    void flush;
    curLines = out;
  }

  // 2. Deduplicate high-frequency identical linter/typecheck rule warnings (keep first 2 + count)
  const diagRuleRe = /(?:\b(?:TS\d{4}|warning\[[^\]]+\]|error\[[^\]]+\])|\([a-z0-9@/_-]+\)|[A-Z]\d{3,4})\s*$/;
  const diagCounts = new Map();
  const diagKeyOf = (line) => {
    const t = line.trim();
    if (!t || t.length < 24) return '';
    // Normalize file:line:col prefix to detect repeated identical rule messages across files
    const stripped = t.replace(/^[A-Za-z0-9_./\\@:-]+\(\d+,\d+\):\s*/, '').replace(/^[A-Za-z0-9_./\\@:-]+:\d+:\d+:\s*/, '');
    if (stripped === t && !diagRuleRe.test(t)) return '';
    if (!/(?:error|warning)\b/i.test(stripped)) return '';
    return stripped;
  };
  for (const l of curLines) {
    const k = diagKeyOf(l);
    if (k) diagCounts.set(k, (diagCounts.get(k) || 0) + 1);
  }
  const hasHighFreqDiag = [...diagCounts.values()].some(c => c >= 5);
  if (hasHighFreqDiag) {
    const seen = new Map();
    const suppressed = new Map();
    const out = [];
    for (const l of curLines) {
      const k = diagKeyOf(l);
      if (k && diagCounts.get(k) >= 5) {
        const n = (seen.get(k) || 0) + 1;
        seen.set(k, n);
        if (n <= 2) {
          out.push(l);
        } else {
          suppressed.set(k, (suppressed.get(k) || 0) + 1);
        }
      } else {
        out.push(l);
      }
    }
    for (const [k, cnt] of suppressed.entries()) {
      out.push(`[... ${cnt} more occurrence(s) of: ${k.slice(0, 120)}]`);
    }
    curLines = out;
  }

  const candidate = curLines.join('\n');
  return candidate.length < s.length ? candidate : s;
}

/**
 * Main Tier-0 command output compaction orchestrator.
 * Returns { text, rawChars, compactedChars, compactor, appliedRules }.
 */
function compactCommandOutput(rawText, opts = {}) {
  const input = String(rawText ?? '');
  const rawChars = input.length;
  if (!input || opts === false || opts.enabled === false || opts.rawOutput === true) {
    return {
      text: input,
      rawChars,
      compactedChars: rawChars,
      compactor: 'none',
      appliedRules: []
    };
  }

  let cur = input;
  const appliedRules = [];

  if (opts.collapseCr !== false) {
    const next = collapseCarriageReturns(cur);
    if (next !== cur) {
      cur = next;
      appliedRules.push('collapse_cr');
    }
  }

  if (!opts.skipSemantic && opts.compactTests !== false) {
    const next = compactTestOutput(cur);
    if (next !== cur) {
      cur = next;
      appliedRules.push('compact_tests');
    }
  }

  if (!opts.skipSemantic && opts.compactLintBuild !== false) {
    const next = compactCompilerLintOutput(cur);
    if (next !== cur) {
      cur = next;
      appliedRules.push('compact_lint_build');
    }
  }

  if (opts.foldRepeats !== false) {
    const next = foldRepeatedLines(cur, { minRepeats: opts.minRepeats || 4 });
    if (next !== cur) {
      cur = next;
      appliedRules.push('fold_repeats');
    }
  }

  if (opts.collapseBlankLines !== false) {
    const next = collapseExcessBlankLines(cur);
    if (next !== cur) {
      cur = next;
      appliedRules.push('collapse_blanks');
    }
  }

  const compactedChars = cur.length;
  const compactor = appliedRules.length > 0 && compactedChars < rawChars ? 'builtin' : 'none';
  return {
    text: cur,
    rawChars,
    compactedChars,
    compactor,
    appliedRules
  };
}

module.exports = {
  collapseCarriageReturns,
  foldRepeatedLines,
  collapseExcessBlankLines,
  compactTestOutput,
  compactCompilerLintOutput,
  compactCommandOutput
};
