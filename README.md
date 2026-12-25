# Ricogate MCP

**Your web AI, working on your files. Nothing else.**

> [!IMPORTANT]
> **v0.0.30 is an active pre-release.** Ricogate MCP is currently under active development, and features, behavior, or documentation may change.

> [!NOTE]
> **Ricogate MCP** supersedes **[Easy MCP](https://github.com/doc-shashank/easy-mcp)** (`v3.0.0`) as the home for all new feature development. It uses its own isolated configuration directory (`~/.ricogate-mcp`), `RICOGATE_MCP_*` environment variables, and default port `2107` so both servers can run side-by-side without conflicts.

- Connects a folder on your computer to **Claude**, **ChatGPT**, or **Gemini** on the web using the Model Context Protocol (MCP).
- Uses each AI's official custom MCP connector. No browser automation, wrappers, or account logins.
- Zero external dependencies. Just Node.js 18 or newer.
- Includes a local dashboard at `http://127.0.0.1:2107/` that only you can open.

## Safe by Default

- **Folder Jail is on.** The AI can only see the folders you add.
- **Secret Guard is on.** Files like `.env`, private keys, and credentials stay hidden.
- **Shell is off.** The AI can't run arbitrary commands unless you turn it on.
- **Undo is built in.** Every file change can be reverted from the dashboard.

> **Warning:** Ricogate MCP has no built-in sandbox. If you turn Shell on, commands run directly on your computer. Use **Tool Call Profiles** or **Presets** instead whenever you can.

---

## Quickstart

1. **Start Ricogate MCP** on your project folder (requires Node.js 18+):

   ```bash
   node ricogate-mcp.js /path/to/your/project
   ```

   - Leave out the folder path to pick one from the dashboard instead.
   - On Windows, you can double-click `ricogate-mcp.bat` (or `ricogate-mcp-headless.bat` to run in the background).

2. **Copy your MCP link** from the dashboard, which opens automatically.
   - Choose a workspace on the home page, or click **New Workspace**.
   - Copy the link from the **MCP** tab.

3. **Connect your AI.**
   - Paste the link into the custom MCP connector in Claude, ChatGPT, Gemini, Gemini CLI, or Antigravity.
   - Click **Yes** on the approval popup in the dashboard.

---

## Sharing Options (Tunnels)

- **Cloudflare (default):** Free, no account needed. You get a new link each time you restart.
- **Tailscale Funnel:** Keeps the same link across restarts, so your AI remembers which tools you approved. Requires [Tailscale](https://tailscale.com/download).
- **Local only (`--no-tunnel`):** No public link. Only apps on your own computer can connect.
- Cloudflare and Tailscale can run at the same time. Each workspace chooses which one it's shared through.

---

## Features

- **Multiple workspaces:** Run several separate workspaces from one server, each with its own link, folders, and access.
- **Multiple folders per workspace:** Add extra folders with short names (like `@docs`) and lock any of them as read-only.
- **36 AI tools:** Read, search (3-tier `rg`/`fd` → `git` → JS), write, and edit files, use Git, fetch web pages, inspect jobs (`check_jobs`), query optional Language Servers (`lsp`), and run approved commands.
- **Tool Call Profiles:** Ready-made, safe tool sets for **C# / .NET**, **Rust**, **Node.js / TypeScript**, **Python**, and a **CLI Sandbox**. Switch between them at any time.
- **Presets:** Save commands you trust (like `npm test`) so the AI can run them without full Shell access.
- **Background jobs:** Slow commands keep running in the background instead of timing out, with read-only inspection via `check_jobs`.
- **Activity, MCP Context Footprint & Changed Files:** Watch every tool call as it happens, track per-session estimated MCP token consumption in **Activity → Stats**, review multi-root Changed Files with collapsible root groups and 1-click Undo, and manually dispatch tools.
- **Backend Services & Optional LSP Support:** Configure optional Tier-1 native binaries (`rg`, `fd`, `git`, `ast-grep`), Tier-2 web providers, and per-workspace Language Servers with post-edit diagnostics and RAM/lifecycle controls from the **Backend** tab — while keeping core zero-dependency and enforcing Path Jail, Secret Guard, and redaction.
- **Headless mode:** Run in the background and stop automatically when you close the dashboard.
- **Secure sign-in:** OAuth 2.1 approval popups, per-workspace tokens, and one-click access revocation.

---

## Documentation

- [Release Notes](RELEASE_NOTES.md): what's included in Ricogate MCP v0.0.30.
- [Tools Reference](docs/TOOLS.md): every tool and what it does.
- [Profiles & CLI Sandbox](docs/PROFILES.md): built-in profiles and how to create your own.
- [Security Model](docs/SECURITY.md): how folders, secrets, and access are protected.
- [CLI Options](docs/CLI_OPTIONS.md): command-line flags and configuration files.
- [Tool Authoring Guide](docs/TOOL_AUTHORING.md): how to add or change a tool.

---

## License & Copyright

- **GNU Affero General Public License v3.0 (`AGPL-3.0-only`)** — Copyright (C) 2026 [Shashank Agrahari (doc-shashank)](https://github.com/doc-shashank). See [LICENSE](LICENSE) and [NOTICE](NOTICE).
- Derived from [Easy MCP](https://github.com/doc-shashank/easy-mcp) v3.0.0 (a heavily modified fork of the original Easy MCP by Anh Phong, with extensive modifications and additions by Shashank Agrahari / doc-shashank). Unmodified original upstream portions remain Copyright (c) 2026 Anh Phong under the MIT License; the preserved notice is in [NOTICE](NOTICE).
