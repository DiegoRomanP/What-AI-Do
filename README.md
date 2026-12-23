# mcp-what-ai-do

Local-first MCP server, passive agent-trace observer, and interactive **Excalidraw-style graph viewer** for AI coding sessions—with an **evidence-backed improvement loop** that stays strictly under human approval.

Works with **Claude Code**, **Codex CLI**, **Antigravity**, **Pi**, **OpenCode**, and any MCP client (`stdio` or Streamable HTTP `/mcp`).

## What It Does

- **Read every session:** a numbered activity timeline with one sentence per action, subagents nested as 4.1, 4.2…, harness logos, and git-style red/green diffs. A graph tab shows the same steps, exportable as real `.excalidraw` files. The viewer is in Spanish.
- **Capture passively across agents:** native hooks, extensions, and plugins send traces to the local server without injecting context or failing your agent. Capture needs a running server (see [Capture requirements](#capture-requirements)).
- **Follow work live:** a tool call appears as running when it starts, and the same row updates when it finishes.
- **Project-scoped or central storage:** Initialize a repo with `setup --scope project` to keep config and database in `.what-ai-do/` inside the project (setup writes nothing to `~/`). Without project scope, traces default to `~/.what-ai-do/traces.db`.
- **Improve the project, not just habits:** neutral MCP tools deliver a redacted, <= 10 KB evidence brief to your agent, which inspects your code and submits a proposal for **human approval** before anything changes.

## Quick Start

Requires **Bun >= 1.2**.

```bash
bun add -g mcp-what-ai-do
mcp-what-ai-do setup --provider all --scope user --dry-run
mcp-what-ai-do setup --provider claude --scope user
```

Start the local viewer and open `http://127.0.0.1:4317`:

```bash
mcp-what-ai-do serve
```

Verify your setup:

```bash
mcp-what-ai-do doctor
```

> **Tip:** To run without installing globally, clone the repo and use `bun install && bun run build:web && bun run dev`. Note that `setup` warns if invoked from a temporary `bunx` cache path because hooks require stable absolute paths.

## Capture Requirements

Hooks, extensions, and plugins send events over HTTP. The destination is, in order: `WHAT_AI_DO_URL`, the project's `serverUrl` in `.what-ai-do/config.json`, or `http://127.0.0.1:4317`.

- **A server must be listening.** Run `mcp-what-ai-do serve`, or let your agent start the `--stdio` MCP server, which also opens the HTTP port unless you pass `--no-http`. Events sent while nothing is listening are lost: there is no on-disk queue, and the agent sees no error.
- **One server per project.** `setup --scope project` stores a `serverUrl` with a stable port (or the `--url` you pass), and `serve` uses it. `serverUrl` is only accepted if it is loopback.
- **Foreign events are rejected.** A server with a project database answers `409` to other projects (Git worktrees count as their main repository). A server with the user database rejects projects that have their own scope, so each of those needs its own server. `doctor` warns when the configured URL belongs to another project.

## Provider Support Matrix

One idempotent command merges MCP config, capture hooks, and skills without overwriting existing settings (backups saved as `.bak`, atomic writes, `--dry-run`, and `--remove` supported):

```bash
mcp-what-ai-do setup --provider <claude|codex|antigravity|pi|opencode|generic|all> --scope <user|project> [--dry-run] [--remove]
```

Without `--scope`, setup uses `project`. Without `--provider`, it targets the harnesses it detects.

| Provider | MCP Config | Capture Mechanism | Skills Path | Known Limits |
| --- | --- | --- | --- | --- |
| **Claude Code** | `.mcp.json` / `~/.claude.json` | `settings.json` hooks (`PostToolUseFailure`, `UserPromptSubmit`, `duration_ms`) | `.claude/skills` | Duplicate hooks across `settings.json` and `settings.local.json` are flagged by `doctor` |
| **Codex CLI** | `.codex/config.toml` | `hooks.json` + multi-file `apply_patch` parser | `.agents/skills` | Approve hooks in Codex via `/hooks` |
| **Antigravity** | `.agents/plugins/what-ai-do/{plugin.json,mcp_config.json}` (project) / `~/.gemini/config/mcp_config.json` (user) | Native `hooks.json` keyed under `"what-ai-do"` (`PreToolUse`/`PostToolUse` + flat `Stop`) | `.agents/skills` | Trust the project folder on first run |
| **Pi** | `.pi/mcp.json` / `~/.pi/agent/mcp.json` | `.pi/extensions/mcp-what-ai-do.ts` (project) / `~/.pi/agent/extensions/` (user) | `.agents/skills` | Foreground subagents are summarized rather than linked as child traces |
| **OpenCode** | `opencode.json(c)` | `.opencode/plugins/` dual V2 `setup()` / V1 `server()` export | `.agents/skills` | Unparseable JSONC is left untouched and prints a manual snippet |
| **Generic MCP** | Printed JSON snippet | `log_*` MCP tools | — | No native lifecycle hooks |

## The Improvement Loop

The server provides **verified facts** from SQLite; your agent reads your codebase and writes proposals. Approval is always **human-only**.

```text
Capture traces ──► prepare_improvement (read-only, <= 10 KB brief)
                       │
                       ▼
            Agent inspects project files
                       │
                       ▼
            save_proposal (validated eventIds & paths)
                       │
                       ▼
        Human approves/rejects (Viewer UI or CLI)
                       │
                       ▼
       Agent implements ──► update_proposal(applied)
                       │
                       ▼
     New sessions run ──► update_proposal(verified + metric delta)
```

1. In the viewer, open the **Mejorar** panel to inspect **Hallazgos** (clicking a finding highlights and frames its nodes in the graph).
2. Click **Proponer mejora** to copy a neutral prompt valid in any MCP agent, or invoke the MCP prompt `improve` / tool `prepare_improvement`.
3. Your agent investigates the root cause in your code, calls `save_proposal` (citing real `sessionId`, `eventIds`, and relative paths inside `workspaceRoot`), and waits—or reports *"no justified improvement"* if evidence is insufficient.
4. Review and **Aprobar** or **Rechazar** in the viewer's **Propuestas** tab or from the CLI:
   ```bash
   mcp-what-ai-do proposals list --workspace .
   mcp-what-ai-do proposals approve --id <id>
   mcp-what-ai-do proposals reject --id <id> --note "Not needed"
   ```
5. After approval and implementation, the agent marks the proposal `applied`, and after new sessions run, marks it `verified` to record the metric delta.

## Local Data & Security

- **Project-first storage:** When `<projectRoot>/.what-ai-do/config.json` (or `.what-ai-do/traces.db`) exists, CLI commands (`serve`, `--stdio`, `proposals`, `doctor`, `wad analyze`) automatically use `<projectRoot>/.what-ai-do/traces.db`. Otherwise they fall back to `~/.what-ai-do/traces.db` (directory permissions `0700`). Override anytime with `WHAT_AI_DO_HOME` or `--db <path>`.
- **Legacy databases:** Existing per-project `.what-ai-do/traces.db` files without a `config.json` (`scope: "project"`) are flagged by `doctor` as legacy and never migrated or deleted automatically.
- **Strictly passive & zero workspace edits:** None of the **19 MCP tools** modifies files in your project or injects context into your agent. `list_sessions`, `get_session_events`, `get_session_graph`, `analyze_session_process`, `prepare_improvement`, and `list_proposals` are read-only.
- **Secret redaction:** Sensitive paths (`.env*`, `*.pem`, `*.key`, `id_rsa*`, `*secret*`, `*credentials*`), binary files, and files > 512 KB are skipped. Secret tokens (`sk-...`, `ghp_...`, `AKIA...`, `Bearer ...`, private keys) are replaced with `[REDACTED]`.
- **Untrusted-data boundary:** Trace excerpts inside `prepare_improvement` briefs are bounded, redacted, and explicitly marked as untrusted data rather than instructions.
- **Tokens:** `setup` never writes tokens into agent configs. Adapters read `WHAT_AI_DO_TOKEN`, then the `token` file (`0600`) in `WHAT_AI_DO_HOME`, the project's `.what-ai-do/`, or `~/.what-ai-do/`. The older `install claude` command stores `--token` or `WHAT_AI_DO_TOKEN` in `~/.what-ai-do/token` (`0600`) and removes a token that a previous version wrote into `settings.json`; rotate it if it did. Authenticated tunnels (`bun run tunnel`) protect `/mcp`, `/api/*`, SSE streams, and the viewer with a Bearer token and `HttpOnly; SameSite=Lax` cookie.

## CLI Reference

| Command | Purpose |
| --- | --- |
| `mcp-what-ai-do setup [--provider ...] [--scope user\|project] [--dry-run] [--remove]` | Install or remove MCP config, hooks, and skills |
| `mcp-what-ai-do install <pi\|claude\|opencode\|all>` | Older installer, kept for compatibility; prefer `setup` |
| `mcp-what-ai-do serve [--port N] [--host 127.0.0.1] [--db PATH] [--token TOKEN] [--watch DIR]` | Start the local HTTP viewer, REST API, and Streamable HTTP `/mcp` |
| `mcp-what-ai-do --stdio [--no-http] [--db PATH]` | Run the MCP server over stdio (shares SQLite via WAL) |
| `mcp-what-ai-do doctor [--url URL] [--project DIR] [--smoke] [--json]` | Run core + harness verification pipeline; `--smoke` checks storage with a read and a delegated write in a temp directory, without exercising the agent's hooks |
| `mcp-what-ai-do proposals list\|approve\|reject [--workspace DIR] [--id ID]` | Review and decide on improvement proposals from the terminal |
| `mcp-what-ai-do wad detect\|install\|analyze\|evaluate\|doctor` | Project-scoped WAD analysis, learning ledger, 9-check evaluator, and `wad:doctor` live session verification (`--verify-session`) |

### Environment Variables

Command-line flags take precedence over these variables.

| Variable | Purpose |
| --- | --- |
| `WHAT_AI_DO_HOME` | Directory for the database and token file |
| `WHAT_AI_DO_DB` | Database path; takes precedence over `WHAT_AI_DO_HOME` |
| `WHAT_AI_DO_URL` | Server that hooks send events to, and that `doctor` checks; overrides the project's `serverUrl` |
| `WHAT_AI_DO_TOKEN` | Bearer token for the server and the adapters |
| `WHAT_AI_DO_HOST`, `WHAT_AI_DO_PORT` | Address the server binds to |
| `WHAT_AI_DO_PUBLIC_URL` | Base URL used in viewer links |
| `WHAT_AI_DO_WATCH` | Directory to watch for file edits (`serve` and the tunnel) |

### Remote Access (Cloudflare Quick Tunnel)

```bash
bun run tunnel
```

Starts an authenticated local server behind a temporary `trycloudflare.com` URL and prints ready-to-use viewer and Streamable HTTP `/mcp` connection details. It requires `cloudflared`. The token changes on every launch unless you pass `--persist-token`.

Quick Tunnels do not support SSE, so the remote viewer does not update live. Use the local viewer for that.

### Deleting Stored Traces

Traces can be deleted permanently at any level (counters stay consistent and full purges checkpoint the SQLite WAL):

- **UI:** Trash buttons on session rows, active session header, or individual node events (confirmed via accessible `<dialog>`).
- **MCP:** `delete_event`, `delete_session`, `delete_all_sessions` (requires `confirm: true`).
- **REST:** `DELETE /api/sessions/:id/events/:eventId`, `DELETE /api/sessions/:id`, `DELETE /api/sessions?confirm=all`.

## Development

```bash
bun install
bun run typecheck
bun run build:web
bun test
bun run sandbox:init
```

`bun run sandbox:init` creates a disposable Git repo at `.sandbox/demo-repo` with a small intentional bug for safe end-to-end testing. See [CONTRIBUTING.md](CONTRIBUTING.md) for how to add a new provider.

## Documentation

- [Backend Architecture](.docs/backend/ARCHITECTURE.md) — MCP/HTTP protocol, auth, `doctor`, and 19-tool reference
- [Providers & Harness Architecture](.docs/backend/PROVIDERS.md) — `HarnessAdapter`, `HarnessRegistry`, `VerificationCheck` pipeline, `wad:doctor`, and TCK
- [Improvement Loop](.docs/backend/IMPROVEMENT_LOOP.md) — Proposal schema, 10 KB brief budget, transitions, and REST routes
- [Activity View](.docs/frontend/ACTIVITY_VIEW.md) — Timeline, subagent tree, sentences, and harness logos
- [Live Activity](.docs/frontend/LIVE_ACTIVITY.md) — Running and interrupted events, streams, and refresh
- [Improve Panel](.docs/frontend/IMPROVE_PANEL.md) — Viewer UI, evidence highlighting, accessibility, and sync
- [Delete UX](.docs/frontend/DELETE_UX.md) — Confirmation dialogs, toasts, and session actions

## License

[MIT](LICENSE)
