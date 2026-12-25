'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const { startTestServer } = require('../helpers/server');
const { createTempDir } = require('../helpers/workspace');
const { assertMcpToolOk, assertMcpToolError } = require('../helpers/assertions');

// Minimal zero-dependency mock LSP server script run via node
const MOCK_LSP_SCRIPT = `'use strict';
const { fileURLToPath, pathToFileURL } = require('url');
const path = require('path');

let buf = Buffer.alloc(0);
let expected = -1;
const docs = new Map();

function send(obj) {
  const payload = Buffer.from(JSON.stringify(obj), 'utf8');
  const hdr = Buffer.from('Content-Length: ' + payload.length + '\\r\\n\\r\\n', 'ascii');
  process.stdout.write(Buffer.concat([hdr, payload]));
}

function handle(msg) {
  if (msg.method === 'initialize') {
    send({
      jsonrpc: '2.0',
      id: msg.id,
      result: {
        capabilities: {
          textDocumentSync: 1,
          hoverProvider: true,
          definitionProvider: true,
          referencesProvider: true,
          documentSymbolProvider: true,
          workspaceSymbolProvider: true
        }
      }
    });
    return;
  }
  if (msg.method === 'shutdown') {
    send({ jsonrpc: '2.0', id: msg.id, result: null });
    return;
  }
  if (msg.method === 'exit') {
    process.exit(0);
  }
  if (msg.method === 'textDocument/didOpen') {
    const td = msg.params.textDocument;
    docs.set(td.uri, td.text);
    publishDiag(td.uri, td.text);
    return;
  }
  if (msg.method === 'textDocument/didChange') {
    const uri = msg.params.textDocument.uri;
    const text = msg.params.contentChanges[0].text;
    docs.set(uri, text);
    publishDiag(uri, text);
    return;
  }
  if (msg.method === 'textDocument/hover') {
    send({
      jsonrpc: '2.0',
      id: msg.id,
      result: { contents: { kind: 'markdown', value: '**mockType**: \`number\`' } }
    });
    return;
  }
  if (msg.method === 'textDocument/definition') {
    const uri = msg.params.textDocument.uri;
    // Also return an out-of-jail location to verify manager filters it!
    const outsideUri = pathToFileURL(path.resolve(path.dirname(fileURLToPath(uri)), '..', '..', 'outside_secret.txt')).toString();
    send({
      jsonrpc: '2.0',
      id: msg.id,
      result: [
        { uri, range: { start: { line: 0, character: 6 }, end: { line: 0, character: 12 } } },
        { uri: outsideUri, range: { start: { line: 0, character: 0 }, end: { line: 0, character: 5 } } }
      ]
    });
    return;
  }
  if (msg.method === 'textDocument/documentSymbol') {
    send({
      jsonrpc: '2.0',
      id: msg.id,
      result: [
        { name: 'greet', kind: 12, range: { start: { line: 0, character: 0 }, end: { line: 1, character: 0 } }, selectionRange: { start: { line: 0, character: 0 }, end: { line: 0, character: 5 } } }
      ]
    });
    return;
  }
  if (msg.method === 'workspace/symbol') {
    const firstUri = [...docs.keys()][0];
    send({
      jsonrpc: '2.0',
      id: msg.id,
      result: firstUri
        ? [{ name: 'greet', kind: 12, location: { uri: firstUri, range: { start: { line: 0, character: 0 }, end: { line: 0, character: 5 } } } }]
        : []
    });
    return;
  }
  if (msg.id !== undefined) {
    send({ jsonrpc: '2.0', id: msg.id, result: null });
  }
}

function publishDiag(uri, text) {
  const diags = [];
  const lines = String(text || '').split(/\\r?\\n/);
  lines.forEach((line, idx) => {
    const pos = line.indexOf('TYPE_ERR');
    if (pos >= 0) {
      diags.push({
        severity: 1,
        source: 'mock-lsp',
        message: 'Simulated type error on TYPE_ERR',
        range: { start: { line: idx, character: pos }, end: { line: idx, character: pos + 8 } }
      });
    }
  });
  send({
    jsonrpc: '2.0',
    method: 'textDocument/publishDiagnostics',
    params: { uri, diagnostics: diags }
  });
}

process.stdin.on('data', (chunk) => {
  buf = Buffer.concat([buf, chunk]);
  while (true) {
    if (expected < 0) {
      const idx = buf.indexOf('\\r\\n\\r\\n');
      if (idx < 0) return;
      const hdr = buf.subarray(0, idx).toString('ascii');
      buf = buf.subarray(idx + 4);
      const m = /Content-Length:\\s*(\\d+)/i.exec(hdr);
      if (!m) continue;
      expected = Number.parseInt(m[1], 10);
    }
    if (buf.length < expected) return;
    const body = buf.subarray(0, expected).toString('utf8');
    buf = buf.subarray(expected);
    expected = -1;
    handle(JSON.parse(body));
  }
});
`;

describe('Optional LSP support: tools/list gating, unified lsp tool, security jail, post-edit diagnostics, and lifecycle', () => {
  it('hides lsp tool when inactive, runs queries & post-edit diagnostics when enabled, and enforces Path Jail / Secret Guard', async (t) => {
    const scriptDir = createTempDir(t, 'rgmcp-mock-lsp-');
    const mockScriptPath = path.join(scriptDir, 'mock-lsp.js');
    fs.writeFileSync(mockScriptPath, MOCK_LSP_SCRIPT, 'utf8');

    const app = await startTestServer(t, {
      files: {
        'app.mock': 'const greet = 1;\n',
        '.env': 'SECRET=123\n'
      }
    });

    // 1. Before enabling any LSP, tools/list must NOT expose `lsp`
    const listBefore = (await app.mcp('tools/list')).data.result.tools;
    assert.equal(listBefore.some(tool => tool.name === 'lsp'), false);

    // 2. Register Custom LSP pointing to `node mock-lsp.js` and enable it for this workspace
    const addRes = await app.admin('/api/backends/lsp/config', {
      method: 'POST',
      body: {
        addCustomServer: {
          id: 'mocklang',
          name: 'Mock Lang',
          command: process.execPath,
          args: [mockScriptPath],
          extensions: ['.mock'],
          rootMarkers: []
        },
        toggleServer: { langId: 'mocklang', enabled: true },
        workspaceConfig: { postEditDiagnostics: true, includeWarnings: false }
      }
    });
    assert.equal(addRes.status, 200);
    assert.equal(addRes.data.success, true);

    // 3. Now tools/list exposes `lsp` with readOnlyHint: true
    const listAfter = (await app.mcp('tools/list')).data.result.tools;
    const lspTool = listAfter.find(tool => tool.name === 'lsp');
    assert.ok(lspTool, 'Expected lsp tool to appear in tools/list once an LSP server is enabled');
    assert.equal(lspTool.annotations.readOnlyHint, true);

    // 4. Query hover, definition (verifying out-of-jail location is filtered!), and symbols
    const hoverOut = assertMcpToolOk(await app.mcp('tools/call', {
      name: 'lsp',
      arguments: { action: 'hover', path: 'app.mock', line: 1, symbol: 'greet' }
    }));
    assert.match(hoverOut, /mockType/);

    const defOut = assertMcpToolOk(await app.mcp('tools/call', {
      name: 'lsp',
      arguments: { action: 'definition', path: 'app.mock', line: 1, character: 7 }
    }));
    assert.match(defOut, /app\.mock:1:7/);
    assert.equal(defOut.includes('outside_secret.txt'), false, 'Out-of-jail LSP location must be filtered');
    assert.match(defOut, /omitted 1 external location/i);

    const symOut = assertMcpToolOk(await app.mcp('tools/call', {
      name: 'lsp',
      arguments: { action: 'symbols', path: 'app.mock' }
    }));
    assert.match(symOut, /\[Function\] greet/);

    // 5. Secret Guard blocks lsp queries against .env
    assertMcpToolError(
      await app.mcp('tools/call', { name: 'lsp', arguments: { action: 'diagnostics', path: '.env' } }),
      /Secret Guard/i
    );

    // 6. Post-edit diagnostics automatically appended to edit_files!
    const editOut = assertMcpToolOk(await app.mcp('tools/call', {
      name: 'edit_files',
      arguments: {
        path: 'app.mock',
        edits: [{ old_text: 'const greet = 1;', new_text: 'const greet = TYPE_ERR;' }]
      }
    }));
    assert.match(editOut, /\[LSP Diagnostics\]/);
    assert.match(editOut, /Simulated type error on TYPE_ERR/);

    // 7. Backend status reports live PID & running state, and Stop shuts it down cleanly
    const statusRunning = (await app.admin('/api/backends/status')).data;
    const mockSrv = statusRunning.lsp.servers.find(s => s.id === 'mocklang');
    assert.ok(mockSrv);
    assert.equal(mockSrv.runtime.status, 'running');
    assert.ok(Number.isInteger(mockSrv.runtime.pid) && mockSrv.runtime.pid > 0);

    const stopRes = await app.admin('/api/backends/lsp/lifecycle', {
      method: 'POST',
      body: { langId: 'mocklang', action: 'stop' }
    });
    assert.equal(stopRes.status, 200);
    assert.equal(stopRes.data.status, 'stopped');
  });
});
