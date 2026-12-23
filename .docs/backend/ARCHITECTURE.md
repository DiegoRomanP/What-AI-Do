# Backend Architecture: MCP, Auth, Diagnostics & WAD

This document describes the server: transports, authentication, event storage, REST API,
diagnostics, and the WAD engine.

## Transports

- **Stdio (what `setup` configures)**: `bun run src/cli.ts --stdio [--no-http] [--db PATH]` creates
  the MCP server over `StdioServerTransport` and shares the database through SQLite WAL.
  Unless `--no-http` is passed, it also tries to open the HTTP server. If another process
  already owns the port, it continues with stdio only.
- **Streamable HTTP**: `POST /mcp` on the local server (`bun run dev`) or tunnel
  (`bun run tunnel`). Session state is tracked through `mcp-session-id`.

## Capture path

`adapters/hook-cli.ts`, `adapters/pi-bridge.ts`, and `adapters/opencode-plugin.ts` post events to
`POST /api/ingest`. `resolveServerUrl` (`src/paths.ts`) picks the destination: `WHAT_AI_DO_URL`,
then the project's loopback `serverUrl`, then `http://127.0.0.1:4317`. They never open SQLite.

- Network errors and HTTP errors such as `401` are ignored so the agent is never interrupted.
  Events sent while no server is listening are lost; there is no on-disk queue.
- The server writes to the database it opened at startup, and `acceptsWorkspace` decides which
  projects it takes: a project database takes only its own root (worktrees resolve to the main
  repository), the user database takes projects without their own scope, and a custom `--db` path
  takes everything. Foreign sessions and events get `409`. The stored root of a session wins over
  the incoming one. `/health` reports the scope and, for a project, a hash of its root.
- Adapters look for the token in `WHAT_AI_DO_TOKEN`, then in the `token` file of
  `WHAT_AI_DO_HOME`, `<projectRoot>/.what-ai-do/` (if that project has a config or database),
  and `~/.what-ai-do/`.
- A `.what-ai-do/config.json` or database owned by another OS user is ignored, so a shared
  parent folder cannot redirect traces or tokens.

## Subagent linking

Each subagent is a session with a `parentSessionId`; no schema change was needed.

- Antigravity: the `conversationId` returned to the parent is the child's `runId`.
  `rootConversationId` is a provisional parent when the child arrives first.
- Claude: `SubagentStart`/`SubagentStop` link one level. The `agentId` in the `Agent` tool
  response joins each delegation with its session, and reassigns the parent of nested spawns.
- Claude also sends `SubagentStop` for its internal agents (`/compact`, suggestions), with an empty
  `agent_type`; those stops are dropped. In sessions started with `--agent` or the `agent` setting
  they carry that agent's name, so they cannot be told apart.
- Claude also sends `UserPromptSubmit` for its `<task-notification>` messages and for
  `<agent-message …>` (subagent hand-backs and messages from other agents); they are not stored
  as user requests.
- The result comes from `last_assistant_message` (Claude) or an idle `Stop` (Antigravity). A
  session that receives more events becomes active again.
- Each user request (`UserPromptSubmit`, `lastUserInput`) is stored as a `thought` of kind
  `prompt`. Its `requestId` tells a repeated request apart from a repeated hook: Claude sends
  `prompt_id`; Antigravity uses the step of the last `USER_INPUT` in its transcript
  (`src/providers/antigravity/transcript.ts`). Without a `requestId`, a request equal to the
  previous one is stored once.

## Event lifecycle

`events.state` is `running`, `interrupted`, or null (finished). The column was added with an
additive migration, so rows from older databases count as finished. Rules in `src/store/sqlite.ts`:

- A start event is stored as `running`. `/api/ingest` skips starts without a `toolCallId`,
  because they could not be paired with their result.
- The result updates the running or interrupted row with the same session and `toolCallId`. It
  keeps `id`, `seq`, and `timestamp`, and replaces type, payload, and duration.
- A result for an interrupted row does not reactivate its session: Claude can deliver
  `PostToolUse` after `SubagentStop`.
- A start that arrives after its result is discarded.
- `event_count` increases on insert. Edited files, additions, and deletions count only on finish.
- If the watcher already recorded the same content within 2 seconds, the running row is
  removed and the watcher's event is kept.
- `POST /api/sessions/:id/interrupt` and ending a session turn the remaining `running` rows into
  `interrupted`.

The analyzer and `prepare_improvement` ignore events that have a state.

Other processes, such as a second stdio server, write to SQLite without going through this
server's `TraceBus`. While at least one SSE client is connected, `src/store/externalChanges.ts` polls
`PRAGMA data_version` every 500 ms and publishes `session_updated` when it changes.

## MCP protocol & authentication contract

- **OAuth discovery is explicitly unsupported**: `/.well-known/oauth-protected-resource`,
  `/.well-known/oauth-authorization-server`, `/.well-known/openid-configuration`, and
  `/register` return `404` JSON `{"error":"OAuth not supported; use Bearer token authentication"}`
  *before* the auth gate, even when an `authToken` is configured. This prevents
  `pi-mcp-adapter` from starting Dynamic Client Registration and caching
  `discoveryFailed: true`.
- **Unauthorized `/mcp`**: returns `401` with
  `WWW-Authenticate: Bearer realm="mcp-what-ai-do"` and a JSON-RPC 2.0 body:
  `{"jsonrpc":"2.0","error":{"code":-32001,"message":"Unauthorized: valid Bearer token required"},"id":null}`.
  Non-MCP API routes keep `{"error":"Unauthorized"}`.
- **HTTP method/lifecycle rules**:
  - `GET /mcp` without `mcp-session-id` → `405` with `Allow: POST, DELETE`.
  - `OPTIONS /mcp` → `204` with controlled local CORS headers including
    `Access-Control-Expose-Headers: Mcp-Session-Id`.
  - Transport + `McpServer` are closed in a `try/catch` and when a session ID is never
    initialized, so malformed/probe POSTs do not leak transports.
  - `DELETE /mcp` closes a known session cleanly.
- Auth accepts `Authorization: Bearer <token>` or the `what_ai_do_token` `HttpOnly` cookie.
  Tokens are compared in constant time; `/?token=...` exchanges a query token for the cookie.

## Token handling, tunnel & install

- `scripts/tunnel.ts` resolves the token in this order: `--token`, `WHAT_AI_DO_TOKEN`, the
  token file (only with `--persist-token`), or a generated token. `--persist-token` stores it
  with `0600` permissions in the active data directory, where the hooks look for it. Without the
  flag, the generated token changes on every launch and hooks need `WHAT_AI_DO_TOKEN`. The banner
  prints a `pi-mcp-adapter` v7 configuration with `auth: "bearer"` and
  `bearerTokenEnv: "WHAT_AI_DO_TOKEN"` rather than embedding secrets.
- `setup` delegates to each `HarnessAdapter` (see `PROVIDERS.md`) and never writes tokens.
- The older `install <pi|claude|opencode|all>` command uses `installForPlatform`. `install claude`
  registers the same hook events as `setup`,
  stores `--token` or `WHAT_AI_DO_TOKEN` in `~/.what-ai-do/token` (`0600`), never in
  `settings.json`, replaces outdated hook commands, and embeds `WHAT_AI_DO_URL` only when it is not
  the default, so the project's `serverUrl` still applies. `installForPlatform("pi", opts)` supports:
  - `--mcp` and `--transport stdio|http`
  - `stdio`: writes/merges `.pi/mcp.json` (project scope) or `~/.pi/agent/mcp.json` with
    `{"command":"bun","args":["run","<abs>/src/cli.ts","--stdio"]}`.
  - `http`: writes `{"url":".../mcp","auth":"bearer","bearerTokenEnv":"WHAT_AI_DO_TOKEN"}`.
  - Idempotent merge, never writes plaintext tokens, and warns if
    `~/.pi/agent/mcp-cache.json` contains `discoveryFailed: true` for `what-ai-do`.

## Diagnostics (`doctor`)

`src/server/doctor.ts`, exposed as `bun run src/cli.ts doctor [--url URL] [--token TOKEN] [--project DIR] [--db PATH] [--smoke] [--keep] [--json]`:

1. Checks `/health` and reports whether the server requires auth.
2. Runs a real MCP `initialize` + `tools/list` handshake over HTTP when reachable.
3. If the server requires auth, checks that hooks can find a token.
4. Runs an isolated stdio handshake with a temporary database.
5. Runs every adapter's `verify()` through `runVerificationPipeline`. The Pi adapter checks its MCP
   config for hardcoded tokens and missing `auth: "bearer"`, and its cache for
   `discoveryFailed: true`.
6. Lists each provider's status and last captured event, and flags legacy project databases.
7. Reports `ok` / `warn` / `fail` per check with actionable guidance; exit code is
   non-zero only when a check fails.

## MCP tools (19 total)

Capture/session tools: `start_session`, `log_thought`, `log_explore`, `log_file_read`,
`log_file_edit`, `log_tool_call`, `log_command`, `end_session`, `get_session_graph` (strictly read-only,
one session without subagent nodes).

Deletion tools (trace DB only): `delete_event`, `delete_session`,
`delete_all_sessions` (requires `confirm: true`).

Improvement loop tools (see `IMPROVEMENT_LOOP.md`): `prepare_improvement`,
`save_proposal`, `list_proposals`, `update_proposal` (agent transitions only).

Provider architecture is documented in `PROVIDERS.md`; the viewer panel in `../frontend/IMPROVE_PANEL.md`.

Read-only WAD analysis tools:

- `list_sessions` — `{ limit?, status?, workspaceRoot?, includeChildren? }` → recent
  sessions with counters/status.
- `get_session_events` — `{ sessionId?, offset?, limit?, types?, includeChildren? }` →
  bounded, redacted structured events for process inspection.
- `analyze_session_process` — `{ sessionId?, lastN?, workspaceRoot?, projectDir?, includeHooksLog? }`
  → `ProcessAnalysisReport` with `ProcessMetrics`, evidence-backed `FrictionFinding`s,
  and typed proposals (`agent | skill | hook`).

No MCP tool mutates the user's workspace or appends to agent context.

## REST API

All routes except `/health` require the token when the server has one.

| Route | Purpose |
| --- | --- |
| `GET /health` | Status, `authRequired`, and session count |
| `GET /api/sessions`, `POST /api/sessions` | List the latest 100 sessions (with `harness`), or create one |
| `POST /api/ingest` | Receive an event from an adapter; creates the session if needed |
| `GET /api/sessions/:id/activity` | Numbered activity tree with every subagent level |
| `GET /api/sessions/:id/graph?layout=` | Compiled graph (`wrapped`, `horizontal`, or `vertical`) with every subagent level |
| `GET /api/sessions/:id/events`, `GET /api/sessions/:id/events/:eventId` | Stored events |
| `GET /api/sessions/:id/children` | Subagent sessions |
| `GET /api/sessions/:id/export.excalidraw` | Excalidraw file |
| `POST /api/sessions/:id/resolve-link` | Link a subagent session to the call that started it |
| `POST /api/sessions/:id/interrupt`, `POST /api/sessions/:id/end` | Close running events, or the session |
| `GET /api/stream`, `GET /api/sessions/:id/stream` | SSE for all sessions, or for one |

Proposal routes are in `IMPROVEMENT_LOOP.md`.

Deletion:

- `DELETE /api/sessions/:id/events/:eventId`
- `DELETE /api/sessions/:id`
- `DELETE /api/sessions?confirm=all` (`400` without confirmation)

Read-only analysis:

- `GET /api/sessions/:id/analysis` — process analysis for one session including child
  subagents; `404` when the session does not exist.
- `GET /api/wad/insights?last=5` — aggregated analysis of the last N sessions (1–50, default 5).
  Proposals from this route always target the `pi` platform.

## WAD engine (`src/wad/`)

- `types.ts` — frozen contracts for metrics, findings, evidence, proposals, baseline
  comparison, reports, and the learning ledger.
- `analyzer.ts` — deterministic analysis over `TraceStore` (plus optionally child sessions
  and a bounded read of `.what-ai-do/wad-hooks.log`). Detects:
  `command_retry`, `edit_thrash`, `redundant_read`, `slow_step` (`durationMs >= 10_000`),
  `tool_error`, `subagent_friction`, `missing_verification`, and `sensitive_touch`.
  Generates deduped proposals typed `agent`, `skill`, or `hook` with fingerprints,
  evidence IDs, project-scoped paths/specs, expected metric deltas, and verification
  checks. All text passes through `redactSecrets()`.
- `ledger.ts` — safe/idempotent read/write of `.what-ai-do/wad-learning.json` with path
  containment, schema validation, fingerprint dedup, status transitions
  (`proposed → applied → verified`, or `rejected`), and before/after metric deltas.
- `evaluator.ts` — 9 checks: `commands`, `agents`, `skills`, `hooks`, `report`,
  `learning`, `scope`, `secrets`, `idempotency`. Agent validation covers all installed
  `.md`/`.toml` agents and rejects global path references; hooks must transpile and stay
  inside the project; reports must include real session evidence, a concrete finding, and
  a typed proposal; `learning` validates ledger schema/containment/no-secrets.
- `install.ts` — generates project-scoped WAD artifacts and enriches hook telemetry with
  `durationMs` and `sessionId` while remaining passive.
- CLI: `wad analyze [--session ID] [--last N] [--db PATH] [--project DIR] [--record-ledger] [--json]`.
- Skills: `wad-improve` and `wad-review` require evidence-backed proposals from
  `list_sessions` + `analyze_session_process` (fallback CLI `wad analyze`), ledger
  recording, and baseline comparison; `wad-review` stays read-only.

## Verification

- `bun run typecheck`
- `bun run build:web`
- `bun test`
- `bun run src/cli.ts doctor --json`
- `bun run src/cli.ts wad analyze --json`
- `bun run src/cli.ts wad evaluate --project . --platform pi --json`
