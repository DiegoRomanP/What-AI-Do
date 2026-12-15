import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { compileGraph } from "../src/graph/compiler";
import type { TraceEvent, TraceSession } from "../src/graph/types";
import { startHttpServer } from "../src/server/http";
import { TraceBus } from "../src/store/bus";
import { TraceStore } from "../src/store/sqlite";

function makeEvent(
  sessionId: string,
  seq: number,
  type: TraceEvent["type"],
  payload: Record<string, unknown>,
  extra: Partial<TraceEvent> = {},
): TraceEvent {
  return {
    id: `${sessionId}-e${seq}`,
    sessionId,
    seq,
    type,
    source: "pi-bridge",
    timestamp: 1000 + seq * 100,
    payload: payload as never,
    ...extra,
  };
}

function makeParentEvents(): TraceEvent[] {
  return [
    makeEvent("parent-1", 1, "session_start", { title: "Parent", agentName: "pi" }),
    makeEvent("parent-1", 2, "explore", { path: "src", action: "list", entries: ["a.ts"] }),
    makeEvent(
      "parent-1",
      3,
      "subagent",
      { agentName: "explorer", task: "Inspect repo", status: "ok", runId: "run-1" },
      { toolCallId: "spawn-1" },
    ),
    makeEvent("parent-1", 4, "command", { command: "bun test", exitCode: 0, status: "ok" }),
    makeEvent("parent-1", 5, "session_end", { status: "completed" }),
  ];
}

function makeChildEvents(): TraceEvent[] {
  return [
    makeEvent("child-1", 1, "session_start", { title: "Subagent", agentName: "pi-subagent" }),
    makeEvent("child-1", 2, "file_read", { path: "src/a.ts", lineStart: 1, lineEnd: 20 }),
    makeEvent("child-1", 3, "file_edit", {
      path: "src/a.ts",
      changeType: "modify",
      diffHunks: [],
      additions: 2,
      deletions: 1,
    }),
    makeEvent("child-1", 4, "thought", { summary: "Found bug", detail: "Fix it" }),
    makeEvent("child-1", 5, "session_end", { status: "completed" }),
  ];
}

const parentSession: TraceSession = {
  id: "parent-1",
  title: "Parent",
  agentName: "pi",
  status: "active",
  createdAt: 1000,
  updatedAt: 5000,
  eventCount: 5,
  filesEdited: 0,
  totalAdditions: 0,
  totalDeletions: 0,
};

const childSession: TraceSession = {
  id: "child-1",
  title: "Subagent · repo",
  agentName: "pi-subagent",
  prompt: "Inspect repo",
  status: "completed",
  createdAt: 1200,
  updatedAt: 1600,
  eventCount: 5,
  filesEdited: 1,
  totalAdditions: 2,
  totalDeletions: 1,
  parentSessionId: "parent-1",
  runId: "run-1",
  agentType: "subagent",
  originToolCallId: "spawn-1",
};

describe("Subagent session linking (store + API + compiler)", () => {
  test("store resolves child sessions by runId both before and after the spawn event", () => {
    const store = new TraceStore(":memory:");
    try {
      store.createSession({ id: "parent-1", title: "Parent", agentName: "pi", runId: undefined });

      // Parent spawn event arrives first, child registers afterwards
      store.appendEvent("parent-1", {
        type: "subagent",
        source: "pi-bridge",
        toolCallId: "call-late",
        payload: { agentName: "explorer", task: "Map repo", status: "running", runId: "run-late" },
      });
      const lateChild = store.createSession({
        id: "child-late",
        title: "Subagent · late",
        agentName: "pi-subagent",
        parentSessionId: "parent-1",
        runId: "run-late",
        agentType: "subagent",
      });
      expect(lateChild.parentSessionId).toBe("parent-1");
      expect(lateChild.runId).toBe("run-late");
      expect(lateChild.agentType).toBe("subagent");
      expect(lateChild.originToolCallId).toBe("call-late");

      // Child registers first, spawn event arrives later (late binding)
      const earlyChild = store.createSession({
        id: "child-early",
        title: "Subagent · early",
        agentName: "pi-subagent",
        parentSessionId: "parent-1",
        runId: "run-early",
      });
      expect(earlyChild.originToolCallId).toBeUndefined();
      store.appendEvent("parent-1", {
        type: "subagent",
        source: "pi-bridge",
        toolCallId: "call-early",
        payload: { agentName: "fixer", task: "Fix", status: "running", runId: "run-early" },
      });
      expect(store.getSession("child-early")?.originToolCallId).toBe("call-early");

      // Explicit resolve-link is idempotent
      const linked = store.linkChildSessions("parent-1", "run-early", "call-override");
      expect(linked).toBe(0);
      expect(store.getSession("child-early")?.originToolCallId).toBe("call-early");

      // Unrelated child stays unlinked
      store.createSession({
        id: "child-orphan",
        title: "Orphan",
        agentName: "pi-subagent",
        parentSessionId: "parent-1",
        runId: "run-missing",
      });
      expect(store.getSession("child-orphan")?.originToolCallId).toBeUndefined();

      expect(store.listChildSessions("parent-1").map((s) => s.id).sort()).toEqual([
        "child-early",
        "child-late",
        "child-orphan",
      ]);
    } finally {
      store.close();
    }
  });

  test("reopening a persisted database keeps subagent columns and child links", () => {
    const dir = mkdtempSync(join(tmpdir(), "what-ai-do-subagent-db-"));
    const dbPath = join(dir, "traces.db");
    try {
      const first = new TraceStore(dbPath);
      first.createSession({ id: "p", title: "P", agentName: "pi" });
      first.appendEvent("p", {
        type: "subagent",
        source: "pi-bridge",
        toolCallId: "call-1",
        payload: { agentName: "explorer", task: "Scan", status: "ok", runId: "run-1" },
      });
      first.createSession({
        id: "c",
        title: "Subagent",
        agentName: "pi-subagent",
        parentSessionId: "p",
        runId: "run-1",
      });
      first.close();

      const second = new TraceStore(dbPath);
      try {
        const child = second.getSession("c");
        expect(child?.parentSessionId).toBe("p");
        expect(child?.originToolCallId).toBe("call-1");
        expect(second.listChildSessions("p").map((s) => s.id)).toEqual(["c"]);
      } finally {
        second.close();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("compiler renders a subagent branch anchored to the spawn event", () => {
    const parentEvents = makeParentEvents();
    const childEvents = makeChildEvents();

    const graph = compileGraph(parentSession, parentEvents, "wrapped", [
      { session: childSession, events: childEvents },
    ]);

    // Root nodes: start, explore, subagent, command, end = 5; child nodes: read, edit, thought = 3
    const rootNodes = graph.nodes.filter((n) => !n.branchId);
    const branchNodes = graph.nodes.filter((n) => n.branchId === "child-1");
    expect(rootNodes.length).toBe(5);
    expect(branchNodes.length).toBe(3);
    expect(branchNodes.every((n) => n.sessionId === "child-1")).toBe(true);
    expect(branchNodes.every((n) => n.agentName === "pi-subagent")).toBe(true);
    expect(branchNodes.some((n) => n.type === "session_start" || n.type === "session_end")).toBe(
      false,
    );

    expect(graph.branches.length).toBe(1);
    const branch = graph.branches[0];
    const spawnNode = rootNodes.find((n) => n.type === "subagent")!;
    expect(branch.id).toBe("child-1");
    expect(branch.anchorNodeId).toBe(spawnNode.id);
    expect(branch.agentName).toBe("pi-subagent");
    expect(branch.task).toBe("Inspect repo");
    expect(branch.status).toBe("ok");
    expect(branch.runId).toBe("run-1");
    expect(branch.nodeIds).toEqual(branchNodes.map((n) => n.id));

    // Branch edge links the spawn node to the first child node
    const branchEdge = graph.edges.find((e) => e.kind === "branch");
    expect(branchEdge).toBeDefined();
    expect(branchEdge?.from).toBe(spawnNode.id);
    expect(branchEdge?.to).toBe(branch.nodeIds[0]);
    expect(branchEdge?.dashed).toBe(true);

    // Root sequence edges stay inside root; child positions sit below the root graph
    const rootIds = new Set(rootNodes.map((n) => n.id));
    const seqRoot = graph.edges.filter(
      (e) => e.kind === "sequence" && rootIds.has(e.from) && rootIds.has(e.to),
    );
    expect(seqRoot.length).toBe(rootNodes.length - 1);
    const rootBottom = Math.max(...rootNodes.map((n) => n.y + n.height));
    expect(Math.min(...branchNodes.map((n) => n.y))).toBeGreaterThan(rootBottom);

    // Branch frame encloses its nodes and canvas bounds include it
    expect(branch.x).toBeLessThan(Math.min(...branchNodes.map((n) => n.x)));
    expect(branch.y).toBeLessThan(Math.min(...branchNodes.map((n) => n.y)));
    expect(branch.x + branch.width).toBeGreaterThan(
      Math.max(...branchNodes.map((n) => n.x + n.width)),
    );
    expect(graph.bounds.height).toBeGreaterThanOrEqual(branch.y + branch.height);

    // Summary aggregates child work
    expect(graph.summary.subagents).toBe(1);
    expect(graph.summary.totalEvents).toBe(parentEvents.length + childEvents.length);
    expect(graph.summary.filesRead).toBe(1);
    expect(graph.summary.filesEdited).toBe(1);
    expect(graph.summary.totalAdditions).toBe(2);
    expect(graph.summary.totalDeletions).toBe(1);
  });

  test("compiler falls back to nearest subagent node when originToolCallId is missing", () => {
    const parentEvents = makeParentEvents();
    const fallbackChild: TraceSession = {
      ...childSession,
      id: "child-fallback",
      originToolCallId: undefined,
      runId: undefined,
      createdAt: 1300,
    };
    const graph = compileGraph(parentSession, parentEvents, "wrapped", [
      { session: fallbackChild, events: makeChildEvents() },
    ]);
    const spawnNode = graph.nodes.find((n) => n.type === "subagent")!;
    expect(graph.branches[0].anchorNodeId).toBe(spawnNode.id);
    expect(graph.branches[0].status).toBe("ok");
  });

  test("compiler keeps an empty branch for a child with only lifecycle events", () => {
    const graph = compileGraph(parentSession, makeParentEvents(), "wrapped", [
      {
        session: { ...childSession, id: "child-empty", status: "active" },
        events: [
          makeEvent("child-empty", 1, "session_start", {
            title: "Subagent",
            agentName: "pi-subagent",
          }),
        ],
      },
    ]);
    expect(graph.branches.length).toBe(1);
    expect(graph.branches[0].nodeIds).toEqual([]);
    expect(graph.branches[0].status).toBe("running");
    expect(graph.nodes.some((n) => n.branchId === "child-empty")).toBe(false);
  });

  test("child session activity refreshes an SSE stream subscribed to its parent", async () => {
    const store = new TraceStore(":memory:");
    const bus = new TraceBus();
    const srv = startHttpServer({ store, bus, port: 0, host: "127.0.0.1" });
    try {
      await fetch(`${srv.url}/api/sessions`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ id: "p1", title: "Parent", agentName: "pi" }),
      });
      await fetch(`${srv.url}/api/sessions`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          id: "c1",
          title: "Subagent",
          agentName: "pi-subagent",
          parentSessionId: "p1",
          source: "pi-bridge-child",
        }),
      });

      const res = await fetch(`${srv.url}/api/sessions/p1/stream`);
      expect(res.status).toBe(200);
      const reader = res.body!.getReader();
      const decoder = new TextDecoder();
      // Drain the initial `: connected` comment frame.
      await reader.read();

      const ingest = fetch(`${srv.url}/api/ingest`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          sessionId: "c1",
          event: {
            type: "file_read",
            source: "pi-bridge-child",
            payload: { path: "src/a.ts", lineStart: 1, lineEnd: 5 },
          },
        }),
      });

      let accumulated = "";
      const deadline = Date.now() + 1500;
      while (!accumulated.includes("event: trace") && Date.now() < deadline) {
        const chunk = await Promise.race([
          reader.read(),
          new Promise<null>((resolve) => setTimeout(() => resolve(null), 250)),
        ]);
        if (chunk && !chunk.done) accumulated += decoder.decode(chunk.value, { stream: true });
      }
      expect(accumulated).toContain("event: trace");
      expect(accumulated).toContain("file_read");

      await ingest;
      await reader.cancel().catch(() => undefined);
    } finally {
      srv.stop();
      store.close();
    }
  });

  test("HTTP API links child sessions and serves child-enriched graphs", async () => {
    const store = new TraceStore(":memory:");
    const bus = new TraceBus();
    const srv = startHttpServer({ store, bus, port: 0, host: "127.0.0.1" });
    try {
      // Parent session
      const parentRes = await fetch(`${srv.url}/api/sessions`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ id: "p1", title: "Parent", agentName: "pi" }),
      });
      expect(parentRes.status).toBe(201);

      // Parent spawn event
      const spawnRes = await fetch(`${srv.url}/api/ingest`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          sessionId: "p1",
          event: {
            type: "subagent",
            source: "pi-bridge",
            toolCallId: "spawn-1",
            payload: { agentName: "explorer", task: "Scan repo", status: "ok", runId: "run-9" },
          },
        }),
      });
      expect(spawnRes.status).toBe(200);

      // Child session registers after the spawn event
      const childRes = await fetch(`${srv.url}/api/sessions`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          id: "c1",
          title: "Subagent · repo",
          agentName: "pi-subagent",
          parentSessionId: "p1",
          runId: "run-9",
          agentType: "subagent",
          source: "pi-bridge-child",
        }),
      });
      expect(childRes.status).toBe(201);
      const child = (await childRes.json()) as { originToolCallId?: string; parentSessionId?: string };
      expect(child.parentSessionId).toBe("p1");
      expect(child.originToolCallId).toBe("spawn-1");

      // Child ingests a file read
      const readRes = await fetch(`${srv.url}/api/ingest`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          sessionId: "c1",
          event: {
            type: "file_read",
            source: "pi-bridge-child",
            toolCallId: "child-read-1",
            payload: { path: "src/a.ts", lineStart: 1, lineEnd: 10 },
          },
        }),
      });
      expect(readRes.status).toBe(200);

      // Child registered BEFORE the parent spawn event resolves via late binding
      const earlyChildRes = await fetch(`${srv.url}/api/sessions`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          id: "c2",
          title: "Subagent · early",
          agentName: "pi-subagent",
          parentSessionId: "p1",
          runId: "run-10",
          source: "pi-bridge-child",
        }),
      });
      expect(earlyChildRes.status).toBe(201);
      await fetch(`${srv.url}/api/ingest`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          sessionId: "p1",
          event: {
            type: "subagent",
            source: "pi-bridge",
            toolCallId: "spawn-2",
            payload: { agentName: "fixer", task: "Fix bug", status: "ok", runId: "run-10" },
          },
        }),
      });

      // Explicit resolve-link remains available for late/manual correlation
      const c3 = await fetch(`${srv.url}/api/sessions`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          id: "c3",
          title: "Subagent · manual",
          agentName: "pi-subagent",
          parentSessionId: "p1",
          runId: "run-manual",
          source: "pi-bridge-child",
        }),
      });
      expect(c3.status).toBe(201);
      await fetch(`${srv.url}/api/ingest`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          sessionId: "p1",
          event: {
            type: "tool_call",
            source: "pi-bridge",
            toolCallId: "manual-spawn",
            payload: { toolName: "subagent_spawn", status: "ok" },
          },
        }),
      });
      const resolveRes = await fetch(`${srv.url}/api/sessions/p1/resolve-link`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ runId: "run-manual", toolCallId: "manual-spawn" }),
      });
      expect(resolveRes.status).toBe(200);
      expect((await resolveRes.json()) as { ok: boolean; updated: number }).toEqual({
        ok: true,
        updated: 1,
      });

      const childrenRes = await fetch(`${srv.url}/api/sessions/p1/children`);
      const children = (await childrenRes.json()) as {
        sessions: Array<{ id: string; originToolCallId?: string }>;
      };
      expect(children.sessions.map((s) => s.id).sort()).toEqual(["c1", "c2", "c3"]);
      const byId = new Map(children.sessions.map((s) => [s.id, s]));
      expect(byId.get("c2")?.originToolCallId).toBe("spawn-2");
      expect(byId.get("c3")?.originToolCallId).toBe("manual-spawn");

      const graphRes = await fetch(`${srv.url}/api/sessions/p1/graph?layout=wrapped`);
      expect(graphRes.status).toBe(200);
      const graph = (await graphRes.json()) as {
        branches: Array<{ id: string; anchorNodeId: string; nodeIds: string[] }>;
        nodes: Array<{ type: string; branchId?: string }>;
        summary: { subagents: number };
      };
      expect(graph.summary.subagents).toBe(3);
      expect(graph.branches.map((b) => b.id).sort()).toEqual(["c1", "c2", "c3"]);
      const c1Branch = graph.branches.find((b) => b.id === "c1")!;
      expect(c1Branch.nodeIds.length).toBe(1);
      expect(graph.nodes.some((n) => n.branchId === "c1" && n.type === "file_read")).toBe(true);
    } finally {
      srv.stop();
      store.close();
    }
  });
});
