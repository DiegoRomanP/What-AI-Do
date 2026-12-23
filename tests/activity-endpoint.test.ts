import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import type { ActivityAction, ActivityTree, CompiledGraph, TraceSession } from "../src/graph/types";
import { startHttpServer } from "../src/server/http";
import { TraceBus } from "../src/store/bus";
import { TraceStore } from "../src/store/sqlite";

function seedChain(store: TraceStore): void {
  const make = (id: string, parentSessionId?: string, runId?: string) =>
    store.createSession({
      id,
      title: id,
      agentName: id,
      source: "claude-hook",
      ...(parentSessionId ? { parentSessionId, runId } : {}),
    });
  const spawn = (id: string, runId: string) =>
    store.appendEvent(id, {
      type: "subagent",
      source: "claude-hook",
      toolCallId: `call-${runId}`,
      payload: { agentName: runId, task: `task ${runId}`, status: "ok", runId },
    });

  make("root");
  spawn("root", "child");
  make("child", "root", "child");
  spawn("child", "grandchild");
  make("grandchild", "child", "grandchild");
  store.appendEvent("grandchild", {
    type: "file_read",
    source: "antigravity-hook",
    payload: { path: "src/deep.ts" },
  });
}

const flatten = (tree: ActivityTree["groups"]): ActivityAction[] =>
  tree.flatMap((group) =>
    group.actions.flatMap((action) => [action, ...flatten(action.subagent?.groups ?? [])]),
  );

describe("activity endpoint and descendant tree", () => {
  const store = new TraceStore(":memory:");
  let server: ReturnType<typeof startHttpServer>;

  beforeAll(() => {
    seedChain(store);
    server = startHttpServer({ store, bus: new TraceBus(), port: 0, host: "127.0.0.1" });
  });
  afterAll(() => {
    server.stop();
    store.close();
  });

  test("serves numbered actions for every level", async () => {
    const res = await fetch(`${server.url}/api/sessions/root/activity`);
    expect(res.status).toBe(200);
    const tree = (await res.json()) as ActivityTree;
    expect(flatten(tree.groups).map((a) => a.number)).toEqual(["1", "1.1", "1.1.1"]);
  });

  test("answers 404 for an unknown session", async () => {
    const res = await fetch(`${server.url}/api/sessions/nope/activity`);
    expect(res.status).toBe(404);
  });

  test("graph and export include grandchild events", async () => {
    const graph = (await (await fetch(`${server.url}/api/sessions/root/graph`)).json()) as CompiledGraph;
    expect(graph.nodes.map((n) => n.number)).toContain("1.1.1");
    const exported = await (await fetch(`${server.url}/api/sessions/root/export.excalidraw`)).text();
    expect(exported).toContain("1.1.1");
  });

  test("lists the harness that produced each session", async () => {
    const body = (await (await fetch(`${server.url}/api/sessions`)).json()) as {
      sessions: Array<TraceSession & { harness?: string }>;
    };
    expect(body.sessions.find((s) => s.id === "root")?.harness).toBe("claude");
  });

  test("terminates when parent links form a cycle", () => {
    const looped = new TraceStore(":memory:");
    looped.createSession({ id: "a", title: "a", agentName: "a", parentSessionId: "b", runId: "a" });
    looped.createSession({ id: "b", title: "b", agentName: "b", parentSessionId: "a", runId: "b" });
    const tree = looped.getSessionTree("a");
    expect(tree?.children.map((c) => c.session.id)).toEqual(["b"]);
    expect(tree?.children[0].children).toEqual([]);
    expect(looped.getSessionTree("nope")).toBeNull();
    looped.close();
  });
});
