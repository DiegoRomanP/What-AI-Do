import { describe, expect, test } from "bun:test";
import { compileActivity } from "../src/graph/activity";
import type { ActivityAction, CompiledGraph, GraphNode, SessionTree, TraceEvent } from "../src/graph/types";
import { branchFilter, formatDuration, groupRows, matchesFilter, statusLabel } from "../web/src/activity";
import { nodeLabel, visibleGraph } from "../web/src/canvas";
import { targetFromNode } from "../web/src/inspector";
import { harnessName, harnessLogoUrl } from "../web/src/harnessLogo";

function action(number: string, extra: Partial<ActivityAction> = {}): ActivityAction {
  return {
    category: "explore",
    sentence: `acción ${number}`,
    number,
    sessionId: "s",
    primaryEventId: `e${number}`,
    eventIds: [`e${number}`],
    status: "ok",
    timestamp: 0,
    ...extra,
  };
}

describe("activity rows", () => {
  test("shows everything inside a subagent that matches the filter itself", () => {
    expect(branchFilter(action("1", { category: "delegate" }), "delegate")).toBe("all");
    expect(branchFilter(action("1", { category: "delegate" }), "edit")).toBe("edit");
    expect(branchFilter(action("1", { category: "delegate" }), "all")).toBe("all");
  });

  test("groups three or more consecutive reads keeping their numbers", () => {
    const rows = groupRows([
      action("1", { category: "edit" }),
      action("2", { path: "src/a.ts" }),
      action("3", { path: "src/b.ts" }),
      action("4", { path: "src/util/c.ts" }),
      action("5", { category: "edit" }),
      action("6"),
      action("7"),
    ]);
    expect(rows.map((r) => r.kind)).toEqual(["action", "cluster", "action", "action", "action"]);
    const cluster = rows[1] as Extract<(typeof rows)[number], { kind: "cluster" }>;
    expect(cluster.label).toBe("2–4");
    expect(cluster.sentence).toBe("Exploró 3 archivos de src/");
    expect(cluster.actions.map((a) => a.number)).toEqual(["2", "3", "4"]);
  });

  test("counts actions when some have no path and never groups subagents", () => {
    const sub = { name: "n", status: "completed" as const, updatedAt: 0, groups: [] };
    const rows = groupRows([action("1"), action("2"), action("3")]);
    expect((rows[0] as { sentence: string }).sentence).toBe("Exploró el proyecto: 3 acciones");
    expect(groupRows([action("1"), action("2", { subagent: sub }), action("3")]).length).toBe(3);
  });

  test("keeps a subagent row when something inside it matches the filter", () => {
    const parent = action("1", {
      category: "delegate",
      subagent: {
        name: "n",
        status: "completed",
        updatedAt: 0,
        groups: [{ actions: [action("1.1", { category: "verify" })] }],
      },
    });
    expect(matchesFilter(parent, "verify")).toBe(true);
    expect(matchesFilter(parent, "delegate")).toBe(true);
    expect(matchesFilter(parent, "edit")).toBe(false);
    expect(matchesFilter(parent, "all")).toBe(true);
  });

  test("formats durations in Spanish", () => {
    expect(formatDuration(40)).toBe("40 ms");
    expect(formatDuration(3500)).toBe("3,5 s");
    expect(formatDuration(125_000)).toBe("2 min");
    expect(formatDuration(undefined)).toBe("");
  });

  test("shows an active session without events for five minutes as inactive", () => {
    expect(statusLabel("active", 0, 4 * 60_000)).toBe("En vivo");
    expect(statusLabel("active", 0, 5 * 60_000)).toBe("Inactiva");
    expect(statusLabel("completed", 0, 60 * 60_000)).toBe("Completada");
    expect(statusLabel("failed", 0, 0)).toBe("Fallida");
    expect(statusLabel("stopped", 0, 0)).toBe("Detenida");
  });
});

describe("harness logos", () => {
  test("has a distinct logo for the five harnesses and a neutral one otherwise", () => {
    const ids = ["claude", "codex", "antigravity", "opencode", "pi"] as const;
    const urls = [...ids.map((id) => harnessLogoUrl(id)), harnessLogoUrl(undefined)];
    expect(new Set(urls).size).toBe(6);
    expect(urls.every((u) => u.startsWith("data:image/svg+xml,"))).toBe(true);
    expect(ids.map((id) => harnessName(id))).toEqual(["Claude Code", "Codex", "Antigravity", "OpenCode", "Pi"]);
    expect(harnessName(undefined)).toBe("Agente");
  });
});

describe("activity paths", () => {
  test("keeps the path of reads and explorations", () => {
    const event = {
      id: "e1",
      sessionId: "s",
      seq: 1,
      type: "file_read",
      source: "claude-hook",
      timestamp: 1,
      payload: { path: "src/a.ts" },
    } as TraceEvent;
    const tree: SessionTree = {
      session: {
        id: "s",
        title: "s",
        agentName: "a",
        status: "active",
        createdAt: 1,
        updatedAt: 1,
        eventCount: 1,
        filesEdited: 0,
        totalAdditions: 0,
        totalDeletions: 0,
      },
      events: [event],
      children: [],
    };
    expect(compileActivity(tree).groups[0].actions[0].path).toBe("src/a.ts");
  });
});

describe("inspector target from the graph", () => {
  const node: GraphNode = {
    id: "n",
    eventIds: ["e1"],
    primaryEventId: "e1",
    seq: 1,
    stepNumber: 1,
    type: "subagent",
    source: "claude-hook",
    title: "Delegó en un subagente",
    timestamp: 1000,
    badgeCount: 1,
    x: 0,
    y: 0,
    width: 0,
    height: 0,
    seed: 1,
  };

  test("carries the task and result of a subagent", () => {
    const subagent = { name: "a", task: "Revisar", result: "Listo", status: "completed" as const, updatedAt: 1, groups: [] };
    expect(targetFromNode(node, "root", action("1", { subagent })).subagent).toBe(subagent);
    expect(targetFromNode(node, "root", action("1")).subagent).toBeUndefined();
  });

  test("gives a request node no action number", () => {
    const request: GraphNode = { ...node, type: "thought" };
    expect(nodeLabel(request)).toBe("Petición");
    expect(targetFromNode(request, "root").number).toBe("");
    expect(nodeLabel({ ...node, number: "3", category: "edit" })).toBe("3 · Editar");
    expect(nodeLabel({ ...node, type: "session_start" })).toBe("inicio");
  });
});

describe("graph visibility", () => {
  const node = (id: string, y: number, branchId?: string) => ({ id, x: 0, y, width: 100, height: 80, branchId });
  const branch = (id: string, anchorNodeId: string, y: number, height: number, nodeIds: string[]) => ({
    id,
    anchorNodeId,
    x: 0,
    y,
    width: 1000,
    height,
    nodeIds,
  });
  const graph = {
    nodes: [node("r", 0), node("a1", 140, "a"), node("n1", 460, "n"), node("b1", 690, "b")],
    phases: [],
    branches: [
      branch("a", "r", 100, 300, ["a1"]),
      branch("n", "a1", 424, 200, ["n1"]),
      branch("b", "r", 648, 300, ["b1"]),
    ],
  } as unknown as CompiledGraph;

  test("folded subagents hide their nodes and close the gaps they leave", () => {
    const view = visibleGraph(graph, new Set(["a", "n", "b"]));
    expect(view.nodes.map((n) => n.id)).toEqual(["r"]);
    expect(view.branches.map((b) => [b.id, b.y, b.height])).toEqual([
      ["a", 100, 52],
      ["b", 176, 52],
    ]);
    expect(view.branches.map((b) => b.width)).toEqual([420, 420]);
    expect([view.width, view.height]).toEqual([420, 228]);
  });

  test("an unfolded subagent keeps its folded child right below it", () => {
    const view = visibleGraph(graph, new Set(["n", "b"]));
    expect(view.nodes.map((n) => n.id)).toEqual(["r", "a1"]);
    expect(view.branches.map((b) => [b.id, b.y])).toEqual([
      ["a", 100],
      ["n", 424],
      ["b", 500],
    ]);
  });

  test("visible nodes move up with the folded subagents above them", () => {
    const view = visibleGraph(graph, new Set(["a", "n"]));
    expect(view.nodes.map((n) => [n.id, n.y])).toEqual([
      ["r", 0],
      ["b1", 218],
    ]);
  });
});
