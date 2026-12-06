import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { TraceBus } from "../src/store/bus";
import { TraceStore } from "../src/store/sqlite";

describe("TraceStore & TraceBus", () => {
  test("creates sessions, appends sequenced events, lists sessions, and persists across reopen", () => {
    const dir = mkdtempSync(join(tmpdir(), "what-ai-do-store-"));
    const dbPath = join(dir, "traces.db");

    try {
      const store = new TraceStore(dbPath);
      const session = store.createSession({
        title: "Refactor auth",
        agentName: "pi",
        model: "claude-sonnet",
        workspaceRoot: "/tmp/sandbox",
        prompt: "Add token validation",
      });

      expect(session.id).toBeTruthy();
      expect(session.status).toBe("active");

      const e1 = store.appendEvent(session.id, {
        type: "thought",
        source: "pi-bridge",
        turnIndex: 1,
        payload: {
          summary: "Inspect auth module first",
          detail: "Inspect auth module first and check tests.",
          kind: "plan",
        },
      });
      const e2 = store.appendEvent(session.id, {
        type: "file_edit",
        source: "pi-bridge",
        turnIndex: 1,
        toolCallId: "tc-1",
        payload: {
          path: "src/auth.ts",
          changeType: "modify",
          diffHunks: [],
          additions: 5,
          deletions: 2,
          contentHash: "hash-abc",
        },
      });

      expect(e1.seq).toBe(2); // seq 1 is auto-inserted session_start
      expect(e2.seq).toBe(3);

      const ended = store.endSession(session.id, {
        status: "completed",
        summary: "Auth updated and tested",
      });
      expect(ended?.status).toBe("completed");
      expect(ended?.filesEdited).toBe(1);
      expect(ended?.totalAdditions).toBe(5);
      expect(ended?.totalDeletions).toBe(2);

      store.close();

      const reopened = new TraceStore(dbPath);
      const sessions = reopened.listSessions();
      expect(sessions.length).toBe(1);
      expect(sessions[0].title).toBe("Refactor auth");
      const events = reopened.getSessionEvents(session.id);
      expect(events.map((e) => e.type)).toEqual([
        "session_start",
        "thought",
        "file_edit",
        "session_end",
      ]);
      reopened.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("deduplicates events by toolCallId and file_edit contentHash within 2s", () => {
    const store = new TraceStore(":memory:");
    const session = store.createSession({ title: "Dedupe test", agentName: "pi" });

    const first = store.appendEvent(session.id, {
      type: "file_edit",
      source: "pi-bridge",
      toolCallId: "call-42",
      timestamp: 10_000,
      payload: {
        path: "src/app.ts",
        changeType: "modify",
        diffHunks: [],
        additions: 3,
        deletions: 1,
        contentHash: "same-hash",
      },
    });

    const dupByToolCall = store.appendEvent(session.id, {
      type: "file_edit",
      source: "mcp",
      toolCallId: "call-42",
      timestamp: 10_200,
      payload: {
        path: "src/app.ts",
        changeType: "modify",
        diffHunks: [],
        additions: 3,
        deletions: 1,
        contentHash: "different-hash",
      },
    });

    const dupByWatcherHash = store.appendEvent(session.id, {
      type: "file_edit",
      source: "watcher",
      timestamp: 10_500,
      payload: {
        path: "src/app.ts",
        changeType: "modify",
        diffHunks: [],
        additions: 3,
        deletions: 1,
        contentHash: "same-hash",
      },
    });

    const laterEdit = store.appendEvent(session.id, {
      type: "file_edit",
      source: "watcher",
      timestamp: 15_000,
      payload: {
        path: "src/app.ts",
        changeType: "modify",
        diffHunks: [],
        additions: 1,
        deletions: 0,
        contentHash: "same-hash",
      },
    });

    expect(dupByToolCall.id).toBe(first.id);
    expect(dupByWatcherHash.id).toBe(first.id);
    expect(laterEdit.id).not.toBe(first.id);
    expect(store.getSessionEvents(session.id).length).toBe(3); // session_start + first + laterEdit
    store.close();
  });

  test("TraceBus publishes to session-specific and global subscribers and supports unsubscribe", () => {
    const bus = new TraceBus();
    const receivedSession: string[] = [];
    const receivedAll: string[] = [];

    const unsubSession = bus.subscribe("s1", (msg) => receivedSession.push(msg.kind));
    const unsubAll = bus.subscribeAll((msg) => receivedAll.push(msg.kind));

    bus.publish({ kind: "session_created", sessionId: "s1", data: { id: "s1" } });
    bus.publish({ kind: "event", sessionId: "s2", data: { id: "e1" } });

    expect(receivedSession).toEqual(["session_created"]);
    expect(receivedAll).toEqual(["session_created", "event"]);

    unsubSession();
    unsubAll();
    bus.publish({ kind: "event", sessionId: "s1", data: { id: "e2" } });
    expect(receivedSession).toEqual(["session_created"]);
    expect(receivedAll).toEqual(["session_created", "event"]);
  });
});
