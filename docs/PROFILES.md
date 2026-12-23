# Ricogate MCP — Profiles, CLI Sandbox & Dashboard

## Tool Call Profiles

Stored in `~/.ricogate-mcp/profiles.json` with 6 hot-switchable built-in profiles plus custom profiles (including Blank Custom empty-allowlist templates), per-project pinning, optional project auto-switch, and 1-click factory reset:

- **`Default`** — File Read/Write, Git, Web, Workflow (`batch_read`, `batch`), and Shell/Presets (subject to global toggles).
- **`C# / .NET`** — Structured `shell: false` tools: `dotnet_build`, `dotnet_test`, `dotnet_format`, `dotnet_project`.
- **`Rust / Cargo`** — Structured `shell: false` tools: `cargo_check`, `cargo_build`, `cargo_test`, `cargo_lint`.
- **`Node.js / TS`** — Structured `shell: false` tools: `node_script` (strictly allowlisted to `package.json` `scripts`), `node_test`, `node_typecheck`.
- **`Python`** — Structured `shell: false` tools: `python_test` (`pytest`), `python_lint` (`ruff`), `python_typecheck` (`pyright`/`mypy`) with configurable system or `.venv` Python path.
- **`CLI Sandbox`** — Allowlist specific local executables via the native file picker without enabling general Shell.

## CLI Sandbox (`available_paths`, `execute`)

Supports a 3-mode execution engine:
- **`oneshot`** — Single invocation with optional `input` stdin, mandatory auto-detach, and 8s duplicate cooldown.
- **`repl`** — Persistent interactive sessions with prompt regex + idle settle, `session_status`, `reset_session`, `close_session`, and automatic idle reaping.
- **`auto`** — Probes the executable and automatically promotes interactive tools to a managed REPL session.

## Local Dashboard (`http://127.0.0.1:2107/`)

- **Landing Page, Workspaces & Extra Folder Mounts** — Manage isolated workspaces (`/w/ws_<id>/mcp`) with independent folder jails, profiles, security settings, and tokens; attach unrelated extra folders (`@alias/path`, optional per-root Read-Only); switch workspaces quickly from the top bar with dynamic browser tab titles (`Ricogate MCP · <workspace> [:<port>]`) and cross-tab OAuth consent popups.
- **5 Built-in Themes** — Rotate between **Original**, **Olive Green**, **Purple**, **Blue**, and **Yellow** directly from the landing page rail (below Console), each with its own dark-mode surface palette, typography, and adaptive favicon.
- **Connection & Tunnel Controls** — Copyable MCP URL (OAuth 2.1 vs Instant Token) and simultaneous Cloudflare/Tailscale management from the global control plane.
- **Workspace & Native Folder Picker** — Add or switch project folders on the fly via the OS folder dialog.
- **Profiles Tab** — Switch, modify (fork), create, duplicate, pin, or delete custom profiles, configure ecosystem settings, and manage allowlisted CLI Sandbox tools with live REPL logs.
- **Real-Time Tool Feed & Granular Revert** — SSE-pushed live rows, inline Unified/Split diffs with intraline highlights, live step-by-step batch progress, 1-click Undo/Revert (including per-file revert modal for multi-file batches), and Markdown audit export.
- **Live Console, Sessions, Errors & Jobs** — Filterable log drawer, active session list, transport error log, and clickable background job viewer.
