# Ricogate MCP — CLI Options & Configuration

```bash
node ricogate-mcp.js [folder] [--port 2107] [--funnel] [--cloudflare] [--no-tunnel]
                          [--no-open] [--headless] [--read-only] [--enable-shell]
                          [--allow-secrets] [--token <token>] [--rotate-token]
                          [--dangerously-skip-jail]
node ricogate-mcp.js status
node ricogate-mcp.js stop
node ricogate-mcp.js --help
node ricogate-mcp.js --version
```

## Subcommands

| Subcommand | Effect |
|---|---|
| `status` | Check whether a Ricogate MCP server (or standby listener) is running, printing its dashboard URL, PID, and log path. Exits `0` if running, `1` otherwise. |
| `stop` | Stop any running Ricogate MCP server, supervisor, standby listener, and tunnel processes tracked in `~/.ricogate-mcp/server.pid`. |
| `help` | Print CLI usage, subcommands, and flags and exit `0`. |

## Flags

| Flag | Effect |
|---|---|
| `--port <n>` | Local bind port (default `2107`). |
| `--funnel` / `--cloudflare` / `--no-tunnel` | Select Tailscale Funnel, Cloudflare Quick Tunnel, or local-only mode. |
| `--headless` | Run detached in the background (aliases: `--background`, `--daemon`; logs to `~/.ricogate-mcp/server.log`) and auto-shut down after the last local dashboard tab closes. On Windows you can also launch via `ricogate-mcp-headless.bat`. |
| `--read-only` | Block file writes, deletions, and command/preset execution. |
| `--enable-shell` | Start with Shell enabled (OFF by default; `--disable-shell` kept for compatibility). |
| `--allow-secrets` | Start with Secret Guard disabled (ON by default). |
| `--token <token>` / `--rotate-token` | Supply an explicit master token or mint a new one (revoking existing OAuth sessions). |
| `--dangerously-skip-jail` | Disable folder jail (allows machine-wide access and enables `set_project`). |
| `--no-open` | Skip auto-opening the dashboard in the browser. |
| `-v`, `--version` | Print the Ricogate MCP version and exit `0`. |
| `-h`, `--help` | Print CLI usage and flags and exit `0`. |

## Local Configuration Files

- `~/.ricogate-mcp/workspaces.json` — Persisted workspaces (`default` + `ws_*`), mounted extra roots (`@alias`), per-workspace profiles, safe settings, and workspace instant tokens (`disableShell` and `skipJail` are never persisted unsafe).
- `~/.ricogate-mcp/config.json` — Global tunnel settings (`enabledTunnels`, transport), recent workspaces, and allowlisted presets.
- `~/.ricogate-mcp/profiles.json` — Built-in and custom Tool Call Profiles and project pins.
- `~/.ricogate-mcp/keys.json` — Named master tokens.
- `~/.ricogate-mcp/server.pid` — Active server, supervisor, standby listener, and tunnel PID metadata used by `status` and `stop`.
- `~/.ricogate-mcp/server.log` — Background server output when running in `--headless` mode.
