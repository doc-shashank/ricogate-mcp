'use strict';

const fs = require('fs');
const path = require('path');
const https = require('https');
const zlib = require('zlib');
const { spawn } = require('child_process');
const { buildSafeChildEnv, HttpError } = require('../../security');
const {
  findSystemBinaryAsync,
  resolveWin32PresetSpawn,
  isRegularFileAsync
} = require('../../tools/shared/process-resolver');
const { getLspSpecById } = require('./catalog');

const MAX_DOWNLOAD_BYTES = 120 * 1024 * 1024; // 120 MB

function getManagedDir(ricogateMcpHome, langId) {
  return path.join(ricogateMcpHome, 'lsp', String(langId || '').toLowerCase());
}

async function hasManagedFilesAsync(ricogateMcpHome, spec) {
  if (!ricogateMcpHome || !spec || !spec.id) return false;
  const dir = getManagedDir(ricogateMcpHome, spec.id);
  try {
    const entries = await fs.promises.readdir(dir);
    return entries.length > 0;
  } catch {
    return false;
  }
}

async function findManagedBinaryAsync(ricogateMcpHome, spec) {
  if (!spec || !spec.installStrategy) return '';
  const dir = getManagedDir(ricogateMcpHome, spec.id);
  const binName = spec.installStrategy.binName || spec.binCandidates[0];
  const exts = process.platform === 'win32' ? ['.exe', '.cmd', '.bat', ''] : [''];
  const subdirs = [
    dir,
    path.join(dir, 'node_modules', '.bin'),
    path.join(dir, 'bin')
  ];
  for (const sub of subdirs) {
    for (const ext of exts) {
      const cand = path.join(sub, binName + ext);
      if (await isRegularFileAsync(cand)) return cand;
    }
  }
  // Check 1-level extracted archive directory (e.g. clangd_18.1.3/bin/clangd)
  try {
    const entries = await fs.promises.readdir(dir, { withFileTypes: true });
    for (const e of entries) {
      if (!e.isDirectory()) continue;
      for (const ext of exts) {
        const cand1 = path.join(dir, e.name, 'bin', binName + ext);
        if (await isRegularFileAsync(cand1)) return cand1;
        const cand2 = path.join(dir, e.name, binName + ext);
        if (await isRegularFileAsync(cand2)) return cand2;
      }
    }
  } catch {}
  return '';
}

async function resolveLspBinaryAsync(ricogateMcpHome, backendStore, spec, projectRoot = '') {
  if (!spec) return { path: '', args: [], source: 'missing' };
  const override = backendStore?.getState?.()?.lsp?.servers?.[spec.id] || null;
  const customPath = (override && override.customPath) ? override.customPath.trim() : '';
  const effectiveArgs = (override && Array.isArray(override.args) && override.args.length)
    ? override.args
    : (spec.defaultArgs || []);

  // 1. Custom attached path
  if (customPath) {
    if (path.isAbsolute(customPath) && (await isRegularFileAsync(customPath))) {
      return { path: customPath, args: effectiveArgs, source: 'custom' };
    }
    return { path: '', args: effectiveArgs, source: 'custom-missing', customPath };
  }

  // 1b. Custom LSP entry whose command is an absolute path
  if (spec.custom && spec.binCandidates[0] && path.isAbsolute(spec.binCandidates[0])) {
    if (await isRegularFileAsync(spec.binCandidates[0])) {
      return { path: spec.binCandidates[0], args: effectiveArgs, source: 'custom' };
    }
    return { path: '', args: effectiveArgs, source: 'missing' };
  }

  // 2. Managed install in ~/.ricogate-mcp/lsp/<id>/
  const managed = await findManagedBinaryAsync(ricogateMcpHome, spec);
  if (managed) {
    return { path: managed, args: effectiveArgs, source: 'managed' };
  }

  // 3. System PATH detection (with CWD/projectRoot hijack protection)
  for (const cand of (spec.binCandidates || [])) {
    const found = await findSystemBinaryAsync(cand, projectRoot);
    if (found) {
      return { path: found, args: effectiveArgs, source: 'path' };
    }
  }
  return { path: '', args: effectiveArgs, source: 'missing' };
}

function runInstallerProcessAsync(bin, args, { cwd, env, timeoutMs = 300_000, onProgress = () => {} }) {
  return new Promise((resolve, reject) => {
    resolveWin32PresetSpawn(bin, args, cwd).then((spec) => {
      const child = spawn(spec.file, spec.args, {
        cwd,
        env: env || buildSafeChildEnv(),
        shell: false,
        windowsHide: true,
        windowsVerbatimArguments: !!spec.windowsVerbatimArguments
      });
      let output = '';
      const push = (d) => {
        const s = d.toString();
        output = (output + s).slice(-16_000);
        const lastLine = s.split(/\r?\n/).map(l => l.trim()).filter(Boolean).pop();
        if (lastLine) onProgress(lastLine.slice(0, 120));
      };
      child.stdout.on('data', push);
      child.stderr.on('data', push);
      const timer = setTimeout(() => {
        try { child.kill(); } catch {}
        reject(new Error('LSP installation timed out'));
      }, timeoutMs);
      if (typeof timer.unref === 'function') timer.unref();
      child.on('error', (err) => {
        clearTimeout(timer);
        reject(new Error(`Failed to launch "${bin}": ${err.message}`));
      });
      child.on('close', (code) => {
        clearTimeout(timer);
        if (code === 0) resolve(output);
        else reject(new Error(`Installer exited with code ${code}: ${output.trim().slice(-400)}`));
      });
    }).catch(reject);
  });
}

function downloadHttpsBufferAsync(url, { maxBytes = MAX_DOWNLOAD_BYTES, redirectDepth = 0, headers = {} } = {}) {
  if (redirectDepth > 5) return Promise.reject(new Error('Too many redirects'));
  return new Promise((resolve, reject) => {
    let parsed;
    try { parsed = new URL(url); } catch { return reject(new Error('Invalid download URL')); }
    if (parsed.protocol !== 'https:') return reject(new Error('Only https:// downloads are allowed'));
    const req = https.get(url, {
      headers: { 'User-Agent': 'Ricogate-MCP/0.0.30', ...headers },
      timeout: 60_000
    }, (res) => {
      if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
        res.resume();
        const nextUrl = new URL(res.headers.location, url).toString();
        return downloadHttpsBufferAsync(nextUrl, { maxBytes, redirectDepth: redirectDepth + 1, headers }).then(resolve, reject);
      }
      if (res.statusCode !== 200) {
        res.resume();
        return reject(new Error(`Download failed with HTTP ${res.statusCode}`));
      }
      const chunks = [];
      let total = 0;
      res.on('data', (d) => {
        const buf = Buffer.isBuffer(d) ? d : Buffer.from(d);
        total += buf.length;
        if (total > maxBytes) {
          req.destroy();
          return reject(new Error('Download exceeded maximum allowed size'));
        }
        chunks.push(buf);
      });
      res.on('end', () => resolve(Buffer.concat(chunks, total)));
      res.on('error', reject);
    });
    req.on('timeout', () => { req.destroy(); reject(new Error('Download timed out')); });
    req.on('error', reject);
  });
}

function resolveRustAnalyzerAssetName() {
  const plat = process.platform;
  const arch = process.arch;
  if (plat === 'win32') {
    if (arch === 'arm64') return 'rust-analyzer-aarch64-pc-windows-msvc.zip';
    return 'rust-analyzer-x86_64-pc-windows-msvc.zip';
  }
  if (plat === 'darwin') {
    return arch === 'arm64' ? 'rust-analyzer-aarch64-apple-darwin.gz' : 'rust-analyzer-x86_64-apple-darwin.gz';
  }
  return arch === 'arm64' ? 'rust-analyzer-aarch64-unknown-linux-gnu.gz' : 'rust-analyzer-x86_64-unknown-linux-gnu.gz';
}

function resolveClangdAssetPrefix() {
  const plat = process.platform;
  if (plat === 'win32') return 'clangd-windows-';
  if (plat === 'darwin') return 'clangd-mac-';
  return 'clangd-linux-';
}

async function extractZipAsync(zipPath, destDir) {
  if (process.platform === 'win32') {
    await runInstallerProcessAsync(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-Command', `Expand-Archive -LiteralPath '${zipPath.replace(/'/g, "''")}' -DestinationPath '${destDir.replace(/'/g, "''")}' -Force`],
      { cwd: destDir, timeoutMs: 120_000 }
    );
  } else {
    await runInstallerProcessAsync('unzip', ['-o', zipPath, '-d', destDir], { cwd: destDir, timeoutMs: 120_000 });
  }
}

function createLspInstaller({ ricogateMcpHome, backendStore, onLog = () => {}, scheduleDashboardPush = () => {} }) {
  const activeInstalls = new Map(); // langId -> { installing, progress, error, startedAt }

  function getInstallState(langId) {
    return activeInstalls.get(langId) || { installing: false, progress: '', error: '' };
  }

  function setProgress(langId, progress) {
    const cur = activeInstalls.get(langId);
    if (cur) {
      cur.progress = String(progress || '').slice(0, 140);
      scheduleDashboardPush('backends');
    }
  }

  async function installAsync(langId) {
    const spec = getLspSpecById(backendStore, langId);
    if (!spec || !spec.installStrategy) {
      throw new HttpError(400, `Language server "${langId}" does not support managed download (use Attach Custom Path instead).`);
    }
    const existing = activeInstalls.get(spec.id);
    if (existing && existing.installing) {
      throw new HttpError(409, `Installation of "${spec.name}" is already in progress.`);
    }

    const dir = getManagedDir(ricogateMcpHome, spec.id);
    const strat = spec.installStrategy;
    activeInstalls.set(spec.id, { installing: true, progress: 'Preparing managed directory…', error: '', startedAt: Date.now() });
    scheduleDashboardPush('backends');

    try {
      await fs.promises.mkdir(dir, { recursive: true });
      const env = buildSafeChildEnv();

      if (strat.kind === 'npm') {
        const npmBin = await findSystemBinaryAsync('npm', '');
        if (!npmBin) throw new Error('npm was not found on PATH — install Node.js/npm or attach a custom binary path.');
        setProgress(spec.id, `Installing ${strat.packages.join(', ')} via npm…`);
        await runInstallerProcessAsync(
          npmBin,
          ['install', '--prefix', dir, '--no-audit', '--no-fund', ...strat.packages],
          { cwd: dir, env, onProgress: (line) => setProgress(spec.id, line) }
        );
      } else if (strat.kind === 'dotnet-tool') {
        const dotnetBin = await findSystemBinaryAsync('dotnet', '');
        if (!dotnetBin) throw new Error('dotnet CLI was not found on PATH — install .NET SDK or attach a custom binary path.');
        setProgress(spec.id, `Installing ${strat.packageName} via dotnet tool…`);
        await runInstallerProcessAsync(
          dotnetBin,
          ['tool', 'install', '--tool-path', dir, strat.packageName],
          { cwd: dir, env, onProgress: (line) => setProgress(spec.id, line) }
        );
      } else if (strat.kind === 'go-install') {
        const goBin = await findSystemBinaryAsync('go', '');
        if (!goBin) throw new Error('go CLI was not found on PATH — install Go or attach a custom binary path.');
        setProgress(spec.id, `Installing ${strat.modulePath} via go install…`);
        await runInstallerProcessAsync(
          goBin,
          ['install', strat.modulePath],
          { cwd: dir, env: { ...env, GOBIN: dir }, onProgress: (line) => setProgress(spec.id, line) }
        );
      } else if (strat.kind === 'github-rust-analyzer') {
        const assetName = resolveRustAnalyzerAssetName();
        const url = `https://github.com/rust-lang/rust-analyzer/releases/latest/download/${assetName}`;
        setProgress(spec.id, `Downloading ${assetName}…`);
        const buf = await downloadHttpsBufferAsync(url);
        if (assetName.endsWith('.zip')) {
          const zipFile = path.join(dir, assetName);
          await fs.promises.writeFile(zipFile, buf);
          setProgress(spec.id, 'Extracting rust-analyzer…');
          await extractZipAsync(zipFile, dir);
          try { await fs.promises.unlink(zipFile); } catch {}
        } else {
          setProgress(spec.id, 'Decompressing rust-analyzer…');
          const binBuf = await new Promise((res, rej) => zlib.gunzip(buf, (e, out) => e ? rej(e) : res(out)));
          const outPath = path.join(dir, 'rust-analyzer');
          await fs.promises.writeFile(outPath, binBuf, { mode: 0o755 });
        }
      } else if (strat.kind === 'github-clangd') {
        setProgress(spec.id, 'Fetching latest clangd release metadata…');
        const metaBuf = await downloadHttpsBufferAsync('https://api.github.com/repos/clangd/clangd/releases/latest', {
          headers: { Accept: 'application/vnd.github+json' }
        });
        const release = JSON.parse(metaBuf.toString('utf8'));
        const prefix = resolveClangdAssetPrefix();
        const asset = (Array.isArray(release.assets) ? release.assets : [])
          .find(a => a && typeof a.name === 'string' && a.name.startsWith(prefix) && a.name.endsWith('.zip'));
        if (!asset || !asset.browser_download_url) {
          throw new Error(`No matching clangd release archive found for ${process.platform}`);
        }
        setProgress(spec.id, `Downloading ${asset.name}…`);
        const buf = await downloadHttpsBufferAsync(asset.browser_download_url);
        const zipFile = path.join(dir, asset.name);
        await fs.promises.writeFile(zipFile, buf);
        setProgress(spec.id, 'Extracting clangd…');
        await extractZipAsync(zipFile, dir);
        try { await fs.promises.unlink(zipFile); } catch {}
      } else {
        throw new Error(`Unsupported install strategy: ${strat.kind}`);
      }

      const binPath = await findManagedBinaryAsync(ricogateMcpHome, spec);
      if (!binPath) {
        throw new Error(`Install completed but executable "${strat.binName}" was not found in ${dir}`);
      }
      activeInstalls.set(spec.id, { installing: false, progress: 'Installed', error: '' });
      onLog('ok', `Installed managed LSP "${spec.name}" at ${binPath}`);
      scheduleDashboardPush('backends');
      return { installed: true, path: binPath };
    } catch (err) {
      activeInstalls.set(spec.id, { installing: false, progress: '', error: err.message });
      onLog('error', `LSP install failed for "${spec.name}": ${err.message}`);
      scheduleDashboardPush('backends');
      throw new HttpError(500, `Failed to install ${spec.name}: ${err.message}`);
    }
  }

  async function uninstallAsync(langId) {
    const spec = getLspSpecById(backendStore, langId);
    if (!spec) throw new HttpError(404, `Unknown LSP server: ${langId}`);
    const dir = getManagedDir(ricogateMcpHome, spec.id);
    await fs.promises.rm(dir, { recursive: true, force: true });
    activeInstalls.delete(spec.id);
    scheduleDashboardPush('backends');
    return { removed: true };
  }

  return {
    getInstallState,
    installAsync,
    uninstallAsync,
    hasManagedFilesAsync: (spec) => hasManagedFilesAsync(ricogateMcpHome, spec),
    findManagedBinaryAsync: (spec) => findManagedBinaryAsync(ricogateMcpHome, spec),
    resolveLspBinaryAsync: (spec, projectRoot) => resolveLspBinaryAsync(ricogateMcpHome, backendStore, spec, projectRoot)
  };
}

module.exports = {
  getManagedDir,
  hasManagedFilesAsync,
  findManagedBinaryAsync,
  resolveLspBinaryAsync,
  createLspInstaller
};
