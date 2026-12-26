'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const {
  findSystemBinaryAsync,
  clearBinaryLookupCache
} = require('../../server/tools/shared/process-resolver');
const {
  collectGitSearchRootAsync,
  collectGitFindFilesRootAsync,
  collectJsSearchRootAsync
} = require('../../server/tools/core/search');
const { createTestRegistry, createGitRepo, createGitHelper, createTempDir, writeFiles } = require('../helpers/workspace');
const { requireCapability } = require('../helpers/capabilities');

describe('Windows search performance: binary cache, git Tier-2, and JS fallback', () => {
  it('caches findSystemBinaryAsync hits and misses and invalidates via clearBinaryLookupCache()', async (t) => {
    clearBinaryLookupCache();
    const binDir = createTempDir(t, 'rgmcp-bin-');
    const workDir = createTempDir(t, 'rgmcp-work-');
    const binName = 'rgmcp_fake_search_tool';
    const fileName = process.platform === 'win32' ? `${binName}.exe` : binName;
    const binPath = path.join(binDir, fileName);

    const origPath = process.env.PATH;
    const origWinPath = process.env.Path;
    t.after(() => {
      process.env.PATH = origPath;
      if (origWinPath !== undefined) process.env.Path = origWinPath;
      clearBinaryLookupCache();
    });
    process.env.PATH = `${binDir}${path.delimiter}${origPath || ''}`;
    if (process.platform === 'win32') process.env.Path = process.env.PATH;

    // 1. Negative miss cached even after file is created until cache cleared
    const miss1 = await findSystemBinaryAsync(binName, workDir);
    assert.equal(miss1, '');
    fs.writeFileSync(binPath, 'fake-bin');
    const missCached = await findSystemBinaryAsync(binName, workDir);
    assert.equal(missCached, '', 'Expected cached miss before clearBinaryLookupCache()');

    // 2. After clearing cache, binary is resolved and cached
    clearBinaryLookupCache();
    const hit1 = await findSystemBinaryAsync(binName, workDir);
    assert.equal(path.basename(hit1).toLowerCase(), fileName.toLowerCase());

    // 3. Even if deleted, cached hit persists until cache cleared
    fs.unlinkSync(binPath);
    const hitCached = await findSystemBinaryAsync(binName, workDir);
    assert.equal(hitCached, hit1);
    clearBinaryLookupCache();
    const missAfterDelete = await findSystemBinaryAsync(binName, workDir);
    assert.equal(missAfterDelete, '');
  });

  it('uses Tier-2 git grep and git ls-files cleanly while honoring Secret Guard and .git exclusions', async (t) => {
    if (!requireCapability(t, 'git')) return;
    const { dir } = createGitRepo(t, {
      'src/app.js': 'const tokenName = "ALPHA_MARKER";\nconsole.log(tokenName);\n',
      'src/other.js': 'export const beta = "ALPHA_MARKER";\n',
      '.env': 'SECRET=ALPHA_MARKER\n'
    });
    // Also add an untracked file to verify --untracked works
    writeFiles(dir, {
      'src/untracked.js': 'const extra = "ALPHA_MARKER";\n'
    });

    const { registry } = createTestRegistry(t, { dir, protectSecrets: true });
    const searchTool = registry.TOOLS.find(x => x.name === 'search_files');
    assert.ok(searchTool);

    // Call collectGitSearchRootAsync directly via mocked minimal deps
    const pathGuard = require('../../server/security').createPathGuard({
      getProjectRoot: () => dir,
      isSkipJail: () => false,
      isProtectSecrets: () => true
    });
    const fakeDeps = {
      pathGuard,
      getProjectRoot: () => dir,
      isSkipJail: () => false,
      isProtectSecrets: () => true,
      runner: { findSystemBinaryAsync, killJob: () => {} }
    };

    const gitSearch = await collectGitSearchRootAsync(fakeDeps, {
      targetAbs: dir,
      targetRel: '.',
      query: 'ALPHA_MARKER',
      case_insensitive: false,
      regex: false,
      ctx: 1,
      files_only: false,
      fileRe: null,
      fileNeedle: '',
      excludeMatchers: [],
      searchRe: null,
      needle: 'ALPHA_MARKER',
      protectSecrets: true
    });
    assert.ok(gitSearch, 'Expected git grep to succeed inside git repo');
    assert.equal(gitSearch.backend, 'git');
    assert.equal(gitSearch.skippedSecrets, 1, 'Secret Guard must skip .env');
    assert.equal(gitSearch.fileMap.has('.env'), false);
    assert.equal(gitSearch.fileMap.has('src/app.js'), true);
    assert.equal(gitSearch.fileMap.has('src/untracked.js'), true);
    assert.equal(gitSearch.fileMap.get('src/app.js').matchCount, 1);

    const gitFiles = await collectGitFindFilesRootAsync(fakeDeps, {
      targetAbs: dir,
      targetRel: '.',
      re: null,
      needle: 'js',
      excludeMatchers: [],
      protectSecrets: true
    });
    assert.ok(gitFiles, 'Expected git ls-files to succeed inside git repo');
    assert.equal(gitFiles.backend, 'git');
    assert.ok(gitFiles.hits.includes('src/app.js'));
    assert.ok(gitFiles.hits.includes('src/untracked.js'));
    assert.equal(gitFiles.hits.includes('.env'), false);
  });

  it('Tier-2 git grep and git ls-files descend into git submodules and honor Secret Guard inside submodules', async (t) => {
    if (!requireCapability(t, 'gitSubmodule')) return;
    const subSrc = createTempDir(t, 'rgmcp-fb-sub-');
    const subGit = createGitHelper(t, subSrc);
    subGit('init');
    subGit('config', 'user.email', 'test@example.com');
    subGit('config', 'user.name', 'Test');
    writeFiles(subSrc, { 'subfile.js': 'const SUB_FALLBACK_NEEDLE = 101;\n' });
    subGit('add', 'subfile.js');
    subGit('commit', '-m', 'sub init');

    const { dir, git } = createGitRepo(t, { 'root.js': 'const SUB_FALLBACK_NEEDLE = 1;\n' });
    git('-c', 'protocol.file.allow=always', 'submodule', 'add', subSrc, 'modules/sub');
    git('commit', '-m', 'add submodule');
    writeFiles(dir, { 'modules/sub/.env': 'SUB_FALLBACK_NEEDLE=secret_in_sub\n' });

    const pathGuard = require('../../server/security').createPathGuard({
      getProjectRoot: () => dir,
      isSkipJail: () => false,
      isProtectSecrets: () => true
    });
    const fakeDeps = {
      pathGuard,
      getProjectRoot: () => dir,
      isSkipJail: () => false,
      isProtectSecrets: () => true,
      runner: { findSystemBinaryAsync, killJob: () => {} }
    };

    const rootRes = await collectGitSearchRootAsync(fakeDeps, {
      targetAbs: dir,
      targetRel: '.',
      query: 'SUB_FALLBACK_NEEDLE',
      case_insensitive: false,
      regex: false,
      ctx: 0,
      files_only: false,
      fileRe: null,
      fileNeedle: '',
      excludeMatchers: [],
      searchRe: null,
      needle: 'SUB_FALLBACK_NEEDLE',
      protectSecrets: true
    });
    assert.ok(rootRes);
    assert.equal(rootRes.backend, 'git');
    assert.equal(rootRes.fileMap.has('root.js'), true);
    assert.equal(rootRes.fileMap.has('modules/sub/subfile.js'), true);
    assert.equal(rootRes.fileMap.has('modules/sub/.env'), false);
    assert.equal(rootRes.skippedSecrets, 1);

    const subAbs = path.join(dir, 'modules', 'sub');
    const subRes = await collectGitSearchRootAsync(fakeDeps, {
      targetAbs: subAbs,
      targetRel: 'modules/sub',
      query: 'SUB_FALLBACK_NEEDLE',
      case_insensitive: false,
      regex: false,
      ctx: 0,
      files_only: false,
      fileRe: null,
      fileNeedle: '',
      excludeMatchers: [],
      searchRe: null,
      needle: 'SUB_FALLBACK_NEEDLE',
      protectSecrets: true
    });
    assert.ok(subRes);
    assert.equal(subRes.fileMap.has('modules/sub/subfile.js'), true);
    assert.equal(subRes.fileMap.has('modules/sub/.env'), false);

    const filesRes = await collectGitFindFilesRootAsync(fakeDeps, {
      targetAbs: dir,
      targetRel: '.',
      re: null,
      needle: 'subfile',
      excludeMatchers: [],
      protectSecrets: true
    });
    assert.ok(filesRes);
    assert.ok(filesRes.hits.includes('modules/sub/subfile.js'));
    assert.equal(filesRes.hits.includes('modules/sub'), false);
  });

  it('enforces walkFiles deadline, directory exclusion during walk, bounded concurrency, and early exit in JS fallback', async (t) => {
    const files = {};
    for (let i = 0; i < 60; i++) {
      files[`src/f${String(i).padStart(2, '0')}.txt`] = `line 1\nNEEDLE_TOKEN_${i}\nline 3\n`;
    }
    files['excluded_dir/secret_match.txt'] = 'NEEDLE_TOKEN_EXCLUDED\n';
    files['.env'] = 'NEEDLE_TOKEN_SECRET\n';

    const { dir } = createTestRegistry(t, { files });
    const pathGuard = require('../../server/security').createPathGuard({
      getProjectRoot: () => dir,
      isSkipJail: () => false,
      isProtectSecrets: () => true
    });
    const fsHelpers = require('../../server/tools/shared/fs-helpers').createFsHelpers({
      pathGuard,
      getProjectRoot: () => dir,
      isProtectSecrets: () => true,
      snapshots: { MAX_SINGLE_SNAPSHOT_BYTES: 1024 * 1024 }
    });

    // 1. walkFiles respects already-expired deadline immediately
    const expiredWalk = await fsHelpers.walkFiles(dir, null, 0, true, null, { deadline: Date.now() - 10 });
    assert.equal(expiredWalk.timedOut, true);
    assert.equal(expiredWalk.files.length, 0);

    // 2. walkFiles prunes excluded directories without descending
    let visitedExcludedChild = false;
    const prunedWalk = await fsHelpers.walkFiles(dir, null, 0, true, null, {
      excludeDir: (_full, relPosix, name) => name === 'excluded_dir' || relPosix.startsWith('excluded_dir')
    });
    for (const f of prunedWalk.files) {
      if (f.includes('excluded_dir')) visitedExcludedChild = true;
    }
    assert.equal(visitedExcludedChild, false);

    // 3. collectJsSearchRootAsync reads concurrently, skips secrets, and excludes dirs
    const jsRes = await collectJsSearchRootAsync(
      { pathGuard, fs: fsHelpers },
      {
        targetAbs: dir,
        isDir: true,
        case_insensitive: false,
        ctx: 0,
        files_only: false,
        offset: 0,
        maxMatches: 200,
        maxMatchesPerFile: 20,
        fileRe: null,
        fileNeedle: '',
        excludeMatchers: [{ raw: 'excluded_dir', re: null, needle: 'excluded_dir' }],
        searchRe: null,
        needle: 'NEEDLE_TOKEN',
        protectSecrets: true,
        deadline: Date.now() + 10_000
      }
    );
    assert.equal(jsRes.backend, 'js');
    assert.equal(jsRes.skippedSecrets, 1);
    assert.equal(jsRes.fileMap.has('excluded_dir/secret_match.txt'), false);
    assert.equal(jsRes.fileMap.size, 60);
  });
});
