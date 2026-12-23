import { describe, expect, test } from "bun:test";
import { compileGraph } from "../src/graph/compiler";
import type { EventPayloadMap, EventType, TraceEvent, TraceSession } from "../src/graph/types";

const baseSession: TraceSession = {
  id: "sess-1",
  title: "Fix greeting bug",
  agentName: "pi",
  model: "claude-sonnet",
  status: "active",
  createdAt: 1000,
  updatedAt: 9000,
  eventCount: 9,
  filesEdited: 2,
  totalAdditions: 5,
  totalDeletions: 2,
};

function makeEvents(): TraceEvent[] {
  return [
    {
      id: "e1",
      sessionId: "sess-1",
      seq: 1,
      type: "session_start",
      source: "pi-bridge",
      timestamp: 1000,
      payload: { title: "Fix greeting bug", agentName: "pi" },
    },
    {
      id: "e2",
      sessionId: "sess-1",
      seq: 2,
      type: "explore",
      source: "pi-bridge",
      turnIndex: 1,
      timestamp: 2000,
      payload: { path: "src", action: "list", entries: ["greet.ts", "index.ts"] },
    },
    {
      id: "e3",
      sessionId: "sess-1",
      seq: 3,
      type: "file_read",
      source: "pi-bridge",
      turnIndex: 1,
      timestamp: 2100,
      payload: { path: "src/greet.ts", lineStart: 1, lineEnd: 10 },
    },
    {
      id: "e4",
      sessionId: "sess-1",
      seq: 4,
      type: "file_read",
      source: "pi-bridge",
      turnIndex: 1,
      timestamp: 2200,
      payload: { path: "src/greet.ts", lineStart: 11, lineEnd: 20 },
    },
    {
      id: "e5",
      sessionId: "sess-1",
      seq: 5,
      type: "thought",
      source: "pi-bridge",
      turnIndex: 1,
      timestamp: 2300,
      payload: { summary: "Found typo in greeting", detail: "Update greeting string." },
    },
    {
      id: "e6",
      sessionId: "sess-1",
      seq: 6,
      type: "file_edit",
      source: "pi-bridge",
      turnIndex: 2,
      timestamp: 3000,
      payload: {
        path: "src/greet.ts",
        changeType: "modify",
        diffHunks: [],
        additions: 2,
        deletions: 1,
      },
    },
    {
      id: "e7",
      sessionId: "sess-1",
      seq: 7,
      type: "file_edit",
      source: "pi-bridge",
      turnIndex: 2,
      timestamp: 3200,
      payload: {
        path: "src/greet.ts",
        changeType: "modify",
        diffHunks: [],
        additions: 3,
        deletions: 1,
      },
    },
    {
      id: "e8",
      sessionId: "sess-1",
      seq: 8,
      type: "command",
      source: "pi-bridge",
      turnIndex: 3,
      timestamp: 4000,
      payload: { command: "bun test", exitCode: 0, status: "ok" },
    },
    {
      id: "e9",
      sessionId: "sess-1",
      seq: 9,
      type: "session_end",
      source: "pi-bridge",
      timestamp: 5000,
      payload: { status: "completed", summary: "All passing" },
    },
  ];
}

describe("compileGraph", () => {
  test("collapses consecutive reads/edits on same file, links read->edit references, and groups phases", () => {
    const graph = compileGraph(baseSession, makeEvents(), "wrapped");

    // 9 events -> e3+e4 collapsed into 1 file_read node, e6+e7 collapsed into 1 file_edit node => 7 nodes
    expect(graph.nodes.length).toBe(7);

    const readNode = graph.nodes.find((n) => n.type === "file_read");
    expect(readNode?.badgeCount).toBe(2);
    expect(readNode?.eventIds).toEqual(["e3", "e4"]);

    const editNode = graph.nodes.find((n) => n.type === "file_edit");
    expect(editNode?.badgeCount).toBe(2);
    expect(editNode?.eventIds).toEqual(["e6", "e7"]);
    expect(editNode?.stats?.additions).toBe(5);
    expect(editNode?.stats?.deletions).toBe(2);

    // Sequence edges connect every adjacent node
    const seqEdges = graph.edges.filter((e) => e.kind === "sequence");
    expect(seqEdges.length).toBe(6);

    // Reference dashed edge links read(src/greet.ts) -> edit(src/greet.ts)
    const refEdge = graph.edges.find(
      (e) => e.kind === "reference" && e.from === readNode?.id && e.to === editNode?.id,
    );
    expect(refEdge).toBeDefined();
    expect(refEdge?.dashed).toBe(true);

    // Phases detected: explore phase (explore + read), edit phase (edit), verify phase (command)
    expect(graph.phases.some((p) => p.kind === "explore")).toBe(true);
    expect(graph.phases.some((p) => p.kind === "edit")).toBe(true);
    expect(graph.phases.some((p) => p.kind === "verify")).toBe(true);
  });

  test("supports wrapped, horizontal, and vertical layouts with deterministic non-overlapping positions", () => {
    const events = makeEvents();
    const wrapped = compileGraph(baseSession, events, "wrapped");
    const horizontal = compileGraph(baseSession, events, "horizontal");
    const vertical = compileGraph(baseSession, events, "vertical");

    // Horizontal: all nodes strictly increase X, aligned along the same center Y
    const horizontalCenterY = horizontal.nodes[0].y + horizontal.nodes[0].height / 2;
    for (let i = 1; i < horizontal.nodes.length; i++) {
      expect(horizontal.nodes[i].x).toBeGreaterThan(horizontal.nodes[i - 1].x);
      expect(horizontal.nodes[i].y + horizontal.nodes[i].height / 2).toBe(horizontalCenterY);
    }

    // Vertical: all nodes strictly increase Y, aligned along the same center X
    const verticalCenterX = vertical.nodes[0].x + vertical.nodes[0].width / 2;
    for (let i = 1; i < vertical.nodes.length; i++) {
      expect(vertical.nodes[i].y).toBeGreaterThan(vertical.nodes[i - 1].y);
      expect(vertical.nodes[i].x + vertical.nodes[i].width / 2).toBe(verticalCenterX);
    }

    // Wrapped: wraps after 4 nodes per row (node 4+ has larger Y than node 0)
    expect(wrapped.nodes[4].y).toBeGreaterThan(wrapped.nodes[0].y);

    // Deterministic seeds across calls
    const wrappedAgain = compileGraph(baseSession, events, "wrapped");
    expect(wrappedAgain.nodes.map((n) => n.seed)).toEqual(wrapped.nodes.map((n) => n.seed));
  });
});

function traceEvent<T extends EventType>(
  sessionId: string,
  seq: number,
  type: T,
  payload: EventPayloadMap[T],
  extra: Partial<TraceEvent> = {},
): TraceEvent {
  return {
    id: `${sessionId}-${seq}`,
    sessionId,
    seq,
    type,
    source: "claude-hook",
    timestamp: seq * 100,
    payload,
    ...extra,
  };
}

const command = (seq: number, text: string, description?: string) =>
  traceEvent("sess-1", seq, "command", { command: text, status: "ok", ...(description ? { description } : {}) });

describe("compileGraph readable nodes", () => {
  test("titles, numbers and phases follow what each action does", () => {
    const graph = compileGraph(baseSession, [
      traceEvent("sess-1", 1, "session_start", { title: "Fix greeting bug", agentName: "pi" }),
      command(2, "cd /tmp/x && cat package.json"),
      command(3, "bun test"),
      command(4, "bun run dev", "Arranca el servidor de desarrollo con recarga en caliente"),
      traceEvent("sess-1", 5, "file_edit", { path: "a.ts", changeType: "modify", diffHunks: [], additions: 1, deletions: 0 }),
      traceEvent("sess-1", 6, "session_end", { status: "completed" }),
    ]);

    expect(graph.nodes.map((n) => n.title)).toEqual([
      "Fix greeting bug",
      "$ cat package.json",
      "Ejecutó los tests",
      "Arranca el servidor de desarrollo con recarga en caliente",
      "Editó a.ts",
      "Sesión terminada",
    ]);
    expect(graph.nodes.map((n) => n.number)).toEqual([undefined, "1", "2", "3", "4", undefined]);
    expect(graph.nodes.map((n) => n.category)).toEqual([undefined, "explore", "verify", "run", "edit", undefined]);
    expect(graph.nodes.every((n) => n.harness === "claude")).toBe(true);
    expect(graph.phases.map((p) => [p.kind, p.label])).toEqual([
      ["explore", "Explorar"],
      ["verify", "Verificar"],
      ["run", "Ejecutar"],
      ["edit", "Editar"],
    ]);
  });

  test("merges repeated reads under a number range only when no description would be lost", () => {
    const read = (seq: number, description?: string) =>
      traceEvent("sess-1", seq, "file_read", { path: "a.ts", ...(description ? { description } : {}) });

    const merged = compileGraph(baseSession, [read(1), read(2)]);
    expect(merged.nodes.map((n) => [n.number, n.badgeCount])).toEqual([["1–2", 2]]);

    const split = compileGraph(baseSession, [read(1, "Mira la cabecera"), read(2, "Mira el pie")]);
    expect(split.nodes.map((n) => n.title)).toEqual(["Mira la cabecera", "Mira el pie"]);
  });

  test("anchors every descendant branch to a node of its own parent", () => {
    const spawn = (sessionId: string, seq: number, toolCallId: string) =>
      traceEvent(sessionId, seq, "subagent", { agentName: "r", task: "t", status: "ok" }, { toolCallId });
    const child = (id: string, parentSessionId: string, originToolCallId: string, events: TraceEvent[]) => ({
      session: { ...baseSession, id, parentSessionId, originToolCallId },
      events,
    });

    const graph = compileGraph(baseSession, [spawn("sess-1", 1, "call-a")], "wrapped", [
      child("grandchild", "kid", "call-b", [traceEvent("grandchild", 1, "file_read", { path: "c.ts" })]),
      child("kid", "sess-1", "call-a", [spawn("kid", 1, "call-b")]),
    ]);

    const nodeOf = (number: string) => graph.nodes.find((n) => n.number === number)!;
    expect(graph.branches.map((b) => [b.id, b.anchorNodeId])).toEqual([
      ["kid", nodeOf("1").id],
      ["grandchild", nodeOf("1.1").id],
    ]);
    expect(nodeOf("1.1.1").branchId).toBe("grandchild");
    expect(graph.summary.subagents).toBe(2);
  });

  test("compiles 350 events well under one second", () => {
    const events = Array.from({ length: 350 }, (_, i) => command(i + 1, `cd /tmp/x && grep -rn "a${i}" src | head`));
    const started = performance.now();
    const graph = compileGraph(baseSession, events);
    expect(performance.now() - started).toBeLessThan(500);
    expect(graph.nodes.length).toBe(350);
  });
});
