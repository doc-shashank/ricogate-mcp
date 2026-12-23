# Ricogate MCP Release Notes

## Ricogate MCP v1.0.0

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
