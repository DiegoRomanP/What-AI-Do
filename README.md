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

Add hooks to `.claude/settings.json` (or Codex equivalent) pointing to `bun run /path/to/mcp-what-ai-do/adapters/hook-cli.ts` for `PreToolUse`, `PostToolUse`, `SubagentStart`, `SubagentStop`, `Stop`, and `SessionEnd`—or run `bun run src/cli.ts install claude` to merge them idempotently. You can also register the MCP server via `bun run /path/to/mcp-what-ai-do/src/cli.ts --stdio`.

### 3. OpenCode

```bash
bun run src/cli.ts install opencode
```

Writes an ambient plugin shim that re-exports `adapters/opencode-plugin.ts` (restart OpenCode afterwards).

## Subagents (multi-platform)

Subagent activity is captured as first-class child sessions instead of being flattened into the parent trace:

- **What is captured:** each child session records the same passive events as a top-level session (thoughts, explored folders, reads, red/green edits, commands, tool calls) under its own session id, plus a `subagent` event in the parent carrying agent name, task, status, `runId`, and optional summary. Child sources are tagged `pi-bridge-child`, `claude-hook-child`, or `opencode-plugin`.
- **Session linking model:** child sessions store `parent_session_id`, `run_id`, `agent_type`, and `origin_tool_call_id`. `origin_tool_call_id` references the parent `subagent` tool call that spawned the child; when the child registers before the parent's result arrives, it is late-bound. Pi background subagents carry `PI_SUBAGENT_PARENT_SESSION`; OpenCode child sessions carry native `parentID`; Claude child hooks link via hook session metadata.
- **Per-platform install:**
  ```bash
  bun run src/cli.ts install <pi|claude|opencode|all> [--dry-run] [--project] [--url URL] [--token TOKEN] [--home DIR] [--config-dir DIR]
  ```
  - `pi` writes `~/.pi/agent/extensions/mcp-what-ai-do.ts`, an ambient extension shim re-exporting `adapters/pi-bridge.ts`. Parent sessions still start with `pi -e adapters/pi-bridge.ts`; background subagents load the ambient extension automatically and carry `PI_SUBAGENT_PARENT_SESSION`; foreground subagents are captured via a `subagent` event summary fallback.
  - `claude` idempotently merges command hooks into `~/.claude/settings.json` (or `./.claude/settings.json` with `--project`) for `PreToolUse`, `PostToolUse`, `SubagentStart`, `SubagentStop`, `Stop`, and `SessionEnd`, preserving existing settings and hook entries. Hook commands bake in `WHAT_AI_DO_URL` (default `http://127.0.0.1:4317`) and, when provided, `WHAT_AI_DO_TOKEN`.
  - `opencode` writes `~/.config/opencode/plugin/mcp-what-ai-do.ts` (or `--config-dir`), re-exporting `adapters/opencode-plugin.ts`. OpenCode child sessions carry `parentID` natively; the plugin captures `session.created` + `tool.execute.after`.
  - `--dry-run` previews planned writes/merges without touching disk.
- **Endpoints:** `POST /api/sessions/:id/resolve-link` accepts `{ runId, toolCallId }` (or `originToolCallId`) to late-bind a child session to its spawning parent tool call; `GET /api/sessions/:id/children` lists linked child sessions.

## Deleting Stored Traces

Everything the server records lives in `.what-ai-do/traces.db` and can be deleted at three levels — from the UI, MCP tools, or REST:

- **Sessions viewer:** hover a row and press 🗑 to delete one session (subagent children included), or use **Delete all** to purge the whole database.
- **Graph viewer:** open a node and press 🗑 in the inspector header to delete that single interaction.
- **MCP tools:** `delete_event` (one interaction), `delete_session` (one session + children), `delete_all_sessions` (requires `confirm: true`).
- **REST:** `DELETE /api/sessions/:id/events/:eventId`, `DELETE /api/sessions/:id`, `DELETE /api/sessions?confirm=all`.

Deletion is permanent and sessions/event counters are kept consistent. The SQLite WAL is checkpointed after a full purge so the database file shrinks on disk.
- **Viewer:** subagent child traces compile into framed branches anchored to the spawning node. Branch headers show agent name, task, and status; click a branch header to collapse/expand the branch so long subagent runs stay out of the way of the main trace.
- **Honest limits:** Antigravity / MCP-only clients are best-effort—events are captured through MCP calls but there are no native subagent lifecycle hooks, so child links may be missing. Pi foreground subagents are summarized rather than linked as separate child traces. OpenCode plugin hooks depend on OpenCode's plugin/hook API version; if upstream hook signatures change, `adapters/opencode-plugin.ts` needs an update.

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

## WAD (What-AI-Do) — mejora y revisión del proceso

WAD instala artefactos **solo dentro del proyecto** (`projectDir`), nunca en el home ni con `~`:

- Skills project-scoped en `.agents/skills/wad-improve/SKILL.md` y `.agents/skills/wad-review/SKILL.md`.
- Comandos `/wad:improve` y `/wad:review` adaptados a la plataforma detectada.
- Subagente `wad-reviewer` (read-only; propone una única mejora concreta y nunca edita).
- Hooks pasivos que registran eventos en `.what-ai-do/wad-hooks.log`.
- Manifiesto `.what-ai-do/wad-manifest.json` con los artefactos instalados.

Uso:

```bash
bun run src/cli.ts wad detect [--project DIR] [--json]
bun run src/cli.ts wad install [--platform P] [--project DIR] [--dry-run]
bun run src/cli.ts wad evaluate [--project DIR] [--platform P] [--json]
```

Matriz de plataformas (`P`):

| Plataforma | Skills | Comandos | Agente | Hooks |
| --- | --- | --- | --- | --- |
| `pi` | `.agents/skills/` | extensión `.pi/extensions/wad-commands.ts` | `.pi/agents/wad-reviewer.md` | `.pi/extensions/wad-hooks.ts` |
| `claude` | `.agents/skills/` | `.claude/commands/wad/` | `.claude/agents/wad-reviewer.md` | `.claude/hooks/wad-hook.ts` + `.claude/settings.json` |
| `opencode` | `.agents/skills/` | `.opencode/commands/wad/` | `.opencode/agents/wad-reviewer.md` | `.opencode/plugin/wad-hooks.ts` |
| `codex` | `.agents/skills/` | `.codex/prompts/wad/` | `.codex/agents/wad-reviewer.toml` | `.codex/hooks/wad-hook.ts` (experimental; no toca `config.toml`) |
| `generic` | `.agents/skills/` | — (usa skills) | — | — |

`bun run src/cli.ts wad evaluate` ejecuta 8 comprobaciones (`commands`, `agents`, `skills`, `hooks`, `report`, `scope`, `secrets`, `idempotency`) y sale con código 1 si alguna falla. `bun run src/wad/evaluate.ts` expone el mismo evaluador.
