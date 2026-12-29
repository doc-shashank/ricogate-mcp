'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const { createTempDir, createGitHelper, createTestRegistry } = require('../helpers/workspace');
const { createPathGuard } = require('../../server/security');
const { computeMinimalDisambiguatedPaths } = require('../../server/tools/shared/filename-index');
const { createGitChangedFilesTracker, parsePorcelainZ } = require('../../server/git-changed-files');
const { createOsNotifier, escapeXml, buildWindowsToastScript } = require('../../server/observability/os-notifier');
const {
  findSystemBinaryAsync,
  prewarmSystemBinariesAsync,
  clearBinaryLookupCache
} = require('../../server/tools/shared/process-resolver');

describe('unique-filename indexing (server/tools/shared/filename-index.js)', () => {
  it('computes minimal parent-qualified disambiguation suffixes accurately', () => {
    const items = computeMinimalDisambiguatedPaths([
      'src/app/index.js',
      'src/server/index.js',
      'tests/unit/server/index.js'
    ]);
    const map = new Map(items.map((x) => [x.rel, x.shortPath]));
    assert.equal(map.get('src/app/index.js'), 'app/index.js');
    assert.equal(map.get('src/server/index.js'), 'src/server/index.js');
    assert.equal(map.get('tests/unit/server/index.js'), 'unit/server/index.js');
  });

  it('resolves unique basenames, minimal suffixes, raises AMBIGUOUS_FILENAME, and hides secrets', async (t) => {
    const { registry } = createTestRegistry(t, {
      files: {
        'src/alpha/unique-helper.js': 'module.exports = 1;\n',
        'src/alpha/config.js': 'module.exports = "a";\n',
        'src/beta/config.js': 'module.exports = "b";\n',
        '.env': 'SECRET=supersecret\n'
      }
    });
    const idx = registry.filenameIndex;

    // Unique short filename resolves transparently
    assert.equal(await idx.resolveShortPathAsync('unique-helper.js'), 'src/alpha/unique-helper.js');

    // Minimal parent-qualified suffix disambiguates duplicates
    assert.equal(await idx.resolveShortPathAsync('beta/config.js'), 'src/beta/config.js');

    // Ambiguous bare filename throws AMBIGUOUS_FILENAME listing both candidates
    await assert.rejects(
      () => idx.resolveShortPathAsync('config.js'),
      (err) => err && err.code === 'AMBIGUOUS_FILENAME' && /alpha\/config\.js/.test(err.message) && /beta\/config\.js/.test(err.message)
    );

    // Secret Guard files are never indexed or resolved via shorthand
    assert.equal(await idx.resolveShortPathAsync('.env'), '.env');

    const report = await idx.getSummaryReportAsync();
    assert.equal(report.totalFiles, 3);
    assert.equal(report.duplicateGroupCount, 1);
    assert.equal(report.shownGroups[0].basename, 'config.js');
  });

  it('applies unique-filename resolution to read/edit/outline tools only, never write_files or move_file', async (t) => {
    const { dir, registry } = createTestRegistry(t, {
      files: {
        'src/deep/helper.js': 'function greet() {\n  return "hi";\n}\n'
      }
    });

    // file_outline resolves unique short name
    const outlineRes = await registry.callToolDetailed('file_outline', { path: 'helper.js' }, 's1', 'test', 'node-test');
    assert.equal(outlineRes.isError, false);
    assert.match(outlineRes.text, /greet/);

    // edit_files resolves unique short name
    const editRes = await registry.callToolDetailed('edit_files', {
      path: 'helper.js',
      edits: [{ old_text: 'return "hi";', new_text: 'return "hello";' }]
    }, 's1', 'test', 'node-test');
    assert.equal(editRes.isError, false);
    assert.match(fs.readFileSync(path.join(dir, 'src', 'deep', 'helper.js'), 'utf8'), /return "hello";/);

    // write_files does NOT resolve short name (writes at literal root path instead of overwriting src/deep/helper.js)
    const writeRes = await registry.callToolDetailed('write_files', {
      files: [{ path: 'helper.js', content: 'root-level file\n' }]
    }, 's1', 'test', 'node-test');
    assert.equal(writeRes.isError, false);
    assert.equal(fs.readFileSync(path.join(dir, 'helper.js'), 'utf8'), 'root-level file\n');
    assert.match(fs.readFileSync(path.join(dir, 'src', 'deep', 'helper.js'), 'utf8'), /return "hello";/);

    // move_file does NOT resolve unique short name for destination (or source)
    const moveRes = await registry.callToolDetailed('move_file', {
      from: 'helper.js',
      to: 'moved-helper.js'
    }, 's1', 'test', 'node-test');
    assert.equal(moveRes.isError, false);
    assert.equal(fs.existsSync(path.join(dir, 'moved-helper.js')), true);
    assert.equal(fs.existsSync(path.join(dir, 'src', 'deep', 'helper.js')), true);
  });
});

describe('git-backed Changed Files tracker (server/git-changed-files.js)', () => {
  it('parses git status --porcelain=v1 -z output including renames and untracked files', () => {
    const raw = ' M src/a.js\0?? src/new.js\0 D src/old.js\0R  src/dst.js\0src/src.js\0';
    const entries = parsePorcelainZ(raw);
    assert.equal(entries.length, 4);
    assert.deepEqual(entries[0], { x: ' ', y: 'M', dstPath: 'src/a.js', srcPath: '' });
    assert.deepEqual(entries[1], { x: '?', y: '?', dstPath: 'src/new.js', srcPath: '' });
    assert.deepEqual(entries[2], { x: ' ', y: 'D', dstPath: 'src/old.js', srcPath: '' });
    assert.deepEqual(entries[3], { x: 'R', y: ' ', dstPath: 'src/dst.js', srcPath: 'src/src.js' });
  });

  it('detects git changes scoped to a nested workspace subfolder, labels gitignored MCP edits, and reverts to HEAD', async (t) => {
    const repoRoot = createTempDir(t, 'rgmcp-gitchg-');
    const subWs = path.join(repoRoot, 'packages', 'app');
    fs.mkdirSync(subWs, { recursive: true });
    fs.writeFileSync(path.join(repoRoot, '.gitignore'), 'ignored.log\n');
    fs.writeFileSync(path.join(repoRoot, 'root-other.txt'), 'outside workspace\n');
    fs.writeFileSync(path.join(subWs, 'main.js'), 'const v = 1;\n');
    const git = createGitHelper(t, repoRoot);
    git('init');
    git('config', 'user.email', 'test@example.com');
    git('config', 'user.name', 'Test User');
    git('add', '.');
    git('commit', '-m', 'init');

    // Modify a tracked file outside workspace, modify tracked file inside workspace, add untracked file, and simulate gitignored MCP edit
    fs.writeFileSync(path.join(repoRoot, 'root-other.txt'), 'changed outside\n');
    fs.writeFileSync(path.join(subWs, 'main.js'), 'const v = 2;\n');
    fs.writeFileSync(path.join(subWs, 'extra.js'), 'export const x = 1;\n');
    fs.writeFileSync(path.join(subWs, 'ignored.log'), 'hello\n');

    const pathGuard = createPathGuard({
      getProjectRoot: () => subWs,
      getAdditionalRoots: () => [],
      isSkipJail: () => false,
      isProtectSecrets: () => true
    });
    const mockSnapshots = {
      listChangedFiles: () => [{
        rel: 'ignored.log',
        kind: 'file',
        status: 'created',
        canRevert: true,
        callCount: 1,
        latestCallId: 7,
        latestTool: 'write_files',
        latestTs: new Date().toISOString(),
        callIds: [7]
      }],
      getFileDiffAsync: async () => ({ rel: 'ignored.log', status: 'created', canRevert: true, beforeText: '', afterText: 'hello\n', existsNow: true }),
      revertFileAsync: async () => ({ rel: 'ignored.log', reverted: true })
    };

    const tracker = createGitChangedFilesTracker({
      getProjectRoot: () => subWs,
      pathGuard,
      snapshots: mockSnapshots,
      isProtectSecrets: () => true
    });
    const view = await tracker.refreshAsync({ notify: false });
    assert.equal(view.mode, 'git');
    const rels = view.files.map((f) => f.rel).sort();
    assert.deepEqual(rels, ['extra.js', 'ignored.log', 'main.js']);
    assert.equal(view.files.find((f) => f.rel === 'ignored.log').gitIgnored, true);
    assert.equal(view.files.find((f) => f.rel === 'main.js').gitTracked, true);

    const diff = await tracker.getFileDiffAsync('main.js');
    assert.equal(diff.beforeText.replace(/\r\n/g, '\n'), 'const v = 1;\n');
    assert.equal(diff.afterText.replace(/\r\n/g, '\n'), 'const v = 2;\n');

    await tracker.revertFileAsync('main.js');
    assert.equal(fs.readFileSync(path.join(subWs, 'main.js'), 'utf8').replace(/\r\n/g, '\n'), 'const v = 1;\n');

    // Rename a tracked file and verify revert restores original source from HEAD and removes renamed destination
    git('mv', 'packages/app/main.js', 'packages/app/renamed.js');
    const viewRenamed = await tracker.refreshAsync({ notify: false });
    assert.ok(viewRenamed.files.some((f) => f.rel === 'renamed.js' && f.status === 'moved'));
    const revRename = await tracker.revertFileAsync('renamed.js');
    assert.equal(revRename.reverted, true);
    assert.equal(fs.existsSync(path.join(subWs, 'renamed.js')), false);
    assert.equal(fs.readFileSync(path.join(subWs, 'main.js'), 'utf8').replace(/\r\n/g, '\n'), 'const v = 1;\n');
  });
});

describe('OS notifier and process-resolver helpers', () => {
  it('escapes XML safely, preserves Windows backslashes in $appId without control chars, suppresses when dashboard open, and deduplicates', () => {
    assert.equal(escapeXml('<a & "b">'), '&lt;a &amp; &quot;b&quot;&gt;');
    const script = buildWindowsToastScript('Approval <1>', 'Code & 123');
    assert.match(script, /ToastNotificationManager/);
    assert.match(script, /Approval &lt;1&gt;/);
    assert.ok(script.includes('\\WindowsPowerShell\\v1.0\\powershell.exe'), 'PowerShell $appId must keep literal backslashes');
    assert.equal(/[\x00-\x1f]/.test(script), false, 'Toast script must not contain ASCII control characters like vertical tab');

    const calls = [];
    let open = true;
    const notifier = createOsNotifier({
      platform: 'win32',
      hasActiveDashboardClient: () => open,
      execFileFn: (file, args) => { calls.push({ file, args }); }
    });

    // Suppressed when dashboard SSE client is open
    assert.equal(notifier.notifyIfDashboardClosed({ key: 'k1', title: 'T', body: 'B' }), false);
    assert.equal(calls.length, 0);

    // Fires when zero dashboard clients are connected, and deduplicates within window
    open = false;
    assert.equal(notifier.notifyIfDashboardClosed({ key: 'k1', title: 'T', body: 'B' }), true);
    assert.equal(calls.length, 1);
    assert.equal(notifier.notifyIfDashboardClosed({ key: 'k1', title: 'T', body: 'B' }), false);
    assert.equal(calls.length, 1);
  });

  it('coalesces concurrent PATH binary lookups, caches hits, and respects clearBinaryLookupCache', async (t) => {
    const binDir = createTempDir(t, 'rgmcp-bin-');
    const projDir = createTempDir(t, 'rgmcp-proj-');
    const binName = 'rgmcp_fake_probe_bin';
    const ext = process.platform === 'win32' ? '.exe' : '';
    const binPath = path.join(binDir, binName + ext);
    fs.writeFileSync(binPath, 'stub');

    const origPath = process.env.PATH;
    process.env.PATH = binDir + path.delimiter + (origPath || '');
    clearBinaryLookupCache();
    t.after(() => {
      process.env.PATH = origPath;
      clearBinaryLookupCache();
    });

    // Concurrent calls for the same binary coalesce to a single PATH scan
    let statCalls = 0;
    const origStat = fs.promises.stat;
    fs.promises.stat = async (p, ...rest) => {
      if (String(p).toLowerCase().includes(binName)) statCalls++;
      return origStat.call(fs.promises, p, ...rest);
    };
    try {
      const [r1, r2, r3] = await Promise.all([
        findSystemBinaryAsync(binName, projDir),
        findSystemBinaryAsync(binName, projDir),
        findSystemBinaryAsync(binName, projDir)
      ]);
      const realPathFn = (process.platform === 'win32' && typeof fs.realpathSync.native === 'function')
        ? fs.realpathSync.native
        : fs.realpathSync;
      assert.equal(r1.toLowerCase(), realPathFn(binPath).toLowerCase());
      assert.equal(r1, r2);
      assert.equal(r1, r3);
      assert.equal(statCalls, 1, `Expected 1 coalesced stat call for concurrent lookups, got ${statCalls}`);
    } finally {
      fs.promises.stat = origStat;
    }

    // Prewarm helper succeeds and populates cache
    const pre = await prewarmSystemBinariesAsync([binName], projDir);
    assert.equal(pre.length, 1);
    assert.equal(pre[0].status, 'fulfilled');

    // Removing the file still returns cached value until clearBinaryLookupCache() is called
    const expectedCached = ((process.platform === 'win32' && typeof fs.realpathSync.native === 'function')
      ? fs.realpathSync.native
      : fs.realpathSync)(binPath);
    fs.unlinkSync(binPath);
    const cachedHit = await findSystemBinaryAsync(binName, projDir);
    assert.equal(cachedHit.toLowerCase(), expectedCached.toLowerCase());
    clearBinaryLookupCache();
    const afterClear = await findSystemBinaryAsync(binName, projDir);
    assert.equal(afterClear, '');
  });
});

describe('Balanced-mode read_files start_line cap without end_line', () => {
  it('caps reads at 350 lines / 25 KB and retains long-line folding when start_line is supplied without end_line, unlocking with explicit end_line', async (t) => {
    const lines = Array.from({ length: 600 }, (_, i) => `line_${i + 1}`);
    const wideLines = Array.from({ length: 300 }, (_, i) => `row_${i + 1}_` + 'x'.repeat(140));
    const longLineText = 'a'.repeat(900) + '\nsecond_line\n';
    const { registry } = createTestRegistry(t, {
      files: {
        'nested/big.txt': lines.join('\n') + '\n',
        'nested/wide.txt': wideLines.join('\n') + '\n',
        'nested/longline.txt': longLineText
      }
    });

    // 1) Line cap: 350 lines (and exercises unique-filename shorthand resolution)
    const resOpenEnd = await registry.callToolDetailed('read_files', { path: 'big.txt', start_line: 1 }, 'test-sess', 'test', 'node-test');
    assert.equal(resOpenEnd.isError, false);
    assert.match(resOpenEnd.text, /350\|line_350/);
    assert.doesNotMatch(resOpenEnd.text, /351\|line_351/);
    assert.match(resOpenEnd.text, /capped at 350 lines \/ 25 KB/i);

    // 2) Byte cap: 25 KB (not 60 KB) when start_line is supplied without end_line
    const resOpenBytes = await registry.callToolDetailed('read_files', { path: 'wide.txt', start_line: 1 }, 'test-sess', 'test', 'node-test');
    assert.equal(resOpenBytes.isError, false);
    assert.ok(resOpenBytes.text.length <= 25_000, `Expected open-ended start_line read <= 25000 chars, got ${resOpenBytes.text.length}`);
    assert.match(resOpenBytes.text, /capped at 350 lines \/ 25 KB/i);

    // 3) Long-line folding retained when start_line is supplied without end_line
    const resOpenFold = await registry.callToolDetailed('read_files', { path: 'longline.txt', start_line: 1 }, 'test-sess', 'test', 'node-test');
    assert.equal(resOpenFold.isError, false);
    assert.match(resOpenFold.text, /folded \d+ chars/i, 'Open-ended start_line read must retain long-line folding in Balanced mode');

    // 4) Explicit end_line unlocks 1000 lines / 60 KB and disables long-line folding
    const resExplicitEnd = await registry.callToolDetailed('read_files', { path: 'nested/big.txt', start_line: 1, end_line: 450 }, 'test-sess', 'test', 'node-test');
    assert.equal(resExplicitEnd.isError, false);
    assert.match(resExplicitEnd.text, /450\|line_450/);

    const resExplicitWide = await registry.callToolDetailed('read_files', { path: 'wide.txt', start_line: 1, end_line: 300 }, 'test-sess', 'test', 'node-test');
    assert.equal(resExplicitWide.isError, false);
    assert.ok(resExplicitWide.text.length > 25_000, 'Explicit end_line should unlock 60 KB cap');
    assert.match(resExplicitWide.text, /300\|row_300_/);

    const resExplicitFold = await registry.callToolDetailed('read_files', { path: 'longline.txt', start_line: 1, end_line: 2 }, 'test-sess', 'test', 'node-test');
    assert.equal(resExplicitFold.isError, false);
    assert.doesNotMatch(resExplicitFold.text, /folded \d+ chars/i);
  });
});

describe('find_files pre-filtering & Secret Guard parity', () => {
  it('filters non-matching and sensitive files cleanly across find_files', async (t) => {
    const { registry } = createTestRegistry(t, {
      files: {
        'src/alpha.js': 'export const a = 1;\n',
        'src/beta.txt': 'hello\n',
        '.env': 'API_KEY=secret\n',
        'secrets/id_rsa': 'PRIVATE KEY\n'
      }
    });
    const res = await registry.callToolDetailed('find_files', { pattern: '*' }, 'test-sess', 'test', 'node-test');
    assert.equal(res.isError, false);
    assert.match(res.text, /alpha\.js/);
    assert.match(res.text, /beta\.txt/);
    assert.doesNotMatch(res.text, /\.env/);
    assert.doesNotMatch(res.text, /id_rsa/);
  });
});
