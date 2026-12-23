#!/usr/bin/env bun
import { existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { basename, isAbsolute, join, resolve } from "node:path";
import { tmpdir } from "node:os";
import type { EventSource } from "../src/graph/types";
import type { NormalizedHook, ProviderId } from "../src/providers/types";
import { MAX_CAPTURE_BYTES, isBinaryContent, isSensitivePath } from "../src/capture/redaction";
import { getHarness, isProviderId, resolveHarnessBySource } from "../src/harness/registry";
import { lastUserStep } from "../src/providers/antigravity/transcript";
import { resolveServerUrl } from "../src/paths";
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
  serverUrl?: string;
  projectDir?: string;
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

interface ApplyPatchFileChange {
  action: "create" | "modify" | "delete";
  path: string;
}

const AGENT_LABELS: Record<ProviderId, { titlePrefix: string; agentName: string }> = {
  claude: { titlePrefix: "Claude", agentName: "claude-code" },
  codex: { titlePrefix: "Codex", agentName: "codex" },
  antigravity: { titlePrefix: "Antigravity", agentName: "antigravity" },
  opencode: { titlePrefix: "OpenCode", agentName: "opencode" },
  pi: { titlePrefix: "Pi", agentName: "pi" },
};

function parseApplyPatchFiles(patch: string): ApplyPatchFileChange[] {
  const changes: ApplyPatchFileChange[] = [];
  const seen = new Set<string>();
  for (const line of patch.split(/\r?\n/)) {
    const trimmed = line.trim();
    let action: ApplyPatchFileChange["action"] | undefined;
    let filePath: string | undefined;

    if (trimmed.startsWith("*** Add File:")) {
      action = "create";
      filePath = trimmed.slice("*** Add File:".length).trim();
    } else if (trimmed.startsWith("*** Update File:")) {
      action = "modify";
      filePath = trimmed.slice("*** Update File:".length).trim();
    } else if (trimmed.startsWith("*** Delete File:")) {
      action = "delete";
      filePath = trimmed.slice("*** Delete File:".length).trim();
    }

    if (action && filePath) {
      const key = `${action}:${filePath}`;
      if (!seen.has(key)) {
        seen.add(key);
        changes.push({ action, path: filePath });
      }
    }
  }
  return changes;
}

function providerFromSource(source: EventSource): ProviderId {
  const resolved = resolveHarnessBySource(source);
  return resolved && resolved !== "generic" ? resolved : "claude";
}

function sourceFromProvider(provider: ProviderId): EventSource {
  const adapter = getHarness(provider);
  const preferred = adapter?.eventSources.find(
    (source) => source === "pi-bridge" || source.endsWith("-hook") || source.endsWith("-plugin"),
  );
  return (preferred ?? adapter?.eventSources[0] ?? "claude-hook") as EventSource;
}

function agentLabelFor(provider: ProviderId): { titlePrefix: string; agentName: string } {
  return AGENT_LABELS[provider] ?? AGENT_LABELS.claude;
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

function spawnCallId(callId: string | undefined, index: number): string | undefined {
  return callId && index > 0 ? `${callId}#${index}` : callId;
}

function buildSessionMeta(
  normalized: NormalizedHook,
  provider: ProviderId,
  payload: HookPayload,
  root: string,
  eventSource: EventSource,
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
  const label = agentLabelFor(provider);
  if (normalized.parentSessionId) {
    const declaredType = typeof payload.agent_type === "string" ? payload.agent_type.trim() : "";
    const agentType = declaredType || "subagent";
    const runId =
      (typeof payload.agent_id === "string" && payload.agent_id.trim()) ||
      (provider === "claude" ? "subagent" : normalized.sessionId);
    return {
      title: `Subagente · ${declaredType || label.titlePrefix} · ${basename(root)}`,
      agentName: `${provider}-${agentType}`,
      workspaceRoot: root,
      source: eventSource,
      parentSessionId: normalized.parentSessionId,
      agentType,
      runId,
      ...(normalized.model ? { model: normalized.model } : {}),
    };
  }

  return {
    title: `${label.titlePrefix} · ${basename(root)}`,
    agentName: label.agentName,
    workspaceRoot: root,
    ...(normalized.model ? { model: normalized.model } : {}),
    ...(normalized.prompt ? { prompt: normalized.prompt } : {}),
  };
}

export async function handleHookPayload(payload: HookPayload, options: HookOptions): Promise<void> {
  const provider = options.provider ?? providerFromSource(options.source);
  const adapter = getHarness(provider);
  const normalized = adapter?.normalizeHook?.(payload) ?? null;
  if (!normalized) return;

  const isChild = Boolean(normalized.parentSessionId);
  const eventSource: EventSource =
    isChild && provider === "claude" ? "claude-hook-child" : options.source;
  const root = options.projectDir ?? normalized.projectDir ?? normalized.cwd;
  const sessionMeta = buildSessionMeta(normalized, provider, payload, root, eventSource);
  const snapshotDir = options.snapshotDir ?? join(tmpdir(), "what-ai-do-hook-snaps");
  const authOptions = {
    serverUrl: options.serverUrl ?? resolveServerUrl(root),
    authToken: readAuthToken(options.authToken, root),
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
            status: normalized.outcome?.status === "error" ? "failed" : "completed",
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

  if (normalized.prompt && !isChild) {
    const requestId =
      normalized.requestId ??
      (normalized.phase === "prompt" ? crypto.randomUUID() : await lastUserStep(normalized.transcriptPath));
    await postIngest(authOptions, {
      sessionId: normalized.sessionId,
      session: sessionMeta,
      event: {
        type: "thought",
        source: eventSource,
        payload: {
          summary: normalized.prompt.slice(0, 120),
          detail: normalized.prompt.slice(0, 4000),
          kind: "prompt",
          requestId,
        },
      },
    });
  }

  if (normalized.phase === "prompt") return;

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

  const kind = normalized.tool?.kind;
  const explanation = kind === "command" || kind === "subagent" ? normalized.tool?.args.description : undefined;
  const description = [normalized.tool?.args.toolSummary, explanation].find(
    (value): value is string => typeof value === "string" && value.trim() !== "",
  );
  const described = description ? { description } : {};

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
      let startPayload: Record<string, unknown> | Record<string, unknown>[];
      if (tool.kind === "subagent") {
        startType = "subagent";
        startPayload = (tool.subagents ?? [tool.args]).map((spec) => ({
          ...extractSubagentSpawnInfo(spec, "", false),
          status: "running",
        }));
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

      for (const [index, eventPayload] of [startPayload].flat().entries()) {
        await postIngest(authOptions, {
          sessionId,
          session: sessionMeta,
          event: {
            type: startType,
            source: eventSource,
            toolCallId: spawnCallId(callId, index),
            state: "running",
            payload: { ...eventPayload, ...described },
          },
        });
      }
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
  const failure = status === "error" ? { status } : {};
  const rawResponse = extractRawResponse(payload);
  const extractedText = outcome?.text ?? extractResultText(rawResponse);
  const fallbackText =
    extractedText ||
    (rawResponse && typeof rawResponse === "object" ? JSON.stringify(rawResponse) : "");

  const emitEvent = async (
    type: string,
    eventPayload: Record<string, unknown>,
    toolCallId = callId,
  ): Promise<void> => {
    await postIngest(authOptions, {
      sessionId,
      session: sessionMeta,
      event: {
        type,
        source: eventSource,
        toolCallId: toolCallId || undefined,
        ...(durationMs !== undefined ? { durationMs } : {}),
        payload: { ...eventPayload, ...described },
      },
    });
  };

  if (tool.kind === "subagent") {
    const runIds = outcome?.runIds ?? [];
    const resultText = runIds.some((id) => fallbackText.includes(id)) ? "" : fallbackText;
    for (const [index, spec] of (tool.subagents ?? [tool.args]).entries()) {
      const info = extractSubagentSpawnInfo(spec, resultText, status === "error");
      const task =
        typeof spec.description === "string" && spec.description.trim() && !spec.task
          ? spec.description
          : info.task;
      await emitEvent(
        "subagent",
        { ...info, task, ...(runIds[index] ? { runId: runIds[index] } : {}) },
        spawnCallId(callId, index),
      );
    }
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
            ...failure,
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
        ...failure,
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
      ...failure,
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
      ...failure,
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
  const rawProvider = providerIdx !== -1 ? args[providerIdx + 1] : undefined;
  if (rawProvider && isProviderId(rawProvider)) {
    return { provider: rawProvider, source: sourceFromProvider(rawProvider) };
  }
  const sourceIdx = args.indexOf("--source");
  const rawSource = sourceIdx !== -1 ? args[sourceIdx + 1] : undefined;
  if (rawSource) {
    const resolved = resolveHarnessBySource(rawSource);
    if (resolved && resolved !== "generic") {
      return { provider: resolved, source: rawSource as EventSource };
    }
  }
  return { provider: "claude", source: "claude-hook" };
}

async function runCli(): Promise<void> {
  const args = process.argv.slice(2);
  const { provider, source } = resolveCliProvider(args);
  let rawPayload: unknown;
  try {
    const rawStdin = await new Response(Bun.stdin.stream()).text();
    if (rawStdin.trim()) {
      rawPayload = JSON.parse(rawStdin) as HookPayload;
      await handleHookPayload(rawPayload as HookPayload, {
        projectDir: provider === "claude" ? process.env.CLAUDE_PROJECT_DIR : undefined,
        source,
        provider,
      });
    }
  } catch {
  }
  const response = getHarness(provider)?.hookResponse?.(rawPayload);
  if (response) {
    process.stdout.write(response);
  }
}

if (import.meta.main) {
  runCli().finally(() => {
    process.exit(0);
  });
}
