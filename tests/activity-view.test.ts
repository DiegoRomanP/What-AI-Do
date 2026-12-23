import { describe, expect, test } from "bun:test";
import { compileActivity } from "../src/graph/activity";
import type { ActivityAction, SessionTree, TraceEvent } from "../src/graph/types";
import { branchFilter, formatDuration, groupRows, matchesFilter, statusLabel } from "../web/src/activity";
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
