# mcp-what-ai-do

A Bun + TypeScript MCP server and strictly passive agent-trace observer that turns every AI coding session—thoughts, explored folders, file reads, git-style red/green diffs, tool calls, and shell commands—into a live, clickable **Excalidraw-style interactive graph** with one-click real `.excalidraw` export and an **evidence-backed project improvement loop**.

Works with **Claude Code**, **Codex CLI**, **Antigravity**, **Pi**, **OpenCode**, and any standard MCP client (`stdio` or Streamable HTTP `/mcp`).

## Local Data & Central Store

Traces and improvement proposals are stored centrally in `~/.what-ai-do/traces.db` (override with `WHAT_AI_DO_HOME` or `--db <path>`), always filtered by `workspaceRoot` so projects never mix. Legacy per-project `.what-ai-do/traces.db` files are neither migrated nor deleted; open them explicitly with `--db <path>`.

## Security & Passive Guarantee

`mcp-what-ai-do` is strictly passive and observational:

- **Zero workspace-mutating MCP tools:** All 19 MCP tools only record or read trace metadata, manage improvement proposals in SQLite, or delete stored trace rows. None edits user files, injects context into an agent, or touches the workspace. Approval/rejection of proposals is human-only (viewer or CLI).
- **Zero agent interference:**
  - `adapters/pi-bridge.ts` listens only to passive Pi lifecycle events (`session_start`, `turn_start`, `message_end`, `tool_execution_start`, `tool_execution_end`, `session_shutdown`), always returns `undefined`, and pushes traces asynchronously via a non-blocking queue.
  - `adapters/hook-cli.ts` (Claude Code, Codex, Antigravity hooks) never blocks the agent, even when the server is down. Antigravity hooks return `{}` on stdout.
- **2-layer secret redaction:** Sensitive paths (`.env*`, `*.pem`, `*.key`, `id_rsa*`, `*secret*`, `*credentials*`) are never captured; secret-looking tokens (`sk-...`, `ghp_...`, `AKIA...`, `Bearer ...`, private keys) inside normal diffs/args are replaced with `[REDACTED]`. Binary files and files > 512 KB are skipped.
- **No tokens in third-party configs:** Adapters read `WHAT_AI_DO_TOKEN` or `~/.what-ai-do/token` (`0600`).
- **Authenticated tunnels:** `bun run tunnel` auto-generates a Bearer token protecting `/mcp`, `/api/*`, SSE streams, and the web viewer (`/?token=...` sets an `HttpOnly; SameSite=Lax` cookie).

## Setup by Provider

Install globally with Bun, then run one idempotent command:

```bash
bun add -g mcp-what-ai-do
mcp-what-ai-do setup --provider <claude|codex|antigravity|pi|opencode|all> --scope <user|project> [--dry-run] [--remove]
```

| Provider | MCP Config | Capture | Skill Path | Limits |
|---|---|---|---|---|
| Claude Code | `.mcp.json` / `~/.claude.json` | `settings.json` hooks (`PostToolUseFailure`, `UserPromptSubmit`, `duration_ms`) | `.claude/skills` | Duplicate hooks detected by `doctor` |
| Codex CLI | `.codex/config.toml` | `hooks.json` + multi-file `apply_patch` parser | `.agents/skills` | Approve hooks in `/hooks` |
| Antigravity | `mcp_config.json` | `hooks.json` (camelCase payload, `{}` response) | `.agents/skills` | Trust test folder on first run |
| Pi | `mergePiMcpConfig` | `adapters/pi-bridge.ts` extension | `.agents/skills` | Foreground subagents summarized |
| OpenCode | `opencode.json(c)` | `plugins/` dual V2 `setup()` / V1 `server()` | `.agents/skills` | Unparseable JSONC emits manual snippet |
| Generic MCP | Printed JSON snippet | `log_*` MCP tools | — | No native lifecycle hooks |

## Improvement Loop

1. Open the viewer's **Improve** panel (or call `prepare_improvement` from any MCP agent).
2. The brief is scoped strictly to `workspaceRoot`, capped at **10 KB**, redacted, and marked as untrusted data.
3. Your agent inspects the implicated source files, calls `save_proposal` with real `eventIds`, and waits.
4. Approve or reject in the viewer or via `mcp-what-ai-do proposals approve|reject --id <id>`.
5. After implementation, the agent calls `update_proposal` (`applied`, then `verified` after new sessions run to record metric deltas).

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

For the MCP tools, configure the resilient **stdio** transport in `.pi/mcp.json` (or `~/.pi/agent/mcp.json`) — no daemon or tunnel needs to be running, and it shares `.what-ai-do/traces.db` through SQLite WAL:

```json
{
  "mcpServers": {
    "what-ai-do": {
      "command": "bun",
      "args": ["run", "/path/to/mcp-what-ai-do/src/cli.ts", "--stdio"]
    }
  }
}
```

Generate or merge it idempotently (no tokens written to disk):

```bash
bun run src/cli.ts install pi --mcp --transport stdio
# or remote/HTTP mode using an env-provided Bearer token:
bun run src/cli.ts install pi --mcp --transport http --url https://<tunnel>/mcp
```

For Streamable HTTP (`bun run dev` or `bun run tunnel`), keep the token out of `mcp.json` and reference an environment variable instead:

```json
{
  "mcpServers": {
    "what-ai-do": {
      "url": "http://127.0.0.1:4317/mcp",
      "auth": "bearer",
      "bearerTokenEnv": "WHAT_AI_DO_TOKEN"
    }
  }
}
```

`bun run tunnel --persist-token` stores a reusable token in `.what-ai-do/token` (`0600`) or reads `WHAT_AI_DO_TOKEN`. The server answers `/.well-known/oauth-*` and `/register` with `404` and `/mcp` with `401` + `WWW-Authenticate: Bearer` + a JSON-RPC 2.0 error, so `pi-mcp-adapter` v7 does not attempt Dynamic Client Registration. `install pi` also warns when `~/.pi/agent/mcp-cache.json` has a poisoned `discoveryFailed: true` entry and tells you how to clear it.

### 2. Claude Code / Codex CLI (passive hooks + MCP)

Add hooks to `.claude/settings.json` (or Codex equivalent) pointing to `bun run /path/to/mcp-what-ai-do/adapters/hook-cli.ts` for `PreToolUse`, `PostToolUse`, `SubagentStart`, `SubagentStop`, `Stop`, and `SessionEnd`—or run `bun run src/cli.ts install claude` to merge them idempotently. You can also register the MCP server via `bun run /path/to/mcp-what-ai-do/src/cli.ts --stdio`.

### 3. OpenCode

```bash
bun run src/cli.ts install opencode
```

Writes an ambient plugin shim that re-exports `adapters/opencode-plugin.ts` (restart OpenCode afterwards).

### 4. Diagnostics (`doctor`)

```bash
bun run src/cli.ts doctor [--url URL] [--token TOKEN] [--project DIR] [--json]
```

`doctor` checks `/health` (and whether auth is required), performs a real MCP `initialize` + `tools/list` handshake over HTTP when reachable and over an isolated `--stdio` spawn, inspects `.pi/mcp.json` and `~/.pi/agent/mcp.json` for hardcoded tokens, URL conflicts, or missing Bearer config, and reads `~/.pi/agent/mcp-cache.json` for `discoveryFailed: true`. Each check reports `ok`, `warn`, or `fail` with an actionable fix; exit code is non-zero only on failures.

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
- **Viewer:** subagent child traces compile into framed branches anchored to the spawning node. Branch headers show agent name, task, and status; click a branch header to collapse/expand the branch so long subagent runs stay out of the way of the main trace.
- **Honest limits:** Antigravity / MCP-only clients are best-effort—events are captured through MCP calls but there are no native subagent lifecycle hooks, so child links may be missing. Pi foreground subagents are summarized rather than linked as separate child traces. OpenCode plugin hooks depend on OpenCode's plugin/hook API version; if upstream hook signatures change, `adapters/opencode-plugin.ts` needs an update.

## Deleting Stored Traces

Everything the server records lives in `.what-ai-do/traces.db` and can be deleted at three levels — from the UI, MCP tools, or REST:

- **Sessions viewer:** hover or focus a row and press the trash button in its action slot to delete one session (subagent children included), or use **Delete all** (disabled when there are no sessions) to purge the whole database. Both actions confirm through an accessible native `<dialog>` with loading/error states and report the outcome with a toast.
- **Graph viewer:** use the active-session delete button next to the session selector, or open a node and press the trash button in the inspector header to delete that single interaction. Deleting one event from a multi-event node keeps the inspector open on the next available event.
- **MCP tools:** `delete_event` (one interaction), `delete_session` (one session + children), `delete_all_sessions` (requires `confirm: true`).
- **REST:** `DELETE /api/sessions/:id/events/:eventId`, `DELETE /api/sessions/:id`, `DELETE /api/sessions?confirm=all`.
- **Analysis endpoints (read-only):** `GET /api/sessions/:id/analysis` (session + subagent children process report) and `GET /api/wad/insights?last=5` (aggregated report for the last N sessions).

Deletion is permanent and sessions/event counters are kept consistent. The SQLite WAL is checkpointed after a full purge so the database file shrinks on disk.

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
bun run src/cli.ts wad analyze [--session ID] [--last N] [--db PATH] [--project DIR] [--record-ledger] [--json]
```

El motor determinista de análisis (`src/wad/analyzer.ts`) detecta fricción con evidencia real (`sessionId`, `eventIds`, `seqs`, rutas/comandos): reintentos de comandos, edit thrashing, lecturas redundantes, pasos lentos (`>= 10s`), errores de herramientas, fricción de subagentes, déficit de verificación y toques a rutas sensibles. Emite propuestas deduplicadas y tipadas como `agent`, `skill` o `hook` (siempre project-scoped) con `fingerprint`, evidencia y delta de métrica esperado; todo el texto pasa por redacción de secretos.

- **Herramientas MCP de solo lectura:** `list_sessions`, `get_session_events` y `analyze_session_process` exponen el mismo análisis a cualquier harness vía MCP.
- **Ledger de aprendizaje:** `.what-ai-do/wad-learning.json` (project-local, ignorado por git) registra ciclos `proposed -> applied -> verified` (o `rejected`) con fingerprints para evitar duplicados/oscilaciones y snapshots de métricas antes/después; `wad analyze --record-ledger` registra propuestas de forma idempotente.
- **Skills:** `wad-improve` y `wad-review` exigen citar evidencia real del análisis (sesión, seq, ruta/comando) y registrar cada ciclo en el ledger; `wad-review` permanece 100% read-only.

Matriz de plataformas (`P`):

| Plataforma | Skills | Comandos | Agente | Hooks |
| --- | --- | --- | --- | --- |
| `pi` | `.agents/skills/` | extensión `.pi/extensions/wad-commands.ts` | `.pi/agents/wad-reviewer.md` | `.pi/extensions/wad-hooks.ts` |
| `claude` | `.agents/skills/` | `.claude/commands/wad/` | `.claude/agents/wad-reviewer.md` | `.claude/hooks/wad-hook.ts` + `.claude/settings.json` |
| `opencode` | `.agents/skills/` | `.opencode/commands/wad/` | `.opencode/agents/wad-reviewer.md` | `.opencode/plugin/wad-hooks.ts` |
| `codex` | `.agents/skills/` | `.codex/prompts/wad/` | `.codex/agents/wad-reviewer.toml` | `.codex/hooks/wad-hook.ts` (experimental; no toca `config.toml`) |
| `generic` | `.agents/skills/` | — (usa skills) | — | — |

`bun run src/cli.ts wad evaluate` ejecuta 9 comprobaciones (`commands`, `agents`, `skills`, `hooks`, `report`, `learning`, `scope`, `secrets`, `idempotency`) y sale con código 1 si alguna falla. `agents` valida todos los agentes instalados (frontmatter YAML en `.md`; `name` + `developer_instructions` en `.toml`) y rechaza rutas globales; `hooks` exige que todos transpilen y no escriban fuera del proyecto; `report` exige evidencia real de sesión, al menos un hallazgo concreto y una propuesta clasificada como `agent|skill|hook`; `learning` valida esquema, contención de ruta y ausencia de secretos en `.what-ai-do/wad-learning.json`. `bun run src/wad/evaluate.ts` expone el mismo evaluador.

## Documentación adicional

- `.docs/backend/ARCHITECTURE.md` — protocolo MCP/HTTP, autenticación, `doctor`, tunnel/install y motor WAD.
- `.docs/frontend/DELETE_UX.md` — diálogo de confirmación, toasts, acciones de borrado y correcciones CSS.
