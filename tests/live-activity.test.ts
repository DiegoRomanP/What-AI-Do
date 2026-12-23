import { Database } from "bun:sqlite";
import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { compileGraph } from "../src/graph/compiler";
import { ExternalChangeWatcher } from "../src/store/externalChanges";
import { TraceStore } from "../src/store/sqlite";
import { TraceBus } from "../src/store/bus";
import { startHttpServer } from "../src/server/http";
import { analyzeProcesses } from "../src/wad/analyzer";

const tempDirs: string[] = [];

function makeTempDb(): string {
  const dir = mkdtempSync(join(tmpdir(), "wad-live-"));
  tempDirs.push(dir);
  return join(dir, "traces.db");
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("live activity lifecycle", () => {
  test("running event is updated in place by finished event (same id, seq, timestamp)", () => {
    const store = new TraceStore(":memory:");
    const session = store.createSession({ title: "Test", agentName: "antigravity" });
    const start = store.appendEvent(session.id, {
      type: "command",
      source: "antigravity-hook",
      toolCallId: "call-1",
      state: "running",
      timestamp: 1000,
      payload: { command: "echo hi", status: "ok" },
    });
    expect(start.state).toBe("running");
    expect(store.getSession(session.id)?.eventCount).toBe(2);

    const end = store.appendEvent(session.id, {
      type: "command",
      source: "antigravity-hook",
      toolCallId: "call-1",
      timestamp: 5000,
      payload: { command: "echo hi", exitCode: 0, stdout: "hi", status: "ok" },
    });
    expect(end.id).toBe(start.id);
    expect(end.seq).toBe(start.seq);
    expect(end.timestamp).toBe(1000);
    expect(end.durationMs).toBe(4000);
    expect(end.state).toBeUndefined();
    expect(store.getSession(session.id)?.eventCount).toBe(2);
    expect(store.getSessionEvents(session.id).length).toBe(2);
    store.close();
  });

  test("running event arriving after finished event is discarded (M5)", () => {
    const store = new TraceStore(":memory:");
    const session = store.createSession({ title: "Test", agentName: "claude-code" });
    const finished = store.appendEvent(session.id, {
      type: "command",
      source: "claude-hook",
      toolCallId: "call-ooo",
      timestamp: 5000,
      payload: { command: "ls", exitCode: 0, stdout: "a.ts", status: "ok" },
    });
    const lateStart = store.appendEvent(session.id, {
      type: "command",
      source: "claude-hook",
      toolCallId: "call-ooo",
      state: "running",
      timestamp: 1000,
      payload: { command: "ls", status: "ok" },
    });
    expect(lateStart.id).toBe(finished.id);
    expect(lateStart.state).toBeUndefined();
    expect(store.getSessionEvents(session.id).length).toBe(2);
    store.close();
  });

  test("file_edit counters only increment when finishing (M6)", () => {
    const store = new TraceStore(":memory:");
    const session = store.createSession({ title: "Test", agentName: "antigravity" });
    store.appendEvent(session.id, {
      type: "file_edit",
      source: "antigravity-hook",
      toolCallId: "edit-1",
      state: "running",
      timestamp: 1000,
      payload: { path: "a.ts", changeType: "modify", diffHunks: [], additions: 0, deletions: 0 },
    });
    expect(store.getSession(session.id)?.filesEdited).toBe(0);
    store.appendEvent(session.id, {
      type: "file_edit",
      source: "antigravity-hook",
      toolCallId: "edit-1",
      timestamp: 2000,
      payload: { path: "a.ts", changeType: "modify", diffHunks: [], additions: 10, deletions: 3 },
    });
    const after = store.getSession(session.id)!;
    expect(after.filesEdited).toBe(1);
    expect(after.totalAdditions).toBe(10);
    expect(after.totalDeletions).toBe(3);
    store.close();
  });

  test("watcher contentHash deduplication removes running event and keeps existing", () => {
    const store = new TraceStore(":memory:");
    const session = store.createSession({ title: "Test", agentName: "claude-code" });
    const watcherEvent = store.appendEvent(session.id, {
      type: "file_edit",
      source: "watcher",
      timestamp: 1500,
      payload: {
        path: "a.ts",
        changeType: "modify",
        diffHunks: [],
        additions: 2,
        deletions: 1,
        contentHash: "hash-abc",
      },
    });
    store.appendEvent(session.id, {
      type: "file_edit",
      source: "claude-hook",
      toolCallId: "edit-hash",
      state: "running",
      timestamp: 1000,
      payload: { path: "a.ts", changeType: "modify", diffHunks: [], additions: 0, deletions: 0 },
    });
    expect(store.getSession(session.id)?.eventCount).toBe(3);
    const resolved = store.appendEvent(session.id, {
      type: "file_edit",
      source: "claude-hook",
      toolCallId: "edit-hash",
      timestamp: 1800,
      payload: {
        path: "a.ts",
        changeType: "modify",
        diffHunks: [],
        additions: 2,
        deletions: 1,
        contentHash: "hash-abc",
      },
    });
    expect(resolved.id).toBe(watcherEvent.id);
    expect(store.getSession(session.id)?.eventCount).toBe(2);
    expect(store.getSessionEvents(session.id).length).toBe(2);
    store.close();
  });

  test("interruptRunningEvents and endSession leave 0 running events (M3)", () => {
    const store = new TraceStore(":memory:");
    const session = store.createSession({ title: "Test", agentName: "antigravity" });
    store.appendEvent(session.id, {
      type: "command",
      source: "antigravity-hook",
      toolCallId: "r1",
      state: "running",
      payload: { command: "sleep 5", status: "ok" },
    });
    store.endSession(session.id, { status: "completed" }, "antigravity-hook");
    const events = store.getSessionEvents(session.id);
    expect(events.filter((e) => e.state === "running").length).toBe(0);
    expect(events.find((e) => e.toolCallId === "r1")?.state).toBe("interrupted");
    store.close();
  });

  test("a result arriving after the session ended completes its call without reopening it", () => {
    const store = new TraceStore(":memory:");
    const session = store.createSession({ title: "Test", agentName: "claude-code" });
    const call = { type: "tool_call", source: "claude-hook-child", toolCallId: "back" } as const;
    store.appendEvent(session.id, {
      ...call,
      state: "running",
      timestamp: 1000,
      payload: { toolName: "SubagentHandback", status: "ok" },
    });
    store.endSession(session.id, { status: "completed" }, "claude-hook-child", 1100);

    store.appendEvent(session.id, {
      ...call,
      timestamp: 1200,
      payload: { toolName: "SubagentHandback", status: "ok", resultPreview: "entregado" },
    });

    const event = store.getSessionEvents(session.id).find((e) => e.toolCallId === "back");
    expect(event?.state).toBeUndefined();
    expect(event?.durationMs).toBe(200);
    expect(event?.payload).toMatchObject({ resultPreview: "entregado" });
    expect(store.getSession(session.id)).toMatchObject({ status: "completed", endedAt: 1100 });
    store.close();
  });

  test("legacy DB without state column migrates additively and preserves rows (M7)", () => {
    const dbPath = makeTempDb();
    const raw = new Database(dbPath, { create: true });
    raw.run(`
      CREATE TABLE sessions (
        id TEXT PRIMARY KEY,
        title TEXT NOT NULL,
        agent_name TEXT NOT NULL,
        model TEXT,
        workspace_root TEXT,
        prompt TEXT,
        status TEXT NOT NULL DEFAULT 'active',
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        ended_at INTEGER,
        summary TEXT,
        event_count INTEGER NOT NULL DEFAULT 0,
        files_edited INTEGER NOT NULL DEFAULT 0,
        total_additions INTEGER NOT NULL DEFAULT 0,
        total_deletions INTEGER NOT NULL DEFAULT 0
      );
      CREATE TABLE events (
        id TEXT PRIMARY KEY,
        session_id TEXT NOT NULL,
        seq INTEGER NOT NULL,
        type TEXT NOT NULL,
        source TEXT NOT NULL,
        turn_index INTEGER,
        tool_call_id TEXT,
        parent_tool_call_id TEXT,
        timestamp INTEGER NOT NULL,
        duration_ms INTEGER,
        content_hash TEXT,
        payload_json TEXT NOT NULL
      );
    `);
    raw
      .query(
        "INSERT INTO sessions (id, title, agent_name, status, created_at, updated_at, event_count) VALUES ('s1', 'Legacy', 'antigravity', 'completed', 100, 200, 1)",
      )
      .run();
    raw
      .query(
        "INSERT INTO events (id, session_id, seq, type, source, timestamp, payload_json) VALUES ('e1', 's1', 1, 'command', 'antigravity-hook', 150, '{\"command\":\"pwd\",\"status\":\"ok\"}')",
      )
      .run();
    raw.close();

    const store = new TraceStore(dbPath);
    const events = store.getSessionEvents("s1");
    expect(events.length).toBe(1);
    expect(events[0].id).toBe("e1");
    expect(events[0].state).toBeUndefined();
    store.close();
  });

  test("ExternalChangeWatcher only runs while clients are attached (M4)", async () => {
    let version = 1;
    let changes = 0;
    const watcher = new ExternalChangeWatcher({
      getVersion: () => version,
      onChange: () => {
        changes += 1;
      },
      intervalMs: 25,
    });
    expect(watcher.isRunning()).toBe(false);
    const detach = watcher.attach();
    expect(watcher.isRunning()).toBe(true);
    version = 2;
    await new Promise((r) => setTimeout(r, 60));
    expect(changes).toBe(1);
    detach();
    expect(watcher.isRunning()).toBe(false);
  });

  test("compiler preserves state and analyzer ignores running/interrupted events", () => {
    const store = new TraceStore(":memory:");
    const session = store.createSession({ title: "Test", agentName: "antigravity" });
    store.appendEvent(session.id, {
      type: "command",
      source: "antigravity-hook",
      toolCallId: "run-1",
      state: "running",
      payload: { command: "bun test", status: "ok" },
    });
    const events = store.getSessionEvents(session.id);
    const graph = compileGraph(session, events, "wrapped");
    const cmdNode = graph.nodes.find((n) => n.type === "command");
    expect(cmdNode?.state).toBe("running");

    const report = analyzeProcesses({ store, sessionId: session.id, includeHooksLog: false });
    expect(report.metrics.totalEvents).toBe(1);
    store.close();
  });

  test("ingest skips running event without toolCallId and redacts secrets (M9)", async () => {
    const store = new TraceStore(":memory:");
    const bus = new TraceBus();
    const server = startHttpServer({ store, bus, port: 0, host: "127.0.0.1" });
    try {
      const skippedRes = await fetch(`${server.url}/api/ingest`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          sessionId: "s-skip",
          event: {
            type: "command",
            source: "antigravity-hook",
            state: "running",
            payload: { command: "echo hi", status: "ok" },
          },
        }),
      });
      const skippedBody = (await skippedRes.json()) as { skipped?: boolean };
      expect(skippedBody.skipped).toBe(true);

      await fetch(`${server.url}/api/ingest`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          sessionId: "s-redact",
          event: {
            type: "command",
            source: "antigravity-hook",
            toolCallId: "c-sec",
            state: "running",
            payload: { command: "export API_KEY=sk-1234567890abcdef1234567890", status: "ok" },
          },
        }),
      });
      const ev = store.getSessionEvents("s-redact").find((e) => e.toolCallId === "c-sec");
      expect(ev?.state).toBe("running");
      expect(JSON.stringify(ev?.payload)).not.toContain("sk-1234567890abcdef1234567890");
    } finally {
      server.stop();
      store.close();
    }
  });
});
