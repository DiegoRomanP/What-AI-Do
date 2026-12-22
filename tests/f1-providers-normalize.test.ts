import { describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { normalizeClaudeHook } from "../src/providers/claude/normalize";
import { normalizeCodexHook, parseApplyPatchFiles } from "../src/providers/codex/normalize";
import {
  antigravityHookResponse,
  normalizeAntigravityHook,
} from "../src/providers/antigravity/normalize";
import { normalizeOpencodeHook } from "../src/providers/opencode/normalize";
import { normalizePiHook } from "../src/providers/pi/normalize";
import { handleHookPayload } from "../adapters/hook-cli";
import { readAuthToken } from "../adapters/core";
import { server as opencodeServer, setup as opencodeSetup } from "../adapters/opencode-plugin";
import { startHttpServer } from "../src/server/http";
import { TraceBus } from "../src/store/bus";
import { TraceStore } from "../src/store/sqlite";
import type { NormalizedHook, ProviderId } from "../src/providers/types";

const FIXTURES_DIR = join(import.meta.dir, "fixtures");

function loadFixture(provider: ProviderId, name: string): unknown {
  return JSON.parse(readFileSync(join(FIXTURES_DIR, provider, `${name}.json`), "utf8")) as unknown;
}

const normalizers: Record<ProviderId, (raw: unknown) => NormalizedHook | null> = {
  claude: normalizeClaudeHook,
  codex: normalizeCodexHook,
  antigravity: normalizeAntigravityHook,
  opencode: normalizeOpencodeHook,
  pi: normalizePiHook,
};

describe("F1 provider normalizers contract", () => {
  for (const provider of ["claude", "codex", "antigravity", "opencode", "pi"] as ProviderId[]) {
    test(`${provider} normalizes prompt, success, failure, edit, and duration fixtures`, () => {
      const normalize = normalizers[provider];

      const prompt = normalize(loadFixture(provider, "prompt"));
      expect(prompt?.phase).toBe("prompt");
      expect(typeof prompt?.prompt).toBe("string");
      expect(prompt!.prompt!.length).toBeGreaterThan(0);

      const ok = normalize(loadFixture(provider, "tool-success"));
      expect(ok?.phase).toBe("post");
      expect(ok?.tool?.kind).toBe("command");
      expect(ok?.outcome?.status).toBe("ok");
      expect(typeof ok?.outcome?.durationMs).toBe("number");
      expect(ok!.outcome!.durationMs!).toBeGreaterThan(0);

      const fail = normalize(loadFixture(provider, "tool-failure"));
      expect(fail?.phase).toBe("post");
      expect(fail?.tool?.kind).toBe("command");
      expect(fail?.outcome?.status).toBe("error");
      expect(typeof fail?.outcome?.durationMs).toBe("number");

      const edit = normalize(loadFixture(provider, "file-edit"));
      expect(edit?.phase).toBe("post");
      expect(edit?.tool?.kind).toBe("edit");
      expect(edit?.outcome?.status).toBe("ok");
      expect(typeof edit?.outcome?.durationMs).toBe("number");
    });
  }

  test("Stop emits turn_stop instead of session_end for claude, codex, and antigravity", () => {
    expect(normalizeClaudeHook({ hook_event_name: "Stop", session_id: "s1", cwd: "/tmp" })?.phase).toBe("turn_stop");
    expect(normalizeCodexHook({ hook_event_name: "Stop", session_id: "s1", cwd: "/tmp" })?.phase).toBe("turn_stop");
    expect(normalizeAntigravityHook({ hookEvent: "stop", sessionId: "s1", cwd: "/tmp" })?.phase).toBe("turn_stop");
    expect(normalizeAntigravityHook({ hookEvent: "Stop", sessionId: "s1", cwd: "/tmp" })?.phase).toBe("turn_stop");

    expect(
      normalizeClaudeHook({ hook_event_name: "SessionEnd", session_id: "s1", cwd: "/tmp" })?.phase,
    ).toBe("session_end");
    expect(
      normalizeCodexHook({ hook_event_name: "SessionEnd", session_id: "s1", cwd: "/tmp" })?.phase,
    ).toBe("session_end");
    expect(
      normalizeAntigravityHook({ hookEvent: "sessionEnd", sessionId: "s1", cwd: "/tmp" })?.phase,
    ).toBe("session_end");
  });

  test("antigravity hookResponse returns empty JSON object string", () => {
    expect(antigravityHookResponse({})).toBe("{}");
    expect(JSON.parse(antigravityHookResponse({ hookEvent: "postToolUse" }))).toEqual({});
  });

  test("antigravity normalizes PascalCase args, hookEventName, and conversationId", () => {
    const read = normalizeAntigravityHook({
      hookEventName: "PostToolUse",
      conversationId: "conv-123",
      cwd: "/tmp/proj",
      toolCall: {
        id: "tc-1",
        name: "read_file",
        args: { Path: "/tmp/proj/src/a.ts", StartLine: 10 },
      },
      result: { output: "file contents" },
    });
    expect(read?.sessionId).toBe("conv-123");
    expect(read?.phase).toBe("post");
    expect(read?.tool?.kind).toBe("read");
    expect(read?.tool?.args.path).toBe("/tmp/proj/src/a.ts");
    expect(read?.tool?.args.offset).toBe(10);

    const cmd = normalizeAntigravityHook({
      hookEventName: "PostToolUse",
      conversationId: "conv-123",
      cwd: "/tmp/proj",
      toolCall: {
        id: "tc-2",
        name: "run_command",
        args: { CommandLine: "bun test" },
      },
      result: { output: "ok", exitCode: 0 },
    });
    expect(cmd?.tool?.kind).toBe("command");
    expect(cmd?.tool?.args.command).toBe("bun test");
  });

  test("codex parseApplyPatchFiles parses add, update, and delete entries", () => {
    const fixture = loadFixture("codex", "file-edit") as { tool_input: { patch: string } };
    const files = parseApplyPatchFiles(fixture.tool_input.patch);
    expect(files).toEqual([
      { action: "modify", path: "src/greet.ts" },
      { action: "create", path: "src/greet.test.ts" },
      { action: "delete", path: "src/legacy.ts" },
    ]);
  });
});

describe("F1 hook-cli reliability", () => {
  test("Stop does not close session while SessionEnd does", async () => {
    const dir = mkdtempSync(join(tmpdir(), "what-ai-do-f1-stop-"));
    const store = new TraceStore(":memory:");
    const bus = new TraceBus();
    const srv = startHttpServer({ store, bus, port: 0, host: "127.0.0.1" });
    const options = {
      serverUrl: srv.url,
      source: "claude-hook" as const,
      provider: "claude" as const,
      snapshotDir: join(dir, ".snaps"),
    };

    try {
      await handleHookPayload(
        {
          hook_event_name: "UserPromptSubmit",
          session_id: "stop-sess",
          cwd: dir,
          prompt: "Check turn stop behavior",
        },
        options,
      );
      await handleHookPayload(
        { hook_event_name: "Stop", session_id: "stop-sess", cwd: dir },
        options,
      );
      expect(store.getSessionEvents("stop-sess").some((e) => e.type === "session_end")).toBe(false);
      expect(store.getSession("stop-sess")?.status).toBe("active");

      await handleHookPayload(
        { hook_event_name: "SessionEnd", session_id: "stop-sess", cwd: dir, reason: "finished" },
        options,
      );
      expect(store.getSessionEvents("stop-sess").some((e) => e.type === "session_end")).toBe(true);
      expect(store.getSession("stop-sess")?.status).toBe("completed");
    } finally {
      srv.stop();
      store.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("computes fallback durationMs from Pre to Post when native duration_ms is absent", async () => {
    const dir = mkdtempSync(join(tmpdir(), "what-ai-do-f1-dur-"));
    const store = new TraceStore(":memory:");
    const bus = new TraceBus();
    const srv = startHttpServer({ store, bus, port: 0, host: "127.0.0.1" });
    const options = {
      serverUrl: srv.url,
      source: "claude-hook" as const,
      provider: "claude" as const,
      snapshotDir: join(dir, ".snaps"),
    };

    try {
      await handleHookPayload(
        {
          hook_event_name: "PreToolUse",
          session_id: "dur-sess",
          cwd: dir,
          tool_use_id: "tu-dur",
          tool_name: "Bash",
          tool_input: { command: "echo hi" },
        },
        options,
      );
      await new Promise((r) => setTimeout(r, 20));
      await handleHookPayload(
        {
          hook_event_name: "PostToolUse",
          session_id: "dur-sess",
          cwd: dir,
          tool_use_id: "tu-dur",
          tool_name: "Bash",
          tool_input: { command: "echo hi" },
          tool_response: { stdout: "hi\n", exit_code: 0 },
        },
        options,
      );

      const cmdEv = store.getSessionEvents("dur-sess").find((e) => e.type === "command");
      expect(cmdEv).toBeDefined();
      expect(typeof cmdEv?.durationMs).toBe("number");
      expect(cmdEv!.durationMs!).toBeGreaterThanOrEqual(15);
    } finally {
      srv.stop();
      store.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("codex multi-file apply_patch emits one file_edit per file with same callId", async () => {
    const dir = mkdtempSync(join(tmpdir(), "what-ai-do-f1-patch-"));
    const store = new TraceStore(":memory:");
    const bus = new TraceBus();
    const srv = startHttpServer({ store, bus, port: 0, host: "127.0.0.1" });
    const options = {
      serverUrl: srv.url,
      source: "codex-hook" as const,
      provider: "codex" as const,
      snapshotDir: join(dir, ".snaps"),
    };

    try {
      const fixture = loadFixture("codex", "file-edit") as Record<string, unknown>;
      await handleHookPayload({ ...fixture, cwd: dir }, options);
      const edits = store.getSessionEvents("codex-fixture-1").filter((e) => e.type === "file_edit");
      expect(edits.length).toBe(3);
      expect(edits.every((e) => e.toolCallId === "cx-patch-1")).toBe(true);
      expect(edits.map((e) => (e.payload as { path: string }).path)).toEqual([
        "src/greet.ts",
        "src/greet.test.ts",
        "src/legacy.ts",
      ]);
      expect(edits.map((e) => (e.payload as { changeType: string }).changeType)).toEqual([
        "modify",
        "create",
        "delete",
      ]);
    } finally {
      srv.stop();
      store.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("claude PostToolUseFailure records command error status", async () => {
    const dir = mkdtempSync(join(tmpdir(), "what-ai-do-f1-fail-"));
    const store = new TraceStore(":memory:");
    const bus = new TraceBus();
    const srv = startHttpServer({ store, bus, port: 0, host: "127.0.0.1" });
    const options = {
      serverUrl: srv.url,
      source: "claude-hook" as const,
      provider: "claude" as const,
      snapshotDir: join(dir, ".snaps"),
    };

    try {
      const fixture = loadFixture("claude", "tool-failure") as Record<string, unknown>;
      await handleHookPayload({ ...fixture, cwd: dir }, options);
      const cmd = store.getSessionEvents("claude-fixture-1").find((e) => e.type === "command");
      expect(cmd).toBeDefined();
      expect((cmd?.payload as { status: string }).status).toBe("error");
      expect(cmd?.durationMs).toBe(287);
    } finally {
      srv.stop();
      store.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("hook-cli does not throw when server is unreachable", async () => {
    const dir = mkdtempSync(join(tmpdir(), "what-ai-do-f1-down-"));
    try {
      await handleHookPayload(
        {
          hook_event_name: "PostToolUse",
          session_id: "down-sess",
          cwd: dir,
          tool_use_id: "tu-down",
          tool_name: "Bash",
          tool_input: { command: "echo ok" },
          tool_response: { stdout: "ok" },
        },
        {
          serverUrl: "http://127.0.0.1:1",
          source: "claude-hook",
          provider: "claude",
          snapshotDir: join(dir, ".snaps"),
        },
      );
      expect(true).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("handleHookPayload records real path and command from Antigravity PascalCase args", async () => {
    const dir = mkdtempSync(join(tmpdir(), "what-ai-do-f1-ag-"));
    const store = new TraceStore(":memory:");
    const bus = new TraceBus();
    const srv = startHttpServer({ store, bus, port: 0, host: "127.0.0.1" });
    const options = {
      serverUrl: srv.url,
      source: "antigravity-hook" as const,
      provider: "antigravity" as const,
      snapshotDir: join(dir, ".snaps"),
    };

    try {
      await handleHookPayload(
        {
          hookEventName: "PostToolUse",
          conversationId: "ag-pascal-sess",
          cwd: dir,
          toolCall: {
            id: "ag-r1",
            name: "read_file",
            args: { Path: join(dir, "src/real.ts"), StartLine: 5 },
          },
          result: { output: "content" },
        },
        options,
      );
      await handleHookPayload(
        {
          hookEventName: "PostToolUse",
          conversationId: "ag-pascal-sess",
          cwd: dir,
          toolCall: {
            id: "ag-c1",
            name: "run_command",
            args: { CommandLine: "bun test" },
          },
          result: { output: "ok", exitCode: 0 },
        },
        options,
      );

      const events = store.getSessionEvents("ag-pascal-sess");
      const readEv = events.find((e) => e.type === "file_read");
      const cmdEv = events.find((e) => e.type === "command");
      expect((readEv?.payload as { path: string }).path).toBe("src/real.ts");
      expect((readEv?.payload as { lineStart?: number }).lineStart).toBe(5);
      expect((cmdEv?.payload as { command: string }).command).toBe("bun test");
    } finally {
      srv.stop();
      store.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("F1 token loading and OpenCode V2/V1 exports", () => {
  test("readAuthToken prefers explicit, then env, then token file, and ignores missing file", () => {
    const dir = mkdtempSync(join(tmpdir(), "what-ai-do-f1-tok-"));
    const prevEnv = process.env.WHAT_AI_DO_TOKEN;
    const prevHome = process.env.WHAT_AI_DO_HOME;

    try {
      delete process.env.WHAT_AI_DO_TOKEN;
      process.env.WHAT_AI_DO_HOME = dir;
      expect(readAuthToken()).toBeUndefined();

      writeFileSync(join(dir, "token"), "  file-secret-123 \n", "utf8");
      expect(readAuthToken()).toBe("file-secret-123");

      process.env.WHAT_AI_DO_TOKEN = "env-secret-456";
      expect(readAuthToken()).toBe("env-secret-456");
      expect(readAuthToken("explicit-789")).toBe("explicit-789");
    } finally {
      if (prevEnv === undefined) delete process.env.WHAT_AI_DO_TOKEN;
      else process.env.WHAT_AI_DO_TOKEN = prevEnv;
      if (prevHome === undefined) delete process.env.WHAT_AI_DO_HOME;
      else process.env.WHAT_AI_DO_HOME = prevHome;
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("opencode exports V1 server() and V2 setup(ctx) with cleanup", async () => {
    const v1 = opencodeServer({ serverUrl: "http://127.0.0.1:1" });
    expect(v1.id).toBe("mcp-what-ai-do");
    expect(typeof v1.event).toBe("function");
    expect(typeof v1["tool.execute.after"]).toBe("function");

    let eventUnsubbed = false;
    let toolUnsubbed = false;
    let subscribedEvent: ((e: unknown) => unknown) | undefined;
    let subscribedHook: ((i: unknown, o?: unknown) => unknown) | undefined;

    const cleanup = opencodeSetup(
      {
        directory: "/tmp/oc-v2",
        event: {
          subscribe(handler) {
            subscribedEvent = handler;
            return () => {
              eventUnsubbed = true;
            };
          },
        },
        tool: {
          hook(name, handler) {
            expect(name).toBe("execute.after");
            subscribedHook = handler;
            return () => {
              toolUnsubbed = true;
            };
          },
        },
      },
      { serverUrl: "http://127.0.0.1:1" },
    );

    expect(typeof subscribedEvent).toBe("function");
    expect(typeof subscribedHook).toBe("function");
    expect(typeof cleanup).toBe("function");
    cleanup();
    expect(eventUnsubbed).toBe(true);
    expect(toolUnsubbed).toBe(true);
  });
});
