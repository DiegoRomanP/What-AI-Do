import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { computeStructuredDiff } from "../capture/diff";
import {
  isSensitivePath,
  redactSecrets,
  sanitizeUnknown,
  truncateThought,
} from "../capture/redaction";
import { compileGraph } from "../graph/compiler";
import type { EventType, LayoutMode, TraceEvent, TraceEventInput } from "../graph/types";
import type { TraceBus } from "../store/bus";
import type { TraceStore } from "../store/sqlite";

export interface McpServerDeps {
  store: TraceStore;
  bus: TraceBus;
  viewerBaseUrl: () => string;
}

function resolveSessionId(store: TraceStore, bus: TraceBus, sessionId?: string): string {
  if (sessionId) {
    const existing = store.getSession(sessionId);
    if (existing) return existing.id;
  }
  const active = store.getLatestActiveSession();
  if (active) return active.id;

  const created = store.createSession({
    id: sessionId,
    title: "Agent Trace Session",
    agentName: "unknown-agent",
    source: "mcp",
  });
  bus.publish({ kind: "session_created", sessionId: created.id, data: created });
  return created.id;
}

function appendAndBroadcast<T extends EventType>(
  store: TraceStore,
  bus: TraceBus,
  sessionId: string,
  input: TraceEventInput<T>,
): TraceEvent<T> {
  const event = store.appendEvent(sessionId, input);
  bus.publish({ kind: "event", sessionId, data: event });
  return event;
}

function jsonContent(data: unknown) {
  return {
    content: [{ type: "text" as const, text: JSON.stringify(data) }],
  };
}

export function createMcpServer({ store, bus, viewerBaseUrl }: McpServerDeps): McpServer {
  const server = new McpServer({
    name: "mcp-what-ai-do",
    version: "0.1.0",
  });

  server.registerTool(
    "start_session",
    {
      title: "Start Trace Session",
      description:
        "Register a passive observation session for visualizing agent steps in the Excalidraw graph viewer.",
      inputSchema: {
        title: z.string().min(1).max(200),
        agentName: z.string().min(1).max(80).default("agent"),
        model: z.string().max(120).optional(),
        workspaceRoot: z.string().max(500).optional(),
        prompt: z.string().max(2000).optional(),
      },
    },
    async ({ title, agentName, model, workspaceRoot, prompt }) => {
      const session = store.createSession({
        title: redactSecrets(title),
        agentName: redactSecrets(agentName),
        model: model ? redactSecrets(model) : undefined,
        workspaceRoot,
        prompt: prompt ? redactSecrets(prompt) : undefined,
        source: "mcp",
      });
      bus.publish({ kind: "session_created", sessionId: session.id, data: session });
      return jsonContent({
        ok: true,
        sessionId: session.id,
        viewerUrl: `${viewerBaseUrl()}/?session=${encodeURIComponent(session.id)}`,
      });
    },
  );

  server.registerTool(
    "log_thought",
    {
      title: "Log Reasoning Step",
      description: "Record a reasoning, planning, or decision note in the passive trace graph.",
      inputSchema: {
        sessionId: z.string().optional(),
        summary: z.string().min(1).max(400),
        detail: z.string().max(8000).optional(),
        kind: z.enum(["plan", "thinking", "decision", "response"]).optional(),
        turnIndex: z.number().int().nonnegative().optional(),
      },
    },
    async ({ sessionId, summary, detail, kind, turnIndex }) => {
      const sid = resolveSessionId(store, bus, sessionId);
      const bounded = truncateThought(detail ? `${summary}\n${detail}` : summary);
      const event = appendAndBroadcast(store, bus, sid, {
        type: "thought",
        source: "mcp",
        turnIndex,
        payload: {
          summary: truncateThought(summary).summary,
          detail: bounded.detail,
          kind: kind ?? "thinking",
        },
      });
      return jsonContent({ ok: true, sessionId: sid, eventId: event.id, seq: event.seq });
    },
  );

  server.registerTool(
    "log_explore",
    {
      title: "Log Folder Exploration",
      description: "Record a directory listing, glob find, or grep search in the passive trace graph.",
      inputSchema: {
        sessionId: z.string().optional(),
        path: z.string().min(1).max(500),
        action: z.enum(["list", "find", "grep"]).default("list"),
        pattern: z.string().max(300).optional(),
        entries: z.array(z.string().max(300)).max(200).default([]),
        totalCount: z.number().int().nonnegative().optional(),
        turnIndex: z.number().int().nonnegative().optional(),
        toolCallId: z.string().optional(),
      },
    },
    async ({ sessionId, path, action, pattern, entries, totalCount, turnIndex, toolCallId }) => {
      const sid = resolveSessionId(store, bus, sessionId);
      const event = appendAndBroadcast(store, bus, sid, {
        type: "explore",
        source: "mcp",
        turnIndex,
        toolCallId,
        payload: {
          path,
          action,
          pattern: pattern ? redactSecrets(pattern) : undefined,
          entries: entries.map((entry) => redactSecrets(entry)),
          totalCount: totalCount ?? entries.length,
        },
      });
      return jsonContent({ ok: true, sessionId: sid, eventId: event.id, seq: event.seq });
    },
  );

  server.registerTool(
    "log_file_read",
    {
      title: "Log File Read",
      description: "Record that the agent inspected a file or line range.",
      inputSchema: {
        sessionId: z.string().optional(),
        path: z.string().min(1).max(500),
        lineStart: z.number().int().positive().optional(),
        lineEnd: z.number().int().positive().optional(),
        preview: z.string().max(4000).optional(),
        turnIndex: z.number().int().nonnegative().optional(),
        toolCallId: z.string().optional(),
      },
    },
    async ({ sessionId, path, lineStart, lineEnd, preview, turnIndex, toolCallId }) => {
      const sid = resolveSessionId(store, bus, sessionId);
      const sensitive = isSensitivePath(path);
      const event = appendAndBroadcast(store, bus, sid, {
        type: "file_read",
        source: "mcp",
        turnIndex,
        toolCallId,
        payload: {
          path,
          lineStart,
          lineEnd,
          preview: sensitive ? undefined : preview ? redactSecrets(preview).slice(0, 1200) : undefined,
          redacted: sensitive,
        },
      });
      return jsonContent({ ok: true, sessionId: sid, eventId: event.id, seq: event.seq });
    },
  );

  server.registerTool(
    "log_file_edit",
    {
      title: "Log File Edit & Diff",
      description: "Record a file create/modify/delete with structured Git-style red/green diff hunks.",
      inputSchema: {
        sessionId: z.string().optional(),
        path: z.string().min(1).max(500),
        before: z.string().optional(),
        after: z.string().optional(),
        summary: z.string().max(400).optional(),
        turnIndex: z.number().int().nonnegative().optional(),
        toolCallId: z.string().optional(),
      },
    },
    async ({ sessionId, path, before, after, summary, turnIndex, toolCallId }) => {
      const sid = resolveSessionId(store, bus, sessionId);
      const diff = computeStructuredDiff(before, after, path);
      const event = appendAndBroadcast(store, bus, sid, {
        type: "file_edit",
        source: "mcp",
        turnIndex,
        toolCallId,
        payload: {
          path,
          changeType: diff.changeType,
          summary: summary ? redactSecrets(summary) : undefined,
          diffHunks: diff.diffHunks,
          additions: diff.additions,
          deletions: diff.deletions,
          redacted: diff.redacted,
          skippedReason: diff.skippedReason,
          contentHash: diff.contentHash,
        },
      });
      return jsonContent({
        ok: true,
        sessionId: sid,
        eventId: event.id,
        seq: event.seq,
        additions: diff.additions,
        deletions: diff.deletions,
      });
    },
  );

  server.registerTool(
    "log_tool_call",
    {
      title: "Log Tool Call",
      description: "Record an arbitrary tool invocation and its status.",
      inputSchema: {
        sessionId: z.string().optional(),
        toolName: z.string().min(1).max(160),
        args: z.unknown().optional(),
        resultPreview: z.string().max(4000).optional(),
        status: z.enum(["ok", "error"]).default("ok"),
        durationMs: z.number().nonnegative().optional(),
        turnIndex: z.number().int().nonnegative().optional(),
        toolCallId: z.string().optional(),
      },
    },
    async ({
      sessionId,
      toolName,
      args,
      resultPreview,
      status,
      durationMs,
      turnIndex,
      toolCallId,
    }) => {
      const sid = resolveSessionId(store, bus, sessionId);
      const event = appendAndBroadcast(store, bus, sid, {
        type: "tool_call",
        source: "mcp",
        turnIndex,
        toolCallId,
        durationMs,
        payload: {
          toolName,
          args: sanitizeUnknown(args),
          resultPreview: resultPreview ? redactSecrets(resultPreview).slice(0, 1600) : undefined,
          status,
        },
      });
      return jsonContent({ ok: true, sessionId: sid, eventId: event.id, seq: event.seq });
    },
  );

  server.registerTool(
    "log_command",
    {
      title: "Log Shell Command",
      description: "Record a shell command execution, exit code, and redacted output.",
      inputSchema: {
        sessionId: z.string().optional(),
        command: z.string().min(1).max(2000),
        cwd: z.string().max(500).optional(),
        exitCode: z.number().int().nullable().optional(),
        stdout: z.string().max(8000).optional(),
        stderr: z.string().max(8000).optional(),
        durationMs: z.number().nonnegative().optional(),
        turnIndex: z.number().int().nonnegative().optional(),
        toolCallId: z.string().optional(),
      },
    },
    async ({ sessionId, command, cwd, exitCode, stdout, stderr, durationMs, turnIndex, toolCallId }) => {
      const sid = resolveSessionId(store, bus, sessionId);
      const status = exitCode === undefined || exitCode === null || exitCode === 0 ? "ok" : "error";
      const event = appendAndBroadcast(store, bus, sid, {
        type: "command",
        source: "mcp",
        turnIndex,
        toolCallId,
        durationMs,
        payload: {
          command: redactSecrets(command),
          cwd,
          exitCode: exitCode ?? null,
          stdout: stdout ? redactSecrets(stdout).slice(0, 4000) : undefined,
          stderr: stderr ? redactSecrets(stderr).slice(0, 4000) : undefined,
          status,
        },
      });
      return jsonContent({ ok: true, sessionId: sid, eventId: event.id, seq: event.seq });
    },
  );

  server.registerTool(
    "end_session",
    {
      title: "End Trace Session",
      description: "Mark an observation session as completed, failed, or stopped.",
      inputSchema: {
        sessionId: z.string().optional(),
        status: z.enum(["completed", "failed", "stopped"]).default("completed"),
        summary: z.string().max(1000).optional(),
      },
    },
    async ({ sessionId, status, summary }) => {
      const sid = resolveSessionId(store, bus, sessionId);
      const updated = store.endSession(
        sid,
        { status, summary: summary ? redactSecrets(summary) : undefined },
        "mcp",
      );
      if (updated) {
        bus.publish({ kind: "session_updated", sessionId: sid, data: updated });
      }
      return jsonContent({
        ok: true,
        sessionId: sid,
        status,
        viewerUrl: `${viewerBaseUrl()}/?session=${encodeURIComponent(sid)}`,
      });
    },
  );

  server.registerTool(
    "get_session_graph",
    {
      title: "Get Session Graph Summary",
      description: "Read the compiled trace graph summary and viewer URL for a session (read-only).",
      inputSchema: {
        sessionId: z.string().optional(),
        layout: z.enum(["wrapped", "horizontal", "vertical"]).default("wrapped"),
      },
    },
    async ({ sessionId, layout }) => {
      const sid = resolveSessionId(store, bus, sessionId);
      const session = store.getSession(sid);
      if (!session) {
        return jsonContent({ ok: false, error: "Session not found" });
      }
      const events = store.getSessionEvents(sid);
      const graph = compileGraph(session, events, layout as LayoutMode);
      return jsonContent({
        ok: true,
        sessionId: sid,
        viewerUrl: `${viewerBaseUrl()}/?session=${encodeURIComponent(sid)}`,
        summary: graph.summary,
        nodeCount: graph.nodes.length,
        phaseCount: graph.phases.length,
      });
    },
  );

  server.registerTool(
    "delete_event",
    {
      title: "Delete Trace Event",
      description:
        "Delete a single logged interaction (event) from a trace session. Permanent; cannot be undone.",
      inputSchema: {
        sessionId: z.string().optional(),
        eventId: z.string().min(1),
      },
    },
    async ({ sessionId, eventId }) => {
      const sid = resolveSessionId(store, bus, sessionId);
      const deleted = store.deleteEvent(sid, eventId);
      if (!deleted) {
        return jsonContent({
          ok: false,
          error: `Event not found in session ${sid}: ${eventId}`,
        });
      }
      bus.publish({ kind: "event_deleted", sessionId: sid, data: deleted });
      const session = store.getSession(sid);
      if (session) {
        bus.publish({ kind: "session_updated", sessionId: sid, data: session });
      }
      return jsonContent({ ok: true, sessionId: sid, deletedEventId: eventId });
    },
  );

  server.registerTool(
    "delete_session",
    {
      title: "Delete Trace Session",
      description:
        "Delete an entire trace session with all its logged interactions (subagent child sessions included). Permanent; cannot be undone.",
      inputSchema: {
        sessionId: z.string().min(1),
      },
    },
    async ({ sessionId }) => {
      const deletedCount = store.deleteSession(sessionId);
      if (deletedCount === 0) {
        return jsonContent({ ok: false, error: `Session not found: ${sessionId}` });
      }
      bus.publish({ kind: "session_deleted", sessionId, data: { deletedCount } });
      return jsonContent({ ok: true, deletedSessions: deletedCount });
    },
  );

  server.registerTool(
    "delete_all_sessions",
    {
      title: "Delete All Trace Sessions",
      description:
        "Purge every stored trace session and interaction from the database. Pass confirm=true; permanent and cannot be undone.",
      inputSchema: {
        confirm: z.boolean(),
      },
    },
    async ({ confirm }) => {
      if (!confirm) {
        return jsonContent({
          ok: false,
          error: "Deletion aborted: pass confirm=true to purge all stored sessions.",
        });
      }
      const deletedCount = store.deleteAllSessions();
      bus.publish({
        kind: "session_deleted",
        sessionId: "*",
        data: { deletedCount, all: true },
      });
      return jsonContent({ ok: true, deletedSessions: deletedCount });
    },
  );

  return server;
}
