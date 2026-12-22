import type { HookPhase, NormalizedHook, NormalizedToolKind } from "../types";

export interface ApplyPatchFileChange {
  action: "create" | "modify" | "delete";
  path: string;
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function pickString(obj: Record<string, unknown>, keys: string[]): string | undefined {
  for (const key of keys) {
    const value = obj[key];
    if (typeof value === "string" && value.trim()) return value.trim();
  }
  return undefined;
}

function pickNumber(obj: Record<string, unknown>, keys: string[]): number | undefined {
  for (const key of keys) {
    const value = obj[key];
    if (typeof value === "number" && Number.isFinite(value)) return value;
  }
  return undefined;
}

function classifyToolKind(toolName: string): NormalizedToolKind {
  const lower = toolName.toLowerCase();
  if (lower === "read") return "read";
  if (
    lower === "edit" ||
    lower === "write" ||
    lower === "multiedit" ||
    lower === "notebookedit" ||
    lower === "apply_patch" ||
    lower === "patch" ||
    lower === "delete"
  ) {
    return "edit";
  }
  if (lower === "ls" || lower === "glob" || lower === "grep" || lower === "find" || lower === "list") {
    return "explore";
  }
  if (lower === "bash" || lower === "shell" || lower === "exec_command") return "command";
  if (lower === "task" || lower === "agent" || lower === "subagent" || lower === "subagent_spawn") {
    return "subagent";
  }
  return "other";
}

function extractText(value: unknown): string | undefined {
  if (typeof value === "string") return value;
  const obj = asRecord(value);
  if (!obj) return undefined;
  if (typeof obj.output === "string") return obj.output;
  if (typeof obj.stdout === "string") return obj.stdout;
  if (typeof obj.stderr === "string" && obj.stderr) return obj.stderr;
  if (typeof obj.error === "string") return obj.error;
  if (typeof obj.message === "string") return obj.message;
  if (Array.isArray(obj.content)) {
    const joined = obj.content
      .map((part) => {
        const p = asRecord(part);
        return typeof p?.text === "string" ? p.text : "";
      })
      .filter(Boolean)
      .join("\n");
    if (joined) return joined;
  }
  try {
    return JSON.stringify(obj);
  } catch {
    return undefined;
  }
}

function extractExitCodeFromText(text: string | undefined): number | undefined {
  if (!text) return undefined;
  const match = text.match(/exit(?:ed with)?\s+code\s*[:=]?\s*(-?\d+)/i);
  if (!match?.[1]) return undefined;
  const parsed = Number(match[1]);
  return Number.isFinite(parsed) ? parsed : undefined;
}

function inferCodexOutcome(
  eventName: string,
  obj: Record<string, unknown>,
): { status: "ok" | "error"; exitCode?: number; durationMs?: number; text?: string } {
  const response = obj.tool_response;
  const responseObj = asRecord(response);
  const metadataObj = responseObj ? asRecord(responseObj.metadata) : undefined;
  const text =
    eventName === "PostToolUseFailure"
      ? extractText(obj.error ?? response)
      : extractText(response);

  const exitCode =
    pickNumber(obj, ["exit_code", "exitCode"]) ??
    (responseObj ? pickNumber(responseObj, ["exit_code", "exitCode"]) : undefined) ??
    (metadataObj ? pickNumber(metadataObj, ["exit_code", "exitCode"]) : undefined) ??
    extractExitCodeFromText(text);

  const durationMs =
    pickNumber(obj, ["duration_ms", "durationMs"]) ??
    (responseObj ? pickNumber(responseObj, ["duration_ms", "durationMs"]) : undefined) ??
    (metadataObj ? pickNumber(metadataObj, ["duration_ms", "durationMs"]) : undefined);

  const isError =
    eventName === "PostToolUseFailure" ||
    Boolean(responseObj?.is_error) ||
    Boolean(responseObj?.isError) ||
    responseObj?.status === "error" ||
    responseObj?.ok === false ||
    responseObj?.success === false ||
    typeof responseObj?.error === "string" ||
    Boolean(asRecord(responseObj?.error)) ||
    typeof obj.error === "string" ||
    Boolean(asRecord(obj.error)) ||
    (exitCode !== undefined && exitCode !== 0);

  return {
    status: isError ? "error" : "ok",
    ...(exitCode !== undefined ? { exitCode } : {}),
    ...(durationMs !== undefined ? { durationMs } : {}),
    ...(text !== undefined ? { text } : {}),
  };
}

export function parseApplyPatchFiles(patch: string): ApplyPatchFileChange[] {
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

function mapPhase(eventName: string): HookPhase | null {
  switch (eventName) {
    case "UserPromptSubmit":
      return "prompt";
    case "PreToolUse":
      return "pre";
    case "PostToolUse":
    case "PostToolUseFailure":
      return "post";
    case "SessionStart":
      return "session_start";
    case "SessionEnd":
      return "session_end";
    case "SubagentStart":
      return "subagent_start";
    case "SubagentStop":
      return "subagent_stop";
    case "Stop":
      return "turn_stop";
    default:
      return null;
  }
}

export function normalizeCodexHook(raw: unknown): NormalizedHook | null {
  const obj = asRecord(raw);
  if (!obj) return null;

  const eventName = pickString(obj, ["hook_event_name", "event"]) ?? "";
  const phase = mapPhase(eventName);
  if (!phase) return null;

  const sessionId = pickString(obj, ["session_id", "sessionId"]) ?? "hook-session";
  const cwd = pickString(obj, ["cwd"]) ?? process.cwd();
  const callId = pickString(obj, ["tool_use_id", "toolUseId", "call_id", "callId"]);
  const model = pickString(obj, ["model"]);

  const result: NormalizedHook = {
    phase,
    sessionId,
    cwd,
    ...(callId ? { callId } : {}),
    ...(model ? { model } : {}),
  };

  if (phase === "prompt") {
    const prompt = pickString(obj, ["prompt", "user_prompt", "lastUserInput"]);
    if (!prompt) return null;
    result.prompt = prompt;
    return result;
  }

  if (phase === "session_end" || phase === "subagent_stop") {
    const reason = pickString(obj, ["reason", "summary"]);
    result.outcome = {
      status: "ok",
      ...(reason ? { text: reason } : {}),
    };
    return result;
  }

  if (phase === "pre" || phase === "post") {
    const toolName = pickString(obj, ["tool_name", "toolName"]) ?? "tool";
    const args = asRecord(obj.tool_input) ?? asRecord(obj.args) ?? {};
    result.tool = {
      kind: classifyToolKind(toolName),
      name: toolName,
      args,
    };

    if (phase === "post") {
      result.outcome = inferCodexOutcome(eventName, obj);
    }
  }

  return result;
}
