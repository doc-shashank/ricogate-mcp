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
const { prewarmSystemBinariesAsync } = require('../../server/tools/shared/process-resolver');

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
  });
});

describe('OS notifier and process-resolver helpers', () => {
  it('escapes XML safely, builds PowerShell toast script, suppresses when dashboard open, and deduplicates', () => {
    assert.equal(escapeXml('<a & "b">'), '&lt;a &amp; &quot;b&quot;&gt;');
    const script = buildWindowsToastScript('Approval <1>', 'Code & 123');
    assert.match(script, /ToastNotificationManager/);
    assert.match(script, /Approval &lt;1&gt;/);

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

  it('exports prewarmSystemBinariesAsync helper cleanly', () => {
    assert.equal(typeof prewarmSystemBinariesAsync, 'function');
  });
});

describe('Balanced-mode read_files start_line cap without end_line', () => {
  it('caps reads at 350 lines when start_line is supplied without end_line, and unlocks with explicit end_line', async (t) => {
    const lines = Array.from({ length: 600 }, (_, i) => `line_${i + 1}`);
    const { registry } = createTestRegistry(t, {
      files: {
        'nested/big.txt': lines.join('\n') + '\n'
      }
    });

    // Also exercises unique-filename shorthand resolution in read_files!
    const resOpenEnd = await registry.callToolDetailed('read_files', { path: 'big.txt', start_line: 1 }, 'test-sess', 'test', 'node-test');
    assert.equal(resOpenEnd.isError, false);
    assert.match(resOpenEnd.text, /350\|line_350/);
    assert.doesNotMatch(resOpenEnd.text, /351\|line_351/);
    assert.match(resOpenEnd.text, /capped at 350 lines/i);

    const resExplicitEnd = await registry.callToolDetailed('read_files', { path: 'nested/big.txt', start_line: 1, end_line: 450 }, 'test-sess', 'test', 'node-test');
    assert.equal(resExplicitEnd.isError, false);
    assert.match(resExplicitEnd.text, /450\|line_450/);
  });
});
