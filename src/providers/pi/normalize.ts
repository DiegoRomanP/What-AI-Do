import type { NormalizedHook, NormalizedToolKind } from "../types";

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
  if (lower === "edit" || lower === "write" || lower === "delete" || lower === "apply_patch") {
    return "edit";
  }
  if (lower === "ls" || lower === "find" || lower === "grep" || lower === "glob") return "explore";
  if (lower === "bash" || lower === "shell") return "command";
  if (
    lower === "subagent_spawn" ||
    lower === "subagent" ||
    lower === "task" ||
    lower === "agent"
  ) {
    return "subagent";
  }
  return "other";
}

function extractText(value: unknown): string | undefined {
  if (typeof value === "string") return value;
  const obj = asRecord(value);
  if (!obj) return undefined;
  if (typeof obj.output === "string") return obj.output;
  if (typeof obj.text === "string") return obj.text;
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
  return undefined;
}

function extractPromptFromMessage(message: Record<string, unknown>): string | undefined {
  if (typeof message.content === "string" && message.content.trim()) {
    return message.content.trim();
  }
  if (Array.isArray(message.content)) {
    const text = message.content
      .map((part) => {
        const p = asRecord(part);
        return p?.type === "text" && typeof p.text === "string" ? p.text : "";
      })
      .filter(Boolean)
      .join("\n")
      .trim();
    if (text) return text;
  }
  return undefined;
}

export function normalizePiHook(raw: unknown): NormalizedHook | null {
  const obj = asRecord(raw);
  if (!obj) return null;

  const eventName = pickString(obj, ["event", "type", "hook_event_name"]) ?? "";
  const sessionId = pickString(obj, ["sessionId", "session_id"]) ?? "pi-session";
  const parentSessionId = pickString(obj, ["parentSessionId", "parent_session_id"]);
  const cwd = pickString(obj, ["cwd"]) ?? process.cwd();
  const model = pickString(obj, ["model"]);

  if (eventName === "session_start") {
    return {
      phase: "session_start",
      sessionId,
      ...(parentSessionId ? { parentSessionId } : {}),
      cwd,
      ...(model ? { model } : {}),
    };
  }

  if (eventName === "session_shutdown") {
    return {
      phase: "session_end",
      sessionId,
      ...(parentSessionId ? { parentSessionId } : {}),
      cwd,
      outcome: { status: "ok" },
    };
  }

  if (eventName === "message_end") {
    const msg = asRecord(obj.message);
    if (!msg || msg.role !== "user") return null;
    const prompt = extractPromptFromMessage(msg);
    if (!prompt) return null;
    return {
      phase: "prompt",
      sessionId,
      ...(parentSessionId ? { parentSessionId } : {}),
      cwd,
      prompt,
    };
  }

  if (eventName === "tool_execution_start" || eventName === "tool_execution_end") {
    const toolName = pickString(obj, ["toolName", "tool_name"]) ?? "tool";
    const callId = pickString(obj, ["toolCallId", "callId", "tool_use_id"]);
    const args = asRecord(obj.args) ?? {};
    const result: NormalizedHook = {
      phase: eventName === "tool_execution_start" ? "pre" : "post",
      sessionId,
      ...(parentSessionId ? { parentSessionId } : {}),
      cwd,
      ...(callId ? { callId } : {}),
      tool: {
        kind: classifyToolKind(toolName),
        name: toolName,
        args,
      },
    };

    if (eventName === "tool_execution_end") {
      const text = extractText(obj.result);
      const isError = Boolean(obj.isError);
      const exitMatch = text?.match(/exit(?:ed with)? code\s+(-?\d+)/i);
      const exitCode =
        pickNumber(obj, ["exitCode", "exit_code"]) ??
        (exitMatch?.[1] ? Number(exitMatch[1]) : undefined);
      const durationMs = pickNumber(obj, ["durationMs", "duration_ms"]);

      result.outcome = {
        status: isError || (exitCode !== undefined && exitCode !== 0) ? "error" : "ok",
        ...(exitCode !== undefined ? { exitCode } : {}),
        ...(durationMs !== undefined ? { durationMs } : {}),
        ...(text !== undefined ? { text } : {}),
      };
    }

    return result;
  }

  return null;
}
