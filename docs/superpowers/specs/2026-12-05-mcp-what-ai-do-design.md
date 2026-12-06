# Design: `mcp-what-ai-do` — Interactive Excalidraw-Style Agent Trace MCP

Date: 2026-12-05
Runtime: Bun + TypeScript

## 1. Intent & Why

When an AI coding agent works through a task (exploring directories, reading files, reasoning, running tools/commands, and editing files), its work is normally buried in linear terminal logs or chat transcripts. `mcp-what-ai-do` turns that execution into an interactive, hand-drawn Excalidraw-style workflow graph where a developer can trace the agent's exact sequence of thought and action, click any node to inspect details, and see Git-style red/green diffs for every file change.

The server follows the standard Model Context Protocol (MCP) so multiple agents/clients (Pi, Claude Code/Desktop, Codex, Cursor, etc.) can connect to it locally or remotely over a temporary Cloudflare Tunnel (`cloudflared`). During development and verification, the system is tested end-to-end inside an isolated sandbox workspace with Pi connected to the server via a temporary Cloudflare Tunnel.

## 2. Goals, Non-Goals & Anti-Goals

### Goals
- **Multi-client MCP server in Bun**: Expose standard MCP over **Streamable HTTP** (`/mcp`, required for Pi remote connections and Cloudflare Tunnel) and **stdio** (`--stdio`, for local CLI MCP clients).
- **Hybrid activity capture**:
  1. **Universal MCP tracing tools**: Any MCP client can start a session and log thoughts, directory explorations, file reads, tool/command calls, and file edits.
  2. **Automatic capture & real diffs**: Compute accurate line-by-line Git-style red/green diffs server-side (from before/after content or workspace snapshots), and provide a lightweight **Pi extension bridge** (`adapters/pi-bridge.ts`) plus optional **workspace file watcher** so Pi's native tool activity (`read`, `ls`, `find`, `grep`, `edit`, `write`, `bash`, turns/thoughts) is captured automatically in the sandbox without relying on the LLM remembering to call logging tools.
- **Intelligent sequential graph compiler**: Transform chronological raw events into a readable directed graph with typed nodes, sequential flow edges, causal/reference edges (e.g., dashed `read -> edit` edges linking when a read file is later modified), and visual phase frames/clusters (e.g., grouping burst explorations).
- **Interactive Excalidraw-style web UI**: Served directly by the Bun server with live SSE updates, hand-drawn `roughjs` SVG rendering, smooth pan/zoom/fit controls, node filtering/search, step-by-step timeline scrubbing, and a click-to-inspect slide-over drawer showing Git-style red/green diffs, explored directory trees, tool arguments/output, and reasoning text.
- **Real `.excalidraw` export**: One-click export of any session graph into a valid Excalidraw v2 JSON file (`.excalidraw`) with hand-drawn shapes, bound labels, colors, and connected arrows.
- **End-to-end Cloudflare Tunnel + Pi sandbox verification**: Scripts/workflow to start the server, expose it temporarily via `cloudflared`, connect Pi in a clean sandbox repository, execute a realistic multi-step coding task, and verify the live graph and diffs.

### Non-Goals
- Full freehand drawing/editing inside the web viewer (users who want to draw annotations export the `.excalidraw` file and open it in Excalidraw).
- Multi-tenant cloud hosting, authentication accounts, or external database infrastructure.
- Intercepting closed-source web-only AI chats that cannot invoke MCP tools or local hooks.
- Exposing arbitrary host filesystem browsing over HTTP (the web API only serves recorded trace data).

### Anti-Goals
- A noisy flat log dressed up as boxes (edges, grouping, and spacing must make the agent's thought-to-action flow immediately legible).
- Overlapping unreadable nodes or laggy bitmap canvases when zoomed in.
- Silently capturing or displaying secrets from sensitive files (`.env`, private keys).

## 3. Constraints

- **Runtime**: Bun (`v1.x`, built-in `Bun.serve`, `bun:sqlite`, `bun test`, `Bun.build`).
- **MCP Protocol compatibility**:
  - Streamable HTTP at `/mcp` (no legacy `/sse`-only transport, as Pi explicitly rejects `sse` and requires Streamable HTTP).
  - Standard JSON-RPC 2.0 MCP handshake (`initialize`, `tools/list`, `tools/call`, `resources/list`, `resources/read`) via `@modelcontextprotocol/sdk`.
  - Optional `stdio` transport mode that writes to the same SQLite database (or relays to the running HTTP server) so stdio clients appear in the same live web viewer.
- **Security when tunneled**:
  - Local mode binds to `127.0.0.1:<port>` by default with auth disabled unless `WHAT_AI_DO_TOKEN` is set.
  - Tunnel mode (`bun run tunnel` or `--require-auth`) **mandates authentication across the entire public surface** (`/mcp`, `/api/ingest`, `/api/*`, SSE, and the web viewer): it uses `WHAT_AI_DO_TOKEN` if provided, or auto-generates a cryptographically random ephemeral token per run. API/MCP clients send `Authorization: Bearer <token>`; the web viewer accepts `/?token=<token>` on first load, sets an `HttpOnly; SameSite=Lax` cookie, and redirects to `/` (and `scripts/tunnel.ts` prints the ready-to-click authenticated viewer URL).
  - Automatic secret redaction at two layers:
    1. **Sensitive filenames** (`.env`, `.env.*`, `*.pem`, `*.key`, `id_rsa*`, `*secret*`): never store file contents or diff lines; record only path and change metadata with `redacted: true`.
    2. **High-confidence secret value patterns** (`-----BEGIN ... PRIVATE KEY-----`, `ghp_...`, `github_pat_...`, `sk-...`, `AKIA[0-9A-Z]{16}`, `Bearer <token>`): replaced with `[REDACTED]` across diffs, command stdout/stderr, tool arguments, and captured thought text.
  - Size and binary guards: truncate/summarize files >512 KB or binary buffers cleanly instead of storing huge blobs.
  - **Strict Read-Only / Passive Observer Security Contract (Non-Negotiable)**:
    - The entire system (MCP server, Pi bridge, and Claude/Codex hook adapters) is strictly a **passive observer**. It MUST NEVER alter, block, rewrite, or inject into the agent's commands, tool arguments, tool results, or conversation context.
    - **MCP Server**: Exposes **zero** tools that mutate files, run shell commands, or return untrusted third-party text. Every MCP tool response returns only fixed, minimal deterministic metadata (`{ ok: true, sessionId, eventId, seq, viewerUrl }`) to prevent indirect prompt injection back into the agent.
    - **Pi Bridge**: Subscribes strictly as a read-only observer (`tool_execution_start`, `tool_execution_end`, `turn_start`, `message_end`, `turn_end`, `agent_settled`, `session_start`, `session_shutdown`). Every handler returns `undefined`, never mutates event payloads, never blocks tool execution, and never invokes context-mutating APIs (`sendMessage`, `before_agent_start` overrides, etc.).
    - **Claude Code / Codex Hooks**: Hook invocations (`PreToolUse`, `PostToolUse`, `Stop`) always emit **empty stdout** and exit with status `0`, guaranteeing the host agent never receives a block, allow/modify rewrite, or injected system message.
  - **Zero-Blocking Latency Budget & Single-Runtime Decision**:
    - `adapters/pi-bridge.ts` runs in-process inside Pi (zero process spawn overhead). HTTP shipping to `/api/ingest` uses a **non-blocking asynchronous fire-and-forget queue** (bounded in-memory queue with short per-request timeout and best-effort flush on `session_shutdown`), so even high-latency Cloudflare Tunnel round-trips (~150 ms) add **0 ms** of blocking latency to the agent's turn or tool execution loop. Pre-edit file snapshots read only the target file (<=512 KB cap, <0.5 ms on local SSD).
    - Stay **100% Bun + TypeScript** across server, adapters, and UI (no Python/Rust/Go split): Pi extensions are natively TypeScript in-process (Rust/Go would add IPC/FFI overhead rather than remove it), Bun starts in ~10 ms for external Claude/Codex hooks (<0.1% of a 1.5–15 s LLM turn), and `bun build --compile` remains available later if a standalone native binary is ever desired for hook shims.

## 4. Approaches Considered

### Capture Architecture
1. **Hybrid: Universal MCP tools + automatic diff engine + Pi bridge/watcher (Selected)**
   - *How*: Exposes standard MCP tracing tools for all agents (Claude, Pi, Codex), plus an authenticated `/api/ingest` endpoint and lightweight `adapters/pi-bridge.ts` extension (and optional local FS snapshot watcher) that automatically captures native tool calls, reads, listings, commands, and before/after file snapshots in the sandbox.
   - *Trade-off*: Slightly more correlation logic in the graph compiler, but guarantees faithful, automatic capture in Pi while staying 100% compatible with any MCP client.
2. **Pure explicit MCP telemetry**
   - *Trade-off*: Simplest server, but depends entirely on the LLM remembering to call logging tools after every read/edit and manually supplying diffs — leading to incomplete graphs.
3. **MCP as a workspace tool proxy (`read_file`/`edit_file`)**
   - *Trade-off*: Captures file operations automatically, but forces agents to abandon their native tools and breaks when the MCP server runs remotely behind a tunnel away from the client's local repo.

### Excalidraw-Style Graph Engine
1. **Custom interactive SVG canvas with `roughjs` + `.excalidraw` v2 JSON export (Selected)**
   - *How*: Renders sketchy hand-drawn nodes, phase frames, and arrows using `roughjs` in SVG inside a pan/zoom viewport, paired with a native HTML inspector drawer for Git-style red/green diffs and a serializer for real `.excalidraw` downloads.
   - *Trade-off*: Not a freehand whiteboard editor, but gives razor-sharp zoom, clean click-to-inspect UX, rich interactive diff views, deterministic auto-layout, and real `.excalidraw` export.
2. **Embedded `@excalidraw/excalidraw` editor + side panel**
   - *Trade-off*: Allows direct freehand editing on canvas, but selection/drag interactions conflict with click-to-inspect workflows, the bundle is much heavier, and semantic graph layout/filtering is harder to control.

## 5. System Architecture & Component Design

### Directory Layout (Architect's Call)
```text
mcp-what-ai-do/
├── package.json
├── tsconfig.json
├── src/
│   ├── cli.ts                    # Entrypoint: HTTP server, --stdio mode, --port, --watch
│   ├── server.ts                 # Bun.serve: /mcp, /api/*, SSE stream, static web UI
│   ├── mcp/
│   │   ├── server.ts             # @modelcontextprotocol/sdk McpServer setup & instructions
│   │   ├── http-transport.ts     # StreamableHTTPServerTransport wiring for /mcp
│   │   └── tools.ts              # MCP tool schemas & handlers
│   ├── capture/
│   │   ├── diff.ts               # Myers/LCS line diff -> structured red/green hunks
│   │   ├── redaction.ts          # Sensitive file & binary/size guards
│   │   └── workspace-watcher.ts  # Optional local baseline snapshot + FS change watcher
│   ├── graph/
│   │   ├── types.ts              # Canonical Event, GraphNode, GraphEdge, PhaseGroup types
│   │   ├── compiler.ts           # Intelligent event -> graph grouping, edges & layout
│   │   └── excalidraw.ts         # Excalidraw v2 JSON (.excalidraw) exporter
│   └── storage/
│       ├── db.ts                 # bun:sqlite schema (sessions, events) + WAL mode
│       └── bus.ts                # In-process EventEmitter for SSE live updates
├── web/
│   ├── index.html                # Web UI entry
│   ├── styles.css                # Excalidraw paper palette, diff red/green styles, drawer
│   └── src/
│       ├── main.ts               # App bootstrap, SSE live subscription, session switcher
│       ├── canvas.ts             # Rough.js SVG renderer, pan/zoom/fit, node click/hover
│       ├── inspector.ts          # Slide-over inspector drawer (git diff, folder tree, tool IO)
│       └── controls.ts           # Toolbar: filters, search, replay scrubber, export .excalidraw
├── adapters/
│   ├── pi-bridge.ts              # Passive read-only Pi extension (`pi -e`) for auto-capturing Pi runs
│   └── hook-cli.ts               # Passive read-only stdin hook handler for Claude Code & Codex CLI
├── scripts/
│   ├── tunnel.ts                 # Starts server + `cloudflared` quick tunnel & prints MCP configs
│   └── setup-sandbox.ts          # Creates an isolated test repo in /tmp for Pi end-to-end tests
└── tests/
    ├── diff.test.ts
    ├── compiler.test.ts
    ├── excalidraw.test.ts
    ├── storage.test.ts
    ├── mcp-http.test.ts
    └── pi-bridge.test.ts
```

### Canonical Event & Node Model

Every captured activity (whether via MCP tool call, `adapters/pi-bridge.ts`, or workspace watcher) normalizes into a stored `TraceEvent`:

- `session_start`: `{ title, workspaceRoot?, agentName, model?, prompt? }`
- `thought`: `{ summary, detail?, reasoning? }` (captures how the agent reasoned or decided the next step)
- `explore`: `{ path, action: "list" | "find" | "grep", pattern?, entries: string[], totalCount? }`
- `file_read`: `{ path, lineStart?, lineEnd?, preview?, byteSize? }`
- `file_edit`: `{ path, changeType: "create" | "modify" | "delete" | "rename", beforeContent?, afterContent?, diffHunks, additions, deletions, redacted? }`
- `tool_call`: `{ toolName, args, resultPreview?, exitCode?, status: "ok" | "error", durationMs? }`
- `command`: `{ command, cwd?, exitCode?, stdout?, stderr?, durationMs? }`
- `session_end`: `{ status: "completed" | "failed" | "stopped", summary? }`

Each event carries: `id`, `sessionId`, `seq` (monotonically increasing per session), `timestamp`, `source` (`"mcp" | "pi-bridge" | "watcher"`), and optional `parentEventId` / `turnIndex`.

### Intelligent Graph Compilation (`src/graph/compiler.ts`)

Instead of drawing a naive 1:1 chain of raw events, the compiler constructs a clear, navigable visual story:
1. **Sequential spine**: Connects steps in execution order (`edge.kind = "sequence"`).
2. **Phase clustering**: Groups contiguous related activity into labeled dashed Excalidraw frames (e.g., `Explore` frame when multiple `explore`/`file_read` events happen back-to-back, `Edit` frame for multi-file edits, `Verify` frame for test/build commands). Every individual node inside a frame remains directly clickable.
3. **Deduplication & correlation**:
   - If both `pi-bridge` and `watcher` (or an MCP `log_file_change` call) report the same file edit within a short correlation window (e.g., 2s) with matching path/content hash, merge them into one enriched `file_edit` node rather than duplicating nodes.
   - Repeated identical reads of the same file in the same turn collapse a badge (`×2`) unless the file was edited in between.
4. **Causal & reference edges**:
   - When `file_edit(path)` modifies a file that an earlier `file_read(path)` or `explore(parentDir)` inspected, emit a subtle dashed reference edge (`edge.kind = "reference"`, label `"read → edit"` or `"found → edit"`) that highlights on node hover/selection (kept faint when idle to prevent visual clutter).
   - When a `thought` node precedes an action cluster, link `thought -> first node of cluster` as the primary flow.
5. **Deterministic auto-layout**:
   - Layered left-to-right flow (with automatic row wrapping or clean vertical phase columns so wide traces remain compact without horizontal mile-long scrolling; Architect's call: **serpentine / row-wrapped left-to-right phase layout** with 4–5 columns per row and clear curved elbow connectors between rows, plus a toggle for pure horizontal or vertical layout).
   - Every node gets deterministic `(x, y, width, height)` coordinates computed server-side so both the web Rough.js canvas and the `.excalidraw` export share identical geometry.

### MCP Tool Surface (`src/mcp/tools.ts`)

The MCP server exposes concise, well-documented tools plus MCP Server Instructions telling connected agents how to use them when tracing:
1. `start_session(title, agent_name?, workspace_root?, prompt?)` -> returns `{ sessionId, viewerUrl }`.
2. `log_thought(session_id, summary, detail?)` -> records a reasoning/decision node.
3. `log_explore(session_id, path, action?, pattern?, entries?)` -> records folder exploration (`ls`/`find`/`grep`).
4. `log_file_read(session_id, path, line_start?, line_end?, preview?)` -> records a file open/read.
5. `log_file_change(session_id, path, change_type?, before_content?, after_content?, unified_diff?, summary?)` -> records a file edit/create/delete; if `before_content` and `after_content` are provided (or workspace path is readable locally), computes structured red/green diff hunks automatically.
6. `log_tool_call(session_id, tool_name, args?, result?, status?, duration_ms?)` -> records any tool invocation or shell command.
7. `end_session(session_id, status?, summary?)` -> closes the session and returns `{ viewerUrl, exportUrl, stats }`.
8. `get_session_graph(session_id?)` -> returns summary + viewer URL + `.excalidraw` export URL. When `session_id` is omitted, resolves first to the session started on the current MCP transport (`Mcp-Session-Id` or stdio connection); if none was started on this transport, falls back to the most recently updated session and includes `resolvedFrom: "transport" | "latest"`.

Also expose an MCP resource `trace://sessions` listing recent sessions and `trace://sessions/{id}/excalidraw` returning the `.excalidraw` JSON directly.

### Agent Capture Adapters (`adapters/pi-bridge.ts` & `adapters/hook-cli.ts`)

Both adapters enforce the **Strict Passive Observer Contract** (read-only, zero mutation, zero blocking, fail-open):

#### Pi Sandbox Bridge (`adapters/pi-bridge.ts`)
- Runs in-process via `pi -e ./adapters/pi-bridge.ts` (or installed in sandbox `.pi/extensions/`).
- Reads `WHAT_AI_DO_URL` (e.g., `http://127.0.0.1:4318` or the temporary `https://*.trycloudflare.com` URL) and optional `WHAT_AI_DO_TOKEN`.
- Uses a **non-blocking async fire-and-forget HTTP queue** (bounded queue, 3s per-request timeout, best-effort flush on `session_shutdown`) so network round-trips never block Pi's tool or message loop.
- Subscribes strictly as a passive observer (every handler returns `undefined` and never mutates event objects or agent context):
  - `session_start` -> enqueues `session_start` event (with workspace root, model, session id).
  - `turn_start` / `message_end` / `turn_end` -> tracks `turnIndex` and captures assistant-surfaced `text` and `thinking` blocks (never system prompts), applies secret value redaction, bounds stored detail at 4,000 characters, and derives a concise <=120-character `summary` for the canvas node while keeping the full captured text in `detail` for the Inspector Drawer.
  - `tool_execution_start(toolCallId, toolName, args)` -> records start timestamp; for `edit`/`write`, takes a read-only in-memory snapshot of the target file before modification (<=512 KB cap, skipped for redacted filenames) keyed by `toolCallId`.
  - `tool_execution_end(toolCallId, toolName, args, result, isError, durationMs)` -> maps every executed tool cleanly (skipping calls to `mcp-what-ai-do` itself to avoid self-loops):
    - `read` -> `file_read`
    - `ls`, `find`, `grep` -> `explore` (path, pattern, parsed entries/matches)
    - `edit`, `write` -> reads post-edit file content, pairs with `beforeContent` for `toolCallId`, and enqueues `file_edit` so the server computes exact line-by-line red/green diffs
    - `bash` / `powershell` -> `command` (command, exit code, bounded stdout/stderr, `durationMs`)
    - any other tool (including external MCP tools) -> `tool_call` (tool name, args, result preview, `isError`, `durationMs`)
  - `agent_settled` / `session_shutdown` -> enqueues `session_end` and flushes pending queue (bounded wait <=2s on shutdown).

#### Claude Code & Codex CLI Hook Adapter (`adapters/hook-cli.ts`)
- Invoked via `bun run src/cli.ts hook claude` or `bun run src/cli.ts hook codex` from Claude Code / Codex hook configs (`PreToolUse`, `PostToolUse`, `Stop`).
- Reads hook JSON from `stdin` (`session_id`, `cwd`, `hook_event_name`, `tool_name`, `tool_use_id`, `tool_input`, `tool_response`, `last_assistant_message`).
- Persists temporary pre-edit file snapshots by `tool_use_id` in OS temp dir (for `Edit`/`Write`/`apply_patch`), posts normalized events to `POST /api/ingest` with a short timeout, **prints nothing to stdout**, and **always exits `0`** so it can never alter or block host agent execution.

### Web Viewer & Excalidraw Aesthetic (`web/`)

- **Visual language**:
  - Warm off-white Excalidraw paper canvas (`#fcfcf9`) with subtle dot grid.
  - Hand-drawn sketchy borders, slightly imperfect double-stroke rectangles/diamonds, and hand-drawn arrowheads rendered with `roughjs` SVG (`roughness: 1.4`, deterministic per-node `seed` derived from `node.id` so shapes never jitter on re-render!).
  - Handwritten display font for node titles (`Virgil` / `Caveat` / clean hand-drawn fallback stack, bundled or CSS-loaded with offline cursive/sans fallback) + crisp monospace (`JetBrains Mono` / `ui-monospace`) for file paths, tool names, and diffs.
  - Distinct Excalidraw pastel palette per node type:
    - `session_start` / `session_end`: soft slate/mint rounded pill
    - `thought`: pastel violet (`#ede9fe` / stroke `#6d28d9`)
    - `explore`: pastel sky (`#e0f2fe` / stroke `#0369a1`)
    - `file_read`: pastel amber (`#fef3c7` / stroke `#b45309`)
    - `file_edit`: pastel emerald/rose card (`#dcfce7` / stroke `#15803d`) showing inline `+14` (green) and `-5` (red) pills
    - `command` / `tool_call`: pastel orange (`#ffedd5` / stroke `#c2410c`) with ok/error badge
- **Interactions**:
  - Pan (drag canvas / wheel) and zoom (scroll/pinch + `+`/`-`/`Fit` buttons).
  - Hover a node -> highlights its incoming/outgoing sequential and `read -> edit` reference edges.
  - Click a node -> opens right-hand **Inspector Drawer**:
    - Header: node type icon, title, step `#`, timestamp, duration.
    - For `file_edit`: Git-style unified diff view with line numbers, red background (`#fee2e2`) + `-` marker for deletions, green background (`#dcfce7`) + `+` marker for additions, and hunk headers (`@@ -a,b +c,d @@`).
    - For `explore`: folder path, action (`ls`/`find`/`grep`), pattern, scrollable entry list.
    - For `file_read`: file path, line range, code preview.
    - For `command` / `tool_call`: formatted arguments JSON, exit code badge, stdout/stderr output blocks.
    - For `thought`: full reasoning/decision text.
    - Footer: quick "Previous step" / "Next step" navigation buttons inside the drawer so the user can step through the agent's whole journey without closing the drawer.
  - **Live mode**: SSE connection updates the graph incrementally in real time with a subtle pulse on the latest node and an optional "Follow live" auto-pan toggle.
  - **Timeline scrubber**: Slider to replay the graph from step `1` to `N`, watching the agent's thought and edit graph unfold step by step.
  - **Export `.excalidraw`**: Downloads `<session-slug>.excalidraw` valid for `excalidraw.com`.

### Tunnel & Sandbox Verification Workflow

- `bun run dev` starts the server on `http://127.0.0.1:4318`.
- `bun run tunnel` starts the server and spawns `cloudflared tunnel --url http://127.0.0.1:4318`, waits for the `https://<random>.trycloudflare.com` URL, and prints:
  - Live Web Viewer URL (`https://<random>.trycloudflare.com/`)
  - MCP Streamable HTTP URL (`https://<random>.trycloudflare.com/mcp`)
  - Ready-to-use config snippets for Pi (`.pi/mcp.json`), Claude, and Codex.
- End-to-end verification in a sandbox:
  1. Run `bun run scripts/setup-sandbox.ts` to create a clean temporary sandbox project (e.g. `/tmp/mcp-what-ai-do-sandbox`) with a small git-initialized TypeScript codebase and a seeded bug/feature task.
  2. Start the server + temporary `cloudflared` tunnel.
  3. Configure Pi in the sandbox with the tunneled MCP URL (`https://<random>.trycloudflare.com/mcp`) AND/OR `pi -e <repo>/adapters/pi-bridge.ts` pointing `WHAT_AI_DO_URL` to the tunneled URL.
  4. Run a real non-interactive Pi task in the sandbox (exploring folders, reading files, fixing code, running tests).
  5. Verify via HTTP API + headless/real inspection that:
     - MCP endpoint responds cleanly through the Cloudflare Tunnel (`initialize`, `tools/list`, `tools/call`).
     - All steps (thoughts, explored folders, file reads, red/green file diffs, test commands) appear in the compiled graph.
     - Exported `.excalidraw` JSON validates against Excalidraw v2 schema structure.
     - Tear down the temporary tunnel cleanly after verification.

## 6. Decisions Made as Architect's Calls (Reviewable by User)

- **SQLite via `bun:sqlite`** at `.what-ai-do/traces.db` (overridden by `WHAT_AI_DO_DB`) for zero-dependency persistence across restarts.
- **SVG + `roughjs`** instead of HTML5 `<canvas>` for crisp zoom and native click hit-testing.
- **No frontend framework bloat** (or minimal vanilla TypeScript + `roughjs` bundled by `Bun.build`) — fast build, zero React version friction, easy to maintain.
- **Row-wrapped left-to-right layout** (4–5 nodes per row with phase frames) as the default layout, with deterministic per-node Rough.js seeds so drawings never jitter.
- **Tunnel auth by default**: `bun run tunnel` auto-generates an ephemeral Bearer token protecting the full public surface (MCP, ingest, read APIs, SSE, and UI via a one-click `/?token=...` cookie bootstrap), while local `127.0.0.1` dev stays frictionless without auth unless `WHAT_AI_DO_TOKEN` is set.
- **Two-layer secret redaction**: Sensitive filenames (`.env*`, keys/certs) skip content capture entirely, and high-confidence secret patterns (`sk-...`, `ghp_...`, `AKIA...`, private keys, Bearer tokens) are redacted across diffs, outputs, tool args, and thoughts.
- **Thought capture boundary**: Canvas nodes show a <=120-char summary while the Inspector Drawer shows the full captured assistant text/thinking block (bounded to 4,000 chars, never system prompts).
- **Session fallback order**: `get_session_graph()` without `session_id` binds to the current MCP transport's session first, falling back to the most recently updated session.

## 7. Left to the Builder (Implementation Plan)

- Exact SQLite column types, indexes, and migration helper.
- Exact `roughjs` styling parameters (padding, arrow curve math, font metrics estimation for box sizing).
- Exact Myers/LCS diff implementation vs small dependency choice (`diff` npm package vs pure TS implementation).
- Exact Pi extension event field extraction (verified against Pi's installed `@earendil-works/pi-coding-agent` types during implementation).
- Exact `cloudflared` stderr URL regex parsing and clean SIGINT/SIGTERM child-process shutdown.
