'use strict';

const { codedError } = require('../../security');

const VALID_LSP_ACTIONS = ['diagnostics', 'definition', 'references', 'hover', 'symbols', 'workspace_symbols'];

const tools = [
  {
    name: 'lsp',
    friendlyName: 'Language Server (LSP)',
    summary: 'Query active Language Servers for diagnostics, definitions, references, hover types, and symbols.',
    category: 'File Read',
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false
    },
    isPolicyHidden({ hasEnabledLsp }) {
      return !hasEnabledLsp;
    },
    checkPolicy(_args, { hasEnabledLsp }) {
      if (!hasEnabledLsp) {
        throw codedError(
          'LSP_NOT_CONFIGURED',
          'No Language Server (LSP) is enabled for this workspace. Enable a language server in the Ricogate MCP dashboard under Backend → LSP.'
        );
      }
    },
    formatSummary(a, m, { fileNameOf }) {
      const act = m.action || a.action || 'query';
      const p = m.path || a.path || '';
      if (act === 'diagnostics') {
        const scope = p && p !== '.' ? ` (${fileNameOf(p)})` : '';
        const errs = m.errorCount != null ? `: ${m.errorCount} err` : '';
        return `LSP diagnostics${scope}${errs}`;
      }
      if (act === 'workspace_symbols') {
        const q = String(m.query ?? a.query ?? '').slice(0, 40);
        return q ? `LSP workspace symbols: "${q}"` : 'LSP workspace symbols';
      }
      const loc = p ? ` in ${fileNameOf(p)}${(m.line || a.line) ? ':' + (m.line || a.line) : ''}` : '';
      return `LSP ${act}${loc}`;
    },
    description: 'Query an enabled Language Server (LSP) for semantic code intelligence: diagnostics, go-to-definition, find references, hover docs/types, file symbols, or workspace_symbols. Read-only and bounded to workspace jail & Secret Guard.',
    inputSchema: {
      type: 'object',
      properties: {
        action: {
          type: 'string',
          enum: VALID_LSP_ACTIONS,
          description: 'LSP query action: diagnostics, definition, references, hover, symbols, or workspace_symbols.'
        },
        path: {
          type: 'string',
          minLength: 1,
          description: 'Relative file path (or @alias/path). Required for definition, references, hover, and symbols; optional for diagnostics.'
        },
        line: {
          type: 'integer',
          minimum: 1,
          description: '1-based line number (required for definition, references, and hover).'
        },
        character: {
          type: 'integer',
          minimum: 1,
          description: 'Optional 1-based column number (default 1; overridden if symbol matches on that line).'
        },
        symbol: {
          type: 'string',
          minLength: 1,
          description: 'Optional identifier name on the target line to automatically locate its column for definition, references, or hover.'
        },
        query: {
          type: 'string',
          description: 'Symbol name filter for workspace_symbols.'
        },
        language: {
          type: 'string',
          minLength: 1,
          description: 'Optional language server ID (e.g. "typescript", "python", "rust") to disambiguate workspace_symbols or workspace diagnostics.'
        },
        include_warnings: {
          type: 'boolean',
          description: 'When action="diagnostics", include warnings in addition to errors (default false).'
        },
        limit: {
          type: 'integer',
          minimum: 1,
          maximum: 200,
          description: 'Maximum results to return (1–200, default 50).'
        }
      },
      required: ['action']
    },
    async run(args, ctx, deps) {
      if (!deps.lsp || typeof deps.lsp.queryToolActionAsync !== 'function') {
        throw codedError(
          'LSP_NOT_CONFIGURED',
          'Language Server (LSP) support is not initialized for this workspace.'
        );
      }
      let effectiveArgs = args;
      if (args && typeof args.path === 'string' && args.path.trim() && deps.filenameIndex) {
        const resolvedPath = await deps.filenameIndex.resolveShortPathAsync(args.path, { signal: ctx?.signal });
        if (resolvedPath !== args.path) {
          effectiveArgs = { ...args, path: resolvedPath };
        }
      }
      return await deps.lsp.queryToolActionAsync(effectiveArgs, ctx?.signal || null);
    }
  }
];

module.exports = { tools };
