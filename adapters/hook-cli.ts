#!/usr/bin/env bun
import { existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { basename, isAbsolute, join, resolve } from "node:path";
import { tmpdir } from "node:os";
import type { EventSource } from "../src/graph/types";
import type { NormalizedHook, ProviderId } from "../src/providers/types";
import { MAX_CAPTURE_BYTES, isBinaryContent, isSensitivePath } from "../src/capture/redaction";
import { normalizeClaudeHook } from "../src/providers/claude/normalize";
import { normalizeCodexHook, parseApplyPatchFiles } from "../src/providers/codex/normalize";
import {
  antigravityHookResponse,
  normalizeAntigravityHook,
} from "../src/providers/antigravity/normalize";
import { normalizeOpencodeHook } from "../src/providers/opencode/normalize";
import { normalizePiHook } from "../src/providers/pi/normalize";
import {
  displayPath,
  extractEntries,
  extractResultText,
  extractSubagentSpawnInfo,
  postIngest,
  postJson,
  readAuthToken,
  resolveToolPath,
} from "./core";

export interface HookPayload {
  hook_event_name?: string;
  session_id?: string;
  cwd?: string;
  tool_use_id?: string;
  tool_name?: string;
  tool_input?: Record<string, unknown>;
  tool_response?: unknown;
  agent_id?: string;
  agent_type?: string;
  reason?: string;
  [key: string]: unknown;
}

export interface HookOptions {
  serverUrl: string;
  authToken?: string;
  source: EventSource;
  provider?: ProviderId;
  snapshotDir?: string;
}

interface SnapshotRecord {
  existed: boolean;
  path: string;
  content?: string;
  startedAt: number;
}

function readSafeFile(fullPath: string): { existed: boolean; path: string; content?: string } {
  if (!existsSync(fullPath)) return { existed: false, path: fullPath };
  if (isSensitivePath(fullPath)) return { existed: true, path: fullPath };
  try {
    const st = statSync(fullPath);
    if (!st.isFile() || st.size > MAX_CAPTURE_BYTES) return { existed: true, path: fullPath };
    const text = readFileSync(fullPath, "utf8");
    if (isBinaryContent(text)) return { existed: true, path: fullPath };
    return { existed: true, path: fullPath, content: text };
  } catch {
    return { existed: false, path: fullPath };
  }
}

function safeId(input: string): string {
  return input.replace(/[^a-zA-Z0-9_-]/g, "_").slice(0, 120);
}

function providerFromSource(source: EventSource): ProviderId {
  switch (source) {
    case "codex-hook":
      return "codex";
    case "antigravity-hook":
      return "antigravity";
    case "opencode-plugin":
      return "opencode";
    case "pi-bridge":
    case "pi-bridge-child":
      return "pi";
    case "claude-hook":
    case "claude-hook-child":
    default:
      return "claude";
  }
}

function sourceFromProvider(provider: ProviderId): EventSource {
  switch (provider) {
    case "codex":
      return "codex-hook";
    case "antigravity":
      return "antigravity-hook";
    case "opencode":
      return "opencode-plugin";
    case "pi":
      return "pi-bridge";
    case "claude":
    default:
      return "claude-hook";
  }
}

function normalizeByProvider(provider: ProviderId, raw: unknown): NormalizedHook | null {
  switch (provider) {
    case "codex":
      return normalizeCodexHook(raw);
    case "antigravity":
      return normalizeAntigravityHook(raw);
    case "opencode":
      return normalizeOpencodeHook(raw);
    case "pi":
      return normalizePiHook(raw);
    case "claude":
    default:
      return normalizeClaudeHook(raw);
  }
}

function agentLabelFor(provider: ProviderId): { titlePrefix: string; agentName: string } {
  switch (provider) {
    case "codex":
      return { titlePrefix: "Codex", agentName: "codex" };
    case "antigravity":
      return { titlePrefix: "Antigravity", agentName: "antigravity" };
    case "opencode":
      return { titlePrefix: "OpenCode", agentName: "opencode" };
    case "pi":
      return { titlePrefix: "Pi", agentName: "pi" };
    case "claude":
    default:
      return { titlePrefix: "Claude", agentName: "claude-code" };
  }
}

function extractPatchText(args: Record<string, unknown>): string | undefined {
  for (const key of ["patch", "input", "command", "diff"]) {
    const val = args[key];
    if (typeof val === "string" && val.includes("*** ")) return val;
  }
  return undefined;
}

function extractRawResponse(payload: HookPayload): unknown {
  return payload.tool_response ?? payload.error ?? payload.result ?? payload.output;
}

function resolveSnapshotPath(snapshotDir: string, sessionId: string, callId: string): string {
  return join(snapshotDir, `${safeId(sessionId)}_${safeId(callId)}.json`);
}

function consumeSnapshot(snapPath: string): SnapshotRecord | undefined {
  if (!snapPath || !existsSync(snapPath)) return undefined;
  try {
    return JSON.parse(readFileSync(snapPath, "utf8")) as SnapshotRecord;
  } catch {
    return undefined;
  } finally {
    rmSync(snapPath, { force: true });
  }
}

function buildSessionMeta(
  normalized: NormalizedHook,
  provider: ProviderId,
  payload: HookPayload,
): {
  title: string;
  agentName: string;
  workspaceRoot: string;
  source?: EventSource;
  parentSessionId?: string;
  agentType?: string;
  runId?: string;
  model?: string;
  prompt?: string;
} {
  const isChild = Boolean(normalized.parentSessionId);
  if (isChild) {
    const agentType =
      (typeof payload.agent_type === "string" && payload.agent_type.trim()) || "subagent";
    const runId =
      (typeof payload.agent_id === "string" && payload.agent_id.trim()) || "subagent";
    return {
      title: `Subagent · ${agentType} · ${basename(normalized.cwd)}`,
      agentName: `claude-${agentType}`,
      workspaceRoot: normalized.cwd,
      source: "claude-hook-child",
      parentSessionId: normalized.parentSessionId,
      agentType,
      runId,
      ...(normalized.model ? { model: normalized.model } : {}),
    };
  }

  const label = agentLabelFor(provider);
  return {
    title: `${label.titlePrefix} · ${basename(normalized.cwd)}`,
    agentName: label.agentName,
    workspaceRoot: normalized.cwd,
    ...(normalized.model ? { model: normalized.model } : {}),
    ...(normalized.prompt ? { prompt: normalized.prompt } : {}),
  };
}

export async function handleHookPayload(payload: HookPayload, options: HookOptions): Promise<void> {
  const provider = options.provider ?? providerFromSource(options.source);
  const normalized = normalizeByProvider(provider, payload);
  if (!normalized) return;

  const isChild = Boolean(normalized.parentSessionId);
  const eventSource: EventSource =
    isChild && provider === "claude" ? "claude-hook-child" : options.source;
  const sessionMeta = buildSessionMeta(normalized, provider, payload);
  const snapshotDir = options.snapshotDir ?? join(tmpdir(), "what-ai-do-hook-snaps");
  const authOptions = {
    serverUrl: options.serverUrl,
    authToken: readAuthToken(options.authToken),
  };

  if (normalized.phase === "subagent_start") {
    if (isChild) {
      await postJson(authOptions, "/api/sessions", {
        id: normalized.sessionId,
        ...sessionMeta,
      });
    }
    return;
  }

  if (normalized.phase === "subagent_stop") {
    if (isChild) {
      await postIngest(authOptions, {
        sessionId: normalized.sessionId,
        session: sessionMeta,
        event: {
          type: "session_end",
          source: eventSource,
          payload: {
            status: "completed",
            summary: normalized.outcome?.text,
          },
        },
      });
    }
    return;
  }

  if (normalized.phase === "session_start") {
    await postJson(authOptions, "/api/sessions", {
      id: normalized.sessionId,
      ...sessionMeta,
      source: eventSource,
    });
    return;
  }

  if (normalized.phase === "prompt" && normalized.prompt) {
    await postIngest(authOptions, {
      sessionId: normalized.sessionId,
      session: { ...sessionMeta, prompt: normalized.prompt },
      event: {
        type: "thought",
        source: eventSource,
        payload: {
          summary: normalized.prompt.slice(0, 120),
          detail: normalized.prompt.slice(0, 4000),
          kind: "plan",
        },
      },
    });
    return;
  }

  if (normalized.phase === "turn_stop") {
    await postJson(
      authOptions,
      `/api/sessions/${encodeURIComponent(normalized.sessionId)}/interrupt`,
      {},
    );
    return;
  }

  if (normalized.phase === "session_end") {
    await postIngest(authOptions, {
      sessionId: normalized.sessionId,
      session: sessionMeta,
      event: {
        type: "session_end",
        source: eventSource,
        payload: {
          status: "completed",
          summary: normalized.outcome?.text,
        },
      },
    });
    return;
  }

  if (normalized.phase === "pre") {
    if (normalized.callId && normalized.tool) {
      mkdirSync(snapshotDir, { recursive: true });
      const snapPath = resolveSnapshotPath(snapshotDir, normalized.sessionId, normalized.callId);
      const target =
        normalized.tool.kind === "edit"
          ? resolveToolPath(normalized.tool.args, normalized.cwd)
          : undefined;
      const snap: SnapshotRecord = target
        ? { ...readSafeFile(target), startedAt: Date.now() }
        : { existed: false, path: "", startedAt: Date.now() };
      writeFileSync(snapPath, JSON.stringify(snap), "utf8");

      const { tool, cwd, sessionId, callId } = normalized;
      let startType = "tool_call";
      let startPayload: Record<string, unknown>;
      if (tool.kind === "subagent") {
        const info = extractSubagentSpawnInfo(tool.args, "", false);
        startType = "subagent";
        startPayload = { ...info, status: "running" };
      } else if (tool.kind === "edit") {
        const relPath = target
          ? displayPath(target, cwd)
          : String(tool.args.file_path ?? tool.args.path ?? "unknown");
        startType = "file_edit";
        startPayload = {
          path: relPath,
          changeType: "modify",
          summary: `${tool.name} ${relPath}`,
          diffHunks: [],
          additions: 0,
          deletions: 0,
        };
      } else if (tool.kind === "read") {
        const readTarget = resolveToolPath(tool.args, cwd);
        startType = "file_read";
        startPayload = {
          path: readTarget
            ? displayPath(readTarget, cwd)
            : String(tool.args.file_path ?? tool.args.path ?? "unknown"),
          lineStart: typeof tool.args.offset === "number" ? tool.args.offset : undefined,
        };
      } else if (tool.kind === "explore") {
        const exploreTarget = resolveToolPath(tool.args, cwd);
        const lowerTool = tool.name.toLowerCase();
        startType = "explore";
        startPayload = {
          path: exploreTarget ? displayPath(exploreTarget, cwd) : ".",
          action:
            lowerTool === "grep"
              ? "grep"
              : lowerTool === "ls" || lowerTool === "list"
                ? "list"
                : "find",
          pattern: typeof tool.args.pattern === "string" ? tool.args.pattern : undefined,
          entries: [],
          totalCount: 0,
        };
      } else if (tool.kind === "command") {
        startType = "command";
        startPayload = {
          command: String(tool.args.command ?? ""),
          cwd,
          status: "ok",
        };
      } else {
        startType = "tool_call";
        startPayload = {
          toolName: tool.name || "tool",
          args: tool.args,
          status: "ok",
        };
      }

      await postIngest(authOptions, {
        sessionId,
        session: sessionMeta,
        event: {
          type: startType,
          source: eventSource,
          toolCallId: callId,
          state: "running",
          payload: startPayload,
        },
      });
    }
    return;
  }

  if (normalized.phase !== "post" || !normalized.tool) return;

  const { tool, outcome, cwd, sessionId, callId } = normalized;
  const snapPath = callId ? resolveSnapshotPath(snapshotDir, sessionId, callId) : "";
  const snap = consumeSnapshot(snapPath);
  const durationMs =
    outcome?.durationMs ??
    (snap && typeof snap.startedAt === "number"
      ? Math.max(0, Date.now() - snap.startedAt)
      : undefined);
  const status = outcome?.status ?? "ok";
  const rawResponse = extractRawResponse(payload);
  const extractedText = outcome?.text ?? extractResultText(rawResponse);
  const fallbackText =
    extractedText ||
    (rawResponse && typeof rawResponse === "object" ? JSON.stringify(rawResponse) : "");

  const emitEvent = async (type: string, eventPayload: Record<string, unknown>): Promise<void> => {
    await postIngest(authOptions, {
      sessionId,
      session: sessionMeta,
      event: {
        type,
        source: eventSource,
        toolCallId: callId || undefined,
        ...(durationMs !== undefined ? { durationMs } : {}),
        payload: eventPayload,
      },
    });
  };

  if (tool.kind === "subagent") {
    const info = extractSubagentSpawnInfo(tool.args, fallbackText, status === "error");
    const task =
      typeof tool.args.description === "string" && tool.args.description.trim() && !tool.args.task
        ? tool.args.description
        : info.task;
    await emitEvent("subagent", { ...info, task });
    return;
  }

  if (tool.kind === "edit") {
    const patchText =
      tool.name.toLowerCase() === "apply_patch" ? extractPatchText(tool.args) : undefined;
    if (patchText) {
      const changes = parseApplyPatchFiles(patchText);
      if (changes.length > 0) {
        for (const change of changes) {
          const fullPath = isAbsolute(change.path) ? change.path : resolve(cwd, change.path);
          const relPath = displayPath(fullPath, cwd);
          await emitEvent("file_edit", {
            path: relPath,
            changeType: change.action,
            summary: `${tool.name} ${relPath}`,
            diffHunks: [],
            additions: 0,
            deletions: 0,
          });
        }
        return;
      }
    }

    const target = resolveToolPath(tool.args, cwd);
    if (target) {
      const after = readSafeFile(target);
      await emitEvent("file_edit", {
        path: displayPath(target, cwd),
        before: snap?.existed ? snap.content : undefined,
        after: after.existed ? after.content : undefined,
        summary: `${tool.name} ${displayPath(target, cwd)}`,
      });
      return;
    }
  }

  if (tool.kind === "read") {
    const target = resolveToolPath(tool.args, cwd);
    await emitEvent("file_read", {
      path: target
        ? displayPath(target, cwd)
        : String(tool.args.file_path ?? tool.args.path ?? "unknown"),
      lineStart: typeof tool.args.offset === "number" ? tool.args.offset : undefined,
    });
    return;
  }

  if (tool.kind === "explore") {
    const target = resolveToolPath(tool.args, cwd);
    const lowerTool = tool.name.toLowerCase();
    const entries = extractEntries(fallbackText);
    await emitEvent("explore", {
      path: target ? displayPath(target, cwd) : ".",
      action: lowerTool === "grep" ? "grep" : lowerTool === "ls" || lowerTool === "list" ? "list" : "find",
      pattern: typeof tool.args.pattern === "string" ? tool.args.pattern : undefined,
      entries,
      totalCount: entries.length,
    });
    return;
  }

  if (tool.kind === "command") {
    await emitEvent("command", {
      command: String(tool.args.command ?? ""),
      cwd,
      ...(outcome?.exitCode !== undefined ? { exitCode: outcome.exitCode } : {}),
      ...(status === "error"
        ? { stderr: fallbackText.slice(0, 4000) }
        : { stdout: fallbackText.slice(0, 4000) }),
      status,
    });
    return;
  }

  await emitEvent("tool_call", {
    toolName: tool.name || "tool",
    args: tool.args,
    resultPreview: fallbackText.slice(0, 1200),
    status,
  });
}

function resolveCliProvider(args: string[]): { provider: ProviderId; source: EventSource } {
  const providerIdx = args.indexOf("--provider");
  if (providerIdx !== -1 && args[providerIdx + 1]) {
    const raw = args[providerIdx + 1];
    if (
      raw === "claude" ||
      raw === "codex" ||
      raw === "antigravity" ||
      raw === "pi" ||
      raw === "opencode"
    ) {
      return { provider: raw, source: sourceFromProvider(raw) };
    }
  }
  const sourceIdx = args.indexOf("--source");
  const rawSource = sourceIdx !== -1 ? args[sourceIdx + 1] : "claude-hook";
  const source: EventSource =
    rawSource === "codex-hook"
      ? "codex-hook"
      : rawSource === "antigravity-hook"
        ? "antigravity-hook"
        : rawSource === "opencode-plugin"
          ? "opencode-plugin"
          : rawSource === "pi-bridge"
            ? "pi-bridge"
            : "claude-hook";
  return { provider: providerFromSource(source), source };
}

async function runCli(): Promise<void> {
  const args = process.argv.slice(2);
  const { provider, source } = resolveCliProvider(args);
  let rawPayload: unknown;
  try {
    const serverUrl = process.env.WHAT_AI_DO_URL ?? "http://127.0.0.1:4317";
    const authToken = readAuthToken();
    const rawStdin = await new Response(Bun.stdin.stream()).text();
    if (rawStdin.trim()) {
      rawPayload = JSON.parse(rawStdin) as HookPayload;
      await handleHookPayload(rawPayload as HookPayload, {
        serverUrl,
        authToken,
        source,
        provider,
      });
    }
  } catch {
  }
  if (provider === "antigravity") {
    process.stdout.write(antigravityHookResponse(rawPayload));
  }
}

if (import.meta.main) {
  runCli().finally(() => {
    process.exit(0);
  });
}
