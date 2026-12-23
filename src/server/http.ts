import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import { existsSync } from "node:fs";
import { extname, join, resolve } from "node:path";
import { computeStructuredDiff } from "../capture/diff";
import {
  MAX_CAPTURE_BYTES,
  isBinaryContent,
  isSensitivePath,
  redactSecrets,
  sanitizeUnknown,
  truncateThought,
} from "../capture/redaction";
import { compileActivity, harnessOf } from "../graph/activity";
import { compileGraph } from "../graph/compiler";
import { exportToExcalidraw } from "../graph/excalidraw";
import type {
  CommandPayload,
  EventSource,
  EventState,
  EventType,
  ExplorePayload,
  FileEditPayload,
  FileReadPayload,
  LayoutMode,
  SessionEndPayload,
  SubagentPayload,
  ThoughtPayload,
  ToolCallPayload,
  TraceEventInput,
  CompiledGraph,
  SessionTree,
} from "../graph/types";
import { acceptsWorkspace, dbScope, packageRoot, projectId } from "../paths";
import type { TraceBus } from "../store/bus";
import { ExternalChangeWatcher } from "../store/externalChanges";
import type { TraceStore } from "../store/sqlite";
import { handleProposalRoutes } from "./proposalRoutes";
import { analyzeProcesses } from "../wad/analyzer";
import {
  buildAuthCookieHeader,
  constantTimeEquals,
  isAuthorizedRequest,
} from "./auth";
import { createMcpServer } from "./mcp";

export interface HttpServerOptions {
  store: TraceStore;
  bus: TraceBus;
  port: number;
  host?: string;
  authToken?: string;
  publicUrl?: string;
  webDistDir?: string;
}

export interface RunningHttpServer {
  server: ReturnType<typeof Bun.serve>;
  url: string;
  port: number;
  stop: () => void;
}

const MIME_TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".ico": "image/x-icon",
};

const FALLBACK_HTML = `<!doctype html>
<html lang="en">
<head><meta charset="utf-8"><title>mcp-what-ai-do</title></head>
<body style="font-family:system-ui,sans-serif;padding:2rem;background:#faf9f6;color:#1e293b">
<h1>mcp-what-ai-do</h1>
<p>Web bundle not built yet. Run <code>bun run build:web</code> and refresh.</p>
</body>
</html>`;

const OAUTH_UNSUPPORTED_PREFIXES = [
  "/.well-known/oauth-protected-resource",
  "/.well-known/oauth-authorization-server",
  "/.well-known/openid-configuration",
];

function descendantsOf(tree: SessionTree): SessionTree[] {
  return tree.children.flatMap((child) => [child, ...descendantsOf(child)]);
}

function isUnsupportedOAuthPath(pathname: string): boolean {
  if (pathname === "/register") return true;
  return OAUTH_UNSUPPORTED_PREFIXES.some(
    (prefix) => pathname === prefix || pathname.startsWith(`${prefix}/`),
  );
}

const OAUTH_UNSUPPORTED_BODY = {
  error: "OAuth not supported; use Bearer token authentication",
};

const MCP_UNAUTHORIZED_BODY = {
  jsonrpc: "2.0",
  error: { code: -32001, message: "Unauthorized: valid Bearer token required" },
  id: null,
};

const MCP_UNAUTHORIZED_HEADERS = {
  "WWW-Authenticate": 'Bearer realm="mcp-what-ai-do"',
};

const LOCAL_ORIGIN_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]"]);

function parseBoundedIntParam(raw: string | null, fallback: number, min: number, max: number): number {
  if (!raw) return fallback;
  const trimmed = raw.trim();
  if (!/^\d+$/.test(trimmed)) return fallback;
  const parsed = Number(trimmed);
  if (!Number.isSafeInteger(parsed)) return fallback;
  return Math.min(max, Math.max(min, parsed));
}

function errorMessage(err: unknown): string {
  return redactSecrets(err instanceof Error ? err.message : String(err));
}

function isLocalOrigin(origin: string): boolean {
  try {
    const parsed = new URL(origin);
    return parsed.protocol === "http:" && LOCAL_ORIGIN_HOSTS.has(parsed.hostname);
  } catch {
    return false;
  }
}

function mcpCorsHeaders(req: Request): Record<string, string> {
  const headers: Record<string, string> = {
    "Access-Control-Allow-Methods": "POST, GET, DELETE, OPTIONS",
    "Access-Control-Allow-Headers":
      "Authorization, Content-Type, Accept, Mcp-Session-Id, MCP-Protocol-Version",
    "Access-Control-Expose-Headers": "Mcp-Session-Id",
    "Access-Control-Max-Age": "600",
  };
  const origin = req.headers.get("origin");
  if (origin && isLocalOrigin(origin)) {
    headers["Access-Control-Allow-Origin"] = origin;
    headers["Vary"] = "Origin";
  }
  return headers;
}

function withMcpCors(req: Request, response: Response): Response {
  const origin = req.headers.get("origin");
  if (!origin || !isLocalOrigin(origin)) return response;
  const headers = new Headers(response.headers);
  headers.set("Access-Control-Allow-Origin", origin);
  headers.append("Vary", "Origin");
  headers.set("Access-Control-Expose-Headers", "Mcp-Session-Id");
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}

interface RawIngestEvent {
  type: EventType;
  source?: EventSource;
  turnIndex?: number;
  toolCallId?: string;
  parentToolCallId?: string;
  timestamp?: number;
  durationMs?: number;
  state?: EventState;
  payload: Record<string, unknown>;
}

const MAX_DESCRIPTION_CHARS = 200;

function withSharedFields(input: TraceEventInput, raw: Record<string, unknown> | undefined): TraceEventInput {
  const description = typeof raw?.description === "string" ? raw.description.trim() : "";
  const shared = {
    ...(description ? { description: redactSecrets(description).slice(0, MAX_DESCRIPTION_CHARS) } : {}),
    ...(raw?.status === "error" ? { status: "error" } : {}),
  };
  return { ...input, payload: { ...input.payload, ...shared } } as TraceEventInput;
}

function normalizeIngestEvent(raw: RawIngestEvent): TraceEventInput {
  const source: EventSource = raw.source ?? "pi-bridge";
  const state: EventState | undefined =
    raw.state === "running" || raw.state === "interrupted" ? raw.state : undefined;
  const base = {
    source,
    turnIndex: raw.turnIndex,
    toolCallId: raw.toolCallId,
    parentToolCallId: raw.parentToolCallId,
    timestamp: raw.timestamp,
    durationMs: raw.durationMs,
    ...(state ? { state } : {}),
  };

  switch (raw.type) {
    case "thought": {
      const rawSummary = String(raw.payload.summary ?? "");
      const rawDetail = String(raw.payload.detail ?? rawSummary);
      const bounded = truncateThought(rawDetail);
      const payload: ThoughtPayload = {
        summary: rawSummary ? truncateThought(rawSummary).summary : bounded.summary,
        detail: bounded.detail,
        kind: (raw.payload.kind as ThoughtPayload["kind"]) ?? "thinking",
        requestId:
          typeof raw.payload.requestId === "string" ? raw.payload.requestId.slice(0, 128) : undefined,
      };
      return { ...base, type: "thought", payload };
    }
    case "explore": {
      const entries = Array.isArray(raw.payload.entries)
        ? raw.payload.entries.slice(0, 200).map((e) => redactSecrets(String(e)))
        : [];
      const payload: ExplorePayload = {
        path: String(raw.payload.path ?? "."),
        action: (raw.payload.action as ExplorePayload["action"]) ?? "list",
        pattern: raw.payload.pattern ? redactSecrets(String(raw.payload.pattern)) : undefined,
        entries,
        totalCount:
          typeof raw.payload.totalCount === "number" ? raw.payload.totalCount : entries.length,
      };
      return { ...base, type: "explore", payload };
    }
    case "file_read": {
      const path = String(raw.payload.path ?? "");
      const sensitive = isSensitivePath(path);
      const preview =
        !sensitive && typeof raw.payload.preview === "string"
          ? redactSecrets(raw.payload.preview).slice(0, 1200)
          : undefined;
      const payload: FileReadPayload = {
        path,
        lineStart: typeof raw.payload.lineStart === "number" ? raw.payload.lineStart : undefined,
        lineEnd: typeof raw.payload.lineEnd === "number" ? raw.payload.lineEnd : undefined,
        preview,
        byteSize: typeof raw.payload.byteSize === "number" ? raw.payload.byteSize : undefined,
        redacted: sensitive || Boolean(raw.payload.redacted),
      };
      return { ...base, type: "file_read", payload };
    }
    case "file_edit": {
      const path = String(raw.payload.path ?? "");
      const hasRawBeforeAfter =
        raw.payload.before !== undefined || raw.payload.after !== undefined;
      if (hasRawBeforeAfter) {
        const before =
          typeof raw.payload.before === "string" ? raw.payload.before : undefined;
        const after =
          typeof raw.payload.after === "string" ? raw.payload.after : undefined;
        const diff = computeStructuredDiff(before, after, path);
        const payload: FileEditPayload = {
          path,
          changeType: diff.changeType,
          summary: raw.payload.summary ? redactSecrets(String(raw.payload.summary)) : undefined,
          diffHunks: diff.diffHunks,
          additions: diff.additions,
          deletions: diff.deletions,
          redacted: diff.redacted,
          skippedReason: diff.skippedReason,
          contentHash: diff.contentHash,
        };
        return { ...base, type: "file_edit", payload };
      }

      const sensitive = isSensitivePath(path);
      if (sensitive) {
        const payload: FileEditPayload = {
          path,
          changeType: (raw.payload.changeType as FileEditPayload["changeType"]) ?? "modify",
          summary: raw.payload.summary ? redactSecrets(String(raw.payload.summary)) : undefined,
          diffHunks: [],
          additions: 0,
          deletions: 0,
          redacted: true,
          skippedReason: "sensitive",
          contentHash:
            typeof raw.payload.contentHash === "string" ? raw.payload.contentHash : undefined,
        };
        return { ...base, type: "file_edit", payload };
      }

      const rawHunks = Array.isArray(raw.payload.diffHunks)
        ? (raw.payload.diffHunks as FileEditPayload["diffHunks"])
        : [];
      let totalBytes = 0;
      let hasBinary = false;
      let anyRedacted = Boolean(raw.payload.redacted);
      let additions = 0;
      let deletions = 0;
      const sanitizedHunks: FileEditPayload["diffHunks"] = [];

      for (const hunk of rawHunks) {
        const rawLines = Array.isArray(hunk?.lines) ? hunk.lines : [];
        const cleanLines: FileEditPayload["diffHunks"][number]["lines"] = [];
        for (const line of rawLines) {
          const text = typeof line?.text === "string" ? line.text : "";
          totalBytes += Buffer.byteLength(text, "utf8");
          if (totalBytes > MAX_CAPTURE_BYTES) break;
          if (isBinaryContent(text)) {
            hasBinary = true;
            break;
          }
          const cleaned = redactSecrets(text);
          if (cleaned !== text) anyRedacted = true;
          const kind =
            line.kind === "add" || line.kind === "del" || line.kind === "context"
              ? line.kind
              : "context";
          if (kind === "add") additions++;
          else if (kind === "del") deletions++;
          cleanLines.push({
            kind,
            text: cleaned,
            oldLine: typeof line.oldLine === "number" ? line.oldLine : null,
            newLine: typeof line.newLine === "number" ? line.newLine : null,
          });
        }
        if (totalBytes > MAX_CAPTURE_BYTES || hasBinary) break;
        sanitizedHunks.push({
          oldStart: Number(hunk?.oldStart ?? 0),
          oldLines: Number(hunk?.oldLines ?? 0),
          newStart: Number(hunk?.newStart ?? 0),
          newLines: Number(hunk?.newLines ?? 0),
          header: redactSecrets(String(hunk?.header ?? "")),
          lines: cleanLines,
        });
      }

      const skippedReason: FileEditPayload["skippedReason"] = hasBinary
        ? "binary"
        : totalBytes > MAX_CAPTURE_BYTES
          ? "too_large"
          : (raw.payload.skippedReason as FileEditPayload["skippedReason"]);

      const payload: FileEditPayload = {
        path,
        changeType: (raw.payload.changeType as FileEditPayload["changeType"]) ?? "modify",
        summary: raw.payload.summary ? redactSecrets(String(raw.payload.summary)) : undefined,
        diffHunks: skippedReason ? [] : sanitizedHunks,
        additions: skippedReason ? 0 : rawHunks.length > 0 ? additions : Number(raw.payload.additions ?? 0),
        deletions: skippedReason ? 0 : rawHunks.length > 0 ? deletions : Number(raw.payload.deletions ?? 0),
        redacted: anyRedacted,
        skippedReason,
        contentHash:
          typeof raw.payload.contentHash === "string" ? raw.payload.contentHash : undefined,
      };
      return { ...base, type: "file_edit", payload };
    }
    case "command": {
      const exitCode =
        typeof raw.payload.exitCode === "number" ? raw.payload.exitCode : null;
      const status: "ok" | "error" =
        raw.payload.status === "error" || (exitCode !== null && exitCode !== 0)
          ? "error"
          : "ok";
      const payload: CommandPayload = {
        command: redactSecrets(String(raw.payload.command ?? "")),
        cwd: typeof raw.payload.cwd === "string" ? raw.payload.cwd : undefined,
        exitCode,
        stdout:
          typeof raw.payload.stdout === "string"
            ? redactSecrets(raw.payload.stdout).slice(0, 4000)
            : undefined,
        stderr:
          typeof raw.payload.stderr === "string"
            ? redactSecrets(raw.payload.stderr).slice(0, 4000)
            : undefined,
        status,
      };
      return { ...base, type: "command", payload };
    }
    case "tool_call": {
      const payload: ToolCallPayload = {
        toolName: String(raw.payload.toolName ?? "tool"),
        args: sanitizeUnknown(raw.payload.args),
        resultPreview:
          typeof raw.payload.resultPreview === "string"
            ? redactSecrets(raw.payload.resultPreview).slice(0, 1600)
            : undefined,
        status: raw.payload.status === "error" ? "error" : "ok",
      };
      return { ...base, type: "tool_call", payload };
    }
    case "subagent": {
      const payload: SubagentPayload = {
        agentName: String(raw.payload.agentName ?? "subagent"),
        task: redactSecrets(String(raw.payload.task ?? "")),
        prompt:
          typeof raw.payload.prompt === "string"
            ? redactSecrets(raw.payload.prompt).slice(0, 1600)
            : undefined,
        status:
          raw.payload.status === "error"
            ? "error"
            : raw.payload.status === "running"
              ? "running"
              : "ok",
        runId: typeof raw.payload.runId === "string" ? raw.payload.runId : undefined,
        childSessionId:
          typeof raw.payload.childSessionId === "string" ? raw.payload.childSessionId : undefined,
        summary: raw.payload.summary ? redactSecrets(String(raw.payload.summary)) : undefined,
      };
      return { ...base, type: "subagent", payload };
    }
    case "session_end": {
      const payload: SessionEndPayload = {
        status: (raw.payload.status as SessionEndPayload["status"]) ?? "completed",
        summary: raw.payload.summary ? redactSecrets(String(raw.payload.summary)) : undefined,
      };
      return { ...base, type: "session_end", payload };
    }
    case "session_start": {
      return {
        ...base,
        type: "session_start",
        payload: {
          title: redactSecrets(String(raw.payload.title ?? "Agent Session")),
          agentName: redactSecrets(String(raw.payload.agentName ?? "agent")),
          model: raw.payload.model ? redactSecrets(String(raw.payload.model)) : undefined,
          workspaceRoot:
            typeof raw.payload.workspaceRoot === "string" ? raw.payload.workspaceRoot : undefined,
          prompt: raw.payload.prompt ? redactSecrets(String(raw.payload.prompt)) : undefined,
        },
      };
    }
  }
}

export function startHttpServer(options: HttpServerOptions): RunningHttpServer {
  const { store, bus, port, authToken } = options;
  const host = options.host ?? "127.0.0.1";
  const webDistDir = resolve(options.webDistDir ?? join(packageRoot(), "dist", "web"));

  let boundUrl = options.publicUrl ?? `http://${host}:${port}`;
  const getViewerBaseUrl = () => options.publicUrl ?? boundUrl;
  const scope = dbScope(store.path);
  const foreignWorkspace = (sessionId: string | undefined, workspaceRoot: string | undefined) => {
    const stored = sessionId ? store.getSession(sessionId)?.workspaceRoot : undefined;
    return acceptsWorkspace(scope, stored ?? workspaceRoot)
      ? null
      : Response.json({ error: "Workspace belongs to another project" }, { status: 409 });
  };
  const externalWatcher = new ExternalChangeWatcher({
    getVersion: () => store.getDataVersion(),
    onChange: () => {
      bus.publish({ kind: "session_updated", sessionId: "*", data: { external: true } });
    },
    intervalMs: 500,
  });

  // Per-session MCP Streamable HTTP transports
  type McpSession = {
    transport: WebStandardStreamableHTTPServerTransport;
    server: ReturnType<typeof createMcpServer>;
  };
  const mcpSessions = new Map<string, McpSession>();

  async function closeMcpSession(session: McpSession): Promise<void> {
    try {
      await session.transport.close();
    } catch {
      // Transport may already be closed.
    }
    try {
      await session.server.close();
    } catch {
      // Server may already be closed.
    }
  }

  async function handleMcpRequest(req: Request): Promise<Response> {
    if (req.method === "OPTIONS") {
      return new Response(null, { status: 204, headers: mcpCorsHeaders(req) });
    }

    const existingSessionId = req.headers.get("mcp-session-id");
    if (existingSessionId) {
      const existing = mcpSessions.get(existingSessionId);
      if (!existing) {
        return withMcpCors(
          req,
          Response.json(
            {
              jsonrpc: "2.0",
              error: { code: -32000, message: "Unknown MCP session ID" },
              id: null,
            },
            { status: 404 },
          ),
        );
      }
      try {
        const response = await existing.transport.handleRequest(req);
        if (req.method === "DELETE") {
          mcpSessions.delete(existingSessionId);
          await closeMcpSession(existing);
        }
        return withMcpCors(req, response);
      } catch (error) {
        mcpSessions.delete(existingSessionId);
        await closeMcpSession(existing);
        return withMcpCors(
          req,
          Response.json(
            {
              jsonrpc: "2.0",
              error: {
                code: -32000,
                message: `MCP request failed: ${error instanceof Error ? error.message : String(error)}`,
              },
              id: null,
            },
            { status: 400 },
          ),
        );
      }
    }

    if (req.method === "GET") {
      return withMcpCors(
        req,
        Response.json(
          {
            jsonrpc: "2.0",
            error: {
              code: -32000,
              message: "Method not allowed: GET /mcp requires an mcp-session-id",
            },
            id: null,
          },
          { status: 405, headers: { Allow: "POST, DELETE" } },
        ),
      );
    }

    if (req.method !== "POST") {
      return withMcpCors(
        req,
        Response.json(
          {
            jsonrpc: "2.0",
            error: { code: -32000, message: "MCP session ID required for non-POST requests" },
            id: null,
          },
          { status: 400, headers: { Allow: "POST, DELETE" } },
        ),
      );
    }

    const transport = new WebStandardStreamableHTTPServerTransport({
      sessionIdGenerator: () => crypto.randomUUID(),
      enableJsonResponse: true,
      onsessioninitialized: (sid) => {
        mcpSessions.set(sid, { transport, server: mcpServer });
      },
      onsessionclosed: (sid) => {
        const session = mcpSessions.get(sid);
        mcpSessions.delete(sid);
        if (session) {
          void session.server.close().catch(() => {});
        }
      },
    });
    const mcpServer = createMcpServer({
      store,
      bus,
      viewerBaseUrl: getViewerBaseUrl,
    });
    try {
      await mcpServer.connect(transport);
      const response = await transport.handleRequest(req);
      // Probes and malformed POSTs never initialize a session; release the
      // transport/server pair immediately so they do not leak in memory.
      if (transport.sessionId === undefined) {
        await closeMcpSession({ transport, server: mcpServer });
      }
      return withMcpCors(req, response);
    } catch (error) {
      if (transport.sessionId !== undefined) {
        mcpSessions.delete(transport.sessionId);
      }
      await closeMcpSession({ transport, server: mcpServer });
      return withMcpCors(
        req,
        Response.json(
          {
            jsonrpc: "2.0",
            error: {
              code: -32700,
              message: `Invalid MCP request: ${error instanceof Error ? error.message : String(error)}`,
            },
            id: null,
          },
          { status: 400 },
        ),
      );
    }
  }

  function compileSessionGraph(sessionId: string, layout: LayoutMode): CompiledGraph {
    const root = store.getSessionTree(sessionId)!;
    return compileGraph(root.session, root.events, layout, descendantsOf(root));
  }

  function serveStatic(pathname: string): Response {
    const cleanPath = pathname === "/" ? "index.html" : pathname.replace(/^\/+/, "");
    let target = resolve(webDistDir, cleanPath);
    // Extensionless page routes (e.g. /sessions) map to their built .html file.
    if (!extname(target) && existsSync(`${target}.html`)) target = `${target}.html`;
    if (!target.startsWith(webDistDir)) {
      return new Response("Forbidden", { status: 403 });
    }
    if (existsSync(target)) {
      const ext = extname(target);
      return new Response(Bun.file(target), {
        headers: { "content-type": MIME_TYPES[ext] ?? "application/octet-stream" },
      });
    }
    const indexFile = join(webDistDir, "index.html");
    if (existsSync(indexFile)) {
      return new Response(Bun.file(indexFile), {
        headers: { "content-type": "text/html; charset=utf-8" },
      });
    }
    return new Response(FALLBACK_HTML, {
      headers: { "content-type": "text/html; charset=utf-8" },
    });
  }

  /**
   * A child session's activity must also refresh viewers that are watching any
   * ancestor session (the graph embeds subagent branches beneath the root).
   */
  function notifyAncestors(childSessionId: string, data: unknown): void {
    const seen = new Set<string>([childSessionId]);
    let parentId = store.getSession(childSessionId)?.parentSessionId;
    while (parentId && !seen.has(parentId)) {
      seen.add(parentId);
      bus.publish({ kind: "event", sessionId: parentId, data });
      parentId = store.getSession(parentId)?.parentSessionId;
    }
  }

  const server = Bun.serve({
    port,
    hostname: host,
    idleTimeout: 120,
    async fetch(req) {
      const url = new URL(req.url);
      const { pathname } = url;

      if (pathname === "/health" && req.method === "GET") {
        return Response.json({
          ok: true,
          authRequired: Boolean(authToken),
          sessions: store.listSessions(100).length,
          scope: scope.kind,
          ...(scope.kind === "project" ? { project: projectId(scope.root) } : {}),
        });
      }

      // Explicitly reject OAuth discovery/registration before the auth gate so
      // MCP clients do not enter a Dynamic Client Registration flow on 401.
      if (isUnsupportedOAuthPath(pathname)) {
        return Response.json(OAUTH_UNSUPPORTED_BODY, { status: 404 });
      }

      // CORS preflight for the Streamable HTTP endpoint must work without auth.
      if (pathname === "/mcp" && req.method === "OPTIONS") {
        return new Response(null, { status: 204, headers: mcpCorsHeaders(req) });
      }

      // Exchange ?token=... query param on UI routes for an HttpOnly cookie and redirect cleanly
      if (authToken && req.method === "GET" && !pathname.startsWith("/api/") && pathname !== "/mcp") {
        const queryToken = url.searchParams.get("token");
        if (queryToken && constantTimeEquals(queryToken, authToken)) {
          url.searchParams.delete("token");
          const redirectTarget = `${url.pathname}${url.search}`;
          return new Response(null, {
            status: 302,
            headers: {
              location: redirectTarget || "/",
              "set-cookie": buildAuthCookieHeader(req, authToken),
            },
          });
        }
      }

      if (!isAuthorizedRequest(req, authToken)) {
        if (pathname === "/mcp") {
          return withMcpCors(
            req,
            Response.json(MCP_UNAUTHORIZED_BODY, {
              status: 401,
              headers: MCP_UNAUTHORIZED_HEADERS,
            }),
          );
        }
        return Response.json({ error: "Unauthorized" }, { status: 401 });
      }

      // Streamable HTTP MCP endpoint
      if (pathname === "/mcp") {
        return handleMcpRequest(req);
      }

      const proposalResponse = await handleProposalRoutes({ store, bus, url, req });
      if (proposalResponse) {
        return proposalResponse;
      }

      // REST API: list or create sessions
      if (pathname === "/api/sessions" && req.method === "GET") {
        const sessions = store.listSessions(100).map((session) => ({
          ...session,
          harness: store.listSessionSources(session.id).map(harnessOf).find(Boolean),
        }));
        return Response.json({ sessions });
      }

      // REST API: aggregated WAD process insights across the most recent sessions
      if (pathname === "/api/wad/insights" && req.method === "GET") {
        const last = parseBoundedIntParam(url.searchParams.get("last"), 5, 1, 50);
        try {
          const report = analyzeProcesses({ store, lastN: last, platform: "pi" });
          return Response.json(report);
        } catch (err) {
          return Response.json({ error: errorMessage(err) }, { status: 500 });
        }
      }

      if (pathname === "/api/sessions" && req.method === "POST") {
        const body = (await req.json()) as {
          id?: string;
          title?: string;
          agentName?: string;
          model?: string;
          workspaceRoot?: string;
          prompt?: string;
          source?: EventSource;
          parentSessionId?: string;
          runId?: string;
          agentType?: string;
          originToolCallId?: string;
        };
        const rejected = foreignWorkspace(body.id, body.workspaceRoot);
        if (rejected) return rejected;
        const session = store.createSession({
          id: body.id,
          title: redactSecrets(body.title ?? "Agent Session"),
          agentName: redactSecrets(body.agentName ?? "agent"),
          model: body.model ? redactSecrets(body.model) : undefined,
          workspaceRoot: body.workspaceRoot,
          prompt: body.prompt ? redactSecrets(body.prompt) : undefined,
          source: body.source ?? "pi-bridge",
          parentSessionId: body.parentSessionId,
          runId: body.runId,
          agentType: body.agentType,
          originToolCallId: body.originToolCallId,
        });
        bus.publish({ kind: "session_created", sessionId: session.id, data: session });
        if (session.parentSessionId) {
          notifyAncestors(session.id, { kind: "session_created", session });
        }
        return Response.json(
          {
            ...session,
            viewerUrl: `${getViewerBaseUrl()}/?session=${encodeURIComponent(session.id)}`,
          },
          { status: 201 },
        );
      }

      // REST API: purge every stored session (requires explicit confirmation)
      if (pathname === "/api/sessions" && req.method === "DELETE") {
        const confirm = url.searchParams.get("confirm") === "all";
        if (!confirm) {
          return Response.json(
            { error: "Pass ?confirm=all to purge all stored sessions" },
            { status: 400 },
          );
        }
        const deletedCount = store.deleteAllSessions();
        bus.publish({ kind: "session_deleted", sessionId: "*", data: { deletedCount, all: true } });
        return Response.json({ ok: true, deletedCount });
      }

      // REST API: passive ingest for bridges, hooks, and watcher
      if (pathname === "/api/ingest" && req.method === "POST") {
        const body = (await req.json()) as {
          sessionId?: string;
          session?: {
            title?: string;
            agentName?: string;
            model?: string;
            workspaceRoot?: string;
            prompt?: string;
            source?: EventSource;
            parentSessionId?: string;
            runId?: string;
            agentType?: string;
            originToolCallId?: string;
          };
          event?: RawIngestEvent;
        };

        if (!body.event || !body.event.type) {
          return Response.json({ error: "Missing event.type" }, { status: 400 });
        }

        const rejected = foreignWorkspace(body.sessionId, body.session?.workspaceRoot);
        if (rejected) return rejected;

        let sessionId = body.sessionId;
        if (!sessionId || !store.getSession(sessionId)) {
          const existingActive = !sessionId ? store.getLatestActiveSession() : null;
          if (existingActive) {
            sessionId = existingActive.id;
          } else {
            const created = store.createSession({
              id: sessionId,
              title: redactSecrets(body.session?.title ?? "Live Agent Session"),
              agentName: redactSecrets(body.session?.agentName ?? "agent"),
              model: body.session?.model ? redactSecrets(body.session.model) : undefined,
              workspaceRoot: body.session?.workspaceRoot,
              prompt: body.session?.prompt ? redactSecrets(body.session.prompt) : undefined,
              source: body.session?.source ?? body.event.source ?? "pi-bridge",
              parentSessionId: body.session?.parentSessionId,
              runId: body.session?.runId,
              agentType: body.session?.agentType,
              originToolCallId: body.session?.originToolCallId,
            });
            bus.publish({ kind: "session_created", sessionId: created.id, data: created });
            if (created.parentSessionId) {
              notifyAncestors(created.id, { kind: "session_created", session: created });
            }
            sessionId = created.id;
          }
        }

        if (body.session?.prompt) {
          const updatedPrompt = store.setSessionPromptIfEmpty(
            sessionId,
            redactSecrets(body.session.prompt),
          );
          if (updatedPrompt) {
            const refreshed = store.getSession(sessionId);
            if (refreshed) {
              bus.publish({ kind: "session_updated", sessionId, data: refreshed });
            }
          }
        }

        const normalized = withSharedFields(normalizeIngestEvent(body.event), body.event.payload);
        if (normalized.state === "running" && !normalized.toolCallId) {
          return Response.json({
            ok: true,
            sessionId,
            skipped: true,
          });
        }
        if (normalized.type === "session_end") {
          const updated = store.endSession(
            sessionId,
            normalized.payload as SessionEndPayload,
            normalized.source,
            normalized.timestamp,
          );
          if (updated) {
            bus.publish({ kind: "session_updated", sessionId, data: updated });
            if (updated.parentSessionId) {
              notifyAncestors(sessionId, { kind: "session_updated", session: updated });
            }
          }
          const events = store.getSessionEvents(sessionId);
          const last = events[events.length - 1];
          return Response.json({
            ok: true,
            sessionId,
            eventId: last?.id,
            seq: last?.seq,
          });
        }

        const appended = store.appendEvent(sessionId, normalized);
        bus.publish({ kind: "event", sessionId, data: appended });
        const owningSession = store.getSession(sessionId);
        if (owningSession?.parentSessionId) {
          notifyAncestors(sessionId, appended);
        }
        return Response.json({
          ok: true,
          sessionId,
          eventId: appended.id,
          seq: appended.seq,
        });
      }

      // Global SSE stream for session list updates
      if (pathname === "/api/stream" && req.method === "GET") {
        let unsubscribe: (() => void) | null = null;
        let detachExternal: (() => void) | null = null;
        let keepAlive: ReturnType<typeof setInterval> | null = null;
        const encoder = new TextEncoder();

        const stream = new ReadableStream({
          start(controller) {
            controller.enqueue(encoder.encode(": connected\n\n"));
            detachExternal = externalWatcher.attach();
            unsubscribe = bus.subscribeAll((msg) => {
              const frame = `event: ${msg.kind}\ndata: ${JSON.stringify(msg)}\n\n`;
              try {
                controller.enqueue(encoder.encode(frame));
              } catch {
                unsubscribe?.();
                detachExternal?.();
              }
            });
            keepAlive = setInterval(() => {
              try {
                controller.enqueue(encoder.encode(": ping\n\n"));
              } catch {
                if (keepAlive) clearInterval(keepAlive);
                detachExternal?.();
              }
            }, 25_000);
          },
          cancel() {
            unsubscribe?.();
            detachExternal?.();
            if (keepAlive) clearInterval(keepAlive);
          },
        });

        return new Response(stream, {
          headers: {
            "content-type": "text/event-stream",
            "cache-control": "no-cache",
            connection: "keep-alive",
          },
        });
      }

      // Session-scoped API routes
      const sessionMatch = pathname.match(/^\/api\/sessions\/([^/]+)(?:\/(.*))?$/);
      if (sessionMatch) {
        const sessionId = decodeURIComponent(sessionMatch[1]);
        const subRoute = sessionMatch[2] ?? "";
        const session = store.getSession(sessionId);
        if (!session) {
          return Response.json({ error: "Session not found" }, { status: 404 });
        }

        if (subRoute === "graph" && req.method === "GET") {
          const layoutParam = url.searchParams.get("layout");
          const layout: LayoutMode =
            layoutParam === "horizontal" || layoutParam === "vertical" ? layoutParam : "wrapped";
          return Response.json(compileSessionGraph(sessionId, layout));
        }

        if (subRoute === "activity" && req.method === "GET") {
          return Response.json(compileActivity(store.getSessionTree(sessionId)!));
        }

        if (subRoute === "children" && req.method === "GET") {
          return Response.json({ sessions: store.listChildSessions(sessionId) });
        }

        if (subRoute === "analysis" && req.method === "GET") {
          const rawLast = url.searchParams.get("last") ?? url.searchParams.get("limit");
          const lastN = rawLast ? parseBoundedIntParam(rawLast, 10, 1, 50) : undefined;
          try {
            const report = analyzeProcesses({
              store,
              sessionId,
              lastN,
              includeChildren: true,
              projectDir: session.workspaceRoot,
            });
            return Response.json(report);
          } catch (err) {
            return Response.json({ error: errorMessage(err) }, { status: 500 });
          }
        }

        if (subRoute === "resolve-link" && req.method === "POST") {
          const body = (await req.json().catch(() => ({}))) as {
            runId?: string;
            toolCallId?: string;
            originToolCallId?: string;
          };
          const anchor = body.originToolCallId ?? body.toolCallId;
          if (!body.runId || !anchor) {
            return Response.json({ error: "Missing runId or toolCallId" }, { status: 400 });
          }
          const updated = store.linkChildSessions(sessionId, body.runId, anchor);
          if (updated > 0) {
            const session = store.getSession(sessionId);
            if (session) bus.publish({ kind: "session_updated", sessionId, data: session });
          }
          return Response.json({ ok: true, updated });
        }

        if (subRoute === "events" && req.method === "GET") {
          return Response.json({ events: store.getSessionEvents(sessionId) });
        }

        const eventMatch = subRoute.match(/^events\/([^/]+)$/);
        if (eventMatch && req.method === "GET") {
          const eventId = decodeURIComponent(eventMatch[1]);
          const event = store.getEvent(sessionId, eventId);
          if (!event) {
            return Response.json({ error: "Event not found" }, { status: 404 });
          }
          return Response.json(event);
        }

        if (eventMatch && req.method === "DELETE") {
          const eventId = decodeURIComponent(eventMatch[1]);
          const deleted = store.deleteEvent(sessionId, eventId);
          if (!deleted) {
            return Response.json({ error: "Event not found" }, { status: 404 });
          }
          bus.publish({ kind: "event_deleted", sessionId, data: deleted });
          const session = store.getSession(sessionId);
          if (session) {
            bus.publish({ kind: "session_updated", sessionId, data: session });
          }
          return Response.json({ ok: true, deletedEventId: eventId });
        }

        if (subRoute === "" && req.method === "DELETE") {
          const deletedCount = store.deleteSession(sessionId);
          if (deletedCount === 0) {
            return Response.json({ error: "Session not found" }, { status: 404 });
          }
          bus.publish({ kind: "session_deleted", sessionId, data: { deletedCount } });
          return Response.json({ ok: true, deletedSessions: deletedCount });
        }

        if (subRoute === "export.excalidraw" && req.method === "GET") {
          const layoutParam = url.searchParams.get("layout");
          const layout: LayoutMode =
            layoutParam === "horizontal" || layoutParam === "vertical" ? layoutParam : "wrapped";
          const doc = exportToExcalidraw(compileSessionGraph(sessionId, layout));
          return new Response(JSON.stringify(doc, null, 2), {
            headers: {
              "content-type": "application/json; charset=utf-8",
              "content-disposition": `attachment; filename="trace-${sessionId.slice(0, 8)}.excalidraw"`,
            },
          });
        }

        if (subRoute === "interrupt" && req.method === "POST") {
          const updated = store.interruptRunningEvents(sessionId);
          if (updated > 0) {
            const refreshed = store.getSession(sessionId);
            if (refreshed) {
              bus.publish({ kind: "session_updated", sessionId, data: refreshed });
            }
          }
          return Response.json({ ok: true, updated });
        }

        if (subRoute === "end" && req.method === "POST") {
          const body = (await req.json().catch(() => ({}))) as Partial<SessionEndPayload>;
          const updated = store.endSession(
            sessionId,
            {
              status: body.status ?? "completed",
              summary: body.summary ? redactSecrets(body.summary) : undefined,
            },
            "pi-bridge",
          );
          if (updated) {
            bus.publish({ kind: "session_updated", sessionId, data: updated });
          }
          return Response.json({ ok: true, session: updated });
        }

        if (subRoute === "stream" && req.method === "GET") {
          let unsubscribe: (() => void) | null = null;
          let detachExternal: (() => void) | null = null;
          let keepAlive: ReturnType<typeof setInterval> | null = null;
          const encoder = new TextEncoder();

          const stream = new ReadableStream({
            start(controller) {
              controller.enqueue(encoder.encode(": connected\n\n"));
              detachExternal = externalWatcher.attach();
              unsubscribe = bus.subscribe(sessionId, (msg) => {
                const frame = `event: trace\ndata: ${JSON.stringify(msg)}\n\n`;
                try {
                  controller.enqueue(encoder.encode(frame));
                } catch {
                  unsubscribe?.();
                  detachExternal?.();
                }
              });
              keepAlive = setInterval(() => {
                try {
                  controller.enqueue(encoder.encode(": ping\n\n"));
                } catch {
                  if (keepAlive) clearInterval(keepAlive);
                  detachExternal?.();
                }
              }, 25_000);
            },
            cancel() {
              unsubscribe?.();
              detachExternal?.();
              if (keepAlive) clearInterval(keepAlive);
            },
          });

          return new Response(stream, {
            headers: {
              "content-type": "text/event-stream",
              "cache-control": "no-cache",
              connection: "keep-alive",
            },
          });
        }
      }

      // Static web viewer assets
      if (req.method === "GET") {
        return serveStatic(pathname);
      }

      return Response.json({ error: "Not found" }, { status: 404 });
    },
  });

  const resolvedPort = server.port ?? port;
  boundUrl = options.publicUrl ?? `http://${host}:${resolvedPort}`;

  return {
    server,
    url: boundUrl,
    port: resolvedPort,
    stop: () => {
      externalWatcher.stop();
      for (const session of mcpSessions.values()) {
        session.transport.close().catch(() => {});
        session.server.close().catch(() => {});
      }
      mcpSessions.clear();
      server.stop(true);
    },
  };
}
