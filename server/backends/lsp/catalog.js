'use strict';

const fs = require('fs');
const path = require('path');

const BUILT_IN_LSP_CATALOG = Object.freeze([
  Object.freeze({
    id: 'typescript',
    name: 'TypeScript / JS',
    description: 'Type checking, go-to-definition, references, and hover for TS/JS projects.',
    binCandidates: ['typescript-language-server'],
    defaultArgs: ['--stdio'],
    extensions: ['.ts', '.tsx', '.js', '.jsx', '.mjs', '.cjs', '.mts', '.cts'],
    rootMarkers: ['tsconfig.json', 'jsconfig.json', 'package.json'],
    languageIdByExt: {
      '.ts': 'typescript', '.mts': 'typescript', '.cts': 'typescript', '.tsx': 'typescriptreact',
      '.js': 'javascript', '.mjs': 'javascript', '.cjs': 'javascript', '.jsx': 'javascriptreact'
    },
    installStrategy: { kind: 'npm', packages: ['typescript', 'typescript-language-server'], binName: 'typescript-language-server' }
  }),
  Object.freeze({
    id: 'python',
    name: 'Python',
    description: 'Static type analysis, diagnostics, and symbol navigation via Pyright.',
    binCandidates: ['pyright-langserver', 'basedpyright-langserver'],
    defaultArgs: ['--stdio'],
    extensions: ['.py', '.pyi'],
    rootMarkers: ['pyproject.toml', 'pyrightconfig.json', 'setup.py', 'requirements.txt'],
    languageIdByExt: { '.py': 'python', '.pyi': 'python' },
    installStrategy: { kind: 'npm', packages: ['pyright'], binName: 'pyright-langserver' }
  }),
  Object.freeze({
    id: 'rust',
    name: 'Rust',
    description: 'Full rust-analyzer semantic diagnostics, definitions, references, and hover.',
    binCandidates: ['rust-analyzer'],
    defaultArgs: [],
    extensions: ['.rs'],
    rootMarkers: ['Cargo.toml'],
    languageIdByExt: { '.rs': 'rust' },
    installStrategy: { kind: 'github-rust-analyzer', binName: 'rust-analyzer' }
  }),
  Object.freeze({
    id: 'csharp',
    name: 'C# / .NET',
    description: 'C# language diagnostics and semantic navigation via csharp-ls.',
    binCandidates: ['csharp-ls'],
    defaultArgs: [],
    extensions: ['.cs'],
    rootMarkers: ['.sln', '.csproj'],
    languageIdByExt: { '.cs': 'csharp' },
    installStrategy: { kind: 'dotnet-tool', packageName: 'csharp-ls', binName: 'csharp-ls' }
  }),
  Object.freeze({
    id: 'go',
    name: 'Go',
    description: 'Official Go language server (gopls) for diagnostics and navigation.',
    binCandidates: ['gopls'],
    defaultArgs: [],
    extensions: ['.go'],
    rootMarkers: ['go.mod', 'go.work'],
    languageIdByExt: { '.go': 'go' },
    installStrategy: { kind: 'go-install', modulePath: 'golang.org/x/tools/gopls@latest', binName: 'gopls' }
  }),
  Object.freeze({
    id: 'clangd',
    name: 'C / C++',
    description: 'LLVM clangd server for C/C++ diagnostics, definitions, and references.',
    binCandidates: ['clangd'],
    defaultArgs: ['--background-index'],
    extensions: ['.c', '.h', '.cpp', '.hpp', '.cc', '.cxx', '.hh'],
    rootMarkers: ['compile_commands.json', 'CMakeLists.txt', 'Makefile'],
    languageIdByExt: { '.c': 'c', '.h': 'c', '.cpp': 'cpp', '.hpp': 'cpp', '.cc': 'cpp', '.cxx': 'cpp', '.hh': 'cpp' },
    installStrategy: { kind: 'github-clangd', binName: 'clangd' }
  })
]);

function getAllLspSpecs(backendStore) {
  const custom = backendStore?.getState?.()?.lsp?.customServers || [];
  const customSpecs = custom.map(c => ({
    id: c.id,
    name: c.name,
    description: `Custom LSP server (${c.command})`,
    binCandidates: [c.command],
    defaultArgs: Array.isArray(c.args) ? c.args : [],
    extensions: Array.isArray(c.extensions) ? c.extensions : [],
    rootMarkers: Array.isArray(c.rootMarkers) ? c.rootMarkers : [],
    languageIdByExt: {},
    installStrategy: null,
    custom: true
  }));
  return [...BUILT_IN_LSP_CATALOG, ...customSpecs];
}

function getLspSpecById(backendStore, langId) {
  const id = String(langId || '').trim().toLowerCase();
  return getAllLspSpecs(backendStore).find(s => s.id === id) || null;
}

function resolveLanguageIdForFile(spec, filePath) {
  const ext = path.extname(String(filePath || '')).toLowerCase();
  if (spec && spec.languageIdByExt && spec.languageIdByExt[ext]) {
    return spec.languageIdByExt[ext];
  }
  return spec ? spec.id : (ext.replace(/^\./, '') || 'plaintext');
}

function findMatchingEnabledServer(backendStore, enabledServers, filePath, explicitLanguage = '') {
  const enabled = new Set((Array.isArray(enabledServers) ? enabledServers : []).map(s => String(s).toLowerCase()));
  if (!enabled.size) return null;
  const all = getAllLspSpecs(backendStore).filter(s => enabled.has(s.id));
  if (explicitLanguage) {
    const wanted = String(explicitLanguage).trim().toLowerCase();
    const direct = all.find(s => s.id === wanted);
    if (direct) return direct;
  }
  if (!filePath) return all[0] || null;
  const ext = path.extname(String(filePath)).toLowerCase();
  if (!ext) return null;
  return all.find(s => Array.isArray(s.extensions) && s.extensions.includes(ext)) || null;
}

async function detectWorkspaceLanguagesAsync(projectRoot, backendStore) {
  if (!projectRoot) return [];
  const detected = new Set();
  const specs = getAllLspSpecs(backendStore);
  let topEntries = [];
  try {
    topEntries = await fs.promises.readdir(projectRoot, { withFileTypes: true });
  } catch {
    return [];
  }
  const fileNames = new Set();
  const exts = new Set();
  const subDirs = [];
  for (const e of topEntries) {
    if (e.isFile()) {
      fileNames.add(e.name);
      const ext = path.extname(e.name).toLowerCase();
      if (ext) exts.add(ext);
    } else if (e.isDirectory() && !e.name.startsWith('.') && e.name !== 'node_modules' && subDirs.length < 12) {
      subDirs.push(path.join(projectRoot, e.name));
    }
  }
  for (const sub of subDirs) {
    try {
      const subEntries = await fs.promises.readdir(sub, { withFileTypes: true });
      for (const se of subEntries) {
        if (!se.isFile()) continue;
        fileNames.add(se.name);
        const ext = path.extname(se.name).toLowerCase();
        if (ext) exts.add(ext);
      }
    } catch {}
  }
  for (const spec of specs) {
    const markerHit = (spec.rootMarkers || []).some(m => {
      if (m.startsWith('.')) {
        return [...fileNames].some(n => n.toLowerCase().endsWith(m.toLowerCase()));
      }
      return fileNames.has(m);
    });
    const extHit = (spec.extensions || []).some(e => exts.has(e));
    if (markerHit || extHit) detected.add(spec.id);
  }
  return [...detected];
}

module.exports = {
  BUILT_IN_LSP_CATALOG,
  getAllLspSpecs,
  getLspSpecById,
  resolveLanguageIdForFile,
  findMatchingEnabledServer,
  detectWorkspaceLanguagesAsync
};
