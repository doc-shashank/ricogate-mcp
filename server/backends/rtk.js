'use strict';

const fs = require('fs');
const path = require('path');
const { execFile } = require('child_process');
const { buildSafeChildEnv, HttpError } = require('../security');
const { findSystemBinaryAsync, isRegularFileAsync } = require('../tools/shared/process-resolver');
const { downloadHttpsBufferAsync } = require('./lsp/installer');

const RTK_RELEASES_API_URL = 'https://api.github.com/repos/rtk-ai/rtk/releases/latest';
const MAX_RTK_DOWNLOAD_BYTES = 80 * 1024 * 1024; // 80 MB

// Explicitly excludes `git` (handled by git.js with Secret Guard redaction),
// shell interpreters, and `rtk` itself.
const RTK_ELIGIBLE_BINARIES = new Set([
  'cargo', 'npm', 'pnpm', 'yarn', 'pytest', 'ruff', 'tsc',
  'docker', 'kubectl', 'go', 'eslint', 'vitest', 'jest',
  'playwright', 'gh', 'prisma', 'mypy', 'pyright'
]);

const SHELL_UNSAFE_FOR_RTK_RE = /[|><`\r\n]|&&|\|\||;|\$\(/;

function buildRtkEnv() {
  return {
    ...buildSafeChildEnv(),
    RTK_TELEMETRY_DISABLED: '1'
  };
}

function getManagedRtkDir(ricogateMcpHome) {
  return path.join(ricogateMcpHome, 'bin', 'rtk');
}

async function hasManagedRtkFilesAsync(ricogateMcpHome) {
  if (!ricogateMcpHome) return false;
  try {
    const entries = await fs.promises.readdir(getManagedRtkDir(ricogateMcpHome));
    return entries.length > 0;
  } catch {
    return false;
  }
}

async function findManagedRtkBinaryAsync(ricogateMcpHome) {
  if (!ricogateMcpHome) return '';
  const dir = getManagedRtkDir(ricogateMcpHome);
  const names = process.platform === 'win32' ? ['rtk.exe', 'rtk'] : ['rtk'];
  for (const name of names) {
    const direct = path.join(dir, name);
    if (await isRegularFileAsync(direct)) return direct;
  }
  try {
    const entries = await fs.promises.readdir(dir, { withFileTypes: true });
    for (const e of entries) {
      if (!e.isDirectory()) continue;
      for (const name of names) {
        const sub = path.join(dir, e.name, name);
        if (await isRegularFileAsync(sub)) return sub;
        const binSub = path.join(dir, e.name, 'bin', name);
        if (await isRegularFileAsync(binSub)) return binSub;
      }
    }
  } catch {}
  return '';
}

async function resolveRtkBinaryAsync({ ricogateMcpHome = '', customPath = '', projectRoot = '' } = {}) {
  const cleanCustom = String(customPath || '').trim();
  if (cleanCustom) {
    if (path.isAbsolute(cleanCustom) && (await isRegularFileAsync(cleanCustom))) {
      return { path: cleanCustom, source: 'custom', customPath: cleanCustom };
    }
    return { path: '', source: 'custom-missing', customPath: cleanCustom };
  }

  const managed = await findManagedRtkBinaryAsync(ricogateMcpHome);
  if (managed) {
    return { path: managed, source: 'managed', customPath: '' };
  }

  const fromPath = await findSystemBinaryAsync('rtk', projectRoot);
  if (fromPath) {
    return { path: fromPath, source: 'path', customPath: '' };
  }

  return { path: '', source: 'missing', customPath: '' };
}

function defaultExecFileAsync(bin, args, opts) {
  return new Promise((resolve) => {
    execFile(bin, args, opts, (err, stdout, stderr) => {
      resolve({
        err: err || null,
        exitCode: err ? (typeof err.code === 'number' ? err.code : -1) : 0,
        stdout: String(stdout || ''),
        stderr: String(stderr || '')
      });
    });
  });
}

async function probeRtkAsync({ ricogateMcpHome = '', customPath = '', projectRoot = '', execFileFn = defaultExecFileAsync } = {}) {
  const resolved = await resolveRtkBinaryAsync({ ricogateMcpHome, customPath, projectRoot });
  const managedPath = resolved.source === 'managed'
    ? resolved.path
    : await findManagedRtkBinaryAsync(ricogateMcpHome);
  const managedInstalled = Boolean(managedPath) || await hasManagedRtkFilesAsync(ricogateMcpHome);
  if (!resolved.path) {
    return {
      installed: false,
      source: resolved.source,
      path: '',
      managedInstalled,
      managedPath,
      version: '',
      error: resolved.source === 'custom-missing' ? `Custom RTK binary not found: ${resolved.customPath}` : ''
    };
  }
  const res = await execFileFn(resolved.path, ['--version'], {
    shell: false,
    timeout: 4000,
    windowsHide: true,
    maxBuffer: 256 * 1024,
    env: buildRtkEnv()
  });
  const firstLine = (res.stdout || res.stderr || '').split(/\r?\n/).map(l => l.trim()).find(Boolean) || '';
  if (res.exitCode !== 0) {
    return {
      installed: false,
      source: resolved.source,
      path: resolved.path,
      managedInstalled,
      managedPath,
      version: '',
      error: firstLine || (res.err && res.err.message) || `rtk --version exited with code ${res.exitCode}`
    };
  }
  return {
    installed: true,
    source: resolved.source,
    path: resolved.path,
    managedInstalled,
    managedPath,
    version: firstLine.slice(0, 100),
    error: ''
  };
}

/**
 * Safely wraps a shell:false argv array with RTK when eligible.
 * Never wraps custom absolute paths, git, shell interpreters, or when scope is shell_only.
 */
function tryWrapArgvWithRtk(rtkBin, argv, { scope = 'shell_and_presets', isPresetOrProfile = true } = {}) {
  if (!rtkBin || !Array.isArray(argv) || argv.length === 0) return null;
  if (isPresetOrProfile && scope !== 'shell_and_presets') return null;

  const rawBin = String(argv[0] || '').trim();
  if (!rawBin) return null;
  // Never wrap explicit/custom paths (e.g. C:\venv\Scripts\pytest.exe or ./bin/tsc)
  if (path.isAbsolute(rawBin) || rawBin.includes('/') || rawBin.includes('\\')) return null;

  const bare = rawBin.replace(/\.(?:exe|cmd|bat)$/i, '').toLowerCase();
  if (!RTK_ELIGIBLE_BINARIES.has(bare)) return null;

  return [rtkBin, ...argv];
}

/**
 * Checks whether a raw shell command string is safe for `rtk rewrite`.
 * Skips pipes, redirects, heredocs, subshells, and chained statements to avoid
 * Windows/PowerShell and stdin-piping regressions.
 */
function isShellCommandEligibleForRtkRewrite(command) {
  const cmd = String(command || '').trim();
  if (!cmd) return false;
  if (/^rtk(?:\.exe)?\b/i.test(cmd)) return false;
  if (SHELL_UNSAFE_FOR_RTK_RE.test(cmd)) return false;
  return true;
}

async function tryRewriteShellCommandWithRtkAsync(rtkBin, command, cwd, { execFileFn = defaultExecFileAsync } = {}) {
  if (!rtkBin || !isShellCommandEligibleForRtkRewrite(command)) return null;
  try {
    const res = await execFileFn(rtkBin, ['rewrite', String(command).trim()], {
      cwd,
      shell: false,
      timeout: 1500,
      windowsHide: true,
      maxBuffer: 256 * 1024,
      env: buildRtkEnv()
    });
    if (res.exitCode !== 0) return null;
    const rewritten = String(res.stdout || '').trim();
    if (!rewritten || /[\r\n]/.test(rewritten)) return null;
    if (rewritten === String(command).trim()) return null;
    // Quote absolute rtk binary path if rewrite returns bare `rtk ...`
    if (/^rtk\s+/.test(rewritten)) {
      const quotedBin = /\s/.test(rtkBin) ? `"${rtkBin}"` : rtkBin;
      return `${quotedBin} ${rewritten.slice(4)}`;
    }
    return rewritten;
  } catch {
    return null;
  }
}

/**
 * Validates archive entry paths against zip-slip / absolute-path traversal.
 * Throws HttpError(400) if any entry escapes destDir.
 */
function validateArchiveEntryPaths(entries, destDir) {
  const baseAbs = path.resolve(destDir);
  const basePrefix = baseAbs.endsWith(path.sep) ? baseAbs : baseAbs + path.sep;
  for (const rawEntry of (entries || [])) {
    const entry = String(rawEntry || '').trim();
    if (!entry) continue;
    if (entry.includes('\0')) {
      throw new HttpError(400, 'Archive contains invalid null-byte entry path');
    }
    if (path.isAbsolute(entry) || /^[A-Za-z]:/.test(entry) || entry.startsWith('/') || entry.startsWith('\\')) {
      throw new HttpError(400, `Archive contains unsafe absolute entry path: ${entry}`);
    }
    const normalized = entry.replace(/\\/g, '/');
    if (normalized.split('/').includes('..')) {
      throw new HttpError(400, `Archive contains path traversal entry: ${entry}`);
    }
    const resolved = path.resolve(baseAbs, normalized);
    const cmpResolved = process.platform === 'win32' ? resolved.toLowerCase() : resolved;
    const cmpBase = process.platform === 'win32' ? baseAbs.toLowerCase() : baseAbs;
    const cmpPrefix = process.platform === 'win32' ? basePrefix.toLowerCase() : basePrefix;
    if (cmpResolved !== cmpBase && !cmpResolved.startsWith(cmpPrefix)) {
      throw new HttpError(400, `Archive entry escapes target directory: ${entry}`);
    }
  }
}

function selectRtkReleaseAsset(assets, platform = process.platform, arch = process.arch) {
  if (!Array.isArray(assets) || !assets.length) return null;
  const targets = [];
  if (platform === 'win32') {
    targets.push(arch === 'arm64' ? 'aarch64-pc-windows-msvc' : 'x86_64-pc-windows-msvc');
  } else if (platform === 'darwin') {
    targets.push(arch === 'arm64' ? 'aarch64-apple-darwin' : 'x86_64-apple-darwin');
  } else {
    targets.push(arch === 'arm64' ? 'aarch64-unknown-linux-gnu' : 'x86_64-unknown-linux-gnu');
    targets.push(arch === 'arm64' ? 'aarch64-unknown-linux-musl' : 'x86_64-unknown-linux-musl');
  }
  for (const triple of targets) {
    const hit = assets.find(a => a && typeof a.name === 'string' && a.name.includes(triple) && /\.(?:zip|tar\.gz|tgz)$/i.test(a.name));
    if (hit) return hit;
  }
  return null;
}

async function extractRtkArchiveSafelyAsync(archivePath, destDir, assetName, execFileFn = defaultExecFileAsync) {
  const lower = String(assetName || archivePath).toLowerCase();
  if (lower.endsWith('.zip')) {
    if (process.platform === 'win32') {
      const listRes = await execFileFn('powershell.exe', [
        '-NoProfile', '-NonInteractive', '-Command',
        `Add-Type -AssemblyName System.IO.Compression.FileSystem; $z = [System.IO.Compression.ZipFile]::OpenRead('${archivePath.replace(/'/g, "''")}'); try { $z.Entries | ForEach-Object { $_.FullName } } finally { $z.Dispose() }`
      ], { shell: false, timeout: 30000, windowsHide: true, env: buildSafeChildEnv() });
      if (listRes.exitCode !== 0) {
        throw new Error(`Failed to inspect zip archive: ${listRes.stderr || listRes.stdout}`);
      }
      validateArchiveEntryPaths(listRes.stdout.split(/\r?\n/), destDir);
      const extRes = await execFileFn('powershell.exe', [
        '-NoProfile', '-NonInteractive', '-Command',
        `Expand-Archive -LiteralPath '${archivePath.replace(/'/g, "''")}' -DestinationPath '${destDir.replace(/'/g, "''")}' -Force`
      ], { shell: false, timeout: 60000, windowsHide: true, env: buildSafeChildEnv() });
      if (extRes.exitCode !== 0) {
        throw new Error(`Failed to extract zip archive: ${extRes.stderr || extRes.stdout}`);
      }
    } else {
      const listRes = await execFileFn('unzip', ['-Z1', archivePath], { shell: false, timeout: 30000, env: buildSafeChildEnv() });
      if (listRes.exitCode !== 0) {
        throw new Error(`Failed to inspect zip archive: ${listRes.stderr || listRes.stdout}`);
      }
      validateArchiveEntryPaths(listRes.stdout.split(/\r?\n/), destDir);
      const extRes = await execFileFn('unzip', ['-o', archivePath, '-d', destDir], { shell: false, timeout: 60000, env: buildSafeChildEnv() });
      if (extRes.exitCode !== 0) {
        throw new Error(`Failed to extract zip archive: ${extRes.stderr || extRes.stdout}`);
      }
    }
    return;
  }

  if (lower.endsWith('.tar.gz') || lower.endsWith('.tgz')) {
    const listRes = await execFileFn('tar', ['-tzf', archivePath], { shell: false, timeout: 30000, windowsHide: true, env: buildSafeChildEnv() });
    if (listRes.exitCode !== 0) {
      throw new Error(`Failed to inspect tar archive: ${listRes.stderr || listRes.stdout}`);
    }
    validateArchiveEntryPaths(listRes.stdout.split(/\r?\n/), destDir);
    const extRes = await execFileFn('tar', ['-xzf', archivePath, '-C', destDir], { shell: false, timeout: 60000, windowsHide: true, env: buildSafeChildEnv() });
    if (extRes.exitCode !== 0) {
      throw new Error(`Failed to extract tar archive: ${extRes.stderr || extRes.stdout}`);
    }
    return;
  }

  throw new Error(`Unsupported RTK archive format: ${assetName}`);
}

function createRtkInstaller({
  ricogateMcpHome,
  onLog = () => {},
  scheduleDashboardPush = () => {},
  downloadBufferFn = downloadHttpsBufferAsync,
  execFileFn = defaultExecFileAsync
}) {
  let state = { installing: false, progress: '', error: '', startedAt: 0 };

  function getInstallState() {
    return { ...state };
  }

  function setProgress(msg) {
    state.progress = String(msg || '').slice(0, 140);
    scheduleDashboardPush('backends');
  }

  async function installAsync() {
    if (state.installing) {
      throw new HttpError(409, 'RTK installation is already in progress');
    }
    state = { installing: true, progress: 'Checking latest RTK release…', error: '', startedAt: Date.now() };
    scheduleDashboardPush('backends');
    const managedDir = getManagedRtkDir(ricogateMcpHome);
    let tmpArchive = '';
    try {
      const metaBuf = await downloadBufferFn(RTK_RELEASES_API_URL, {
        maxBytes: 2 * 1024 * 1024,
        headers: { Accept: 'application/vnd.github+json' }
      });
      const release = JSON.parse(metaBuf.toString('utf8'));
      const asset = selectRtkReleaseAsset(release?.assets || []);
      if (!asset || !asset.browser_download_url) {
        throw new Error(`No prebuilt RTK release asset found for ${process.platform}/${process.arch}`);
      }
      setProgress(`Downloading ${asset.name}…`);
      const archiveBuf = await downloadBufferFn(asset.browser_download_url, {
        maxBytes: MAX_RTK_DOWNLOAD_BYTES
      });

      await fs.promises.rm(managedDir, { recursive: true, force: true }).catch(() => {});
      await fs.promises.mkdir(managedDir, { recursive: true });
      tmpArchive = path.join(managedDir, `_download_${process.pid}_${Date.now()}_${path.basename(asset.name)}`);
      await fs.promises.writeFile(tmpArchive, archiveBuf);

      setProgress('Extracting RTK binary…');
      await extractRtkArchiveSafelyAsync(tmpArchive, managedDir, asset.name, execFileFn);
      await fs.promises.unlink(tmpArchive).catch(() => {});
      tmpArchive = '';

      const binPath = await findManagedRtkBinaryAsync(ricogateMcpHome);
      if (!binPath) {
        throw new Error('RTK binary not found after extracting release archive');
      }
      if (process.platform !== 'win32') {
        await fs.promises.chmod(binPath, 0o755).catch(() => {});
      }

      setProgress('Verifying rtk --version…');
      const probe = await probeRtkAsync({ ricogateMcpHome, execFileFn });
      if (!probe.installed) {
        throw new Error(probe.error || 'Installed RTK binary failed --version check');
      }

      state = { installing: false, progress: '', error: '', startedAt: 0 };
      onLog('info', `Installed managed RTK (${probe.version || 'ok'}) at ${binPath}`);
      scheduleDashboardPush('backends');
      return probe;
    } catch (err) {
      if (tmpArchive) await fs.promises.unlink(tmpArchive).catch(() => {});
      state = { installing: false, progress: '', error: err.message || String(err), startedAt: 0 };
      onLog('error', `RTK install failed: ${state.error}`);
      scheduleDashboardPush('backends');
      throw err;
    }
  }

  async function uninstallAsync() {
    if (state.installing) {
      throw new HttpError(409, 'Cannot uninstall RTK while installation is in progress');
    }
    const managedDir = getManagedRtkDir(ricogateMcpHome);
    await fs.promises.rm(managedDir, { recursive: true, force: true });
    state = { installing: false, progress: '', error: '', startedAt: 0 };
    onLog('info', 'Removed managed RTK binary');
    scheduleDashboardPush('backends');
    return { removed: true };
  }

  return {
    getInstallState,
    installAsync,
    uninstallAsync
  };
}

module.exports = {
  RTK_RELEASES_API_URL,
  RTK_ELIGIBLE_BINARIES,
  buildRtkEnv,
  getManagedRtkDir,
  findManagedRtkBinaryAsync,
  resolveRtkBinaryAsync,
  probeRtkAsync,
  tryWrapArgvWithRtk,
  isShellCommandEligibleForRtkRewrite,
  tryRewriteShellCommandWithRtkAsync,
  validateArchiveEntryPaths,
  selectRtkReleaseAsset,
  createRtkInstaller
};
