'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');

const { startTestServer } = require('../helpers/server');
const { createTestRegistry, createTempDir, createGitRepo } = require('../helpers/workspace');
const { requireCapability } = require('../helpers/capabilities');
const { assertNoSecretLeak } = require('../helpers/assertions');
const { htmlToReadableText } = require('../../server/tools/core/web');
const { extractAstOutlineAsync, buildSkeletonContent } = require('../../server/tools/shared/ast-outline');

describe('Token Economics & Optimizer integration (P0-P3)', () => {
  it('hides batch in Read-Only mode while keeping batch_read, and hides git in non-git workspaces while keeping it callable', async (t) => {
    const app = await startTestServer(t, {
      files: { 'hello.txt': 'hello world\n' },
      readOnly: true
    });

    const list1 = await app.mcp('tools/list');
    assert.equal(list1.status, 200);
    const names1 = (list1.data?.result?.tools || []).map(x => x.name);
    assert.ok(!names1.includes('batch'), 'batch should be hidden in Read-Only mode');
    assert.ok(names1.includes('batch_read'), 'batch_read should remain visible in Read-Only mode');
    assert.ok(!names1.includes('git'), 'git should be hidden when no .git exists');

    // git should still be directly callable (not blocked by checkPolicy)
    const gitDirect = await app.mcp('tools/call', { name: 'git', arguments: { action: 'status' } });
    assert.equal(gitDirect.status, 200);
    assert.ok(gitDirect.data?.result?.isError, 'calling git in non-git folder returns git error, not POLICY_BLOCKED');

    // Create a 1-level nested .git folder and switch project or invalidate by switching folder
    const nestedRoot = createTempDir(t, 'rgmcp-nested-git-');
    fs.mkdirSync(path.join(nestedRoot, 'subrepo', '.git'), { recursive: true });
    fs.writeFileSync(path.join(nestedRoot, 'subrepo', 'a.txt'), 'ok\n');

    const switchRes = await app.admin('/api/set-project', {
      method: 'POST',
      body: { path: nestedRoot }
    });
    assert.equal(switchRes.status, 200);

    const list2 = await app.mcp('tools/list');
    const names2 = (list2.data?.result?.tools || []).map(x => x.name);
    assert.ok(names2.includes('git'), 'git should be visible when a 1-level nested repo exists');
  });

  it('strips <nav>/<footer>/<aside>/<header>/<form> and focuses on <main> in fetch_url', () => {
    const mainBody = 'Main documentation content. '.repeat(25);
    const html = `<!doctype html><html><body>
      <header><nav><a href="/home">Home</a><a href="/pricing">Pricing</a></nav></header>
      <aside>Sidebar ads and links</aside>
      <main><h1>API Guide</h1><p>${mainBody}</p></main>
      <form><input name="email"><button>Subscribe</button></form>
      <footer>Copyright 2026 Boilerplate Corp</footer>
    </body></html>`;

    const stripped = htmlToReadableText(html, 'https://docs.example.com', { stripChrome: true });
    assert.ok(stripped.includes('# API Guide'));
    assert.ok(stripped.includes('Main documentation content.'));
    assert.ok(!stripped.includes('Sidebar ads and links'));
    assert.ok(!stripped.includes('Copyright 2026 Boilerplate Corp'));
    assert.ok(!stripped.includes('Pricing'));

    const unstripped = htmlToReadableText(html, 'https://docs.example.com', { stripChrome: false });
    assert.ok(unstripped.includes('Copyright 2026 Boilerplate Corp'));
    assert.ok(stripped.length < unstripped.length);
  });

  it('supports POST /api/backends/optimizer, workspace overrides, Economy compact schemas, and raw_output bypass', async (t) => {
    const app = await startTestServer(t, {
      files: {
        'src/a.js': 'export const a = 1;\n',
        'src/b.js': 'export const b = 2;\n',
        'src/long.js': 'const x = "' + 'A'.repeat(1200) + '";\n',
        'src/mod.js': [
          'import fs from "fs";',
          'export function computeAlpha(a, b) {',
          '  const s1 = a + 1;',
          '  const s2 = b + 2;',
          '  const s3 = s1 + s2;',
          '  const s4 = s3 * 2;',
          '  const s5 = s4 - 1;',
          '  return s5;',
          '}',
          'export function computeBeta(x) {',
          '  const t1 = x + 1;',
          '  const t2 = t1 * 2;',
          '  const t3 = t2 + 3;',
          '  const t4 = t3 - 4;',
          '  const t5 = t4 * 5;',
          '  return t5;',
          '}'
        ].join('\n')
      },
      enableShell: true
    });

    // Check default GET /api/backends/status includes optimizer in Balanced mode with RTK OFF
    const st1 = await app.admin('/api/backends/status');
    assert.equal(st1.status, 200);
    assert.equal(st1.data.optimizer.effective.budgetMode, 'balanced');
    assert.equal(st1.data.optimizer.effective.rtk.enabled, false);

    // Measure Balanced tools/list size
    const listBal = await app.mcp('tools/list');
    const balSize = JSON.stringify(listBal.data.result.tools).length;

    // Test long-line folding and raw: true bypass in Balanced mode
    const readFolded = await app.mcp('tools/call', { name: 'read_files', arguments: { path: 'src/long.js' } });
    assert.match(readFolded.data.result.content[0].text, /\[folded \d+ chars; pass raw: true to expand\]/);

    const readRaw = await app.mcp('tools/call', { name: 'read_files', arguments: { path: 'src/long.js', raw: true } });
    assert.ok(readRaw.data.result.content[0].text.includes('A'.repeat(1200)));

    // Test skeleton mode
    const readSkel = await app.mcp('tools/call', { name: 'read_files', arguments: { path: 'src/mod.js', mode: 'skeleton' } });
    const skelText = readSkel.data.result.content[0].text;
    assert.ok(skelText.includes('skeleton view'));
    assert.ok(skelText.includes('lines elided'));

    // Switch workspace to Economy mode via admin API
    const postEco = await app.admin('/api/backends/optimizer', {
      method: 'POST',
      body: { scope: 'workspace', budgetMode: 'economy' }
    });
    assert.equal(postEco.status, 200);
    assert.equal(postEco.data.optimizer.effective.budgetMode, 'economy');
    assert.equal(postEco.data.optimizer.effective.rereadDedup, true);

    // Verify compact schemas reduce tools/list byte size in Economy mode
    const listEco = await app.mcp('tools/list');
    const ecoSize = JSON.stringify(listEco.data.result.tools).length;
    assert.ok(ecoSize < balSize, `Expected Economy tools/list (${ecoSize}) < Balanced (${balSize})`);

    // Verify directory-grouped find_files in Economy mode
    const findEco = await app.mcp('tools/call', { name: 'find_files', arguments: { pattern: '*.js' } });
    assert.match(findEco.data.result.content[0].text, /src\/:\s*.*a\.js.*b\.js/);

    // Verify session re-read deduplication + force: true + edit invalidation
    const init = await app.mcp('initialize', { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'dedup-test', version: '1.0' } });
    const sid = init.headers.get('mcp-session-id');
    assert.ok(sid);

    const r1 = await app.mcp('tools/call', { name: 'read_files', arguments: { path: 'src/mod.js' } }, { sessionId: sid });
    assert.ok(r1.data.result.content[0].text.includes('computeAlpha'));

    // r1 already recorded (canonPath, 1, 17, full), so r2a (explicit range 1..17) hits readDedup immediately
    const r2a = await app.mcp('tools/call', { name: 'read_files', arguments: { path: 'src/mod.js', start_line: 1, end_line: 17 } }, { sessionId: sid });
    assert.match(r2a.data.result.content[0].text, /\[Unchanged since call #\d+/);

    // force: true bypasses dedup
    const rForce = await app.mcp('tools/call', { name: 'read_files', arguments: { path: 'src/mod.js', start_line: 1, end_line: 17, force: true } }, { sessionId: sid });
    assert.ok(rForce.data.result.content[0].text.includes('computeAlpha'));
    assert.doesNotMatch(rForce.data.result.content[0].text, /Unchanged since call/);

    // Verify execute_command compaction & raw_output: true bypass
    const noisyCmd = `node -e "for(let i=0;i<10;i++) console.log('repeated noisy status message line ok');"`;
    const cCompact = await app.mcp('tools/call', { name: 'execute_command', arguments: { command: noisyCmd } }, { sessionId: sid });
    assert.match(cCompact.data.result.content[0].text, /\[\.\.\. repeated 9 more times\]/);

    const cRaw = await app.mcp('tools/call', { name: 'execute_command', arguments: { command: noisyCmd, raw_output: true } }, { sessionId: sid });
    assert.doesNotMatch(cRaw.data.result.content[0].text, /repeated 9 more times/);

    // Verify savings accumulated in /api/backends/status
    const st2 = await app.admin('/api/backends/status');
    assert.ok(st2.data.optimizer.savings.savedTokens > 0, 'Expected positive savedTokens in optimizer status');
  });

  it('produces diffstat-first overflow and RLE git blame while preserving Secret Guard', async (t) => {
    if (!requireCapability(t, 'git')) return;
    const { dir: root } = createGitRepo(t, {
      'app.js': Array.from({ length: 12 }, (_, i) => `const v${i} = ${i};`).join('\n') + '\n',
      '.env': 'SECRET_API_TOKEN=super_secret_token_999999\n'
    });
    const reg = createTestRegistry(t, {
      dir: root,
      protectSecrets: true
    });

    // Test RLE git blame
    const blameRes = await reg.registry.callToolDetailed('git', { action: 'blame', path: 'app.js' });
    assert.match(blameRes.text, /\(Test User \d{4}-\d{2}-\d{2}\):/);
    assert.ok(blameRes.text.includes('  1| const v0 = 0;'));
    assert.ok(blameRes.text.includes('  12| const v11 = 11;'));

    // Modify app.js heavily (> 26KB) AND modify .env to verify diffstat overflow + Secret Guard
    fs.writeFileSync(path.join(root, 'app.js'), Array.from({ length: 600 }, (_, i) => `const updatedLineNumber_${i} = "${'Z'.repeat(50)}";`).join('\n') + '\n');
    fs.writeFileSync(path.join(root, '.env'), 'SECRET_API_TOKEN=super_secret_token_LEAKCHECK_88888\n');

    const diffRes = await reg.registry.callToolDetailed('git', { action: 'diff' });
    assert.ok(diffRes.text.includes('[Diffstat overview'));
    assert.ok(diffRes.text.includes('app.js'));
    assertNoSecretLeak(diffRes.text, ['super_secret_token_LEAKCHECK_88888', 'super_secret_token_999999']);
  });

  it('uses mocked ast-grep for AST outline and falls back cleanly to regex outline', async (t) => {
    const dir = createTempDir(t, 'rgmcp-ast-');
    const fileAbs = path.join(dir, 'sample.js');
    const src = 'function alpha() {\n  return 1;\n}\nclass Beta {\n  run() { return 2; }\n}\n';
    fs.writeFileSync(fileAbs, src);

    const mockDeps = {
      backends: {
        resolveServiceBinaryAsync: async (id) => (id === 'astGrep' ? '/mock/sg' : '')
      }
    };
    const mockJsonl = [
      JSON.stringify({ text: 'function alpha() {}', range: { start: { line: 0 }, end: { line: 2 } } }),
      JSON.stringify({ text: 'class Beta {}', range: { start: { line: 3 }, end: { line: 5 } } })
    ].join('\n');

    const ast = await extractAstOutlineAsync(fileAbs, src, mockDeps, {
      execFileFn: async () => ({ exitCode: 0, stdout: mockJsonl, stderr: '' })
    });
    assert.equal(ast.backend, 'ast-grep');
    assert.equal(ast.symbols.length, 2);
    assert.equal(ast.symbols[0], 'L1-L3: function alpha() {');
    assert.equal(ast.symbols[1], 'L4-L6: class Beta {');

    const skel = buildSkeletonContent(src + '\n'.repeat(20), fileAbs, ast.spans);
    assert.ok(skel.text.includes('1|function alpha() {'));

    // Fallback returns null when astGrep is missing
    const noAst = await extractAstOutlineAsync(fileAbs, src, { backends: { resolveServiceBinaryAsync: async () => '' } });
    assert.equal(noAst, null);
  });
});
