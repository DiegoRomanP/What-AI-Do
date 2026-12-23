import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startHttpServer } from "../src/server/http";
import { TraceBus } from "../src/store/bus";
import { TraceStore } from "../src/store/sqlite";

const cleanups: Array<() => void> = [];

afterEach(() => {
  for (const cleanup of cleanups.splice(0)) cleanup();
});

describe("ingest contract", () => {
  test("keeps the agent description, redacted and bounded, on every action type", async () => {
    const root = mkdtempSync(join(tmpdir(), "wad-contract-"));
    const store = new TraceStore(join(root, "traces.db"));
    const server = startHttpServer({ store, bus: new TraceBus(), port: 0 });
    cleanups.push(() => {
      server.stop();
      store.close();
      rmSync(root, { recursive: true, force: true });
    });
    const types = ["command", "file_read", "file_edit", "explore", "tool_call", "subagent"];
    for (const type of types) {
      await fetch(`${server.url}/api/ingest`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          sessionId: "s",
          session: { title: "t", agentName: "a" },
          event: {
            type,
            source: "claude-hook",
            payload: { description: `sk-abcdefghijklmnopqrstuvwx ${"x".repeat(400)}` },
          },
        }),
      });
    }
    const described = store.getSessionEvents("s").filter((e) => e.type !== "session_start");
    expect(described.map((e) => e.type as string)).toEqual(types);
    for (const event of described) {
      const description = (event.payload as { description?: string }).description ?? "";
      expect(description).not.toContain("abcdefghijklmnop");
      expect(description.length).toBeGreaterThan(0);
      expect(description.length).toBeLessThanOrEqual(200);
    }
  });
});
