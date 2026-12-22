# Backend Architecture: MCP, Auth, Diagnostics & WAD

This document describes the server-side behavior added/updated by the MCP hardening,
delete UX, and WAD hardening work.

## Transports

- **Stdio (default for Pi)**: `bun run src/cli.ts --stdio [--no-http]` creates the MCP
  server over `StdioServerTransport` and shares `.what-ai-do/traces.db` through SQLite WAL.
  No daemon, tunnel, or token is required.
- **Streamable HTTP**: `POST /mcp` on the local server (`bun run dev`) or tunnel
  (`bun run tunnel`). Session state is tracked through `mcp-session-id`.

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

- `scripts/tunnel.ts` resolves the token in this order: `--token`, `WHAT_AI_DO_TOKEN`,
  persisted `.what-ai-do/token`, or a generated token. `--persist-token` writes the token
  with `0600` permissions so it can be reused instead of rotating per launch. The banner
  prints a `pi-mcp-adapter` v7 configuration with `auth: "bearer"` and
  `bearerTokenEnv: "WHAT_AI_DO_TOKEN"` rather than embedding secrets.
- `src/install.ts` `installForPlatform("pi", opts)` supports:
  - `--mcp` and `--transport stdio|http`
  - `stdio`: writes/merges `.pi/mcp.json` (project scope) or `~/.pi/agent/mcp.json` with
    `{"command":"bun","args":["run","<abs>/src/cli.ts","--stdio"]}`.
  - `http`: writes `{"url":".../mcp","auth":"bearer","bearerTokenEnv":"WHAT_AI_DO_TOKEN"}`.
  - Idempotent merge, never writes plaintext tokens, and warns if
    `~/.pi/agent/mcp-cache.json` contains `discoveryFailed: true` for `what-ai-do`.

## Diagnostics (`doctor`)

`src/server/doctor.ts`, exposed as `bun run src/cli.ts doctor [--url URL] [--token TOKEN] [--project DIR] [--json]`:

1. Checks `/health` and reports whether the server requires auth.
2. Runs a real MCP `initialize` + `tools/list` handshake over HTTP when reachable.
3. Runs an isolated stdio handshake with a temporary/read-only database.
4. Inspects `.pi/mcp.json` and `~/.pi/agent/mcp.json` for hardcoded tokens, conflicting
   URLs, or HTTP configs missing `auth: "bearer"`.
5. Reads `~/.pi/agent/mcp-cache.json` (read-only) to detect `discoveryFailed: true`.
6. Reports `ok` / `warn` / `fail` per check with actionable guidance; exit code is
   non-zero only when a check fails.

## MCP tools (19 total)

Capture/session tools: `start_session`, `log_thought`, `log_explore`, `log_file_read`,
`log_file_edit`, `log_tool_call`, `log_command`, `end_session`, `get_session_graph` (strictly read-only).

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

## REST API additions

Existing session/event deletion endpoints remain:

- `DELETE /api/sessions/:id/events/:eventId`
- `DELETE /api/sessions/:id`
- `DELETE /api/sessions?confirm=all` (`400` without confirmation)

Read-only authenticated analysis endpoints:

- `GET /api/sessions/:id/analysis` — process analysis for one session including child
  subagents; `404` when the session does not exist.
- `GET /api/wad/insights?last=5` — aggregated analysis of the last N sessions (bounded).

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
