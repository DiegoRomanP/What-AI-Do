#!/usr/bin/env bun
import { Database } from "bun:sqlite";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { startHttpServer } from "../src/server/http";
import { TraceBus } from "../src/store/bus";
import { TraceStore } from "../src/store/sqlite";

const hookCliPath = resolve(import.meta.dir, "..", "adapters", "hook-cli.ts");
const tempDir = mkdtempSync(join(tmpdir(), "wad-antigravity-live-"));
const dbPath = join(tempDir, "traces.db");
const tokenFile = join(tempDir, "token");
const token = "temp-antigravity-token";
writeFileSync(tokenFile, `${token}\n`, { encoding: "utf8", mode: 0o600 });

function seedLegacySchema(path: string): void {
  const db = new Database(path, { create: true });
  db.run(`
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
  db.query(
    `INSERT INTO sessions (id, title, agent_name, status, created_at, updated_at, event_count, files_edited, total_additions, total_deletions)
     VALUES ('legacy-s1', 'Legacy Session', 'antigravity', 'completed', 1000, 2000, 1, 0, 0, 0)`,
  ).run();
  db.query(
    `INSERT INTO events (id, session_id, seq, type, source, timestamp, payload_json)
     VALUES ('legacy-e1', 'legacy-s1', 1, 'command', 'antigravity-hook', 1500, '{"command":"echo ok","status":"ok"}')`,
  ).run();
  db.close();
}

async function runHook(payload: unknown, serverUrl: string): Promise<string> {
  const proc = Bun.spawn(["bun", "run", hookCliPath, "--provider", "antigravity"], {
    stdin: "pipe",
    stdout: "pipe",
    stderr: "pipe",
    env: {
      ...process.env,
      WHAT_AI_DO_URL: serverUrl,
      WHAT_AI_DO_HOME: tempDir,
      WHAT_AI_DO_TOKEN: token,
    },
  });
  proc.stdin.write(JSON.stringify(payload));
  await proc.stdin.end();
  const stdout = await new Response(proc.stdout).text();
  await proc.exited;
  return stdout.trim();
}

seedLegacySchema(dbPath);
const store = new TraceStore(dbPath);
const bus = new TraceBus();
const running = startHttpServer({
  store,
  bus,
  port: 0,
  host: "127.0.0.1",
  authToken: token,
});

try {
  const legacyEvents = store.getSessionEvents("legacy-s1");
  if (legacyEvents.length !== 1 || legacyEvents[0].id !== "legacy-e1" || legacyEvents[0].state !== undefined) {
    throw new Error(`Legacy migration check failed: ${JSON.stringify(legacyEvents)}`);
  }

  const sessionId = "ag-live-test-1";
  const callId = "ag-call-1";
  const t0 = Date.now();
  const preOut = await runHook(
    {
      hookEvent: "PreToolUse",
      sessionId,
      cwd: tempDir,
      toolCall: {
        id: callId,
        name: "run_command",
        args: { command: "echo secret=sk-1234567890abcdef1234567890" },
      },
    },
    running.url,
  );
  const preMs = Date.now() - t0;

  const afterPre = store.getSessionEvents(sessionId);
  const runningEv = afterPre.find((e) => e.toolCallId === callId);
  if (!runningEv || runningEv.state !== "running") {
    throw new Error(`Expected running event after PreToolUse, got: ${JSON.stringify(afterPre)}`);
  }
  if (JSON.stringify(runningEv.payload).includes("sk-1234567890abcdef1234567890")) {
    throw new Error("Secret was not redacted in running payload");
  }

  const postOut = await runHook(
    {
      hookEvent: "PostToolUse",
      sessionId,
      cwd: tempDir,
      toolCall: {
        id: callId,
        name: "run_command",
        args: { command: "echo done" },
      },
      result: { exitCode: 0, output: "done" },
    },
    running.url,
  );

  const afterPost = store.getSessionEvents(sessionId);
  const finishedEv = afterPost.find((e) => e.toolCallId === callId);
  if (!finishedEv || finishedEv.id !== runningEv.id || finishedEv.state !== undefined) {
    throw new Error(`Expected same event updated to finished, got: ${JSON.stringify(afterPost)}`);
  }

  await runHook(
    {
      hookEvent: "PreToolUse",
      sessionId,
      cwd: tempDir,
      toolCall: { id: "ag-call-orphan", name: "run_command", args: { command: "sleep 10" } },
    },
    running.url,
  );
  await runHook({ hookEvent: "Stop", sessionId, cwd: tempDir }, running.url);
  const afterStop = store.getSessionEvents(sessionId);
  const remainingRunning = afterStop.filter((e) => e.state === "running");
  if (remainingRunning.length !== 0) {
    throw new Error(`Expected 0 running events after Stop, got: ${remainingRunning.length}`);
  }
  const interrupted = afterStop.find((e) => e.toolCallId === "ag-call-orphan");
  if (interrupted?.state !== "interrupted") {
    throw new Error(`Expected orphan event interrupted, got: ${JSON.stringify(interrupted)}`);
  }

  console.log(
    JSON.stringify(
      {
        ok: true,
        legacyRowsPreserved: legacyEvents.length,
        preResponse: preOut,
        postResponse: postOut,
        preLatencyMs: preMs,
        sameNodeId: runningEv.id === finishedEv.id,
        remainingRunningAfterStop: remainingRunning.length,
      },
      null,
      2,
    ),
  );
} finally {
  running.stop();
  store.close();
  rmSync(tempDir, { recursive: true, force: true });
}
