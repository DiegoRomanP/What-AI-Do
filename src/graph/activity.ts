import { redactSecrets } from "../capture/redaction";
import { isConcreteHarnessId, resolveHarnessBySource } from "../harness/registry";
import type { ConcreteHarnessId } from "../harness/types";
import { describeEvent, eventStatus } from "./describe";
import type {
  ActivityAction,
  ActivityGroup,
  ActivityStatus,
  ActivitySubagent,
  ActivityTree,
  FileReadPayload,
  SessionStartPayload,
  SessionStatus,
  SessionTree,
  SubagentPayload,
  ThoughtPayload,
  ToolCallPayload,
  TraceEvent,
  TraceSession,
} from "./types";

interface Item {
  event: TraceEvent;
  child?: SessionTree;
}

interface Span {
  action: ActivityAction;
  start: number;
  end: number;
}

const PROMPT_KEY_CHARS = 3999;

const SUBAGENT_STATUS: Record<ActivityStatus, SessionStatus> = {
  ok: "completed",
  error: "failed",
  running: "active",
  interrupted: "stopped",
};

export function harnessOf(source: string): ConcreteHarnessId | undefined {
  const id = resolveHarnessBySource(source);
  return id && isConcreteHarnessId(id) ? id : undefined;
}

function sessionHarness(events: TraceEvent[]): ConcreteHarnessId | undefined {
  for (const event of events) {
    const harness = harnessOf(event.source);
    if (harness) return harness;
  }
  return undefined;
}

function redacted(text: string | undefined): string | undefined {
  return text?.trim() ? redactSecrets(text.trim()) : undefined;
}

function byCreation(a: SessionTree, b: SessionTree): number {
  return a.session.createdAt - b.session.createdAt || a.session.id.localeCompare(b.session.id);
}

function matchChildren(events: TraceEvent[], children: SessionTree[]): Map<string, SessionTree> {
  const matchers: Array<(event: TraceEvent, payload: SubagentPayload, child: TraceSession) => boolean> = [
    (event, _, child) => Boolean(child.originToolCallId) && child.originToolCallId === event.toolCallId,
    (_, payload, child) => payload.childSessionId === child.id,
    (_, payload, child) => Boolean(payload.runId) && (payload.runId === child.id || payload.runId === child.runId),
    (event, payload, child) => event.state === "running" && !payload.runId && payload.agentName === child.agentType,
  ];
  const spawns = events.filter((event) => event.type === "subagent");
  const matched = new Map<string, SessionTree>();
  const free = new Set(children);

  for (const matches of matchers) {
    for (const event of spawns) {
      if (matched.has(event.id)) continue;
      const child = [...free].find((c) => matches(event, event.payload as SubagentPayload, c.session));
      if (!child) continue;
      matched.set(event.id, child);
      free.delete(child);
    }
  }
  return matched;
}

function orphanItem(child: SessionTree): Item {
  const { session, events } = child;
  const start = events.find((event) => event.type === "session_start");
  const status = session.status === "active" ? "running" : session.status === "failed" ? "error" : "ok";
  return {
    child,
    event: {
      id: start?.id ?? "",
      sessionId: session.id,
      seq: 0,
      type: "subagent",
      source: (start ?? events[0])?.source ?? "mcp",
      timestamp: session.createdAt,
      ...(session.status === "stopped" ? { state: "interrupted" } : {}),
      payload: { agentName: "", task: "", status },
    },
  };
}

function collectItems(tree: SessionTree): Item[] {
  const events = tree.events
    .filter((event) => event.type !== "session_start" && event.type !== "session_end")
    .sort((a, b) => a.seq - b.seq || a.id.localeCompare(b.id));
  const children = [...tree.children].sort(byCreation);
  const matched = matchChildren(events, children);
  const linked = new Set(matched.values());
  const items: Item[] = events.map((event) => ({ event, child: matched.get(event.id) }));

  for (const child of children) {
    if (linked.has(child)) continue;
    const at = items.findIndex((item) => item.event.timestamp > child.session.createdAt);
    items.splice(at === -1 ? items.length : at, 0, orphanItem(child));
  }
  return items;
}

function lastSentMessage(events: TraceEvent[]): string | undefined {
  for (let i = events.length - 1; i >= 0; i--) {
    if (events[i].type !== "tool_call") continue;
    const { toolName, args } = events[i].payload as ToolCallPayload;
    const message = (args as { Message?: unknown } | undefined)?.Message;
    if (toolName === "send_message" && typeof message === "string" && message.trim()) return message;
  }
  return undefined;
}

function buildSubagent({ event, child }: Item, number: string): ActivitySubagent {
  const payload = event.payload as SubagentPayload;
  const session = child?.session;
  const named = [payload.agentName, session?.agentType].find((name) => name && name !== "subagent");
  const task = redacted(payload.task || session?.prompt);
  const result = redacted(
    session?.summary || (child && lastSentMessage(child.events)) || payload.summary,
  );
  const harness = child && sessionHarness(child.events);

  return {
    ...(session ? { sessionId: session.id } : {}),
    name: redacted(named) ?? "subagente",
    ...(task ? { task } : {}),
    ...(result ? { result } : {}),
    ...(harness ? { harness } : {}),
    ...(session?.model ? { model: session.model } : {}),
    status: session?.status ?? SUBAGENT_STATUS[eventStatus(event)],
    updatedAt: session?.updatedAt ?? event.timestamp + (event.durationMs ?? 0),
    groups: child ? compileGroups(child, `${number}.`) : [],
  };
}

function buildAction(item: Item, number: string, parentSessionId?: string): ActivityAction {
  const { event } = item;
  const subagent = event.type === "subagent" ? buildSubagent(item, number) : undefined;
  const described = describeEvent(
    subagent
      ? { ...event, payload: { ...(event.payload as SubagentPayload), agentName: subagent.name, task: subagent.task ?? "" } }
      : event,
    parentSessionId,
  );
  const harness = harnessOf(event.source);
  const path = event.type === "file_read" || event.type === "explore" ? (event.payload as FileReadPayload).path : undefined;

  return {
    ...described,
    number,
    ...(path ? { path: redactSecrets(path) } : {}),
    sessionId: event.sessionId,
    primaryEventId: event.id,
    eventIds: event.id ? [event.id] : [],
    status: eventStatus(event),
    ...(harness ? { harness } : {}),
    timestamp: event.timestamp,
    ...(event.durationMs !== undefined ? { durationMs: event.durationMs } : {}),
    ...(subagent ? { subagent } : {}),
  };
}

function markParallel(spans: Span[]): void {
  for (const span of spans) {
    const numbers = spans
      .filter((other) => other !== span && span.start < other.end && other.start < span.end)
      .map((other) => other.action.number);
    if (numbers.length) span.action.parallelWith = numbers;
  }
}

function openingPrompt({ session, events }: SessionTree): string | undefined {
  const bornWithIt = events.some(
    (event) => event.type === "session_start" && (event.payload as SessionStartPayload).prompt,
  );
  const hasRequests = events.some(
    (event) => event.type === "thought" && (event.payload as ThoughtPayload).kind === "prompt",
  );
  return bornWithIt || !hasRequests ? redacted(session.prompt) : undefined;
}

function compileGroups(tree: SessionTree, prefix: string): ActivityGroup[] {
  const groups: ActivityGroup[] = [];
  const spans: Span[] = [];
  let headedBySession = false;
  let count = 0;

  for (const item of collectItems(tree)) {
    const { event, child } = item;
    const thought = event.type === "thought" ? (event.payload as ThoughtPayload) : undefined;

    if (thought?.kind === "prompt") {
      const prompt = redacted(thought.detail || thought.summary);
      const current = groups.at(-1);
      const repeated =
        headedBySession && current?.prompt?.slice(0, PROMPT_KEY_CHARS) === prompt?.slice(0, PROMPT_KEY_CHARS);
      headedBySession = false;
      if (!repeated) groups.push({ ...(prompt ? { prompt } : {}), actions: [] });
      continue;
    }

    if (!groups.length) {
      const prompt = openingPrompt(tree);
      headedBySession = Boolean(prompt);
      groups.push({ ...(prompt ? { prompt } : {}), actions: [] });
    }

    const action = buildAction(item, `${prefix}${++count}`, tree.session.parentSessionId);
    groups[groups.length - 1].actions.push(action);

    if (action.subagent) {
      const session = child?.session;
      const start = Math.min(event.timestamp, session?.createdAt ?? event.timestamp);
      const end = session ? (session.endedAt ?? session.updatedAt) : start + (event.durationMs ?? 0);
      if (session) action.durationMs = Math.max(action.durationMs ?? 0, end - start);
      spans.push({ action, start, end });
    }
  }

  markParallel(spans);
  return groups;
}

export function compileActivity(tree: SessionTree): ActivityTree {
  const harness = sessionHarness(tree.events);
  return {
    session: tree.session,
    ...(harness ? { harness } : {}),
    groups: compileGroups(tree, ""),
  };
}
