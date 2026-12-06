import { describe, expect, test } from "bun:test";
import { compileGraph } from "../src/graph/compiler";
import { exportToExcalidraw } from "../src/graph/excalidraw";
import type { TraceEvent, TraceSession } from "../src/graph/types";

describe("exportToExcalidraw", () => {
  test("produces valid Excalidraw v2 JSON with shapes, bound text, and arrows", () => {
    const session: TraceSession = {
      id: "sess-ex",
      title: "Export test",
      agentName: "pi",
      status: "completed",
      createdAt: 1000,
      updatedAt: 2000,
      eventCount: 3,
      filesEdited: 1,
      totalAdditions: 4,
      totalDeletions: 1,
    };
    const events: TraceEvent[] = [
      {
        id: "e1",
        sessionId: "sess-ex",
        seq: 1,
        type: "session_start",
        source: "mcp",
        timestamp: 1000,
        payload: { title: "Export test", agentName: "pi" },
      },
      {
        id: "e2",
        sessionId: "sess-ex",
        seq: 2,
        type: "file_edit",
        source: "mcp",
        timestamp: 1500,
        payload: {
          path: "src/app.ts",
          changeType: "modify",
          diffHunks: [],
          additions: 4,
          deletions: 1,
        },
      },
      {
        id: "e3",
        sessionId: "sess-ex",
        seq: 3,
        type: "command",
        source: "mcp",
        timestamp: 1800,
        payload: { command: "bun test", exitCode: 0, status: "ok" },
      },
    ];

    const graph = compileGraph(session, events, "wrapped");
    const doc = exportToExcalidraw(graph);

    expect(doc.type).toBe("excalidraw");
    expect(doc.version).toBe(2);
    expect(doc.source).toBe("mcp-what-ai-do");
    expect(Array.isArray(doc.elements)).toBe(true);

    const shapes = doc.elements.filter((el) => el.type === "rectangle" || el.type === "ellipse");
    const texts = doc.elements.filter((el) => el.type === "text");
    const arrows = doc.elements.filter((el) => el.type === "arrow");

    expect(shapes.length).toBeGreaterThanOrEqual(graph.nodes.length);
    expect(texts.length).toBeGreaterThanOrEqual(graph.nodes.length);
    expect(arrows.length).toBe(graph.edges.length);

    // Every arrow references valid existing element IDs
    const elementIds = new Set(doc.elements.map((el) => el.id));
    for (const arrow of arrows) {
      expect(arrow.startBinding?.elementId).toBeTruthy();
      expect(arrow.endBinding?.elementId).toBeTruthy();
      expect(elementIds.has(arrow.startBinding!.elementId)).toBe(true);
      expect(elementIds.has(arrow.endBinding!.elementId)).toBe(true);
    }
  });
});
