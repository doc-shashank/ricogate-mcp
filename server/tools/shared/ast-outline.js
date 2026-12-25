'use strict';

const path = require('path');
const { execFile } = require('child_process');
const { buildSafeChildEnv } = require('../../security');
const { safePrefix } = require('./output');
const { extractFileOutline } = require('./fs-helpers');

const AST_GREP_LANG_BY_EXT = {
  '.js': 'javascript',
  '.mjs': 'javascript',
  '.cjs': 'javascript',
  '.jsx': 'jsx',
  '.ts': 'typescript',
  '.tsx': 'tsx',
  '.py': 'python',
  '.rs': 'rust',
  '.cs': 'csharp',
  '.go': 'go',
  '.java': 'java'
};

const AST_GREP_KINDS_BY_LANG = {
  javascript: ['function_declaration', 'class_declaration', 'method_definition', 'export_statement'],
  jsx: ['function_declaration', 'class_declaration', 'method_definition', 'export_statement'],
  typescript: ['function_declaration', 'class_declaration', 'interface_declaration', 'type_alias_declaration', 'method_definition', 'enum_declaration'],
  tsx: ['function_declaration', 'class_declaration', 'interface_declaration', 'type_alias_declaration', 'method_definition', 'enum_declaration'],
  python: ['function_definition', 'class_definition'],
  rust: ['function_item', 'struct_item', 'enum_item', 'trait_item', 'impl_item'],
  csharp: ['class_declaration', 'interface_declaration', 'struct_declaration', 'record_declaration', 'method_declaration'],
  go: ['function_declaration', 'method_declaration', 'type_declaration'],
  java: ['class_declaration', 'interface_declaration', 'enum_declaration', 'method_declaration']
};

function buildInlineRuleYaml(lang, kinds) {
  const anyLines = kinds.map(k => `    - kind: ${k}`).join('\n');
  return [
    'id: outline-symbol',
    `language: ${lang}`,
    'rule:',
    '  any:',
    anyLines
  ].join('\n');
}

function defaultExecFileAsync(bin, args, opts) {
  return new Promise((resolve) => {
    execFile(bin, args, opts, (err, stdout, stderr) => {
      resolve({
        exitCode: err ? (typeof err.code === 'number' ? err.code : -1) : 0,
        stdout: String(stdout || ''),
        stderr: String(stderr || '')
      });
    });
  });
}

/**
 * Extracts structural AST symbols with exact line spans using optional `ast-grep` (`sg`).
 * Returns null when `astGrep` is unavailable or unsupported for the file extension,
 * allowing callers to fall back seamlessly to regex `extractFileOutline()`.
 */
async function extractAstOutlineAsync(fileAbs, rawText, deps, { maxChars = 15000, execFileFn = defaultExecFileAsync } = {}) {
  const ext = path.extname(String(fileAbs || '')).toLowerCase();
  const lang = AST_GREP_LANG_BY_EXT[ext];
  if (!lang) return null;
  const kinds = AST_GREP_KINDS_BY_LANG[lang];
  if (!kinds || !kinds.length) return null;

  let sgBin = '';
  if (deps && deps.backends && typeof deps.backends.resolveServiceBinaryAsync === 'function') {
    try {
      sgBin = await deps.backends.resolveServiceBinaryAsync('astGrep', path.dirname(fileAbs));
    } catch {
      sgBin = '';
    }
  }
  if (!sgBin) return null;

  const inlineRule = buildInlineRuleYaml(lang, kinds);
  const res = await execFileFn(sgBin, ['scan', '--inline-rules', inlineRule, '--json=stream', fileAbs], {
    cwd: path.dirname(fileAbs),
    shell: false,
    timeout: 4000,
    windowsHide: true,
    maxBuffer: 4 * 1024 * 1024,
    env: buildSafeChildEnv()
  });
  if (res.exitCode !== 0 && !res.stdout.trim()) return null;

  const linesArr = String(rawText ?? '').replace(/\r\n/g, '\n').split('\n');
  const totalLines = linesArr.length;
  const spans = [];
  const seenStart = new Set();

  for (const jsonLine of res.stdout.split(/\r?\n/)) {
    const trimmed = jsonLine.trim();
    if (!trimmed || !trimmed.startsWith('{')) continue;
    let item;
    try { item = JSON.parse(trimmed); } catch { continue; }
    const sLine0 = item?.range?.start?.line;
    const eLine0 = item?.range?.end?.line;
    if (!Number.isInteger(sLine0)) continue;
    const startLine = sLine0 + 1;
    const endLine = Number.isInteger(eLine0) ? Math.max(startLine, eLine0 + 1) : startLine;
    if (seenStart.has(startLine)) continue;
    seenStart.add(startLine);

    const rawHeader = (linesArr[startLine - 1] || String(item.text || '').split(/\r?\n/)[0] || '').trim();
    if (!rawHeader) continue;
    const cleanSig = rawHeader.replace(/\s+/g, ' ').slice(0, 120);
    spans.push({ startLine, endLine, signature: cleanSig });
  }

  if (!spans.length) return null;
  spans.sort((a, b) => a.startLine - b.startLine);

  const symbols = [];
  let chars = 0;
  let truncated = false;
  for (const sp of spans) {
    const label = sp.endLine > sp.startLine
      ? `L${sp.startLine}-L${sp.endLine}: ${sp.signature}`
      : `L${sp.startLine}: ${sp.signature}`;
    const next = chars + (symbols.length ? 1 : 0) + label.length;
    if (symbols.length >= 200 || (Number.isFinite(maxChars) && next > maxChars)) {
      truncated = true;
      break;
    }
    symbols.push(label);
    chars = next;
  }

  return { symbols, spans, truncated, totalLines, backend: 'ast-grep' };
}

/**
 * Generates a compact skeleton view of a source file: preserves imports/headers and
 * top-level declaration signatures while eliding multi-line bodies (> 4 lines).
 */
function buildSkeletonContent(rawText, fileAbs, astSpans = null) {
  const lines = String(rawText ?? '').replace(/\r\n/g, '\n').split('\n');
  const totalLines = lines.length;
  if (totalLines <= 12) {
    return { text: lines.map((l, i) => `${i + 1}|${l}`).join('\n'), lineCount: totalLines, elidedLines: 0 };
  }

  let spans = Array.isArray(astSpans) && astSpans.length ? astSpans : null;
  if (!spans) {
    const fallback = extractFileOutline(rawText, fileAbs, Infinity);
    const parsed = Array.isArray(fallback.entries) && fallback.entries.length
      ? fallback.entries.map(e => ({
          startLine: Number(e.startLine) || 1,
          endLine: Number(e.endLine) || Number(e.startLine) || 1,
          signature: String(e.label || '')
        }))
      : (fallback.symbols || []).map(sym => {
          const m = sym.match(/^L?(\d+)(?:-L?(\d+))?:\s*(.*)$/);
          return m ? { startLine: Number(m[1]), endLine: m[2] ? Number(m[2]) : Number(m[1]), signature: m[3] } : null;
        }).filter(Boolean);
    // Infer span ends from next symbol when regex outline doesn't include endLine
    for (let i = 0; i < parsed.length; i++) {
      if (parsed[i].endLine <= parsed[i].startLine) {
        const nextStart = i + 1 < parsed.length ? parsed[i + 1].startLine - 1 : totalLines;
        if (nextStart > parsed[i].startLine + 3) {
          parsed[i].endLine = nextStart;
        }
      }
    }
    spans = parsed;
  }

  const ext = path.extname(String(fileAbs || '')).toLowerCase();
  const isHashComment = ext === '.py' || ext === '.rb' || ext === '.sh' || ext === '.yaml' || ext === '.yml';

  // Keep non-overlapping top-level spans sorted by startLine
  const topSpans = [];
  const sorted = [...(spans || [])].sort((a, b) => (a.startLine - b.startLine) || (b.endLine - a.endLine));
  for (const sp of sorted) {
    if (sp.endLine - sp.startLine < 4) continue;
    const prev = topSpans[topSpans.length - 1];
    if (prev && sp.startLine <= prev.endLine) continue;
    topSpans.push(sp);
  }

  const spanByStart = new Map(topSpans.map(sp => [sp.startLine, sp]));
  const out = [];
  let elidedLines = 0;
  let ln = 1;
  while (ln <= totalLines) {
    const sp = spanByStart.get(ln);
    if (sp && sp.endLine - sp.startLine >= 4) {
      out.push(`${ln}|${lines[ln - 1]}`);
      const hiddenStart = ln + 1;
      const hiddenEnd = sp.endLine - 1;
      const hiddenCount = Math.max(0, hiddenEnd - hiddenStart + 1);
      if (hiddenCount > 0) {
        elidedLines += hiddenCount;
        const placeholder = isHashComment
          ? `  # ... (${hiddenCount} lines elided: L${hiddenStart}-L${hiddenEnd})`
          : `  /* ... (${hiddenCount} lines elided: L${hiddenStart}-L${hiddenEnd}) */`;
        out.push(placeholder);
      }
      if (sp.endLine <= totalLines && sp.endLine > ln) {
        const endLineText = lines[sp.endLine - 1];
        if (endLineText.trim()) out.push(`${sp.endLine}|${endLineText}`);
      }
      ln = sp.endLine + 1;
      continue;
    }
    out.push(`${ln}|${lines[ln - 1]}`);
    ln++;
  }

  return { text: out.join('\n'), lineCount: out.length, elidedLines };
}

/**
 * Folds unusually long lines (e.g., minified code, inline SVG/base64 blobs) to prevent
 * single-line token explosions. Bypassed via raw: true or Full budget mode.
 */
function foldLongLines(lines, { maxLineLen = 600 } = {}) {
  const cap = Math.max(120, Math.floor(Number(maxLineLen) || 600));
  let foldedChars = 0;
  let foldedCount = 0;
  const out = lines.map((line) => {
    const s = String(line ?? '');
    if (s.length <= cap) return s;
    const hidden = s.length - cap;
    const suffix = `… [folded ${hidden} chars; pass raw: true to expand]`;
    if (cap + suffix.length >= s.length) return s;
    foldedChars += s.length - (cap + suffix.length);
    foldedCount++;
    return safePrefix(s, cap) + suffix;
  });
  return { lines: out, foldedChars, foldedCount };
}

module.exports = {
  AST_GREP_LANG_BY_EXT,
  extractAstOutlineAsync,
  buildSkeletonContent,
  foldLongLines
};
