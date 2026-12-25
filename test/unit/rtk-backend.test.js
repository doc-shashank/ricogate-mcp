'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const {
  buildRtkEnv,
  getManagedRtkDir,
  resolveRtkBinaryAsync,
  probeRtkAsync,
  tryWrapArgvWithRtk,
  isShellCommandEligibleForRtkRewrite,
  tryRewriteShellCommandWithRtkAsync,
  validateArchiveEntryPaths,
  selectRtkReleaseAsset
} = require('../../server/backends/rtk');
const { createTempDir } = require('../helpers/workspace');

describe('RTK optional backend plugin', () => {
  it('injects RTK_TELEMETRY_DISABLED=1 into spawned RTK env', () => {
    const env = buildRtkEnv();
    assert.equal(env.RTK_TELEMETRY_DISABLED, '1');
  });

  it('resolves RTK binary with priority custom -> managed -> PATH', async (t) => {
    const home = createTempDir(t, 'rtk-home-');
    const customDir = createTempDir(t, 'rtk-custom-');
    const binName = process.platform === 'win32' ? 'rtk.exe' : 'rtk';

    const managedDir = getManagedRtkDir(home);
    fs.mkdirSync(managedDir, { recursive: true });
    const managedBin = path.join(managedDir, binName);
    fs.writeFileSync(managedBin, 'stub');

    const customBin = path.join(customDir, binName);
    fs.writeFileSync(customBin, 'stub');

    const r1 = await resolveRtkBinaryAsync({ ricogateMcpHome: home, customPath: customBin });
    assert.equal(r1.source, 'custom');
    assert.equal(r1.path, customBin);

    const r2 = await resolveRtkBinaryAsync({ ricogateMcpHome: home, customPath: '' });
    assert.equal(r2.source, 'managed');
    assert.equal(r2.path, managedBin);

    const r3 = await resolveRtkBinaryAsync({ ricogateMcpHome: home, customPath: path.join(customDir, 'does-not-exist') });
    assert.equal(r3.source, 'custom-missing');
    assert.equal(r3.path, '');
  });

  it('probes RTK binary version with RTK_TELEMETRY_DISABLED=1', async (t) => {
    const home = createTempDir(t, 'rtk-probe-');
    const binName = process.platform === 'win32' ? 'rtk.exe' : 'rtk';
    const managedDir = getManagedRtkDir(home);
    fs.mkdirSync(managedDir, { recursive: true });
    const managedBin = path.join(managedDir, binName);
    fs.writeFileSync(managedBin, 'stub');

    let capturedOpts = null;
    const probe = await probeRtkAsync({
      ricogateMcpHome: home,
      execFileFn: async (bin, args, opts) => {
        capturedOpts = { bin, args, opts };
        return { exitCode: 0, stdout: 'rtk 0.24.0\n', stderr: '' };
      }
    });
    assert.equal(probe.installed, true);
    assert.equal(probe.source, 'managed');
    assert.equal(probe.version, 'rtk 0.24.0');
    assert.deepEqual(capturedOpts.args, ['--version']);
    assert.equal(capturedOpts.opts.shell, false);
    assert.equal(capturedOpts.opts.env.RTK_TELEMETRY_DISABLED, '1');
  });

  it('safely wraps only allowlisted bare argv binaries and preserves shell:false safety', () => {
    const rtkBin = '/opt/bin/rtk';
    assert.deepEqual(tryWrapArgvWithRtk(rtkBin, ['cargo', 'test'], { scope: 'shell_and_presets' }), [rtkBin, 'cargo', 'test']);
    assert.deepEqual(tryWrapArgvWithRtk(rtkBin, ['npm.cmd', 'test'], { scope: 'shell_and_presets' }), [rtkBin, 'npm.cmd', 'test']);
    // Respects shell_only scope
    assert.equal(tryWrapArgvWithRtk(rtkBin, ['cargo', 'test'], { scope: 'shell_only', isPresetOrProfile: true }), null);
    // Explicitly blocks git (handled by git.js with Secret Guard), shells, and custom absolute paths
    assert.equal(tryWrapArgvWithRtk(rtkBin, ['git', 'diff'], { scope: 'shell_and_presets' }), null);
    assert.equal(tryWrapArgvWithRtk(rtkBin, ['bash', '-c', 'echo hi'], { scope: 'shell_and_presets' }), null);
    assert.equal(tryWrapArgvWithRtk(rtkBin, ['C:\\venv\\Scripts\\pytest.exe', '-q'], { scope: 'shell_and_presets' }), null);
    assert.equal(tryWrapArgvWithRtk(rtkBin, ['./node_modules/.bin/vitest'], { scope: 'shell_and_presets' }), null);
    assert.equal(tryWrapArgvWithRtk(rtkBin, ['rtk', 'cargo', 'test'], { scope: 'shell_and_presets' }), null);
  });

  it('rejects pipes, redirects, and chained shell commands in rtk rewrite and falls back on non-zero exit', async () => {
    assert.equal(isShellCommandEligibleForRtkRewrite('cargo test'), true);
    assert.equal(isShellCommandEligibleForRtkRewrite('rtk cargo test'), false);
    assert.equal(isShellCommandEligibleForRtkRewrite('cargo test | grep fail'), false);
    assert.equal(isShellCommandEligibleForRtkRewrite('cargo test > out.txt'), false);
    assert.equal(isShellCommandEligibleForRtkRewrite('npm test && echo done'), false);
    assert.equal(isShellCommandEligibleForRtkRewrite('npm test; echo done'), false);

    const ok = await tryRewriteShellCommandWithRtkAsync('/bin/rtk', 'cargo test', process.cwd(), {
      execFileFn: async () => ({ exitCode: 0, stdout: 'rtk cargo test\n', stderr: '' })
    });
    assert.equal(ok, '/bin/rtk cargo test');

    const fail = await tryRewriteShellCommandWithRtkAsync('/bin/rtk', 'echo hello', process.cwd(), {
      execFileFn: async () => ({ exitCode: 1, stdout: '', stderr: 'unsupported' })
    });
    assert.equal(fail, null);
  });

  it('rejects zip-slip and absolute archive paths during managed extraction validation', (t) => {
    const dest = createTempDir(t, 'rtk-dest-');
    assert.doesNotThrow(() => validateArchiveEntryPaths(['rtk.exe', 'rtk-0.24/rtk'], dest));
    assert.throws(() => validateArchiveEntryPaths(['../evil.exe'], dest), /traversal/i);
    assert.throws(() => validateArchiveEntryPaths(['foo/../../evil.exe'], dest), /traversal/i);
    assert.throws(() => validateArchiveEntryPaths(['/etc/passwd'], dest), /absolute/i);
    assert.throws(() => validateArchiveEntryPaths(['C:\\Windows\\evil.exe'], dest), /absolute/i);
  });

  it('selects matching platform/arch GitHub release assets', () => {
    const assets = [
      { name: 'rtk-x86_64-pc-windows-msvc.zip', browser_download_url: 'https://example.com/win.zip' },
      { name: 'rtk-aarch64-apple-darwin.tar.gz', browser_download_url: 'https://example.com/mac.tar.gz' },
      { name: 'rtk-x86_64-unknown-linux-gnu.tar.gz', browser_download_url: 'https://example.com/lin.tar.gz' }
    ];
    assert.equal(selectRtkReleaseAsset(assets, 'win32', 'x64')?.name, 'rtk-x86_64-pc-windows-msvc.zip');
    assert.equal(selectRtkReleaseAsset(assets, 'darwin', 'arm64')?.name, 'rtk-aarch64-apple-darwin.tar.gz');
    assert.equal(selectRtkReleaseAsset(assets, 'linux', 'x64')?.name, 'rtk-x86_64-unknown-linux-gnu.tar.gz');
  });
});
