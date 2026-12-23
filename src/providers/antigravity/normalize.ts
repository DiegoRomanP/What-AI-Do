import { isAbsolute, relative } from "node:path";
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
  if (lower === "read" || lower === "read_file" || lower === "view_file") return "read";
  if (
    lower === "edit" ||
    lower === "edit_file" ||
    lower === "write" ||
    lower === "write_file" ||
    lower === "multiedit" ||
    lower === "apply_patch" ||
    lower === "delete"
  ) {
    return "edit";
  }
  if (
    lower === "ls" ||
    lower === "glob" ||
    lower === "grep" ||
    lower === "find" ||
    lower === "list" ||
    lower === "search"
  ) {
    return "explore";
  }
  if (lower === "bash" || lower === "shell" || lower === "run_command") return "command";
  if (lower === "task" || lower === "agent" || lower === "subagent" || lower === "invoke_subagent") {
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
  try {
    return JSON.stringify(obj);
  } catch {
    return undefined;
  }
}

function mapPhase(eventName: string): HookPhase | null {
  switch (eventName) {
    case "userPromptSubmit":
    case "UserPromptSubmit":
    case "prompt":
      return "prompt";
    case "preToolUse":
    case "PreToolUse":
    case "pre_tool_use":
      return "pre";
    case "postToolUse":
    case "PostToolUse":
    case "post_tool_use":
    case "postToolUseFailure":
    case "PostToolUseFailure":
      return "post";
    case "sessionStart":
    case "SessionStart":
    case "session_start":
      return "session_start";
    case "sessionEnd":
    case "SessionEnd":
    case "session_end":
      return "session_end";
    case "subagentStart":
    case "SubagentStart":
    case "subagent_start":
      return "subagent_start";
    case "subagentStop":
    case "SubagentStop":
    case "subagent_stop":
      return "subagent_stop";
    case "stop":
    case "Stop":
      return "turn_stop";
    default:
      return null;
  }
}

function normalizeAntigravityArgs(rawArgs: Record<string, unknown>): Record<string, unknown> {
  const args: Record<string, unknown> = { ...rawArgs };
  if (typeof args.path !== "string" || !args.path.trim()) {
    const mappedPath = pickString(rawArgs, ["Path", "TargetFile", "AbsolutePath", "file_path", "filePath"]);
    if (mappedPath) args.path = mappedPath;
  }
  if (typeof args.command !== "string" || !args.command.trim()) {
    const mappedCommand = pickString(rawArgs, ["CommandLine", "cmd"]);
    if (mappedCommand) args.command = mappedCommand;
  }
  if (typeof args.offset !== "number" || !Number.isFinite(args.offset)) {
    const mappedOffset = pickNumber(rawArgs, ["StartLine", "start_line"]);
    if (mappedOffset !== undefined) args.offset = mappedOffset;
  }
  return args;
}

function workspaceOf(paths: unknown, cwd: string | undefined): string | undefined {
  if (!Array.isArray(paths)) return undefined;
  const roots = paths.filter((path): path is string => typeof path === "string" && path.trim() !== "");
  const owner = roots.find((root) => {
    if (!cwd) return false;
    const rel = relative(root, cwd);
    return !rel.startsWith("..") && !isAbsolute(rel);
  });
  return owner ?? roots[0];
}

function subagentSpecs(args: Record<string, unknown>): Array<Record<string, unknown>> {
  const listed = Array.isArray(args.Subagents)
    ? args.Subagents.map(asRecord).filter((entry) => entry !== undefined)
    : [];
  return (listed.length > 0 ? listed : [args]).map((entry) => {
    const agent = pickString(entry, ["Role", "TypeName"]);
    const prompt = pickString(entry, ["Prompt"]);
    return { ...entry, ...(agent ? { agent } : {}), ...(prompt ? { task: prompt, prompt } : {}) };
  });
}

function childConversationIds(text: string): string[] {
  return [...text.matchAll(/"conversationId"\s*:\s*"([^"]+)"/g)].map((match) => match[1]);
}

export function normalizeAntigravityHook(raw: unknown): NormalizedHook | null {
  const obj = asRecord(raw);
  if (!obj) return null;

  const eventName = pickString(obj, ["hookEventName", "hookEvent", "event", "hook_event_name", "eventName"]) ?? "";
  const phase = mapPhase(eventName);
  if (!phase) return null;

  const sessionId = pickString(obj, ["conversationId", "sessionId", "session_id"]) ?? "antigravity-session";
  const rootId = pickString(obj, ["rootConversationId"]);
  const parentSessionId =
    pickString(obj, ["parentSessionId", "parent_session_id"]) ??
    (rootId !== sessionId ? rootId : undefined);
  const explicitCwd = pickString(obj, ["cwd", "workspaceRoot"]);
  const projectDir = workspaceOf(obj.workspacePaths, explicitCwd);
  const cwd = explicitCwd ?? projectDir ?? process.cwd();
  const model = pickString(obj, ["modelName", "model"]);
  const prompt = pickString(obj, ["lastUserInput", "prompt", "userInput"]);
  const transcriptPath = pickString(obj, ["transcriptPath"]);

  const toolCall = asRecord(obj.toolCall);
  const callId =
    (toolCall ? pickString(toolCall, ["id", "callId", "toolCallId"]) : undefined) ??
    pickString(obj, ["callId", "toolUseId", "tool_use_id"]);

  const result: NormalizedHook = {
    phase,
    sessionId,
    ...(parentSessionId ? { parentSessionId } : {}),
    cwd,
    ...(projectDir ? { projectDir } : {}),
    ...(callId ? { callId } : {}),
    ...(model ? { model } : {}),
    ...(prompt ? { prompt } : {}),
    ...(transcriptPath ? { transcriptPath } : {}),
  };

  if (phase === "prompt") return prompt ? result : null;

  if (phase === "turn_stop" && parentSessionId && obj.fullyIdle === true) {
    const error = pickString(obj, ["error"]);
    result.phase = "subagent_stop";
    result.outcome = error ? { status: "error", text: error } : { status: "ok" };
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
    const toolName =
      (toolCall ? pickString(toolCall, ["name", "toolName"]) : undefined) ??
      pickString(obj, ["toolName", "tool_name"]) ??
      "tool";
    const rawArgs =
      (toolCall ? asRecord(toolCall.args) ?? asRecord(toolCall.input) : undefined) ??
      asRecord(obj.args) ??
      asRecord(obj.tool_input) ??
      {};

    result.tool = {
      kind: classifyToolKind(toolName),
      name: toolName,
      args: normalizeAntigravityArgs(rawArgs),
    };
    if (result.tool.kind === "subagent") result.tool.subagents = subagentSpecs(rawArgs);

    if (phase === "post") {
      const response = [obj.error, obj.result, obj.output, obj.toolResponse, obj.tool_response].find(
        (value) => value !== undefined && value !== null && value !== "",
      );
      const responseObj = asRecord(obj.result) ?? asRecord(obj.output);
      const isFailure =
        eventName === "postToolUseFailure" ||
        eventName === "PostToolUseFailure" ||
        obj.error !== undefined && obj.error !== null && obj.error !== "" ||
        Boolean(responseObj?.isError) ||
        responseObj?.status === "error";
      const exitCode =
        pickNumber(obj, ["exitCode", "exit_code"]) ??
        (responseObj ? pickNumber(responseObj, ["exitCode", "exit_code"]) : undefined);
      const durationMs =
        pickNumber(obj, ["durationMs", "duration_ms"]) ??
        (responseObj ? pickNumber(responseObj, ["durationMs", "duration_ms"]) : undefined);
      const text = extractText(response);
      const runIds = result.tool.kind === "subagent" ? childConversationIds(text ?? "") : [];

      result.outcome = {
        status: isFailure || (exitCode !== undefined && exitCode !== 0) ? "error" : "ok",
        ...(exitCode !== undefined ? { exitCode } : {}),
        ...(durationMs !== undefined ? { durationMs } : {}),
        ...(text !== undefined ? { text } : {}),
        ...(runIds.length > 0 ? { runIds } : {}),
      };
    }
  }

  return result;
}

export function antigravityHookResponse(_raw: unknown): string {
  return "{}";
}
