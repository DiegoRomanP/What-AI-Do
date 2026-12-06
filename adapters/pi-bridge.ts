import { existsSync, readFileSync, statSync } from "node:fs";
import { basename, isAbsolute, relative, resolve } from "node:path";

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

function resolveToolPath(args: Record<string, unknown>, cwd: string): string | undefined {
  const raw = args.path ?? args.file_path ?? args.filePath;
  if (typeof raw !== "string" || !raw.trim()) return undefined;
  return isAbsolute(raw) ? raw : resolve(cwd, raw);
}

function displayPath(fullPath: string, cwd: string): string {
  const rel = relative(cwd, fullPath);
  if (rel && !rel.startsWith("..") && !isAbsolute(rel)) return rel;
  return fullPath;
}

function extractResultText(result: unknown): string {
  if (typeof result === "string") return result;
  if (!result || typeof result !== "object") return "";
  const obj = result as Record<string, unknown>;
  if (typeof obj.output === "string") return obj.output;
  if (Array.isArray(obj.content)) {
    return obj.content
      .map((part) => {
        if (part && typeof part === "object" && typeof (part as Record<string, unknown>).text === "string") {
          return (part as Record<string, unknown>).text as string;
        }
        return "";
      })
      .filter(Boolean)
      .join("\n");
  }
  return "";
}

function extractEntries(text: string): string[] {
  return text
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean)
    .slice(0, 120);
}

export default function piBridgeExtension(pi: PiExtensionLike): void {
  const serverUrl = (process.env.WHAT_AI_DO_URL ?? "http://127.0.0.1:4317").replace(/\/+$/, "");
  const authToken = process.env.WHAT_AI_DO_TOKEN ?? "";
  const sessionId = process.env.WHAT_AI_DO_SESSION_ID ?? `pi-${crypto.randomUUID()}`;
  const sessionTitle = process.env.WHAT_AI_DO_TITLE ?? "Pi Live Session";

  let currentTurn = 0;
  let sessionMeta: { title: string; agentName: string; model?: string; workspaceRoot?: string; prompt?: string } = {
    title: sessionTitle,
    agentName: "pi",
  };
  let sessionRegistered = false;
  const pendingTools = new Map<string, PendingTool>();
  const MAX_QUEUE_DEPTH = 200;
  let pendingQueueCount = 0;
  let queue: Promise<void> = Promise.resolve();

  function headers(): Record<string, string> {
    const h: Record<string, string> = { "content-type": "application/json" };
    if (authToken) h.authorization = `Bearer ${authToken}`;
    return h;
  }

  function enqueue(path: string, body: unknown): void {
    if (pendingQueueCount >= MAX_QUEUE_DEPTH) return;
    pendingQueueCount++;
    queue = queue
      .then(async () => {
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), 3000);
        try {
          await fetch(`${serverUrl}${path}`, {
            method: "POST",
            headers: headers(),
            body: JSON.stringify(body),
            signal: controller.signal,
          });
        } catch {
          // Never interrupt or fail Pi if the visualizer server is offline
        } finally {
          clearTimeout(timer);
          pendingQueueCount = Math.max(0, pendingQueueCount - 1);
        }
      })
      .catch(() => {
        pendingQueueCount = Math.max(0, pendingQueueCount - 1);
      });
  }

  function emitEvent(event: Record<string, unknown>): void {
    enqueue("/api/ingest", {
      sessionId,
      session: sessionMeta,
      event: {
        source: "pi-bridge",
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
      sessionMeta = {
        title: process.env.WHAT_AI_DO_TITLE ?? `Pi · ${basename(cwd)}`,
        agentName: "pi",
        model: modelObj?.id ?? modelObj?.name,
        workspaceRoot: cwd,
      };
      if (!sessionRegistered) {
        sessionRegistered = true;
        enqueue("/api/sessions", {
          id: sessionId,
          ...sessionMeta,
          source: "pi-bridge",
        });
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
      const toolCallId = String(event?.toolCallId ?? crypto.randomUUID());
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
      await Promise.race([queue, new Promise((r) => setTimeout(r, 1500))]);
    } catch {
      // ignore
    }
    return undefined;
  });
}
