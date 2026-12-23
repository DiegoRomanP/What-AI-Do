import { basename, isAbsolute, resolve } from "node:path";
import type { EventSource } from "../src/graph/types";
import {
  PassiveQueue,
  displayPath,
  extractEntries,
  extractSubagentSpawnInfo,
  readAuthToken,
  resolveToolPath,
} from "./core";
import { resolveServerUrl } from "../src/paths";

/**
 * Strictly passive OpenCode plugin adapter for mcp-what-ai-do.
 * Tool lifecycle hooks only enqueue fire-and-forget events and never throw or block.
 */

export interface OpencodeAdapterOptions {
  serverUrl: string;
  authToken?: string;
  cwd?: string;
}

export interface OpencodePluginOptions {
  serverUrl?: string;
  authToken?: string;
  cwd?: string;
}

interface SessionLink {
  parentSessionId?: string;
  agent?: string;
  agentType?: string;
}

const sessionLinks = new Map<string, SessionLink>();
const queues = new Map<string, PassiveQueue>();

function queueFor(options: OpencodeAdapterOptions): PassiveQueue {
  const key = `${options.serverUrl.replace(/\/+$/, "")}|${options.authToken ?? ""}`;
  let queue = queues.get(key);
  if (!queue) {
    queue = new PassiveQueue({ serverUrl: options.serverUrl, authToken: options.authToken });
    queues.set(key, queue);
  }
  return queue;
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function pickString(
  containers: Record<string, unknown>[],
  keys: string[],
): string | undefined {
  for (const key of keys) {
    for (const container of containers) {
      const value = container[key];
      if (typeof value === "string" && value.trim()) return value.trim();
    }
  }
  return undefined;
}

function resolveOpencodePath(
  args: Record<string, unknown>,
  metadata: Record<string, unknown>,
  cwd: string,
): string | undefined {
  for (const raw of [metadata.filePath, metadata.file_path, metadata.path]) {
    if (typeof raw === "string" && raw.trim()) {
      return isAbsolute(raw) ? raw : resolve(cwd, raw);
    }
  }
  return resolveToolPath(args, cwd);
}

function extractOutputText(output: unknown): string {
  if (typeof output === "string") return output;
  const obj = asRecord(output);
  if (!obj) return "";
  if (typeof obj.output === "string") return obj.output;
  if (typeof obj.text === "string") return obj.text;
  if (obj.output !== undefined) {
    try {
      return JSON.stringify(obj.output);
    } catch {
      return "";
    }
  }
  return "";
}

export function handleOpencodeSessionEvent(
  event: unknown,
  options: OpencodeAdapterOptions,
): void {
  try {
    const arg = asRecord(event);
    if (!arg) return;
    const eventObj = asRecord(arg.event);
    const payload = eventObj ?? arg;
    const type =
      typeof payload.type === "string"
        ? payload.type
        : typeof arg.type === "string"
          ? arg.type
          : "";
    if (type !== "session.created") return;

    const properties = asRecord(payload.properties) ?? asRecord(arg.properties);
    if (!properties) return;

    const containers = [
      properties,
      asRecord(properties.info),
      asRecord(properties.session),
      asRecord(properties.data),
    ].filter((item): item is Record<string, unknown> => Boolean(item));

    const id = pickString(containers, ["id", "sessionID", "sessionId", "session_id"]);
    if (!id) return;

    const parentSessionId = pickString(containers, [
      "parentID",
      "parentId",
      "parent_id",
      "parentSessionId",
      "parent_session_id",
    ]);
    const agent = pickString(containers, ["agent", "agentType", "agent_type"]);
    const title = pickString(containers, ["title"]);

    sessionLinks.set(id, {
      ...(parentSessionId ? { parentSessionId } : {}),
      ...(agent ? { agent } : {}),
      ...(agent && parentSessionId ? { agentType: agent } : {}),
    });

    if (!parentSessionId) return;

    const cwd = options.cwd ?? process.cwd();
    const agentLabel = agent ?? "subagent";
    const childTitle = `Subagente · ${agentLabel} · ${title ?? basename(cwd)}`;
    queueFor(options).post("/api/sessions", {
      id,
      title: childTitle,
      agentName: agent ? `opencode-${agent}` : "opencode-subagent",
      workspaceRoot: cwd,
      source: "opencode-plugin",
      parentSessionId,
      ...(agent ? { agentType: agent } : {}),
    });
  } catch {
    // Passive adapter never throws
  }
}

export function handleOpencodeToolBefore(
  input: unknown,
  options: OpencodeAdapterOptions,
): void {
  try {
    const inObj = asRecord(input);
    if (!inObj) return;
    const sessionId = pickString([inObj], ["sessionID", "sessionId", "session_id"]);
    const callID = pickString([inObj], ["callID", "callId", "call_id", "id"]);
    if (!sessionId || !callID) return;

    const toolName = pickString([inObj], ["tool", "toolName", "name"]) ?? "tool";
    const lower = toolName.toLowerCase();
    const args = asRecord(inObj.args) ?? {};
    const cwd = options.cwd ?? process.cwd();
    const link = sessionLinks.get(sessionId);
    const isChild = Boolean(link?.parentSessionId);
    const source: EventSource = "opencode-plugin";
    const sessionMeta = {
      title: `OpenCode · ${basename(cwd)}`,
      agentName: isChild ? `opencode-${link?.agent ?? "subagent"}` : "opencode",
      workspaceRoot: cwd,
      source,
      ...(link?.parentSessionId ? { parentSessionId: link.parentSessionId } : {}),
      ...(isChild && link?.agentType ? { agentType: link.agentType } : {}),
    };

    const queue = queueFor(options);
    const emit = (type: string, payload: Record<string, unknown>): void => {
      queue.post("/api/ingest", {
        sessionId,
        session: sessionMeta,
        event: {
          type,
          source,
          toolCallId: callID,
          state: "running",
          timestamp: Date.now(),
          payload,
        },
      });
    };

    if (lower === "read") {
      const target = resolveToolPath(args, cwd);
      emit("file_read", {
        path: target ? displayPath(target, cwd) : String(args.path ?? "unknown"),
      });
      return;
    }

    if (lower === "write" || lower === "edit" || lower === "apply_patch" || lower === "patch") {
      const target = resolveToolPath(args, cwd);
      const targetPath = target
        ? displayPath(target, cwd)
        : typeof args.path === "string"
          ? args.path
          : "unknown";
      emit("file_edit", {
        path: targetPath,
        changeType: "modify",
        summary: `${toolName} ${targetPath}`,
        diffHunks: [],
        additions: 0,
        deletions: 0,
      });
      return;
    }

    if (lower === "glob" || lower === "grep" || lower === "list" || lower === "ls") {
      const target = resolveToolPath(args, cwd) ?? cwd;
      emit("explore", {
        path: displayPath(target, cwd),
        action: lower === "grep" ? "grep" : lower === "list" || lower === "ls" ? "list" : "find",
        pattern: typeof args.pattern === "string" ? args.pattern : undefined,
        entries: [],
        totalCount: 0,
      });
      return;
    }

    if (lower === "bash" || lower === "shell") {
      emit("command", {
        command: typeof args.command === "string" ? args.command : "",
        cwd,
        status: "ok",
      });
      return;
    }

    if (lower === "task" || lower === "agent" || lower === "subagent") {
      const info = extractSubagentSpawnInfo(args, "", false);
      emit("subagent", { ...info, status: "running" });
      return;
    }

    emit("tool_call", {
      toolName,
      args,
      status: "ok",
    });
  } catch {
  }
}

export function handleOpencodeToolAfter(
  input: unknown,
  output: unknown,
  options: OpencodeAdapterOptions,
): void {
  try {
    const inObj = asRecord(input);
    if (!inObj) return;
    const sessionId = pickString([inObj], ["sessionID", "sessionId", "session_id"]);
    if (!sessionId) return;

    const toolName = pickString([inObj], ["tool", "toolName", "name"]) ?? "tool";
    const lower = toolName.toLowerCase();
    const callID = pickString([inObj], ["callID", "callId", "call_id", "id"]);
    const args = asRecord(inObj.args) ?? {};
    const outObj = asRecord(output);
    const metadata = asRecord(outObj?.metadata) ?? {};
    const cwd = options.cwd ?? process.cwd();
    const text = extractOutputText(output);

    const exitCode = typeof metadata.exitCode === "number" ? metadata.exitCode : 0;
    const isError = Boolean(
      metadata.isError === true ||
        metadata.is_error === true ||
        metadata.status === "error" ||
        ((lower === "bash" || lower === "shell") && exitCode !== 0),
    );

    const link = sessionLinks.get(sessionId);
    const isChild = Boolean(link?.parentSessionId);
    const source: EventSource = "opencode-plugin";
    const sessionMeta = {
      title: `OpenCode · ${basename(cwd)}`,
      agentName: isChild ? `opencode-${link?.agent ?? "subagent"}` : "opencode",
      workspaceRoot: cwd,
      source,
      ...(link?.parentSessionId ? { parentSessionId: link.parentSessionId } : {}),
      ...(isChild && link?.agentType ? { agentType: link.agentType } : {}),
    };

    const queue = queueFor(options);
    const emit = (type: string, payload: Record<string, unknown>): void => {
      queue.post("/api/ingest", {
        sessionId,
        session: sessionMeta,
        event: {
          type,
          source,
          toolCallId: callID || undefined,
          timestamp: Date.now(),
          payload,
        },
      });
    };

    if (lower === "read") {
      const target = resolveOpencodePath(args, metadata, cwd);
      const previewText =
        outObj && typeof outObj.output === "string" ? outObj.output : text;
      emit("file_read", {
        path: target ? displayPath(target, cwd) : "unknown",
        preview: previewText.slice(0, 1200),
      });
      return;
    }

    if (
      lower === "write" ||
      lower === "edit" ||
      lower === "apply_patch" ||
      lower === "patch"
    ) {
      const target = resolveOpencodePath(args, metadata, cwd);
      const targetPath = target
        ? displayPath(target, cwd)
        : typeof args.path === "string"
          ? args.path
          : "unknown";
      const rawChange = typeof metadata.changeType === "string" ? metadata.changeType : undefined;
      const changeType =
        rawChange === "create" ||
        rawChange === "modify" ||
        rawChange === "delete" ||
        rawChange === "rename"
          ? rawChange
          : lower === "write" && (metadata.existed === false || metadata.created === true)
            ? "create"
            : "modify";
      const summary =
        typeof metadata.summary === "string" && metadata.summary.trim()
          ? metadata.summary
          : `${toolName} ${targetPath}`;
      emit("file_edit", {
        path: targetPath,
        changeType,
        summary,
        additions: typeof metadata.additions === "number" ? metadata.additions : 0,
        deletions: typeof metadata.deletions === "number" ? metadata.deletions : 0,
        ...(Array.isArray(metadata.diffHunks) ? { diffHunks: metadata.diffHunks } : {}),
      });
      return;
    }

    if (lower === "glob" || lower === "grep" || lower === "list" || lower === "ls") {
      const target = resolveOpencodePath(args, metadata, cwd) ?? cwd;
      const pattern =
        typeof args.pattern === "string"
          ? args.pattern
          : typeof metadata.pattern === "string"
            ? metadata.pattern
            : undefined;
      const entries = extractEntries(text);
      emit("explore", {
        path: displayPath(target, cwd),
        action: lower === "grep" ? "grep" : lower === "list" || lower === "ls" ? "list" : "find",
        pattern,
        entries,
        totalCount: entries.length,
      });
      return;
    }

    if (lower === "bash" || lower === "shell") {
      const command = typeof args.command === "string" ? args.command : "";
      emit("command", {
        command,
        cwd,
        exitCode,
        stdout: text.slice(0, 4000),
        status: isError || exitCode !== 0 ? "error" : "ok",
      });
      return;
    }

    if (lower === "task" || lower === "agent" || lower === "subagent") {
      const info = extractSubagentSpawnInfo(args, text, isError);
      emit("subagent", { ...info });
      return;
    }

    emit("tool_call", {
      toolName,
      args,
      resultPreview: text.slice(0, 1600),
      status: isError ? "error" : "ok",
    });
  } catch {
    // Passive adapter never throws
  }
}

export interface OpencodeV2Context {
  tool?: {
    hook?: (
      name: string,
      handler: (input: unknown, output?: unknown) => unknown | Promise<unknown>,
    ) => void | (() => void);
  };
  event?: {
    subscribe?: (handler: (event: unknown) => unknown | Promise<unknown>) => void | (() => void);
  };
  directory?: string;
}

function buildAdapterOptions(options?: OpencodePluginOptions, fallbackCwd?: string): OpencodeAdapterOptions {
  const cwd = options?.cwd ?? fallbackCwd;
  return {
    serverUrl: options?.serverUrl ?? resolveServerUrl(cwd),
    authToken: readAuthToken(options?.authToken, cwd),
    cwd,
  };
}

export function server(options?: OpencodePluginOptions) {
  const adapterOptions = buildAdapterOptions(options);
  return {
    id: "mcp-what-ai-do",
    event: async (arg: unknown) => {
      handleOpencodeSessionEvent(arg, adapterOptions);
      return undefined;
    },
    "tool.execute.before": async (input: unknown) => {
      handleOpencodeToolBefore(input, adapterOptions);
      return undefined;
    },
    "tool.execute.after": async (input: unknown, output: unknown) => {
      handleOpencodeToolAfter(input, output, adapterOptions);
      return undefined;
    },
  };
}

export function setup(ctx: OpencodeV2Context, options?: OpencodePluginOptions) {
  const adapterOptions = buildAdapterOptions(options, ctx?.directory);
  const cleanups: Array<() => void> = [];

  try {
    const unsubEvent = ctx?.event?.subscribe?.(async (event: unknown) => {
      handleOpencodeSessionEvent(event, adapterOptions);
      return undefined;
    });
    if (typeof unsubEvent === "function") cleanups.push(unsubEvent);
  } catch {
  }

  try {
    const unsubBefore = ctx?.tool?.hook?.("execute.before", async (input: unknown) => {
      handleOpencodeToolBefore(input, adapterOptions);
      return undefined;
    });
    if (typeof unsubBefore === "function") cleanups.push(unsubBefore);
  } catch {
  }

  try {
    const unsubTool = ctx?.tool?.hook?.("execute.after", async (input: unknown, output?: unknown) => {
      handleOpencodeToolAfter(input, output, adapterOptions);
      return undefined;
    });
    if (typeof unsubTool === "function") cleanups.push(unsubTool);
  } catch {
  }

  return () => {
    for (const cleanup of cleanups) {
      try {
        cleanup();
      } catch {
      }
    }
  };
}

export default function opencodePlugin(options?: OpencodePluginOptions) {
  return server(options);
}
