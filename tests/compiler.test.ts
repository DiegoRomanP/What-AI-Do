import { describe, expect, test } from "bun:test";
import { compileGraph } from "../src/graph/compiler";
import type { TraceEvent, TraceSession } from "../src/graph/types";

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
