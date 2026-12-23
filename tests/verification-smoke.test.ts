import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import registerWadCommands from "../adapters/wad-commands";
import { TraceStore } from "../src/store/sqlite";
import { runSmokeTest, verifySmokeSession } from "../src/verification/smoke";

const tempDirs: string[] = [];

function makeTempDir(prefix = "wad-smoke-test-"): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

describe("runSmokeTest", () => {
  test("executes read and delegated probe, verifies capture, cleans temp dir, and isolates HOME/projectDir", async () => {
    const root = makeTempDir();
    const homeDir = join(root, "home");
    const projectDir = join(root, "project");
    mkdirSync(homeDir, { recursive: true });
    mkdirSync(projectDir, { recursive: true });

    const result = await runSmokeTest({ projectDir, homeDir, harness: "claude" });

    expect(result.ok).toBe(true);
    expect(result.harness).toBe("claude");
    expect(result.sessionId.startsWith("wad-smoke-")).toBe(true);
    expect(result.tempDirCleaned).toBe(true);
    expect(result.capturedEvents).toEqual({ read: true, delegated: true });
    expect(result.durationMs).toBeGreaterThanOrEqual(0);
    expect(existsSync(result.tempDir)).toBe(false);
    expect(result.checks.every((check) => check.status === "ok")).toBe(true);
    expect(readdirSync(homeDir)).toEqual([]);
    expect(readdirSync(projectDir)).toEqual([]);
  });

  test("cleans up only its smoke session when given an external dbPath", async () => {
    const root = makeTempDir();
    const homeDir = join(root, "home");
    const projectDir = join(root, "project");
    const dbPath = join(root, "traces.db");
    mkdirSync(homeDir, { recursive: true });
    mkdirSync(projectDir, { recursive: true });

    const store = new TraceStore(dbPath);
    store.createSession({
      id: "user-session-1",
      title: "User session",
      agentName: "claude",
      workspaceRoot: projectDir,
      source: "mcp",
    });
    store.close();

    const result = await runSmokeTest({ projectDir, homeDir, dbPath, harness: "claude" });
    expect(result.ok).toBe(true);
    expect(result.tempDirCleaned).toBe(true);

    const reopened = new TraceStore(dbPath);
    try {
      expect(reopened.getSession("user-session-1")).not.toBeNull();
      expect(reopened.getSession(result.sessionId)).toBeNull();
    } finally {
      reopened.close();
    }
  });
});

describe("verifySmokeSession", () => {
  test("verifies seeded session with read and delegated events", () => {
    const root = makeTempDir();
    const dbPath = join(root, "traces.db");
    const tempPrefix = "/tmp/wad-smoke-seeded-1";
    const store = new TraceStore(dbPath);
    const session = store.createSession({
      id: "wad-smoke-seeded-1",
      title: "Seeded smoke",
      agentName: "claude",
      workspaceRoot: tempPrefix,
      source: "mcp",
    });
    store.appendEvent(session.id, {
      type: "file_read",
      source: "mcp",
      payload: { path: `${tempPrefix}/probe.txt` },
    });
    store.appendEvent(session.id, {
      type: "command",
      source: "mcp",
      payload: { command: `bun -e write ${tempPrefix}/out/result.txt`, status: "ok" },
    });
    store.close();

    const explicit = verifySmokeSession({ dbPath, sessionId: session.id, tempPrefix });
    expect(explicit.ok).toBe(true);
    expect(explicit.read).toBe(true);
    expect(explicit.delegated).toBe(true);
    expect(explicit.matchedEvents).toBe(2);

    const discovered = verifySmokeSession({ dbPath, tempPrefix: "wad-smoke-seeded-1" });
    expect(discovered.ok).toBe(true);
    expect(discovered.sessionId).toBe(session.id);
    expect(discovered.read).toBe(true);
    expect(discovered.delegated).toBe(true);
  });

  test("fails when delegated event is missing or database does not exist", () => {
    const root = makeTempDir();
    const missing = verifySmokeSession({ dbPath: join(root, "missing.db") });
    expect(missing.ok).toBe(false);
    expect(missing.read).toBe(false);
    expect(missing.delegated).toBe(false);
    expect(missing.matchedEvents).toBe(0);

    const dbPath = join(root, "partial.db");
    const tempPrefix = "/tmp/wad-smoke-partial";
    const store = new TraceStore(dbPath);
    const session = store.createSession({
      id: "wad-smoke-partial",
      title: "Partial smoke",
      agentName: "claude",
      workspaceRoot: tempPrefix,
      source: "mcp",
    });
    store.appendEvent(session.id, {
      type: "file_read",
      source: "mcp",
      payload: { path: `${tempPrefix}/probe.txt` },
    });
    store.close();

    const partial = verifySmokeSession({ dbPath, sessionId: session.id, tempPrefix });
    expect(partial.ok).toBe(false);
    expect(partial.read).toBe(true);
    expect(partial.delegated).toBe(false);
    expect(partial.matchedEvents).toBe(1);
  });
});

describe("wad:doctor command registration", () => {
  test("registers wad:doctor and dispatches to .agents/skills/wad-doctor/SKILL.md", async () => {
    const projectDir = makeTempDir();
    const commands = new Map<string, { description: string; handler: (args: string, ctx: any) => unknown }>();
    registerWadCommands({
      registerCommand(name, definition) {
        commands.set(name, definition);
      },
    });

    expect(commands.has("wad:doctor")).toBe(true);
    const captured: string[] = [];
    await commands.get("wad:doctor")!.handler("smoke", {
      cwd: projectDir,
      sendUserMessage: async (message: string) => {
        captured.push(message);
      },
    });
    expect(captured).toHaveLength(1);
    expect(captured[0]).toContain(join(projectDir, ".agents/skills/wad-doctor/SKILL.md"));
    expect(captured[0]).toContain("smoke");
  });
});
