# mcp-what-ai-do

Local-first MCP server, passive agent-trace observer, and interactive **Excalidraw-style graph viewer** for AI coding sessions—with an **evidence-backed improvement loop** that stays strictly under human approval.

Works with **Claude Code**, **Codex CLI**, **Antigravity**, **Pi**, **OpenCode**, and any MCP client (`stdio` or Streamable HTTP `/mcp`).

## What It Does

- **Visualize every session:** thoughts, explored folders, file reads, git-style red/green diffs, tool calls, shell commands (with error status and duration), and linked subagent branches—exportable as real `.excalidraw` files.
- **Capture passively across agents:** native hooks, extensions, and plugins record traces without blocking your agent or injecting context—even when the viewer server is stopped.
- **Project-scoped or central storage:** Initialize a repo with `setup --scope project` to keep `.what-ai-do/config.json` and `.what-ai-do/traces.db` completely isolated inside the project (zero writes to `~/`). Without project scope, traces default to `~/.what-ai-do/traces.db`, always filtered by `workspaceRoot`.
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

## Provider Support Matrix

One idempotent command merges MCP config, capture hooks, and skills without overwriting existing settings (backups saved as `.bak`, atomic writes, `--dry-run`, and `--remove` supported):

```bash
mcp-what-ai-do setup --provider <claude|codex|antigravity|pi|opencode|all> --scope <user|project> [--dry-run] [--remove]
```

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

1. In the viewer, open the **Improve** panel to inspect **Findings** (clicking a finding highlights and frames its nodes in the graph).
2. Click **Propose improvement** to copy a neutral prompt valid in any MCP agent, or invoke the MCP prompt `improve` / tool `prepare_improvement`.
3. Your agent investigates the root cause in your code, calls `save_proposal` (citing real `sessionId`, `eventIds`, and relative paths inside `workspaceRoot`), and waits—or reports *"no justified improvement"* if evidence is insufficient.
4. Review and **Approve** or **Reject** in the viewer's **Proposals** tab or from the CLI:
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
- **No tokens in third-party configs:** Adapters read `WHAT_AI_DO_TOKEN` or `~/.what-ai-do/token` (`0600`). Authenticated tunnels (`bun run tunnel`) protect `/mcp`, `/api/*`, SSE streams, and the viewer with a Bearer token and `HttpOnly; SameSite=Lax` cookie.

## CLI Reference

| Command | Purpose |
| --- | --- |
| `mcp-what-ai-do setup [--provider ...] [--scope user\|project] [--dry-run] [--remove]` | Install or remove MCP config, hooks, and skills (alias: `install`) |
| `mcp-what-ai-do serve [--port 4317] [--db PATH]` | Start the local HTTP viewer, REST API, and Streamable HTTP `/mcp` |
| `mcp-what-ai-do --stdio [--no-http] [--db PATH]` | Run the MCP server over stdio (shares SQLite via WAL) |
| `mcp-what-ai-do doctor [--url URL] [--project DIR] [--smoke] [--json]` | Run core + harness verification pipeline; `--smoke` executes an isolated temp-dir read/delegate capture check |
| `mcp-what-ai-do proposals list\|approve\|reject [--workspace DIR] [--id ID]` | Review and decide on improvement proposals from the terminal |
| `mcp-what-ai-do wad detect\|install\|analyze\|evaluate\|doctor` | Project-scoped WAD analysis, learning ledger, 9-check evaluator, and `wad:doctor` live session verification (`--verify-session`) |

### Remote Access (Cloudflare Quick Tunnel)

```bash
bun run tunnel
```

Starts an authenticated local server behind a temporary `trycloudflare.com` URL and prints ready-to-use viewer and Streamable HTTP `/mcp` connection details.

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
- [Improve Panel](.docs/frontend/IMPROVE_PANEL.md) — Viewer UI, evidence highlighting, accessibility, and sync
- [Delete UX](.docs/frontend/DELETE_UX.md) — Confirmation dialogs, toasts, and session actions

## License

[MIT](LICENSE)
