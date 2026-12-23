import { truncateThought } from "../../capture/redaction";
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
    lower === "multiedit" ||
    lower === "notebookedit" ||
    lower === "apply_patch" ||
    lower === "delete"
  ) {
    return "edit";
  }
  if (lower === "ls" || lower === "glob" || lower === "grep" || lower === "find" || lower === "list") {
    return "explore";
  }
  if (lower === "bash" || lower === "shell") return "command";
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

export function normalizeClaudeHook(raw: unknown): NormalizedHook | null {
  const obj = asRecord(raw);
  if (!obj) return null;

  const eventName = pickString(obj, ["hook_event_name", "event"]) ?? "";
  const phase = mapPhase(eventName);
  if (!phase) return null;

  const rawSessionId = pickString(obj, ["session_id", "sessionId"]) ?? "hook-session";
  const agentId = pickString(obj, ["agent_id", "agentId"]);
  const agentType = pickString(obj, ["agent_type", "agentType"]);
  if (phase === "subagent_stop" && !agentType) return null;
  const isChild =
    Boolean(agentId && agentType) ||
    ((phase === "subagent_start" || phase === "subagent_stop") && Boolean(agentId || agentType));

  const cwd = pickString(obj, ["cwd"]) ?? process.cwd();
  const callId = pickString(obj, ["tool_use_id", "toolUseId", "call_id", "callId"]);
  const model = pickString(obj, ["model"]);
  const result: NormalizedHook = {
    phase,
    sessionId: isChild ? `${rawSessionId}::${agentId ?? "subagent"}` : rawSessionId,
    ...(isChild ? { parentSessionId: rawSessionId } : {}),
    cwd,
    ...(callId ? { callId } : {}),
    ...(model ? { model } : {}),
  };

  if (phase === "prompt") {
    const prompt = pickString(obj, ["prompt", "user_prompt", "lastUserInput"]);
    if (!prompt || /^<(task-notification>|agent-message )/.test(prompt)) return null;
    result.prompt = prompt;
    const requestId = pickString(obj, ["prompt_id"]);
    if (requestId) result.requestId = requestId;
    return result;
  }

  if (phase === "session_end" || phase === "subagent_stop") {
    const finalMessage =
      phase === "subagent_stop" ? pickString(obj, ["last_assistant_message"]) : undefined;
    const reason = finalMessage
      ? truncateThought(finalMessage).detail
      : pickString(obj, ["reason", "summary"]);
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
      const responseObj = asRecord(obj.tool_response);
      const isFailure =
        eventName === "PostToolUseFailure" ||
        Boolean(responseObj?.is_error) ||
        Boolean(responseObj?.isError) ||
        typeof obj.error === "string" ||
        Boolean(asRecord(obj.error));
      const exitCode =
        pickNumber(obj, ["exit_code", "exitCode"]) ??
        (responseObj ? pickNumber(responseObj, ["exit_code", "exitCode"]) : undefined);
      const durationMs =
        pickNumber(obj, ["duration_ms", "durationMs"]) ??
        (responseObj ? pickNumber(responseObj, ["duration_ms", "durationMs"]) : undefined);
      const text =
        eventName === "PostToolUseFailure"
          ? extractText(obj.error ?? obj.tool_response)
          : extractText(obj.tool_response);
      const childId =
        result.tool.kind === "subagent" && responseObj ? pickString(responseObj, ["agentId"]) : undefined;
      result.outcome = {
        status: isFailure || (exitCode !== undefined && exitCode !== 0) ? "error" : "ok",
        ...(childId ? { runIds: [childId] } : {}),
        ...(exitCode !== undefined ? { exitCode } : {}),
        ...(durationMs !== undefined ? { durationMs } : {}),
        ...(text !== undefined ? { text } : {}),
      };
    }
  }

  return result;
}
