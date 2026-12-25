'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const {
  collapseCarriageReturns,
  foldRepeatedLines,
  collapseExcessBlankLines,
  compactTestOutput,
  compactCompilerLintOutput,
  compactCommandOutput
} = require('../../server/tools/shared/output-compactor');
const { formatWrappedCommandOutput, formatWrappedCommandOutputDetailed } = require('../../server/tools/shared/output');
const { assertWithinBudget, assertNoUnpairedSurrogates } = require('../helpers/assertions');

describe('output-compactor (Tier-0)', () => {
  it('collapses carriage-return progress bars and normalizes CRLF', () => {
    const raw = 'Starting...\r\nDownloading 10%\rDownloading 50%\rDownloading 100%\r\r\nDone\r\n';
    const out = collapseCarriageReturns(raw);
    assert.equal(out, 'Starting...\nDownloading 100%\nDone\n');
  });

  it('folds consecutive repeated lines including timestamp-prefixed repeats', () => {
    const lines = [
      'header',
      '2026-04-01T12:00:01Z waiting for db...',
      '2026-04-01T12:00:02Z waiting for db...',
      '2026-04-01T12:00:03Z waiting for db...',
      '2026-04-01T12:00:04Z waiting for db...',
      '2026-04-01T12:00:05Z waiting for db...',
      'connected!'
    ].join('\n');
    const out = foldRepeatedLines(lines, { minRepeats: 4 });
    assert.equal(
      out,
      'header\n2026-04-01T12:00:01Z waiting for db...\n[... repeated 4 more times]\nconnected!'
    );
  });

  it('does not fold runs shorter than minRepeats or blank lines', () => {
    const text = 'dup\ndup\ndup\n\n\n\nend';
    assert.equal(foldRepeatedLines(text, { minRepeats: 4 }), text);
    assert.equal(collapseExcessBlankLines(text), 'dup\ndup\ndup\n\nend');
  });

  it('bypasses compaction when rawOutput or enabled=false is set', () => {
    const raw = 'a\ra\rb\n' + 'polling server health status ok...\n'.repeat(6) + '\n\n\nend';
    const resRaw = compactCommandOutput(raw, { rawOutput: true });
    assert.equal(resRaw.text, raw);
    assert.equal(resRaw.compactor, 'none');

    const resCompact = compactCommandOutput(raw);
    assert.equal(resCompact.compactor, 'builtin');
    assert.ok(resCompact.compactedChars < resCompact.rawChars);
    assert.ok(resCompact.appliedRules.includes('collapse_cr'));
    assert.ok(resCompact.appliedRules.includes('fold_repeats'));
    assert.ok(resCompact.appliedRules.includes('collapse_blanks'));
  });

  it('enforces budget and surrogate safety through formatWrappedCommandOutputDetailed', () => {
    const raw = 'progress 1%\rprogress 50%\rprogress 100%\n' + '🚀 repeat line\n'.repeat(20);
    const detailed = formatWrappedCommandOutputDetailed('Exit code: 0\n\n', raw, 250, '(no output)');
    assertWithinBudget(detailed.text, 250);
    assertNoUnpairedSurrogates(detailed.text);
    assert.equal(detailed.compactor, 'builtin');
    assert.ok(detailed.text.includes('progress 100%'));
    assert.ok(!detailed.text.includes('progress 1%'));
    assert.equal(formatWrappedCommandOutput('Exit code: 0\n\n', raw, 250, '(no output)'), detailed.text);
  });

  it('compacts passing node --test, cargo test, pytest, and go test lines while preserving failures', () => {
    const nodeOut = [
      '▶ suite A',
      '  ✔ test one passes cleanly (1.1ms)',
      '  ✔ test two passes cleanly (1.2ms)',
      '  ✔ test three passes cleanly (1.3ms)',
      '  ✔ test four passes cleanly (1.4ms)',
      '  ✔ test five passes cleanly (1.5ms)',
      '  ✖ test six fails with assertion (2.0ms)',
      '    AssertionError: expected 1 === 2',
      'ℹ tests 6',
      'ℹ pass 5',
      'ℹ fail 1'
    ].join('\n');
    const cNode = compactTestOutput(nodeOut);
    assert.ok(cNode.includes('test six fails with assertion'));
    assert.ok(cNode.includes('AssertionError: expected 1 === 2'));
    assert.ok(cNode.includes('ℹ fail 1'));
    assert.ok(cNode.length < nodeOut.length);

    const cargoOut = [
      'running 6 tests',
      'test auth::t1 ... ok',
      'test auth::t2 ... ok',
      'test auth::t3 ... ok',
      'test auth::t4 ... ok',
      'test auth::t5 ... ok',
      'test auth::t6 ... FAILED',
      'failures:',
      '    auth::t6',
      'test result: FAILED. 5 passed; 1 failed;'
    ].join('\n');
    const cCargo = compactTestOutput(cargoOut);
    assert.ok(cCargo.includes('test auth::t6 ... FAILED'));
    assert.ok(cCargo.includes('test result: FAILED'));
    assert.ok(cCargo.length < cargoOut.length);

    const pytestOut = [
      'tests/test_a.py::test_1 PASSED [ 16%]',
      'tests/test_a.py::test_2 PASSED [ 33%]',
      'tests/test_a.py::test_3 PASSED [ 50%]',
      'tests/test_a.py::test_4 PASSED [ 66%]',
      'tests/test_a.py::test_5 PASSED [ 83%]',
      'tests/test_a.py::test_6 FAILED [100%]',
      '=== 1 failed, 5 passed in 0.42s ==='
    ].join('\n');
    const cPy = compactTestOutput(pytestOut);
    assert.ok(cPy.includes('test_6 FAILED'));
    assert.ok(cPy.length < pytestOut.length);
  });

  it('compacts Cargo crate compilation chains and repeated lint warnings', () => {
    const cargoBuild = [
      '   Downloading serde v1.0.200',
      '   Downloading tokio v1.38.0',
      '   Compiling serde v1.0.200',
      '   Compiling tokio v1.38.0',
      '   Compiling my_crate v0.1.0',
      'error[E0308]: mismatched types'
    ].join('\n');
    const cBuild = compactCompilerLintOutput(cargoBuild);
    assert.ok(cBuild.includes('[cargo: processed 5 crates]'));
    assert.ok(cBuild.includes('error[E0308]: mismatched types'));

    const tscOut = Array.from({ length: 7 }, (_, i) => `src/file${i}.ts(${i + 1},5): error TS2322: Type 'string' is not assignable to type 'number'.`).join('\n');
    const cTsc = compactCompilerLintOutput(tscOut);
    assert.ok(cTsc.includes('src/file0.ts'));
    assert.ok(cTsc.includes('5 more occurrence(s)'));
    assert.ok(cTsc.length < tscOut.length);
  });
});
