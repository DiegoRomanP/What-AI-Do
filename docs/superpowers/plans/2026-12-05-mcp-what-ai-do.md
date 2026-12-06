# `mcp-what-ai-do` Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Build a Bun + TypeScript MCP server, passive agent capture adapters (Pi, Claude Code, Codex), intelligent graph compiler, Excalidraw-style Rough.js web viewer with Git-style red/green diffs and `.excalidraw` export, and verify it end-to-end in an isolated Pi sandbox over a temporary Cloudflare Tunnel.

**Architecture:** All agent activity (explicit MCP calls over Streamable HTTP `/mcp` or `--stdio`, in-process passive Pi extension events via `adapters/pi-bridge.ts`, and Claude/Codex `PreToolUse`/`PostToolUse`/`Stop` stdin hooks via `adapters/hook-cli.ts`) normalizes into `bun:sqlite` via a shared ingestion pipeline and pub/sub bus. A deterministic graph compiler turns chronological events into typed nodes, phase frames, causal `read -> edit` edges, and coordinates shared between a Rough.js SVG web UI (with live SSE + slide-over red/green diff inspector) and an Excalidraw v2 JSON exporter.

**Tech Stack:** Bun (`Bun.serve`, `bun:sqlite`, `bun test`, `Bun.build`), TypeScript, `@modelcontextprotocol/sdk`, `zod`, `diff`, `roughjs`, `cloudflared` CLI (for temporary tunnel testing).

**Spec:** `docs/superpowers/specs/2026-12-05-mcp-what-ai-do-design.md`

## Global Constraints

- Runtime is Bun + TypeScript (`100%` TS/Bun, no Python/Rust/Go split).
- MCP server exposes **Streamable HTTP** at `/mcp` (never legacy `/sse`-only) and optional **`--stdio`** mode sharing the same `bun:sqlite` store.
- **Strict Read-Only / Passive Observer Contract**:
  - MCP server exposes zero workspace-mutating tools and returns only fixed minimal deterministic metadata (`{ ok, sessionId, eventId, seq, viewerUrl }`) to prevent indirect prompt injection.
  - `adapters/pi-bridge.ts` subscribes only as a passive observer, returns `undefined` from every handler, never mutates event objects or context, and ships HTTP events through a non-blocking async fire-and-forget queue.
  - `adapters/hook-cli.ts` (`hook claude` / `hook codex`) prints empty stdout and always exits `0`.
- **Two-layer secret redaction**: sensitive filenames (`.env`, `.env.*`, `*.pem`, `*.key`, `id_rsa*`, `*secret*`) skip content storage (`redacted: true`); high-confidence secret patterns (`-----BEGIN ... PRIVATE KEY-----`, `ghp_...`, `github_pat_...`, `sk-...`, `AKIA[0-9A-Z]{16}`, `Bearer <token>`) are replaced with `[REDACTED]` across diffs, outputs, tool args, and thoughts.
- **Size/binary guards**: cap captured file snapshots/diffs at 512 KB and skip binary buffers cleanly; bound captured thought detail at 4,000 chars and canvas summary at 120 chars.
- **Tunnel auth**: local `127.0.0.1` mode defaults to unauthenticated unless `WHAT_AI_DO_TOKEN` is set; tunnel mode (`bun run tunnel` / `--require-auth`) mandates Bearer token auth across `/mcp`, `/api/*`, SSE, and the web UI (via `/?token=<token>` HttpOnly SameSite=Lax cookie bootstrap).

## Review Focus

1. **Tunnel authentication bypass**: Unauthenticated or wrong-token requests to `/mcp`, `/api/ingest`, `/api/sessions`, `/api/sessions/:id/stream`, and `/` when `authToken` is enabled must return `401` and never set a session cookie (pinned in Task 4).
2. **Secret, binary, and >512 KB file leakage**: Capturing edits to `.env` or `id_rsa`, strings containing `sk-...`/`ghp_...`/`AKIA...`/`Bearer ...`, NUL-byte binaries, or >512 KB files must never persist raw secrets or stall diffing (pinned in Task 1).
3. **Passive observer non-mutation & offline fail-open**: When the server is down or returns `500`/timeout, `pi-bridge` handlers must return `undefined` without throwing or blocking, and `hook-cli` must emit empty stdout and exit `0` (pinned in Task 5).
4. **Concurrent sessions, duplicate edits, & missing session fallback**: Interleaved multi-session events must stay isolated, duplicate `file_edit` events within 2s with matching path/hash must merge into one node, and `get_session_graph()` without `session_id` must resolve transport session first then latest (pinned in Tasks 2, 3, 4).
5. **XSS & prompt-injection containment**: Diff lines/filenames containing `<script>` tags must be escaped safely in the web UI inspector, and MCP tool responses must never echo untrusted event text back to the calling agent (pinned in Tasks 4 & 6).

---

### Task 1: Project Scaffold, Canonical Types, Secret Redaction & Diff Engine

**Files:**
- Create: `package.json`, `tsconfig.json`, `.gitignore`
- Create: `src/graph/types.ts`
- Create: `src/capture/redaction.ts`
- Create: `src/capture/diff.ts`
- Test: `tests/redaction.test.ts`, `tests/diff.test.ts`

**Interfaces:**
- Consumes: `diff` npm package (`structuredPatch`)
- Produces:
  - `src/graph/types.ts`: `EventType`, `EventSource`, `DiffLine`, `DiffHunk`, `TraceSession`, `TraceEvent`, `TraceEventInput`, `GraphNode`, `GraphEdge`, `PhaseFrame`, `CompiledGraph`
  - `src/capture/redaction.ts`: `MAX_CAPTURE_BYTES = 512 * 1024`, `MAX_THOUGHT_DETAIL = 4000`, `MAX_THOUGHT_SUMMARY = 120`, `isSensitivePath(filePath: string): boolean`, `isBinaryContent(content: string | Uint8Array): boolean`, `redactSecrets(text: string): string`, `sanitizeUnknown(value: unknown): unknown`, `truncateThought(text: string): { summary: string; detail: string }`
  - `src/capture/diff.ts`: `computeStructuredDiff(before: string | undefined, after: string | undefined, filePath: string): { changeType: "create" | "modify" | "delete"; diffHunks: DiffHunk[]; additions: number; deletions: number; redacted: boolean; skippedReason?: "sensitive" | "binary" | "too_large"; contentHash: string }`

- [ ] **Step 1: Initialize git repo, scaffold `package.json`, `tsconfig.json`, `.gitignore`, and install dependencies**
  - Dependencies: `@modelcontextprotocol/sdk`, `zod`, `diff`, `roughjs` (devDeps: `@types/diff`, `@types/bun`, `typescript`).
  - Scripts in `package.json`: `dev`, `start`, `stdio`, `build:web`, `tunnel`, `test`.
  - Run: `bun install`

- [ ] **Step 2: Create canonical types in `src/graph/types.ts`**
  - Define exact union types for all 8 event kinds (`session_start`, `thought`, `explore`, `file_read`, `file_edit`, `tool_call`, `command`, `session_end`), `DiffHunk`, `DiffLine` (`kind: "add" | "del" | "context"`, `oldLine`, `newLine`, `text`), `GraphNode` (with `x, y, width, height, seed, turnIndex, phaseId, badgeCount`), `GraphEdge` (`kind: "sequence" | "reference"`), `PhaseFrame`, and `CompiledGraph`.

- [ ] **Step 3: Write failing tests in `tests/redaction.test.ts` and `tests/diff.test.ts`**
  - `tests/redaction.test.ts`:
    - `isSensitivePath` returns `true` for `.env`, `.env.local`, `config/prod.env`, `certs/server.pem`, `keys/app.key`, `~/.ssh/id_rsa`, `api_secret.json`; returns `false` for `src/auth.ts`, `src/environment.ts`.
    - `redactSecrets` replaces `sk-proj-abc123456789012345678`, `ghp_abcdefghijklmnopqrstuvwxyz1234567890`, `github_pat_11ABCDEF1234567890_xyz`, `AKIAIOSFODNN7EXAMPLE`, `Bearer eyJhbGciOi.abc.def`, and `-----BEGIN RSA PRIVATE KEY-----\n...\n-----END RSA PRIVATE KEY-----` with `[REDACTED]`.
    - `isBinaryContent` detects NUL bytes; `truncateThought` caps `summary` <= 120 chars and `detail` <= 4,000 chars.
  - `tests/diff.test.ts`:
    - `computeStructuredDiff` on modified file produces exact `oldLine`/`newLine`, `add`/`del`/`context` lines, accurate `additions` and `deletions` counts, and deterministic `contentHash`.
    - `computeStructuredDiff` on created file (`before: undefined`) sets `changeType: "create"`; deleted file (`after: undefined`) sets `changeType: "delete"`.
    - Sensitive path (`.env`) returns `redacted: true`, `skippedReason: "sensitive"`, empty `diffHunks`, `additions: 0`, `deletions: 0`.
    - Content containing `sk-...` or `AKIA...` has secret lines redacted in `diffHunks`.
    - Binary NUL-byte content returns `skippedReason: "binary"`, empty `diffHunks`.
    - File > 512 KB returns `skippedReason: "too_large"`, empty `diffHunks`.

- [ ] **Step 4: Run RED test check**
  - Run: `bun test tests/redaction.test.ts tests/diff.test.ts`
  - Expected: FAIL (modules missing).

- [ ] **Step 5: Implement `src/capture/redaction.ts` and `src/capture/diff.ts`**
  - Implement exact exported signatures using `structuredPatch` from `diff` with 3 context lines and Bun's `Bun.CryptoHasher("sha256")` for `contentHash`.

- [ ] **Step 6: Run GREEN test check**
  - Run: `bun test tests/redaction.test.ts tests/diff.test.ts`
  - Expected: PASS (all assertions green).

- [ ] **Step 7: Commit slice**
  - Commit message: `feat: scaffold bun project with redaction and structured diff engine`

---

### Task 2: SQLite Storage Layer & Live Event Bus

**Files:**
- Create: `src/storage/db.ts`
- Create: `src/storage/bus.ts`
- Test: `tests/storage.test.ts`

**Interfaces:**
- Consumes: `src/graph/types.ts`
- Produces:
  - `src/storage/db.ts`: `class TraceStore` with `constructor(dbPath: string)`, `close()`, `createSession(input): TraceSession`, `ensureSession(sessionId: string, defaults?): TraceSession`, `endSession(sessionId: string, status: "completed" | "failed" | "stopped", summary?: string): TraceSession | null`, `appendEvent(sessionId: string, event: TraceEventInput): TraceEvent`, `listSessions(limit?: number): TraceSession[]`, `getSession(sessionId: string): TraceSession | null`, `getSessionEvents(sessionId: string): TraceEvent[]`, `getEventById(sessionId: string, eventId: string): TraceEvent | null`, `bindTransportSession(transportId: string, sessionId: string): void`, `resolveSessionId(explicitId?: string, transportId?: string): { sessionId: string; resolvedFrom: "explicit" | "transport" | "latest" } | null`
  - `src/storage/bus.ts`: `class TraceBus` with `publish(sessionId: string, event: TraceEvent): void`, `subscribe(sessionId: string, listener: (event: TraceEvent) => void): () => void`

- [ ] **Step 1: Write failing tests in `tests/storage.test.ts`**
  - Creates sessions, appends ordered events with monotonic per-session `seq` (`1, 2, 3`), persists across reopening the same SQLite file.
  - Interleaved events across two concurrent sessions keep separate `seq` sequences and never bleed across `getSessionEvents`.
  - `resolveSessionId` resolves explicit ID first, then transport-bound ID, then most recently updated session, or `null` when empty.
  - `TraceBus` delivers published events only to subscribers of that `sessionId` and stops after unsubscribe.

- [ ] **Step 2: Run RED test check**
  - Run: `bun test tests/storage.test.ts`
  - Expected: FAIL.

- [ ] **Step 3: Implement `src/storage/db.ts` and `src/storage/bus.ts`**
  - Use `bun:sqlite` with `PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON;`.
  - Schema tables: `sessions` (`id`, `title`, `agent_name`, `model`, `workspace_root`, `prompt`, `status`, `created_at`, `updated_at`, `ended_at`, `summary`) and `events` (`id`, `session_id`, `seq`, `type`, `source`, `turn_index`, `tool_call_id`, `parent_tool_call_id`, `timestamp`, `duration_ms`, `payload_json`), with index on `(session_id, seq)`.

- [ ] **Step 4: Run GREEN test check**
  - Run: `bun test tests/storage.test.ts`
  - Expected: PASS.

- [ ] **Step 5: Commit slice**
  - Commit message: `feat: add bun:sqlite trace store and session pubsub bus`

---

### Task 3: Intelligent Graph Compiler & Excalidraw v2 Exporter

**Files:**
- Create: `src/graph/compiler.ts`
- Create: `src/graph/excalidraw.ts`
- Test: `tests/compiler.test.ts`, `tests/excalidraw.test.ts`

**Interfaces:**
- Consumes: `src/graph/types.ts`
- Produces:
  - `src/graph/compiler.ts`: `compileSessionGraph(session: TraceSession, events: TraceEvent[], options?: { layout?: "wrapped" | "horizontal" | "vertical"; columns?: number }): CompiledGraph`
  - `src/graph/excalidraw.ts`: `exportExcalidrawScene(graph: CompiledGraph): ExcalidrawSceneV2` (typed Excalidraw v2 JSON object with `type: "excalidraw"`, `version: 2`, `elements`, `appState`, `files`)

- [ ] **Step 1: Write failing tests in `tests/compiler.test.ts` and `tests/excalidraw.test.ts`**
  - `tests/compiler.test.ts`:
    - Builds sequential `sequence` edges across `session_start -> thought -> explore -> file_read -> file_edit -> command -> session_end`.
    - Deduplicates two `file_edit` events with matching `path` and `contentHash` arriving within 2,000 ms (e.g. `pi-bridge` + `watcher`), keeping one enriched node.
    - Collapses repeated identical `file_read` of the same path within the same `turnIndex` (when no edit happened in between) into `badgeCount: 2`, while keeping separate nodes if an edit occurred between reads.
    - Emits dashed `reference` edge (`label: "read → edit"`) when `file_edit` modifies a file earlier seen in `file_read`, and `"found → edit"` when earlier explored via `explore` in its parent folder.
    - Groups 2+ contiguous `explore`/`file_read` nodes into an `Explore` `PhaseFrame`, 2+ contiguous `file_edit` into an `Edit` `PhaseFrame`, and 2+ contiguous `command` into a `Verify` `PhaseFrame`.
    - Assigns non-overlapping deterministic `(x, y, width, height)` coordinates and deterministic numeric `seed` per node across repeated compilations; computes session summary totals (`totalNodes`, `filesEdited`, `totalAdditions`, `totalDeletions`).
  - `tests/excalidraw.test.ts`:
    - `exportExcalidrawScene` returns `type === "excalidraw"`, `version === 2`, non-empty `elements`, matching frame rectangles, node rectangles with bound text elements (`containerId` matches rectangle `id`), arrow elements with valid `startBinding.elementId` and `endBinding.elementId` pointing to real node IDs, and deterministic seeds.

- [ ] **Step 2: Run RED test check**
  - Run: `bun test tests/compiler.test.ts tests/excalidraw.test.ts`
  - Expected: FAIL.

- [ ] **Step 3: Implement `src/graph/compiler.ts` and `src/graph/excalidraw.ts`**
  - Serpentine / row-wrapped left-to-right grid (`columns = 4`, horizontal gap 90px, vertical row gap 140px, standard node 240×86px) plus `horizontal` and `vertical` options.
  - Excalidraw v2 palette matches spec pastel colors (`thought` `#ede9fe`/`#6d28d9`, `explore` `#e0f2fe`/`#0369a1`, `file_read` `#fef3c7`/`#b45309`, `file_edit` `#dcfce7`/`#15803d`, `command`/`tool_call` `#ffedd5`/`#c2410c`, start/end `#f1f5f9`/`#334155`).

- [ ] **Step 4: Run GREEN test check**
  - Run: `bun test tests/compiler.test.ts tests/excalidraw.test.ts`
  - Expected: PASS.

- [ ] **Step 5: Commit slice**
  - Commit message: `feat: implement intelligent graph compiler and excalidraw v2 exporter`

---

### Task 4: MCP Server (Streamable HTTP + Stdio), Auth Guard & Ingestion API

**Files:**
- Create: `src/mcp/tools.ts`
- Create: `src/mcp/server.ts`
- Create: `src/server.ts`
- Create: `src/cli.ts`
- Test: `tests/mcp-http.test.ts`

**Interfaces:**
- Consumes: `TraceStore`, `TraceBus`, `computeStructuredDiff`, `redactSecrets`, `sanitizeUnknown`, `truncateThought`, `compileSessionGraph`, `exportExcalidrawScene`
- Produces:
  - `src/mcp/tools.ts`: `registerTraceTools(mcpServer, deps)` + `ingestNormalizedEvent(store, bus, input)` shared by MCP tools and `/api/ingest`
  - `src/mcp/server.ts`: `createMcpServer(deps)`
  - `src/server.ts`: `startTraceServer(options: { port?: number; hostname?: string; dbPath?: string; authToken?: string; webDir?: string; publicBaseUrl?: string }): Promise<{ server; url; port; store; bus; stop: () => Promise<void> }>`
  - `src/cli.ts`: CLI entrypoint (`serve`, `--stdio`, `--port`, `--db`, `--require-auth`, `--token`, `hook claude`, `hook codex`)

- [ ] **Step 1: Write failing tests in `tests/mcp-http.test.ts`**
  - MCP Streamable HTTP handshake (`initialize`, `tools/list`, `tools/call`) at `POST /mcp` returns all 8 tools (`start_session`, `log_thought`, `log_explore`, `log_file_read`, `log_file_change`, `log_tool_call`, `end_session`, `get_session_graph`) and resources (`trace://sessions`).
  - Calling `start_session`, `log_thought`, `log_file_read`, `log_file_change` (with `before_content`/`after_content`), `get_session_graph` returns **only fixed minimal metadata** (never echoing injected prompt text from `detail` or diff lines back in MCP tool response).
  - `get_session_graph()` with omitted `session_id` resolves transport-bound session first, then latest.
  - `POST /api/ingest` accepts events, computes red/green diffs for `file_edit`, persists them, and pushes updates to `GET /api/sessions/:id/stream` SSE subscribers.
  - `GET /api/sessions/:id/graph`, `GET /api/sessions/:id/nodes/:nodeId`, and `GET /api/sessions/:id/export.excalidraw` return valid JSON.
  - **Auth enforcement**: when `authToken` is set, unauthenticated and wrong-token requests to `/mcp`, `/api/ingest`, `/api/sessions`, `/api/sessions/:id/stream`, and `/` return `401` with no `Set-Cookie`; `GET /?token=<valid>` sets `HttpOnly; SameSite=Lax` cookie and redirects to `/`; `Authorization: Bearer <valid>` succeeds on `/mcp` and `/api/*`.

- [ ] **Step 2: Run RED test check**
  - Run: `bun test tests/mcp-http.test.ts`
  - Expected: FAIL.

- [ ] **Step 3: Implement `src/mcp/tools.ts`, `src/mcp/server.ts`, `src/server.ts`, and `src/cli.ts`**
  - Use `@modelcontextprotocol/sdk/server/mcp.js` and `WebStandardStreamableHTTPServerTransport` (native Web Request/Response for `Bun.serve`, zero Express overhead!) plus `StdioServerTransport` for `--stdio`.
  - Apply timing-safe token comparison (`crypto.timingSafeEqual`) in auth middleware.

- [ ] **Step 4: Run GREEN test check**
  - Run: `bun test tests/mcp-http.test.ts`
  - Expected: PASS.

- [ ] **Step 5: Commit slice**
  - Commit message: `feat: add streamable HTTP and stdio MCP server with auth and ingest API`

---

### Task 5: Passive Read-Only Agent Adapters (`pi-bridge.ts`, `hook-cli.ts`) & Workspace Watcher

**Files:**
- Create: `adapters/pi-bridge.ts`
- Create: `adapters/hook-cli.ts`
- Create: `src/capture/workspace-watcher.ts`
- Test: `tests/pi-bridge.test.ts`, `tests/hook-cli.test.ts`

**Interfaces:**
- Consumes: `POST /api/ingest`, `isSensitivePath`, `MAX_CAPTURE_BYTES`, `redactSecrets`, `truncateThought`
- Produces:
  - `adapters/pi-bridge.ts`: default export Pi extension `(pi: ExtensionAPI) => void` + exported testable helper `createPiBridge(config, fetchImpl?)`
  - `adapters/hook-cli.ts`: `runHookAdapter(provider: "claude" | "codex", rawStdin: string, env: Record<string, string | undefined>, fetchImpl?: typeof fetch): Promise<{ exitCode: 0; stdout: "" }>`
  - `src/capture/workspace-watcher.ts`: `startWorkspaceWatcher(options: { rootDir: string; sessionId: string; onFileChange: (ev) => void }): { stop: () => void }`

- [ ] **Step 1: Write failing tests in `tests/pi-bridge.test.ts` and `tests/hook-cli.test.ts`**
  - `tests/pi-bridge.test.ts`:
    - Registers only passive observer handlers (`session_start`, `turn_start`, `message_end`, `turn_end`, `tool_execution_start`, `tool_execution_end`, `agent_settled`, `session_shutdown`) and every handler returns `undefined` without mutating input payloads.
    - Maps `ls`/`find`/`grep` -> `explore`, `read` -> `file_read`, `bash` -> `command`, `edit`/`write` -> `file_edit` (with real `beforeContent` & `afterContent` captured from a temp file before/after edit), assistant `text`/`thinking` blocks -> `thought`, and skips self-calls (`mcp__what_ai_do__*`).
    - **Non-blocking & fail-open**: when `fetchImpl` stalls or rejects with network error / HTTP 500, handlers resolve immediately without throwing and return `undefined`.
  - `tests/hook-cli.test.ts`:
    - Handles Claude Code & Codex `PreToolUse` (snapshots file to OS temp by `tool_use_id`), `PostToolUse` (reads post-edit file, computes edit payload, cleans temp snapshot), and `Stop` (`last_assistant_message` -> `thought`).
    - Always returns `{ exitCode: 0, stdout: "" }` even on malformed JSON stdin or offline trace server.

- [ ] **Step 2: Run RED test check**
  - Run: `bun test tests/pi-bridge.test.ts tests/hook-cli.test.ts`
  - Expected: FAIL.

- [ ] **Step 3: Implement `adapters/pi-bridge.ts`, `adapters/hook-cli.ts`, and `src/capture/workspace-watcher.ts`**
  - Wire `hook claude` and `hook codex` in `src/cli.ts` to call `runHookAdapter` and exit `0` with empty stdout.
  - Keep `adapters/pi-bridge.ts` standalone-importable by `pi -e ./adapters/pi-bridge.ts` without requiring build steps.

- [ ] **Step 4: Run GREEN test check**
  - Run: `bun test tests/pi-bridge.test.ts tests/hook-cli.test.ts`
  - Expected: PASS.

- [ ] **Step 5: Commit slice**
  - Commit message: `feat: add passive read-only pi-bridge, claude/codex hooks, and workspace watcher`

---

### Task 6: Interactive Excalidraw-Style Web UI (`web/`)

**Files:**
- Create: `web/index.html`, `web/styles.css`
- Create: `web/src/canvas.ts`, `web/src/inspector.ts`, `web/src/controls.ts`, `web/src/main.ts`
- Create: `scripts/build-web.ts`
- Test: `tests/web-ui.test.ts`

**Interfaces:**
- Consumes: `GET /api/sessions`, `GET /api/sessions/:id/graph`, `GET /api/sessions/:id/nodes/:nodeId`, `GET /api/sessions/:id/export.excalidraw`, `GET /api/sessions/:id/stream`
- Produces: Bundled static assets in `dist/web/` served by `src/server.ts` at `/` and `/s/:sessionId`

- [ ] **Step 1: Write failing tests in `tests/web-ui.test.ts`**
  - Inspector formatting helper (`renderInspectorHtml` / pure DOM template builder) renders Git-style red (`diff-del`) and green (`diff-add`) lines with old/new line numbers and hunk headers, AND escapes `<script>alert(1)</script>` safely without raw HTML injection.
  - `scripts/build-web.ts` builds `dist/web/index.html` and `dist/web/app.js` cleanly, and `startTraceServer` serves `GET /` with `200 OK` and `text/html`.

- [ ] **Step 2: Run RED test check**
  - Run: `bun test tests/web-ui.test.ts`
  - Expected: FAIL.

- [ ] **Step 3: Implement Excalidraw-style Web UI and build script**
  - `web/styles.css`: warm paper background (`#fcfcf9`) with subtle dot grid, Excalidraw pastel node tokens, crisp monospace Git red/green diff table (`#fee2e2` / `#dcfce7`), slide-over right Inspector Drawer, toolbar & replay scrubber.
  - `web/src/canvas.ts`: `roughjs` SVG renderer (`rough.svg(svgEl)`) with deterministic per-node seeds, dashed phase frame groups, curved arrows with hand-drawn arrowheads, mouse drag pan + wheel zoom + Fit/Reset, hover edge emphasis (`sequence` + dashed `read → edit` reference edges), and node click dispatch.
  - `web/src/inspector.ts`: renders Git-style red/green unified diff with line numbers & `+`/`-` badges, explored directory entry list, file read preview, command stdout/stderr + exit badge, JSON args, thought detail, and Prev/Next step navigation (all dynamic strings HTML-escaped via a strict `escapeHtml` helper).
  - `web/src/controls.ts` & `web/src/main.ts`: session selector, live SSE updates with pulse animation & "Follow live" toggle, node type filter pills, search input, timeline step scrubber (`1..N`), layout toggle (`Wrapped` / `Horizontal` / `Vertical`), and "Export `.excalidraw`" button.

- [ ] **Step 4: Build web bundle & run GREEN test check**
  - Run: `bun run build:web && bun test tests/web-ui.test.ts`
  - Expected: PASS.

- [ ] **Step 5: Commit slice**
  - Commit message: `feat: build interactive Rough.js Excalidraw-style graph UI and diff inspector`

---

### Task 7: Cloudflare Tunnel Runner, Sandbox Setup, Docs & Live End-to-End Pi Verification

**Files:**
- Create: `scripts/tunnel.ts`
- Create: `scripts/setup-sandbox.ts`
- Create: `README.md`
- Test: `tests/tunnel.test.ts` + live end-to-end verification in `/tmp/mcp-what-ai-do-sandbox` with real `pi` + `cloudflared`

**Interfaces:**
- Consumes: `startTraceServer`, `adapters/pi-bridge.ts`, `cloudflared` binary, `pi` binary
- Produces: `bun run tunnel`, `bun run scripts/setup-sandbox.ts`, copy-paste configs for Pi, Claude Code, Codex CLI in `README.md`

- [ ] **Step 1: Write failing test in `tests/tunnel.test.ts`**
  - Parses `https://<slug>.trycloudflare.com` URL from sample `cloudflared` stderr log lines and generates valid Pi `.pi/mcp.json`, Claude Code hooks/MCP JSON, and Codex TOML snippets with the Bearer token.

- [ ] **Step 2: Run RED test check**
  - Run: `bun test tests/tunnel.test.ts`
  - Expected: FAIL.

- [ ] **Step 3: Implement `scripts/tunnel.ts`, `scripts/setup-sandbox.ts`, and `README.md`**
  - `scripts/tunnel.ts`: starts `startTraceServer` with auto-generated random 32-byte hex token (or `WHAT_AI_DO_TOKEN`), spawns `cloudflared tunnel --url http://127.0.0.1:<port>`, captures the public URL, prints one-click authenticated viewer link + MCP configs, and cleans up both processes on SIGINT/SIGTERM.
  - `scripts/setup-sandbox.ts`: creates a clean git-initialized TypeScript mini-project in `/tmp/mcp-what-ai-do-sandbox` with a small calculator/parser bug + failing `bun test`.
  - `README.md`: concise usage guide, security model, local vs tunnel setup, and client config snippets for Pi, Claude, and Codex.

- [ ] **Step 4: Run full unit/integration test suite**
  - Run: `bun test`
  - Expected: All test files PASS.

- [ ] **Step 5: Run live end-to-end verification with `cloudflared` + Pi in sandbox**
  - Create sandbox via `bun run scripts/setup-sandbox.ts`.
  - Start server + temporary `cloudflared` tunnel.
  - Verify MCP `initialize` + `tools/list` through the public `https://*.trycloudflare.com/mcp` URL (both unauthenticated `401` check and authenticated `200` check).
  - Run a real Pi session in `/tmp/mcp-what-ai-do-sandbox` with `pi -e <repo>/adapters/pi-bridge.ts` pointing `WHAT_AI_DO_URL` to the Cloudflare tunnel URL and `WHAT_AI_DO_TOKEN` to the ephemeral token, asking Pi to explore the sandbox, fix the bug, and run `bun test`.
  - Verify the recorded session via the tunneled API: contains `thought`, `explore`, `file_read`, `file_edit` (with real red/green diff hunks), and `command` nodes, plus a valid `.excalidraw` v2 export.
  - Shut down the temporary `cloudflared` tunnel cleanly.

- [ ] **Step 6: Commit slice**
  - Commit message: `feat: add cloudflared tunnel runner, sandbox setup, and multi-client docs`

---

## Self-Review Checklist (Completed)

1. **Spec coverage**: Every spec requirement (Streamable HTTP `/mcp`, `--stdio`, hybrid capture, `pi-bridge`, `hook claude`/`codex`, workspace watcher, red/green Myers diff, 2-layer secret redaction, 512 KB/binary guards, strict passive observer contract, zero-blocking async queue, intelligent graph compiler with phase frames/dedup/`read -> edit` edges, Rough.js SVG interactive canvas + Inspector Drawer + replay scrubber + SSE live updates + `.excalidraw` v2 export, tunnel Bearer+cookie auth, sandbox end-to-end Pi verification) maps cleanly to Tasks 1–7.
2. **Type consistency**: All exported function and class names (`TraceStore`, `TraceBus`, `computeStructuredDiff`, `compileSessionGraph`, `exportExcalidrawScene`, `startTraceServer`, `runHookAdapter`) align across consumer/producer blocks.
3. **Review Focus**: All 5 uncovered risk classes are explicitly pinned with tests in their owning tasks.
