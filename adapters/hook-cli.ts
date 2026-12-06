#!/usr/bin/env bun
import { existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { basename, isAbsolute, join, relative, resolve } from "node:path";
import { tmpdir } from "node:os";
import type { EventSource } from "../src/graph/types";
import { MAX_CAPTURE_BYTES, isBinaryContent, isSensitivePath } from "../src/capture/redaction";

export interface HookPayload {
  hook_event_name?: string;
  session_id?: string;
  cwd?: string;
  tool_use_id?: string;
  tool_name?: string;
  tool_input?: Record<string, unknown>;
  tool_response?: unknown;
  reason?: string;
  [key: string]: unknown;
}

export interface HookOptions {
  serverUrl: string;
  authToken?: string;
  source: EventSource;
  snapshotDir?: string;
}

interface SnapshotRecord {
  existed: boolean;
  path: string;
  content?: string;
}

function readSafeFile(fullPath: string): SnapshotRecord {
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

function resolveInputPath(input: Record<string, unknown> | undefined, cwd: string): string | undefined {
  if (!input) return undefined;
  const raw = input.file_path ?? input.path ?? input.filePath;
  if (typeof raw !== "string" || !raw.trim()) return undefined;
  return isAbsolute(raw) ? raw : resolve(cwd, raw);
}

function displayPath(fullPath: string, cwd: string): string {
  const rel = relative(cwd, fullPath);
  if (rel && !rel.startsWith("..") && !isAbsolute(rel)) return rel;
  return fullPath;
}

function safeId(input: string): string {
  return input.replace(/[^a-zA-Z0-9_-]/g, "_").slice(0, 120);
}

async function postIngest(options: HookOptions, body: unknown): Promise<void> {
  const headers: Record<string, string> = { "content-type": "application/json" };
  if (options.authToken) {
    headers.authorization = `Bearer ${options.authToken}`;
  }
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 3000);
  try {
    await fetch(`${options.serverUrl.replace(/\/+$/, "")}/api/ingest`, {
      method: "POST",
      headers,
      body: JSON.stringify(body),
      signal: controller.signal,
    });
  } catch {
    // Passive hook must never fail the host CLI
  } finally {
    clearTimeout(timer);
  }
}

export async function handleHookPayload(payload: HookPayload, options: HookOptions): Promise<void> {
  const hookName = payload.hook_event_name ?? "";
  const sessionId = payload.session_id ?? "hook-session";
  const cwd = payload.cwd ?? process.cwd();
  const toolName = payload.tool_name ?? "";
  const lowerTool = toolName.toLowerCase();
  const toolUseId = payload.tool_use_id ?? "";
  const snapshotDir = options.snapshotDir ?? join(tmpdir(), "what-ai-do-hook-snaps");

  const sessionMeta = {
    title: `${options.source === "codex-hook" ? "Codex" : "Claude"} · ${basename(cwd)}`,
    agentName: options.source === "codex-hook" ? "codex" : "claude-code",
    workspaceRoot: cwd,
  };

  if (hookName === "PreToolUse") {
    const isFileMutation =
      lowerTool === "edit" ||
      lowerTool === "write" ||
      lowerTool === "multiedit" ||
      lowerTool === "notebookedit" ||
      lowerTool === "apply_patch";
    if (isFileMutation && toolUseId) {
      const target = resolveInputPath(payload.tool_input, cwd);
      if (target) {
        mkdirSync(snapshotDir, { recursive: true });
        const snap = readSafeFile(target);
        const snapPath = join(snapshotDir, `${safeId(sessionId)}_${safeId(toolUseId)}.json`);
        writeFileSync(snapPath, JSON.stringify(snap), "utf8");
      }
    }
    return;
  }

  if (hookName === "PostToolUse") {
    const input = payload.tool_input ?? {};
    const target = resolveInputPath(input, cwd);

    if (lowerTool === "edit" || lowerTool === "write" || lowerTool === "multiedit" || lowerTool === "apply_patch") {
      if (target) {
        const snapPath = toolUseId
          ? join(snapshotDir, `${safeId(sessionId)}_${safeId(toolUseId)}.json`)
          : "";
        let before: SnapshotRecord | undefined;
        if (snapPath && existsSync(snapPath)) {
          try {
            before = JSON.parse(readFileSync(snapPath, "utf8")) as SnapshotRecord;
          } finally {
            rmSync(snapPath, { force: true });
          }
        }
        const after = readSafeFile(target);
        await postIngest(options, {
          sessionId,
          session: sessionMeta,
          event: {
            type: "file_edit",
            source: options.source,
            toolCallId: toolUseId || undefined,
            payload: {
              path: displayPath(target, cwd),
              before: before?.existed ? before.content : undefined,
              after: after.existed ? after.content : undefined,
              summary: `${toolName} ${displayPath(target, cwd)}`,
            },
          },
        });
        return;
      }
    }

    if (lowerTool === "read") {
      await postIngest(options, {
        sessionId,
        session: sessionMeta,
        event: {
          type: "file_read",
          source: options.source,
          toolCallId: toolUseId || undefined,
          payload: {
            path: target ? displayPath(target, cwd) : String(input.file_path ?? input.path ?? "unknown"),
            lineStart: typeof input.offset === "number" ? input.offset : undefined,
          },
        },
      });
      return;
    }

    if (lowerTool === "ls" || lowerTool === "glob" || lowerTool === "grep" || lowerTool === "find") {
      const responseText =
        typeof payload.tool_response === "string"
          ? payload.tool_response
          : JSON.stringify(payload.tool_response ?? "");
      await postIngest(options, {
        sessionId,
        session: sessionMeta,
        event: {
          type: "explore",
          source: options.source,
          toolCallId: toolUseId || undefined,
          payload: {
            path: target ? displayPath(target, cwd) : ".",
            action: lowerTool === "grep" ? "grep" : lowerTool === "ls" ? "list" : "find",
            pattern: typeof input.pattern === "string" ? input.pattern : undefined,
            entries: responseText.split(/\r?\n/).filter(Boolean).slice(0, 80),
          },
        },
      });
      return;
    }

    if (lowerTool === "bash" || lowerTool === "shell") {
      const responseText =
        typeof payload.tool_response === "string"
          ? payload.tool_response
          : JSON.stringify(payload.tool_response ?? "");
      await postIngest(options, {
        sessionId,
        session: sessionMeta,
        event: {
          type: "command",
          source: options.source,
          toolCallId: toolUseId || undefined,
          payload: {
            command: String(input.command ?? ""),
            cwd,
            stdout: responseText.slice(0, 4000),
            status: "ok",
          },
        },
      });
      return;
    }

    await postIngest(options, {
      sessionId,
      session: sessionMeta,
      event: {
        type: "tool_call",
        source: options.source,
        toolCallId: toolUseId || undefined,
        payload: {
          toolName: toolName || "tool",
          args: input,
          resultPreview:
            typeof payload.tool_response === "string"
              ? payload.tool_response.slice(0, 1200)
              : JSON.stringify(payload.tool_response ?? "").slice(0, 1200),
          status: "ok",
        },
      },
    });
    return;
  }

  if (hookName === "Stop" || hookName === "SessionEnd") {
    await postIngest(options, {
      sessionId,
      session: sessionMeta,
      event: {
        type: "session_end",
        source: options.source,
        payload: {
          status: "completed",
          summary: typeof payload.reason === "string" ? payload.reason : undefined,
        },
      },
    });
  }
}

async function runCli(): Promise<void> {
  try {
    const args = process.argv.slice(2);
    const sourceIdx = args.indexOf("--source");
    const rawSource = sourceIdx !== -1 ? args[sourceIdx + 1] : "claude-hook";
    const source: EventSource = rawSource === "codex-hook" ? "codex-hook" : "claude-hook";
    const serverUrl = process.env.WHAT_AI_DO_URL ?? "http://127.0.0.1:4317";
    const authToken = process.env.WHAT_AI_DO_TOKEN;

    const rawStdin = await new Response(Bun.stdin.stream()).text();
    if (!rawStdin.trim()) return;
    const payload = JSON.parse(rawStdin) as HookPayload;
    await handleHookPayload(payload, { serverUrl, authToken, source });
  } catch {
    // Strictly passive: never write stdout or non-zero exit code
  }
}

if (import.meta.main) {
  runCli().finally(() => {
    process.exit(0);
  });
}
