import type { HookPhase, NormalizedHook, NormalizedToolKind } from "../types";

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
    lower === "apply_patch" ||
    lower === "patch" ||
    lower === "delete"
  ) {
    return "edit";
  }
  if (lower === "ls" || lower === "glob" || lower === "grep" || lower === "list" || lower === "find") {
    return "explore";
  }
  if (lower === "bash" || lower === "shell") return "command";
  if (lower === "task" || lower === "agent" || lower === "subagent") return "subagent";
  return "other";
}

function extractText(value: unknown): string | undefined {
  if (typeof value === "string") return value;
  const obj = asRecord(value);
  if (!obj) return undefined;
  if (typeof obj.output === "string") return obj.output;
  if (typeof obj.text === "string") return obj.text;
  if (typeof obj.error === "string") return obj.error;
  if (obj.output !== undefined) {
    try {
      return JSON.stringify(obj.output);
    } catch {
      return undefined;
    }
  }
  return undefined;
}

export function normalizeOpencodeHook(raw: unknown): NormalizedHook | null {
  const obj = asRecord(raw);
  if (!obj) return null;

  const nestedEvent = asRecord(obj.event);
  const eventObj = nestedEvent ?? obj;
  const eventType = pickString(eventObj, ["type", "hook", "event"]) ?? "";
  const cwd = pickString(obj, ["cwd", "workspaceRoot"]) ?? process.cwd();

  if (eventType === "session.created" || eventType === "session.ended") {
    const props = asRecord(eventObj.properties) ?? asRecord(obj.properties) ?? eventObj;
    const info = asRecord(props.info) ?? asRecord(props.session) ?? props;
    const sessionId = pickString(info, ["id", "sessionID", "sessionId", "session_id"]);
    if (!sessionId) return null;
    const parentSessionId = pickString(info, ["parentID", "parentId", "parentSessionId", "parent_session_id"]);
    const phase: HookPhase = eventType === "session.ended" ? "session_end" : "session_start";
    return {
      phase,
      sessionId,
      ...(parentSessionId ? { parentSessionId } : {}),
      cwd,
      ...(phase === "session_end" ? { outcome: { status: "ok" } } : {}),
    };
  }

  if (eventType === "prompt" || eventType === "message.user") {
    const sessionId = pickString(obj, ["sessionID", "sessionId", "session_id"]) ?? "opencode-session";
    const prompt = pickString(eventObj, ["prompt", "text", "content"]);
    if (!prompt) return null;
    return {
      phase: "prompt",
      sessionId,
      cwd,
      prompt,
    };
  }

  const input = asRecord(obj.input) ?? obj;
  const sessionId = pickString(input, ["sessionID", "sessionId", "session_id"]);
  const toolName = pickString(input, ["tool", "toolName", "name"]);
  if (!sessionId || !toolName) return null;

  const isPre = eventType === "tool.execute.before";
  const callId = pickString(input, ["callID", "callId", "call_id", "id"]);
  const args = asRecord(input.args) ?? {};
  const result: NormalizedHook = {
    phase: isPre ? "pre" : "post",
    sessionId,
    cwd,
    ...(callId ? { callId } : {}),
    tool: {
      kind: classifyToolKind(toolName),
      name: toolName,
      args,
    },
  };

  if (!isPre) {
    const output = obj.output;
    const outObj = asRecord(output);
    const metadata = asRecord(outObj?.metadata) ?? {};
    const exitCode =
      pickNumber(metadata, ["exitCode", "exit_code"]) ??
      (outObj ? pickNumber(outObj, ["exitCode", "exit_code"]) : undefined);
    const durationMs =
      pickNumber(metadata, ["durationMs", "duration_ms"]) ??
      (outObj ? pickNumber(outObj, ["durationMs", "duration_ms"]) : undefined) ??
      pickNumber(obj, ["durationMs", "duration_ms"]);
    const isError =
      metadata.isError === true ||
      metadata.is_error === true ||
      metadata.status === "error" ||
      outObj?.isError === true ||
      outObj?.status === "error" ||
      (exitCode !== undefined && exitCode !== 0);
    const text = extractText(output);

    result.outcome = {
      status: isError ? "error" : "ok",
      ...(exitCode !== undefined ? { exitCode } : {}),
      ...(durationMs !== undefined ? { durationMs } : {}),
      ...(text !== undefined ? { text } : {}),
    };
  }

  return result;
}
