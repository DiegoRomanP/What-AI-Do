import { existsSync, readFileSync, statSync } from "node:fs";
import { basename } from "node:path";
import {
  PassiveQueue,
  displayPath,
  extractEntries,
  extractResultText,
  extractSubagentSpawnInfo,
  readAuthToken,
  resolveToolPath,
} from "./core";

/**
 * Strictly passive Pi extension bridge for mcp-what-ai-do.
 *
 * Security invariant:
 * - Only listens to passive observer lifecycle events (never tool_call, tool_result, context, or before_agent_start).
 * - Every handler explicitly returns `undefined` — zero mutation, zero blocking, zero prompt injection.
 * - Uses only standard Node/Web APIs so Pi can load it directly via `pi -e ./adapters/pi-bridge.ts`.
 */

const MAX_SNAPSHOT_BYTES = 512 * 1024;
const SENSITIVE_BASENAMES = [
  /^\.env(\..+)?$/i,
  /\.env$/i,
  /\.pem$/i,
  /\.key$/i,
  /\.p12$/i,
  /\.pfx$/i,
  /^id_rsa(\..+)?$/i,
  /^id_ed25519(\..+)?$/i,
  /secret/i,
];

interface PendingTool {
  toolName: string;
  args: Record<string, unknown>;
  startedAt: number;
  targetPath?: string;
  beforeContent?: string;
  beforeExisted?: boolean;
}

interface PiExtensionLike {
  on(event: string, handler: (event: Record<string, unknown>, ctx: Record<string, unknown>) => unknown): void;
}

function isSensitive(filePath: string): boolean {
  const base = basename(filePath);
  return SENSITIVE_BASENAMES.some((re) => re.test(base));
}

function readSafeSnapshot(fullPath: string): { existed: boolean; content?: string } {
  try {
    if (!existsSync(fullPath)) return { existed: false, content: undefined };
    if (isSensitive(fullPath)) return { existed: true, content: undefined };
    const st = statSync(fullPath);
    if (!st.isFile() || st.size > MAX_SNAPSHOT_BYTES) return { existed: true, content: undefined };
    const raw = readFileSync(fullPath, "utf8");
    if (raw.includes("\u0000")) return { existed: true, content: undefined };
    return { existed: true, content: raw };
  } catch {
    return { existed: false, content: undefined };
  }
}

interface BridgeSessionMeta {
  title: string;
  agentName: string;
  model?: string;
  workspaceRoot?: string;
  prompt?: string;
  parentSessionId?: string;
  agentType?: string;
  runId?: string;
}

function deriveChildSessionIdFromContext(ctx: Record<string, unknown>): string | undefined {
  const direct = ctx.sessionId;
  if (typeof direct === "string" && direct.trim()) return direct.trim();

  const manager = ctx.sessionManager;
  if (manager && typeof manager === "object") {
    const sm = manager as Record<string, unknown>;
    if (typeof sm.sessionId === "string" && sm.sessionId.trim()) return sm.sessionId.trim();
    try {
      const getter = sm.getSessionId;
      if (typeof getter === "function") {
        const value = getter.call(sm);
        if (typeof value === "string" && value.trim()) return value.trim();
      }
    } catch {
      // ignore optional getter failures
    }
    for (const key of ["sessionFile", "file", "path"]) {
      const value = sm[key];
      if (typeof value === "string" && value.trim()) {
        const name = basename(value).replace(/\.(jsonl|json)$/i, "");
        if (name) return name;
      }
    }
  }

  for (const key of ["sessionFile", "sessionPath"]) {
    const value = ctx[key];
    if (typeof value === "string" && value.trim()) {
      const name = basename(value).replace(/\.(jsonl|json)$/i, "");
      if (name) return name;
    }
  }

  const session = ctx.session;
  if (session && typeof session === "object") {
    const file = (session as Record<string, unknown>).file;
    if (typeof file === "string" && file.trim()) {
      const name = basename(file).replace(/\.(jsonl|json)$/i, "");
      if (name) return name;
    }
  }

  return undefined;
}

export default function piBridgeExtension(pi: PiExtensionLike): void {
  const serverUrl = (process.env.WHAT_AI_DO_URL ?? "http://127.0.0.1:4317").replace(/\/+$/, "");
  const authToken = readAuthToken() ?? "";
  const isSubagent =
    process.env.PI_SUBAGENT_CHILD === "1" || Boolean(process.env.PI_SUBAGENT_PARENT_SESSION);
  const parentSessionId = process.env.PI_SUBAGENT_PARENT_SESSION;
  const configuredSessionId = process.env.WHAT_AI_DO_SESSION_ID;
  const childFallbackSessionId = `pi-child-${crypto.randomUUID()}`;
  const parentFallbackSessionId = `pi-${crypto.randomUUID()}`;
  let sessionIdResolved = Boolean(configuredSessionId) || !isSubagent;
  // Per-extension-instance id: foreground/subagent sessions may share one Pi process.
  let sessionId = configuredSessionId ?? (isSubagent ? "" : parentFallbackSessionId);
  const sessionSource = isSubagent ? "pi-bridge-child" : "pi-bridge";
  const sessionTitle = process.env.WHAT_AI_DO_TITLE ?? "Pi Live Session";

  let currentTurn = 0;
  let sessionMeta: BridgeSessionMeta = isSubagent
    ? {
        title: `Subagent · ${basename(process.cwd())}`,
        agentName: "pi-subagent",
        workspaceRoot: process.cwd(),
        parentSessionId,
        agentType: "subagent",
      }
    : {
        title: sessionTitle,
        agentName: "pi",
      };
  let sessionRegistered = false;
  const pendingTools = new Map<string, PendingTool>();
  const queue = new PassiveQueue({ serverUrl, authToken });

  function ensureSessionId(): string {
    if (!sessionId) {
      sessionId = isSubagent ? childFallbackSessionId : parentFallbackSessionId;
      sessionIdResolved = true;
    }
    return sessionId;
  }

  function emitEvent(event: Record<string, unknown>): void {
    queue.post("/api/ingest", {
      sessionId: ensureSessionId(),
      session: sessionMeta,
      event: {
        source: sessionSource,
        turnIndex: currentTurn || undefined,
        timestamp: Date.now(),
        ...event,
      },
    });
  }

  pi.on("session_start", (_event, ctx) => {
    try {
      const cwd = typeof ctx?.cwd === "string" ? ctx.cwd : process.cwd();
      const modelObj = ctx?.model as { id?: string; name?: string } | undefined;
      if (isSubagent) {
        if (!configuredSessionId && !sessionIdResolved) {
          sessionId = deriveChildSessionIdFromContext(ctx ?? {}) ?? childFallbackSessionId;
          sessionIdResolved = true;
        }
        sessionMeta = {
          title: `Subagent · ${basename(cwd)}`,
          agentName: "pi-subagent",
          model: modelObj?.id ?? modelObj?.name,
          workspaceRoot: cwd,
          parentSessionId,
          agentType: "subagent",
        };
        if (!sessionRegistered) {
          sessionRegistered = true;
          queue.post("/api/sessions", {
            id: ensureSessionId(),
            ...sessionMeta,
            source: "pi-bridge-child",
          });
        }
      } else {
        sessionMeta = {
          title: process.env.WHAT_AI_DO_TITLE ?? `Pi · ${basename(cwd)}`,
          agentName: "pi",
          model: modelObj?.id ?? modelObj?.name,
          workspaceRoot: cwd,
        };
        if (!sessionRegistered) {
          sessionRegistered = true;
          queue.post("/api/sessions", {
            id: ensureSessionId(),
            ...sessionMeta,
            source: "pi-bridge",
          });
        }
      }
    } catch {
      // Passive observer never throws
    }
    return undefined;
  });

  pi.on("turn_start", (event) => {
    try {
      currentTurn = typeof event?.turnIndex === "number" ? event.turnIndex : currentTurn + 1;
    } catch {
      // ignore
    }
    return undefined;
  });

  pi.on("message_end", (event) => {
    try {
      const msg = event?.message as
        | {
            role?: string;
            content?: string | Array<{ type?: string; text?: string; thinking?: string }>;
          }
        | undefined;
      if (!msg) return undefined;

      if (msg.role === "user" && !sessionMeta.prompt) {
        const promptText =
          typeof msg.content === "string"
            ? msg.content
            : Array.isArray(msg.content)
              ? msg.content
                  .filter((p) => p.type === "text" && typeof p.text === "string")
                  .map((p) => p.text)
                  .join("\n")
              : "";
        if (promptText.trim()) {
          sessionMeta.prompt = promptText.trim().slice(0, 600);
        }
        return undefined;
      }

      if (msg.role !== "assistant") return undefined;

      const parts = Array.isArray(msg.content) ? msg.content : [];
      const thinkingBlocks = parts
        .filter((p) => p.type === "thinking" && typeof p.thinking === "string" && p.thinking.trim())
        .map((p) => p.thinking!.trim());
      const textBlocks = parts
        .filter((p) => p.type === "text" && typeof p.text === "string" && p.text.trim())
        .map((p) => p.text!.trim());

      if (thinkingBlocks.length > 0) {
        const combined = thinkingBlocks.join("\n\n");
        const summary = combined.split(/\r?\n/)[0]?.slice(0, 120) || "Reasoning";
        emitEvent({
          type: "thought",
          payload: {
            summary,
            detail: combined.slice(0, 4000),
            kind: "thinking",
          },
        });
      } else if (textBlocks.length > 0) {
        const combined = textBlocks.join("\n\n");
        const summary = combined.split(/\r?\n/)[0]?.slice(0, 120) || "Assistant note";
        emitEvent({
          type: "thought",
          payload: {
            summary,
            detail: combined.slice(0, 4000),
            kind: "response",
          },
        });
      }
    } catch {
      // ignore
    }
    return undefined;
  });

  pi.on("tool_execution_start", (event, ctx) => {
    try {
      const rawCallId = event?.toolCallId;
      const hasCallId = typeof rawCallId === "string" && rawCallId.trim().length > 0;
      const toolCallId = hasCallId ? rawCallId.trim() : crypto.randomUUID();
      const toolName = String(event?.toolName ?? "tool");
      const args = (event?.args && typeof event.args === "object"
        ? (event.args as Record<string, unknown>)
        : {}) as Record<string, unknown>;
      const cwd = typeof ctx?.cwd === "string" ? ctx.cwd : sessionMeta.workspaceRoot ?? process.cwd();

      const lower = toolName.toLowerCase();
      const targetPath = resolveToolPath(args, cwd);
      const pending: PendingTool = {
        toolName,
        args,
        startedAt: Date.now(),
        targetPath,
      };

      if ((lower === "edit" || lower === "write" || lower === "delete") && targetPath) {
        const snap = readSafeSnapshot(targetPath);
        pending.beforeExisted = snap.existed;
        pending.beforeContent = snap.content;
      }

      pendingTools.set(toolCallId, pending);

      if (
        hasCallId &&
        !(lower.startsWith("log_") || lower === "start_session" || lower === "end_session")
      ) {
        if (
          lower === "subagent_spawn" ||
          lower === "subagent" ||
          lower === "task" ||
          lower === "agent"
        ) {
          const spawnInfo = extractSubagentSpawnInfo(args, "", false);
          emitEvent({
            type: "subagent",
            toolCallId,
            state: "running",
            payload: { ...spawnInfo, status: "running" },
          });
        } else if (lower === "ls" || lower === "find" || lower === "grep") {
          const target = resolveToolPath(args, cwd) ?? cwd;
          emitEvent({
            type: "explore",
            toolCallId,
            state: "running",
            payload: {
              path: displayPath(target, cwd),
              action: lower === "ls" ? "list" : lower,
              pattern: typeof args.pattern === "string" ? args.pattern : undefined,
              entries: [],
              totalCount: 0,
            },
          });
        } else if (lower === "read") {
          const target = resolveToolPath(args, cwd) ?? String(args.path ?? "");
          const offset = typeof args.offset === "number" ? args.offset : undefined;
          emitEvent({
            type: "file_read",
            toolCallId,
            state: "running",
            payload: {
              path: target ? displayPath(target, cwd) : "unknown",
              lineStart: offset,
            },
          });
        } else if ((lower === "edit" || lower === "write" || lower === "delete") && targetPath) {
          const relPath = displayPath(targetPath, cwd);
          emitEvent({
            type: "file_edit",
            toolCallId,
            state: "running",
            payload: {
              path: relPath,
              changeType: lower === "delete" ? "delete" : "modify",
              summary: `${toolName} ${relPath}`,
              diffHunks: [],
              additions: 0,
              deletions: 0,
            },
          });
        } else if (lower === "bash" || lower === "shell") {
          emitEvent({
            type: "command",
            toolCallId,
            state: "running",
            payload: {
              command: String(args.command ?? ""),
              cwd,
              status: "ok",
            },
          });
        } else {
          emitEvent({
            type: "tool_call",
            toolCallId,
            state: "running",
            payload: {
              toolName,
              args,
              status: "ok",
            },
          });
        }
      }
    } catch {
      // ignore
    }
    return undefined;
  });

  pi.on("tool_execution_end", (event, ctx) => {
    try {
      const toolCallId = String(event?.toolCallId ?? "");
      const pending = pendingTools.get(toolCallId);
      pendingTools.delete(toolCallId);

      const toolName = String(event?.toolName ?? pending?.toolName ?? "tool");
      const args =
        (event?.args && typeof event.args === "object"
          ? (event.args as Record<string, unknown>)
          : pending?.args) ?? {};
      const cwd = typeof ctx?.cwd === "string" ? ctx.cwd : sessionMeta.workspaceRoot ?? process.cwd();
      const durationMs =
        typeof event?.durationMs === "number"
          ? event.durationMs
          : pending
            ? Date.now() - pending.startedAt
            : undefined;
      const isError = Boolean(event?.isError);
      const resultText = extractResultText(event?.result);
      const lower = toolName.toLowerCase();

      // Avoid echoing self-logging MCP calls if both pi-bridge and MCP tools are active
      if (lower.startsWith("log_") || lower === "start_session" || lower === "end_session") {
        return undefined;
      }

      if (
        lower === "subagent_spawn" ||
        lower === "subagent" ||
        lower === "task" ||
        lower === "agent"
      ) {
        const structuredFallback =
          !resultText && event?.result && typeof event.result === "object"
            ? JSON.stringify(event.result)
            : "";
        const spawnInfo = extractSubagentSpawnInfo(args, resultText || structuredFallback, isError);
        emitEvent({
          type: "subagent",
          toolCallId: toolCallId || undefined,
          durationMs,
          payload: spawnInfo,
        });
        return undefined;
      }

      if (lower === "ls" || lower === "find" || lower === "grep") {
        const target = resolveToolPath(args, cwd) ?? cwd;
        const entries = extractEntries(resultText);
        emitEvent({
          type: "explore",
          toolCallId: toolCallId || undefined,
          durationMs,
          payload: {
            path: displayPath(target, cwd),
            action: lower === "ls" ? "list" : lower,
            pattern: typeof args.pattern === "string" ? args.pattern : undefined,
            entries,
            totalCount: entries.length,
          },
        });
        return undefined;
      }

      if (lower === "read") {
        const target = resolveToolPath(args, cwd) ?? String(args.path ?? "");
        const offset = typeof args.offset === "number" ? args.offset : undefined;
        const limit = typeof args.limit === "number" ? args.limit : undefined;
        emitEvent({
          type: "file_read",
          toolCallId: toolCallId || undefined,
          durationMs,
          payload: {
            path: target ? displayPath(target, cwd) : "unknown",
            lineStart: offset,
            lineEnd: offset && limit ? offset + limit - 1 : undefined,
            preview: target && isSensitive(target) ? undefined : resultText.slice(0, 1200),
            redacted: Boolean(target && isSensitive(target)),
          },
        });
        return undefined;
      }

      if (lower === "edit" || lower === "write" || lower === "delete") {
        const target = pending?.targetPath ?? resolveToolPath(args, cwd);
        if (target) {
          const afterSnap = readSafeSnapshot(target);
          emitEvent({
            type: "file_edit",
            toolCallId: toolCallId || undefined,
            durationMs,
            payload: {
              path: displayPath(target, cwd),
              before: pending?.beforeExisted ? pending.beforeContent : undefined,
              after: afterSnap.existed ? afterSnap.content : undefined,
              summary: `${toolName} ${displayPath(target, cwd)}`,
            },
          });
          return undefined;
        }
      }

      if (lower === "bash" || lower === "shell") {
        const cmd = String(args.command ?? "");
        const exitMatch = resultText.match(/exit(?:ed with)? code\s+(-?\d+)/i);
        const exitCode = exitMatch ? Number(exitMatch[1]) : isError ? 1 : 0;
        emitEvent({
          type: "command",
          toolCallId: toolCallId || undefined,
          durationMs,
          payload: {
            command: cmd,
            cwd,
            exitCode,
            stdout: isError ? undefined : resultText.slice(0, 4000),
            stderr: isError ? resultText.slice(0, 4000) : undefined,
            status: isError ? "error" : "ok",
          },
        });
        return undefined;
      }

      emitEvent({
        type: "tool_call",
        toolCallId: toolCallId || undefined,
        durationMs,
        payload: {
          toolName,
          args,
          resultPreview: resultText.slice(0, 1600),
          status: isError ? "error" : "ok",
        },
      });
    } catch {
      // ignore
    }
    return undefined;
  });

  pi.on("session_shutdown", async () => {
    try {
      emitEvent({
        type: "session_end",
        payload: {
          status: "completed",
        },
      });
      await queue.flush(1500);
    } catch {
      // ignore
    }
    return undefined;
  });
}
