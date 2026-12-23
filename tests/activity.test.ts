import { describe, expect, test } from "bun:test";
import { compileActivity } from "../src/graph/activity";
import type {
  ActivityTree,
  EventPayloadMap,
  EventSource,
  EventType,
  SessionTree,
  TraceEvent,
  TraceSession,
} from "../src/graph/types";

function session(id: string, extra: Partial<TraceSession> = {}): TraceSession {
  return {
    id,
    title: id,
    agentName: "agent",
    status: "completed",
    createdAt: 1000,
    updatedAt: 1000,
    eventCount: 0,
    filesEdited: 0,
    totalAdditions: 0,
    totalDeletions: 0,
    ...extra,
  };
}

function ev<T extends EventType>(
  sessionId: string,
  seq: number,
  type: T,
  payload: Partial<EventPayloadMap[T]>,
  extra: Partial<TraceEvent> = {},
): TraceEvent {
  return {
    id: `${sessionId}-${seq}`,
    sessionId,
    seq,
    type,
    source: "claude-hook" as EventSource,
    timestamp: 1000 * seq,
    payload: payload as EventPayloadMap[T],
    ...extra,
  };
}

function leaf(info: TraceSession, events: TraceEvent[], children: SessionTree[] = []): SessionTree {
  return { session: info, events, children };
}

const actions = (tree: ActivityTree) => tree.groups.flatMap((group) => group.actions);

function parallelTree(): SessionTree {
  const read = (id: string, seq: number, at: number) =>
    ev(id, seq, "file_read", { path: `${id}.ts` }, { timestamp: at });
  const spawn = (id: string, seq: number, call: string, at: number, name: string) =>
    ev(id, seq, "subagent", { agentName: name, task: `task ${name}`, status: "ok" }, { timestamp: at, toolCallId: call });

  return leaf(
    session("root"),
    [
      ev("root", 1, "session_start", { title: "t", agentName: "a" }),
      read("root", 2, 2000),
      read("root", 3, 3000),
      read("root", 4, 4000),
      spawn("root", 5, "call-a", 5000, "uno"),
      spawn("root", 6, "call-b", 6000, "dos"),
      ev("root", 7, "session_end", { status: "completed" }, { timestamp: 30000 }),
    ],
    [
      leaf(
        session("a", { parentSessionId: "root", originToolCallId: "call-a", createdAt: 5000, updatedAt: 20000 }),
        [read("a", 1, 7000), spawn("a", 2, "call-c", 8000, "nieto"), read("a", 3, 9000)],
        [
          leaf(
            session("c", { parentSessionId: "a", originToolCallId: "call-c", createdAt: 8000, updatedAt: 8500 }),
            [read("c", 1, 8100)],
          ),
        ],
      ),
      leaf(
        session("b", { parentSessionId: "root", originToolCallId: "call-b", createdAt: 6000, updatedAt: 12000 }),
        [read("b", 1, 7500)],
      ),
    ],
  );
}

describe("compileActivity", () => {
  test("numbers actions and nested subagents and marks overlapping ones as parallel", () => {
    const root = actions(compileActivity(parallelTree()));
    expect(root.map((a) => a.number)).toEqual(["1", "2", "3", "4", "5"]);
    const [first, second] = [root[3], root[4]];
    expect(first.parallelWith).toEqual(["5"]);
    expect(second.parallelWith).toEqual(["4"]);
    expect(root[0].parallelWith).toBeUndefined();

    const inner = first.subagent!.groups.flatMap((g) => g.actions);
    expect(inner.map((a) => a.number)).toEqual(["4.1", "4.2", "4.3"]);
    expect(inner[1].subagent!.groups[0].actions.map((a) => a.number)).toEqual(["4.2.1"]);
    expect(second.subagent!.groups[0].actions.map((a) => a.number)).toEqual(["5.1"]);
    expect(second.subagent!.sessionId).toBe("b");
  });

  test("shows how long a subagent worked when its launch returned early", () => {
    const tree = leaf(
      session("root"),
      [ev("root", 1, "subagent", { agentName: "a", task: "", status: "ok" }, { timestamp: 1000, durationMs: 5, toolCallId: "c" })],
      [
        leaf(session("a", { parentSessionId: "root", originToolCallId: "c", createdAt: 1000, updatedAt: 61000 }), []),
      ],
    );
    expect(actions(compileActivity(tree))[0].durationMs).toBe(60000);
  });

  test("does not mark sequential subagents as parallel", () => {
    const tree = leaf(session("root"), [
      ev("root", 1, "subagent", { agentName: "a", task: "", status: "ok" }, { timestamp: 1000, durationMs: 1000 }),
      ev("root", 2, "subagent", { agentName: "b", task: "", status: "ok" }, { timestamp: 2000, durationMs: 1000 }),
    ]);
    expect(actions(compileActivity(tree)).map((a) => a.parallelWith)).toEqual([undefined, undefined]);
  });

  test("groups actions by user request and keeps numbering across groups", () => {
    const tree = leaf(session("root", { prompt: "primera petición" }), [
      ev("root", 1, "session_start", { title: "t", agentName: "a", prompt: "primera petición" }),
      ev("root", 2, "file_read", { path: "a.ts" }),
      ev("root", 3, "thought", { summary: "primera petición", detail: "primera petición", kind: "prompt" }),
      ev("root", 4, "thought", { summary: "Hay un fallo", detail: "…", kind: "thinking" }),
      ev("root", 5, "thought", { summary: "arregla eso", detail: "arregla eso", kind: "prompt" }),
      ev("root", 6, "command", { command: "bun test", exitCode: 1, status: "error" }),
      ev("root", 7, "session_end", { status: "completed" }),
    ]);
    const { groups } = compileActivity(tree);
    expect(groups.map((g) => g.prompt)).toEqual(["primera petición", "arregla eso"]);
    expect(groups.map((g) => g.actions.map((a) => a.number))).toEqual([["1", "2"], ["3"]]);
    expect(groups[0].actions[1]).toMatchObject({ category: "other", sentence: "Hay un fallo", status: "ok" });
    expect(groups[1].actions[0]).toMatchObject({
      category: "verify",
      sentence: "Ejecutó los tests",
      outcome: "falló · código 1",
      status: "error",
      primaryEventId: "root-6",
      eventIds: ["root-6"],
      sessionId: "root",
      harness: "claude",
    });
  });

  test("shows a repeated request even when the first one had no actions", () => {
    const prompt = { summary: "continúa", detail: "continúa", kind: "prompt" as const };
    const tree = leaf(session("root"), [ev("root", 1, "thought", prompt), ev("root", 2, "thought", prompt)]);
    expect(compileActivity(tree).groups.map((g) => g.prompt)).toEqual(["continúa", "continúa"]);
  });

  test("says what an Antigravity send_message carries and to whom", () => {
    const send = (seq: number, Recipient: string) =>
      ev("child", seq, "tool_call", { toolName: "send_message", args: { Recipient, Message: "All green" } });
    const tree = leaf(session("child", { parentSessionId: "root" }), [send(1, "root"), send(2, "peer")]);
    expect(actions(compileActivity(tree)).map((a) => a.sentence)).toEqual([
      "Informó al agente que le delegó: «All green»",
      "Envió un mensaje a otro agente: «All green»",
    ]);
  });

  test("uses the prompt event instead of the session prompt when it comes first", () => {
    const tree = leaf(session("root", { prompt: "otra cosa" }), [
      ev("root", 1, "thought", { summary: "hola", detail: "hola", kind: "prompt" }),
      ev("root", 2, "file_read", { path: "a.ts" }, { state: "running" }),
    ]);
    const { groups } = compileActivity(tree);
    expect(groups.map((g) => g.prompt)).toEqual(["hola"]);
    expect(groups[0].actions[0].status).toBe("running");
  });

  test("does not repeat the group when the request that started the session is recorded after the first actions", () => {
    const prompt = "p".repeat(5000);
    const tree = leaf(session("root", { prompt }), [
      ev("root", 0, "session_start", { title: "t", agentName: "a", prompt }),
      ev("root", 1, "file_read", { path: "a.ts" }),
      ev("root", 2, "thought", { summary: "p", detail: `${prompt.slice(0, 3999)}…`, kind: "prompt" }),
      ev("root", 3, "file_read", { path: "b.ts" }),
    ]);
    const { groups } = compileActivity(tree);
    expect(groups.map((g) => g.actions.length)).toEqual([2]);
  });

  test("leaves earlier actions unheaded when the session prompt is a later request", () => {
    const tree = leaf(session("root", { prompt: "luego" }), [
      ev("root", 1, "session_start", { title: "t", agentName: "a" }),
      ev("root", 2, "file_read", { path: "a.ts" }),
      ev("root", 3, "thought", { summary: "luego", detail: "luego", kind: "prompt" }),
      ev("root", 4, "file_read", { path: "b.ts" }),
    ]);
    const { groups } = compileActivity(tree);
    expect(groups.map((g) => g.prompt)).toEqual([undefined, "luego"]);
    expect(groups.map((g) => g.actions.map((a) => a.number))).toEqual([["1"], ["2"]]);
  });

  test("heads the actions with the session prompt when no request events exist", () => {
    const tree = leaf(session("root", { prompt: "mira el repo" }), [
      ev("root", 1, "session_start", { title: "t", agentName: "a" }),
      ev("root", 2, "file_read", { path: "a.ts" }),
    ]);
    expect(compileActivity(tree).groups.map((g) => g.prompt)).toEqual(["mira el repo"]);
  });

  test("names an anonymous subagent without quoting a placeholder", () => {
    const tree = leaf(session("root"), [ev("root", 1, "subagent", { agentName: "subagent", task: "t", status: "ok" })]);
    const [action] = actions(compileActivity(tree));
    expect(action.sentence).toBe("Delegó en un subagente: t");
    expect(action.subagent!.name).toBe("subagente");
  });

  test("links a child by child session id or run id, and shows each child once", () => {
    const tree = leaf(
      session("root"),
      [
        ev("root", 1, "subagent", { agentName: "x", task: "t", status: "ok", childSessionId: "one" }),
        ev("root", 2, "subagent", { agentName: "y", task: "t", status: "ok", runId: "run-2" }),
        ev("root", 3, "subagent", { agentName: "z", task: "t", status: "ok", runId: "three" }),
      ],
      [
        leaf(session("three", { createdAt: 3500 }), []),
        leaf(session("two", { runId: "run-2", createdAt: 2500 }), []),
        leaf(session("one", { createdAt: 1500 }), []),
      ],
    );
    expect(actions(compileActivity(tree)).map((a) => a.subagent?.sessionId)).toEqual(["one", "two", "three"]);
  });

  test("places a child without a matching event by timestamp as a delegate action", () => {
    const tree = leaf(
      session("root"),
      [ev("root", 1, "file_read", { path: "a.ts" }), ev("root", 5, "file_read", { path: "b.ts" })],
      [
        leaf(
          session("orphan", { createdAt: 3000, agentType: "Explore", prompt: "mira el repo", status: "active" }),
          [ev("orphan", 1, "session_start", { title: "t", agentName: "a" }), ev("orphan", 2, "file_read", { path: "c.ts" })],
        ),
      ],
    );
    const list = actions(compileActivity(tree));
    expect(list.map((a) => a.number)).toEqual(["1", "2", "3"]);
    expect(list[1]).toMatchObject({
      category: "delegate",
      sentence: "Delegó en «Explore»: mira el repo",
      status: "running",
      sessionId: "orphan",
      primaryEventId: "orphan-1",
      subagent: { name: "Explore", task: "mira el repo", status: "active", sessionId: "orphan" },
    });
    expect(list[1].subagent!.groups.flatMap((g) => g.actions.map((a) => a.number))).toEqual(["2.1"]);
  });

  test("fills the subagent from its own session and harness", () => {
    const childSend = ev(
      "kid",
      2,
      "tool_call",
      { toolName: "send_message", args: { Message: "Informe: todo bien" }, status: "ok" },
      { source: "antigravity-hook" },
    );
    const tree = leaf(
      session("root"),
      [ev("root", 1, "subagent", { agentName: "Revisor", task: "revisar", status: "ok", summary: "raw" }, { toolCallId: "c" })],
      [leaf(session("kid", { originToolCallId: "c", model: "gemini-pro", updatedAt: 9000 }), [childSend])],
    );
    const tree2 = compileActivity(tree);
    expect(tree2.harness).toBe("claude");
    const [action] = actions(tree2);
    expect(action.harness).toBe("claude");
    expect(action.subagent).toMatchObject({
      name: "Revisor",
      task: "revisar",
      result: "Informe: todo bien",
      harness: "antigravity",
      model: "gemini-pro",
      status: "completed",
      updatedAt: 9000,
    });

    tree.children[0].session.summary = "Resumen final";
    expect(actions(compileActivity(tree))[0].subagent!.result).toBe("Resumen final");
  });

  test("describes a subagent that left no session, with no known harness", () => {
    const tree = leaf(session("root"), [
      ev(
        "root",
        1,
        "subagent",
        { agentName: "general-purpose", task: "t", status: "error", summary: "Bearer abcdefgh12345678" },
        { source: "mcp", durationMs: 500 },
      ),
    ]);
    const result = compileActivity(tree);
    expect(result.harness).toBeUndefined();
    const [action] = actions(result);
    expect(action.harness).toBeUndefined();
    expect(action.status).toBe("error");
    expect(action.subagent).toEqual({
      name: "general-purpose",
      task: "t",
      result: "Bearer [REDACTED]",
      status: "failed",
      updatedAt: 1500,
      groups: [],
    } as never);
  });

  test("compiles 350 events well under one second", () => {
    const events = Array.from({ length: 350 }, (_, i) =>
      i % 10 === 0
        ? ev("root", i + 1, "subagent", { agentName: "s", task: "t", status: "ok" }, { toolCallId: `c${i}`, durationMs: 9999 })
        : ev("root", i + 1, "command", { command: `cd /tmp/x && grep -rn "a${i}" src | head`, status: "ok" }),
    );
    const children = Array.from({ length: 35 }, (_, i) =>
      leaf(session(`k${i}`, { originToolCallId: `c${i * 10}` }), [ev(`k${i}`, 1, "file_read", { path: "a.ts" })]),
    );
    const started = performance.now();
    const result = compileActivity(leaf(session("root"), events, children));
    expect(performance.now() - started).toBeLessThan(500);
    expect(actions(result).length).toBe(350);
  });
});

describe("running subagent before its run id is known", () => {
  test("shows one delegate row holding the child actions", () => {
    const tree = leaf(
      session("root"),
      [ev("root", 2, "subagent", { agentName: "Explore", task: "look", status: "running" }, { state: "running", toolCallId: "c1" })],
      [
        leaf(session("kid", { parentSessionId: "root", runId: "agent-1", agentType: "Explore", createdAt: 2500, status: "active" }), [
          ev("kid", 3, "file_read", { path: "a.ts" }),
        ]),
      ],
    );
    const rows = actions(compileActivity(tree));
    expect(rows.map((a) => a.number)).toEqual(["1"]);
    expect(rows[0].subagent?.sessionId).toBe("kid");
  });
});
