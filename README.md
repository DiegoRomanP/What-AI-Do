# mcp-what-ai-do

A Bun + TypeScript MCP server and strictly passive agent-trace observer that turns every AI coding session—thoughts, explored folders, file reads, git-style red/green diffs, tool calls, and shell commands—into a live, clickable **Excalidraw-style interactive graph** with one-click real `.excalidraw` export.

Works with **Pi**, **Claude Code**, **Codex CLI**, and any standard MCP client (`stdio` or Streamable HTTP `/mcp`).

## Security & Passive Guarantee

`mcp-what-ai-do` is strictly read-only and observational:

- **Zero mutating MCP tools:** All 9 MCP tools only record or read trace metadata and return minimal fixed acknowledgements.
- **Zero agent interference:**
  - `adapters/pi-bridge.ts` listens only to passive Pi lifecycle events (`session_start`, `turn_start`, `message_end`, `tool_execution_start`, `tool_execution_end`, `session_shutdown`), always returns `undefined`, and pushes traces asynchronously via a non-blocking queue.
  - `adapters/hook-cli.ts` (for Claude Code / Codex hooks) prints empty stdout and always exits `0` so it can never block, rewrite, or inject context into an agent.
- **2-layer secret redaction:** Sensitive paths (`.env*`, `*.pem`, `*.key`, `id_rsa*`, `*secret*`, `*credentials*`) are never captured; secret-looking tokens (`sk-...`, `ghp_...`, `AKIA...`, `Bearer ...`, private keys) inside normal diffs/args are replaced with `[REDACTED]`. Binary files and files > 512 KB are skipped.
- **Authenticated tunnels:** `bun run tunnel` auto-generates a Bearer token protecting `/mcp`, `/api/*`, SSE streams, and the web viewer (`/?token=...` sets an `HttpOnly; SameSite=Lax` cookie).

## Quick Start

```bash
bun install
bun run build:web
bun run dev
```

Open `http://127.0.0.1:4317` in your browser.

### Run with a temporary Cloudflare Tunnel (`cloudflared`)

```bash
bun run tunnel
```

This builds the viewer if needed, starts the authenticated local server, launches `cloudflared tunnel --url ...`, and prints:
- Authenticated public viewer URL (`https://<random>.trycloudflare.com/?token=...`)
- Authenticated Streamable HTTP MCP endpoint (`https://<random>.trycloudflare.com/mcp`)
- Ready-to-paste Pi & MCP client commands

## Connecting Agents

### 1. Pi (automatic passive capture — recommended)

```bash
WHAT_AI_DO_URL="http://127.0.0.1:4317" pi -e /path/to/mcp-what-ai-do/adapters/pi-bridge.ts
```

Or via Pi's Streamable HTTP MCP config (`~/.pi/agent/mcp.json` or `.pi/mcp.json`):

```json
{
  "mcpServers": {
    "what-ai-do": {
      "url": "http://127.0.0.1:4317/mcp"
    }
  }
}
```

### 2. Claude Code / Codex CLI (passive hooks + MCP)

Add hooks to `.claude/settings.json` (or Codex equivalent) pointing to `bun run /path/to/mcp-what-ai-do/adapters/hook-cli.ts` for `PreToolUse`, `PostToolUse`, and `Stop`, or register the MCP server via `bun run /path/to/mcp-what-ai-do/src/cli.ts --stdio`.

## Sandbox End-to-End Test

```bash
bun run sandbox:init
```

Creates a clean disposable Git repo at `.sandbox/demo-repo` with a small intentional bug in `src/math.ts` so you can run Pi safely inside `.sandbox/demo-repo` and watch every step sketch live in the viewer.

## Scripts

- `bun test` — Run all unit, integration, adapter, and web viewer tests
- `bun run typecheck` — Type-check server, adapters, web viewer, and tests
- `bun run build:web` — Bundle the Rough.js web viewer into `dist/web/`
- `bun run dev` — Run the HTTP + MCP server locally on `:4317`
- `bun run tunnel` — Start authenticated server + temporary Cloudflare Quick Tunnel
- `bun run sandbox:init` — Reset `.sandbox/demo-repo`
