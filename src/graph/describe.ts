import { redactSecrets } from "../capture/redaction";
import type {
  ActionDescription,
  ActivityCategory,
  ActivityStatus,
  CommandPayload,
  ExplorePayload,
  FileEditPayload,
  FileReadPayload,
  SessionEndPayload,
  SubagentPayload,
  ThoughtPayload,
  ToolCallPayload,
  TraceEvent,
} from "./types";

interface CommandRule {
  pattern: RegExp;
  category: ActivityCategory;
  sentence?: string | ((segment: string) => string);
}

interface SegmentMatch {
  category: ActivityCategory;
  priority: number;
  sentence?: string;
}

const MAX_COMMAND_CHARS = 80;
const MAX_TEXT_CHARS = 120;
const CATEGORY_RANK: ActivityCategory[] = ["verify", "edit", "run", "explore"];
const SCRIPT_RUNNER = String.raw`(?:npm|pnpm|yarn|bun)\s+(?:run\s+)?`;

function rule(category: ActivityCategory, sentence: CommandRule["sentence"], ...alternatives: string[]): CommandRule {
  return { category, sentence, pattern: new RegExp(`^(?:${alternatives.join("|")})(?![\\w-])`) };
}

const COMMAND_RULES: CommandRule[] = [
  rule(
    "verify",
    "Ejecutó los tests",
    `${SCRIPT_RUNNER}test`,
    String.raw`vitest|jest|pytest|python3?\s+-m\s+(?:pytest|unittest)|playwright\s+test|test\.sh`,
    String.raw`(?:go|cargo|mvn|gradle|gradlew|make)\s+test`,
  ),
  rule("verify", "Comprobó los tipos", `${SCRIPT_RUNNER}type-?check`, String.raw`tsc|mypy|pyright|cargo\s+check`),
  rule(
    "verify",
    "Ejecutó el linter",
    `${SCRIPT_RUNNER}lint`,
    String.raw`eslint|biome\s+(?:lint|check)|ruff\s+check|cargo\s+clippy|go\s+vet|prettier\s.*--check`,
  ),
  rule(
    "verify",
    "Compiló el proyecto",
    `${SCRIPT_RUNNER}build`,
    String.raw`(?:cargo|go|docker|vite|next)\s+build|(?:mvn|gradle|gradlew)\s+(?:build|package)|make(?:\s+(?:build|all))?\s*$`,
  ),
  rule(
    "run",
    "Instaló dependencias",
    String.raw`(?:npm|pnpm|yarn|bun)\s+(?:install|ci|add|i)|yarn\s*$|pip3?\s+install|uv\s+(?:add|sync|pip\s+install)`,
    String.raw`(?:cargo|brew|gem)\s+(?:add|install)|go\s+(?:get|install)|apt(?:-get)?\s+install|pacman\s+-S\w*`,
  ),
  rule("run", "Creó un commit", String.raw`git\s+commit`),
  rule("run", "Subió cambios con git push", String.raw`git\s+push`),
  rule("run", "Fusionó ramas", String.raw`git\s+merge`),
  rule("run", "Trajo cambios con git", String.raw`git\s+(?:pull|fetch|clone)`),
  rule("run", "Preparó los cambios en git", String.raw`git\s+add`),
  rule("explore", "Consultó el estado de git", String.raw`git\s+status`),
  rule("explore", "Revisó los cambios con git", String.raw`git\s+diff`),
  rule("explore", "Consultó el historial de git", String.raw`git\s+(?:log|show|blame)`),
  rule("explore", searchSentence, String.raw`grep|rg|ag|git\s+grep`),
  rule("edit", undefined, String.raw`(?:sed|perl)\s(?:.*\s)?(?:-[a-zA-Z]*i|--in-place)[^\s]*|tee|apply_patch`),
  rule("run", undefined, String.raw`find\s.*(?:-delete|-exec(?:dir)?\s+(?:rm|mv|sed))`),
  rule("explore", "Buscó archivos", String.raw`find|fd`),
  rule(
    "explore",
    undefined,
    String.raw`cat|head|tail|less|more|ls|tree|wc|stat|file|pwd|which|type|du|df|ps|jq|sort|uniq|cut|column|diff|cmp|sed|awk`,
    String.raw`realpath|basename|dirname|readlink|printenv|date|whoami|uname|id`,
    String.raw`git\s+(?:ls-files|rev-parse|remote\s+-v|worktree\s+list|config\s+--get|branch(?:\s+(?:-a|-v|-vv|-r|--list|--show-current))?\s*$)`,
  ),
];

const HEREDOC = /(?<!<)<<(?!<)-?[ \t]*(["']?)(\w+)\1([^\n]*)\n[\s\S]*?(?:\n[ \t]*\2(?=\n|$)|$)/g;
const SHELL_TOKEN = /"(?:\\[\s\S]|[^"\\])*"|'[^']*'|\\[\s\S]|&&|\|\||[^"'\\;|&\n]+|[\s\S]/g;
const SEPARATORS = new Set(["&&", "||", ";", "|", "\n"]);
const ASSIGNMENTS = /^(?:[A-Za-z_]\w*=(?!\$\()(?:"[^"]*"|'[^']*'|\S*)(?:\s+|$))+/;
const WRAPPER =
  /^(?:[({!]\s*|[A-Za-z_]\w*=\$\(|(?:sudo|nohup|time|env|command|exec|nice|do|then|else|if|while|npx|bunx|xargs|uv run|poetry run|timeout(?:\s+-\S+)*\s+\d\S*)(?:\s+-\S+)*\s+)/;
const NOISE =
  /^(?:(?:cd|pushd|popd|export|set|source|\.|echo|printf|true|sleep|for|done|fi|esac|wait)(?:\s|$)|test\s+-|\[|[)}]|$)/;
const GIT_OPTIONS = /^git(?:\s+(?:-C\s+\S+|-c\s+\S+|--[\w-]+(?:=\S+)?))+/;
const FILE_REDIRECT = /(?:^|[^0-9&>=-])>>?(?!&)\s*(?!\/dev\/null)[^\s&>]/;

export function truncateText(text: string, max: number): string {
  const single = text.replace(/\s+/g, " ").trim();
  if (single.length <= max) return single;
  return `${single.slice(0, max - 1)}…`;
}

function shortPath(path: string): string {
  const normalized = path.replace(/\\/g, "/");
  const parts = normalized.split("/").filter(Boolean);
  if (parts.length <= 2) return normalized || ".";
  return `…/${parts.slice(-2).join("/")}`;
}

function clip(text: unknown, max = MAX_TEXT_CHARS): string {
  return truncateText(redactSecrets(String(text ?? "")), max);
}

function splitSegments(command: string): Array<{ text: string; start: number }> {
  const segments = [{ text: "", start: 0 }];
  for (const match of command.matchAll(SHELL_TOKEN)) {
    if (SEPARATORS.has(match[0])) segments.push({ text: "", start: match.index + match[0].length });
    else segments[segments.length - 1].text += match[0];
  }
  return segments;
}

function normalizeSegment(segment: string): string {
  let text = segment.trim();
  for (;;) {
    const next = text.replace(ASSIGNMENTS, "").replace(WRAPPER, "").trim();
    if (next === text) break;
    text = next;
  }
  return text.replace(/^\S*\/(?=[^/\s]+(?:\s|$))/, "").replace(GIT_OPTIONS, "git");
}

function searchSentence(segment: string): string {
  const tokens = segment.replace(/^(?:git\s+)?\S+/, "").match(/"[^"]*"|'[^']*'|\S+/g) ?? [];
  const pattern = tokens.find((token) => !token.startsWith("-") && !/^\d+$/.test(token));
  return pattern ? `Buscó «${clip(pattern.replace(/^["']|["']$/g, ""), 40)}»` : "Buscó en el código";
}

function matchSegment(segment: string): SegmentMatch | null {
  const writesFile = FILE_REDIRECT.test(segment.replace(/"[^"]*"|'[^']*'/g, "q"));
  if (NOISE.test(segment)) return writesFile ? { category: "edit", priority: COMMAND_RULES.length } : null;
  const priority = COMMAND_RULES.findIndex((candidate) => candidate.pattern.test(segment));
  const found = COMMAND_RULES[priority];
  if (!found) return { category: "run", priority: COMMAND_RULES.length };
  if (found.category === "explore" && writesFile) return { category: "edit", priority };
  const sentence = typeof found.sentence === "function" ? found.sentence(segment) : found.sentence;
  return { category: found.category, priority, sentence };
}

function describeCommand(command: string): ActionDescription {
  const source = command.replace(HEREDOC, "$3");
  let start: number | undefined;
  const matches: SegmentMatch[] = [];
  for (const segment of splitSegments(source)) {
    const match = matchSegment(normalizeSegment(segment.text));
    if (!match) continue;
    start ??= segment.start;
    matches.push(match);
  }
  const category = CATEGORY_RANK.find((rank) => matches.some((match) => match.category === rank)) ?? "run";
  const [best] = matches
    .filter((match) => match.category === category && match.sentence)
    .sort((a, b) => a.priority - b.priority);
  const shown = source.slice(start ?? 0).trim().replace(ASSIGNMENTS, "");
  return { category, sentence: best?.sentence ?? `$ ${clip(shown, MAX_COMMAND_CHARS)}` };
}

export function eventStatus(event: TraceEvent): ActivityStatus {
  if (event.state) return event.state;
  const payload = event.payload as { status?: string; exitCode?: number | null };
  if (payload.status === "error" || payload.status === "failed") return "error";
  if (typeof payload.exitCode === "number" && payload.exitCode !== 0) return "error";
  return payload.status === "running" ? "running" : "ok";
}

function toolCategory(toolName: string): ActivityCategory {
  const words = toolName
    .replace(/^mcp__.+?__/, "")
    .replace(/([a-z])([A-Z])/g, "$1_$2")
    .toLowerCase();
  return /(?:^|_)(?:read|list|ls|grep|glob|search|find|get|fetch|query|view)(?:_|$)/.test(words)
    ? "explore"
    : "other";
}

function describeMessage(args: Record<string, unknown>, parentSessionId?: string): string {
  const to =
    args.Recipient === parentSessionId ? "Informó al agente que le delegó" : "Envió un mensaje a otro agente";
  const message = clip(args.Message, MAX_COMMAND_CHARS);
  return message ? `${to}: «${message}»` : to;
}

function describeByType(event: TraceEvent, parentSessionId?: string): ActionDescription {
  switch (event.type) {
    case "session_start":
      return { category: "other", sentence: "Inicio de sesión" };
    case "session_end": {
      const { status } = event.payload as SessionEndPayload;
      const sentence =
        status === "failed" ? "La sesión falló" : status === "stopped" ? "Sesión detenida" : "Sesión terminada";
      return { category: "other", sentence };
    }
    case "thought": {
      const payload = event.payload as ThoughtPayload;
      return { category: "other", sentence: clip(payload.summary || payload.detail) || "Razonamiento" };
    }
    case "file_read":
      return { category: "explore", sentence: `Leyó ${shortPath((event.payload as FileReadPayload).path ?? "")}` };
    case "explore": {
      const { action, path, pattern } = event.payload as ExplorePayload;
      const where = !path || path === "." ? "el proyecto" : shortPath(path);
      if (action === "list") return { category: "explore", sentence: `Listó ${where}` };
      const what = action === "grep" ? "" : "archivos ";
      const sentence = pattern ? `Buscó ${what}«${clip(pattern, 40)}» en ${where}` : `Buscó ${what}en ${where}`;
      return { category: "explore", sentence };
    }
    case "file_edit": {
      const { changeType, path, additions = 0, deletions = 0 } = event.payload as FileEditPayload;
      const verbs = { create: "Creó", modify: "Editó", delete: "Eliminó", rename: "Renombró" };
      return {
        category: "edit",
        sentence: `${verbs[changeType] ?? "Editó"} ${shortPath(path ?? "")}`,
        ...(additions || deletions ? { outcome: `+${additions} −${deletions}` } : {}),
      };
    }
    case "command":
      return describeCommand(String((event.payload as CommandPayload).command ?? ""));
    case "tool_call": {
      const { toolName: rawName, args } = event.payload as ToolCallPayload;
      const { ServerName, ToolName } = (args ?? {}) as { ServerName?: unknown; ToolName?: unknown };
      const toolName =
        rawName === "call_mcp_tool" && typeof ServerName === "string" && typeof ToolName === "string"
          ? `mcp__${ServerName}__${ToolName}`
          : String(rawName ?? "herramienta");
      const sent = (args ?? {}) as Record<string, unknown>;
      if (toolName === "send_message" && typeof sent.Recipient === "string") {
        return { category: "other", sentence: describeMessage(sent, parentSessionId) };
      }
      const mcp = toolName.match(/^mcp__(.+?)__(.+)$/);
      return {
        category: toolCategory(toolName),
        sentence: `Usó ${mcp ? `${mcp[1]}: ${mcp[2]}` : toolName}`,
      };
    }
    case "subagent": {
      const { agentName, task } = event.payload as SubagentPayload;
      const who = !agentName || /^subagente?$/.test(agentName) ? "un subagente" : `«${clip(agentName, 40)}»`;
      const brief = clip(task, MAX_COMMAND_CHARS);
      return { category: "delegate", sentence: brief ? `Delegó en ${who}: ${brief}` : `Delegó en ${who}` };
    }
  }
}

function failureOutcome(event: TraceEvent): string | undefined {
  if (eventStatus(event) !== "error" || event.type === "session_end") return undefined;
  const { exitCode } = event.payload as CommandPayload;
  return typeof exitCode === "number" && exitCode !== 0 ? `falló · código ${exitCode}` : "falló";
}

export function describeEvent(event: TraceEvent, parentSessionId?: string): ActionDescription {
  const described = describeByType(event, parentSessionId);
  const own = clip((event.payload as { description?: string }).description, Number.POSITIVE_INFINITY);
  const outcome = failureOutcome(event) ?? described.outcome;
  return {
    category: described.category,
    sentence: own || redactSecrets(described.sentence),
    ...(outcome ? { outcome } : {}),
  };
}
