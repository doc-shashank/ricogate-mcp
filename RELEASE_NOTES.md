# Ricogate MCP Release Notes

## Ricogate MCP v0.0.31

### What's New in Ricogate MCP v0.0.31

- **GitHub Actions CI & Security Automation:**
  - Added cross-platform CI (`.github/workflows/ci.yml`) running unit, integration, and E2E suites across Ubuntu (Node 18, 20, 22), Windows (Node 22), and macOS (Node 22), plus coverage reporting and `npm pack --dry-run` validation.
  - Added automatic SemVer Git tag creation (`.github/workflows/auto-tag.yml`) on `main` whenever `package.json`'s version strictly increases (creates annotated `v<version>` tags without publishing a GitHub Release during pre-release).
  - Added CodeQL JavaScript analysis (`.github/workflows/codeql.yml`) and Dependabot for GitHub Actions (`.github/dependabot.yml`).
- **Packaging & Version Consistency:**
  - Added an explicit `files` allowlist in `package.json` for clean npm packaging.
  - Synced backend HTTP/LSP client version strings and made CLI `--version`/`-v` E2E assertions read `package.json` dynamically.

---

## Ricogate MCP v0.0.30

### What's New in Ricogate MCP v0.0.30

- **3-Tier Windows Search Performance:**
  - Added TTL-cached trusted binary resolution (`findSystemBinaryAsync` with `clearBinaryLookupCache()`).
  - Added Tier-2 `git grep` and `git ls-files` fallback between `rg`/`fd` and JavaScript scanning, honoring Secret Guard and `.git` exclusions.
  - Hardened Tier-3 JS fallback with deadline enforcement inside `walkFiles`, directory exclusion during traversal, bounded concurrent reads (10 workers), and early exit once results saturate pagination.
- **Read-Only `check_jobs` Tool & Strict `background_job` Split:**
  - Added read-only `check_jobs` (`readOnlyHint: true`, `mcp:read` scope) to list jobs (omit `id`) or inspect instant status/tail (`wait_ms` defaults to `0`, optional up to `25000` ms).
  - Narrowed `background_job` strictly to `start` and `stop` (`mcp:shell`).
- **Activity Tab, Changed Files Overhaul & Dispatch Updates:**
  - Renamed the **Tool Calls** tab to **Activity** and ordered rail sections: **Recent Calls**, **Jobs & REPLs**, **Changed Files**, **Dispatch**, **Stats**.
  - Streamlined the **Changed Files** Viewer: filename-only truncating header (never displaces Revert), controls sub-bar (Copy, Wrap, Split, `+N -M`) below the header, Warning Modal before reverting, removed Viewer status pills and "Touched by # call" text, alphabetical sorting, collapsible Root Groups for multi-folder workspaces, tab-return `Loading...` overlay, and live modification shimmer.
  - **Dispatch** now automatically overrides active profile restrictions without a checkbox and permanently blocks manual execution of `set_project`.
- **Native MCP Context Footprint Tracking:**
  - Tracks per-session estimated tokens across `initialize`, `tools/list`, `tools/call`, and prompts/resources, surfaced in **Activity → Stats** with a session picker, breakdown bar, and Top Tool Consumers table.
- **New Backend Tab (Services & Optional LSP Support):**
  - **Services:** Configure Tier-1 native binaries (`rg`, `fd`, `git`, `ast-grep`) and Tier-2 external `fetch_url` providers (`Jina Reader`, `Firecrawl`, `Tavily`, `Custom HTTP`) with `0o600` secret storage, automatic redaction, SSRF pre-checks, and graceful fallback.
  - **Optional LSP:** Download, attach, or activate Language Servers (`TypeScript/JS`, `Python`, `Rust`, `C#`, `Go`, `C/C++`, plus Custom LSPs), query them via the read-only `lsp` tool (hidden until enabled), optionally append post-edit diagnostics to `edit_files`/`write_files`, and monitor PID/RAM with idle auto-shutdown and concurrency caps.

---

## Ricogate MCP v1.0.0 (Superseded Pre-Release Tag)

**Ricogate MCP v1.0.0** is the inaugural release of Ricogate MCP, superseding [Easy MCP](https://github.com/doc-shashank/easy-mcp) v3.0.0 as the active repository for all new features and improvements.

### What's New in Ricogate MCP v1.0.0

- **Independent identity & side-by-side isolation:**
  - Package `@doc-shashank/ricogate-mcp` with entrypoints `ricogate-mcp.js`, `ricogate-mcp.bat`, and `ricogate-mcp-headless.bat`.
  - Isolated state directory (`~/.ricogate-mcp`) and environment variable namespace (`RICOGATE_MCP_*`).
  - Dedicated default local dashboard port `2107` (`http://127.0.0.1:2107/`), allowing Ricogate MCP and Easy MCP to run simultaneously without port or config collisions.
  - Dedicated headers (`X-Ricogate-Mcp-Admin`, `x-ricogate-mcp-token`), OAuth token prefixes (`rgmcp_at_` / `rgmcp_rt_`), and MCP resource URIs (`ricogatemcp://workspace/*`).
- **Custom Branding & 5-Theme Dashboard Rotator:**
  - Dedicated `RICOGATE` wordmark across the landing page and workspace topbar with adaptive SVG favicons.
  - Landing-page **Theme** button below Console cycling through **Original**, **Olive Green**, **Purple**, **Blue**, and **Yellow** — 4 bespoke dark-mode themes with distinct typography, surfaces, scrollbars, and OAuth consent styling, persisted in `localStorage`.
- **CLI Ergonomics:**
  - Added `--help` / `-h` (plus `help` subcommand) and `--version` / `-v` flags to `ricogate-mcp.js`.
- **Licensing & attribution:**
  - Licensed under the **GNU Affero General Public License v3.0 (`AGPL-3.0-only`)** with copyright notice for Shashank Agrahari (`doc-shashank`) and preserved MIT attribution for upstream Easy MCP portions in `NOTICE`.

### Included Core Capabilities (Carried Forward from Easy MCP v3.0.0)

- **Multiple Workspaces & Extra Folder Mounts:** Run separate workspaces from one Ricogate MCP server, each with its own MCP link, folders (`@alias` extra roots with per-root Read-Only locks), settings, and isolated OAuth/token access.
- **Dual Tunnels:** Run Cloudflare Quick Tunnel and Tailscale Funnel simultaneously and choose per workspace how it is shared (or keep it local-only with `--no-tunnel`).
- **Local Web Dashboard:** Workspace home page, global tunnel/security/server controls, live console, unified/split diff viewer with intraline highlights, live step-by-step batch tool progress, 1-click Undo/Revert, and built-in release notes viewer.
- **Headless & Lifecycle Controls:** `--headless` background mode with auto-shutdown on last tab close, `status` and `stop` CLI subcommands, in-place Full Restart, and standby one-click server restart.
- **Tool Call Profiles & Presets:** Protected built-in profiles (`Default`, `C# / .NET`, `Rust / Cargo`, `Node.js / TS`, `Python`, `CLI Sandbox`), unlimited custom profiles, and workspace/global allowlisted presets (`shell: false`).
- **34 Profile- & Policy-Aware AI Tools:** Multi-file/ranged reads, `file_outline`, atomic `write_files`/`edit_files`, context-rich search, Git inspection (`status`, `diff`, `log`, `show`, `blame`, `branches`), SSRF-safe `fetch_url`, detachable background jobs, and parallel `batch_read`/`batch` workflows.
