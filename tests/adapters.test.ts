import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import piBridgeExtension from "../adapters/pi-bridge";
import { handleHookPayload } from "../adapters/hook-cli";
import { WorkspaceWatcher } from "../src/capture/watcher";
import { startHttpServer } from "../src/server/http";
import { TraceBus } from "../src/store/bus";
import { TraceStore } from "../src/store/sqlite";

describe("Passive adapters (pi-bridge, hook-cli, watcher)", () => {
  test("pi-bridge is strictly passive (returns undefined), snapshots before/after diffs, and emits trace events", async () => {
    const dir = mkdtempSync(join(tmpdir(), "what-ai-do-pi-bridge-"));
    const targetFile = join(dir, "app.ts");
    writeFileSync(targetFile, "export const v = 1;\n", "utf8");

    const store = new TraceStore(":memory:");
    const bus = new TraceBus();
    const srv = startHttpServer({ store, bus, port: 0, host: "127.0.0.1" });

    const prevUrl = process.env.WHAT_AI_DO_URL;
    process.env.WHAT_AI_DO_URL = srv.url;

    try {
      const handlers = new Map<string, (event: unknown, ctx: unknown) => unknown>();
      const fakePi = {
        on(name: string, fn: (event: unknown, ctx: unknown) => unknown) {
          handlers.set(name, fn);
        },
      };

      piBridgeExtension(fakePi as never);

      // Must NEVER subscribe to mutating/blocking events like tool_call or context
      expect(handlers.has("tool_call")).toBe(false);
      expect(handlers.has("tool_result")).toBe(false);
      expect(handlers.has("context")).toBe(false);
      expect(handlers.has("before_agent_start")).toBe(false);

      const ctx = { cwd: dir, model: { id: "claude-sonnet" } };

      const rStart = await handlers.get("session_start")?.({}, ctx);
      expect(rStart).toBeUndefined();

      const rTurn = await handlers.get("turn_start")?.({ turnIndex: 1 }, ctx);
      expect(rTurn).toBeUndefined();

      const rMsg = await handlers.get("message_end")?.(
        {
          message: {
            role: "assistant",
            content: [{ type: "thinking", thinking: "Inspecting app.ts before bumping v to 2." }],
          },
        },
        ctx,
      );
      expect(rMsg).toBeUndefined();

      // Simulate read tool
      await handlers.get("tool_execution_start")?.(
        { toolCallId: "tc-read", toolName: "read", args: { path: targetFile } },
        ctx,
      );
      const rReadEnd = await handlers.get("tool_execution_end")?.(
        {
          toolCallId: "tc-read",
          toolName: "read",
          args: { path: targetFile },
          result: { content: [{ type: "text", text: "export const v = 1;\n" }] },
          isError: false,
        },
        ctx,
      );
      expect(rReadEnd).toBeUndefined();

      // Simulate edit tool: snapshot taken on start, file changes on disk before end
      await handlers.get("tool_execution_start")?.(
        { toolCallId: "tc-edit", toolName: "edit", args: { path: targetFile } },
        ctx,
      );
      writeFileSync(targetFile, "export const v = 2;\nexport const ok = true;\n", "utf8");
      const rEditEnd = await handlers.get("tool_execution_end")?.(
        {
          toolCallId: "tc-edit",
          toolName: "edit",
          args: { path: targetFile },
          result: { content: [{ type: "text", text: "ok" }] },
          isError: false,
        },
        ctx,
      );
      expect(rEditEnd).toBeUndefined();

      // Simulate bash tool
      await handlers.get("tool_execution_start")?.(
        { toolCallId: "tc-bash", toolName: "bash", args: { command: "echo hi" } },
        ctx,
      );
      await handlers.get("tool_execution_end")?.(
        {
          toolCallId: "tc-bash",
          toolName: "bash",
          args: { command: "echo hi" },
          result: { content: [{ type: "text", text: "hi\n" }] },
          isError: false,
        },
        ctx,
      );

      // Flush async queue by ending session
      await handlers.get("session_shutdown")?.({}, ctx);
      await new Promise((r) => setTimeout(r, 80));

      const sessions = store.listSessions();
      expect(sessions.length).toBe(1);
      const events = store.getSessionEvents(sessions[0].id);
      const types = events.map((e) => e.type);
      expect(types).toContain("thought");
      expect(types).toContain("file_read");
      expect(types).toContain("file_edit");
      expect(types).toContain("command");

      const editEv = events.find((e) => e.type === "file_edit");
      expect((editEv?.payload as { additions: number }).additions).toBe(2);
      expect((editEv?.payload as { deletions: number }).deletions).toBe(1);
    } finally {
      if (prevUrl === undefined) delete process.env.WHAT_AI_DO_URL;
      else process.env.WHAT_AI_DO_URL = prevUrl;
      srv.stop();
      store.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("hook-cli processes Claude/Codex PreToolUse + PostToolUse silently with real before/after diff", async () => {
    const dir = mkdtempSync(join(tmpdir(), "what-ai-do-hook-"));
    const file = join(dir, "main.ts");
    writeFileSync(file, "const count = 0;\n", "utf8");

    const store = new TraceStore(":memory:");
    const bus = new TraceBus();
    const srv = startHttpServer({ store, bus, port: 0, host: "127.0.0.1" });

    try {
      await handleHookPayload(
        {
          hook_event_name: "PreToolUse",
          session_id: "claude-sess-1",
          cwd: dir,
          tool_use_id: "tu-1",
          tool_name: "Edit",
          tool_input: { file_path: file },
        },
        { serverUrl: srv.url, source: "claude-hook", snapshotDir: join(dir, ".snaps") },
      );

      writeFileSync(file, "const count = 42;\n", "utf8");

      await handleHookPayload(
        {
          hook_event_name: "PostToolUse",
          session_id: "claude-sess-1",
          cwd: dir,
          tool_use_id: "tu-1",
          tool_name: "Edit",
          tool_input: { file_path: file },
          tool_response: { ok: true },
        },
        { serverUrl: srv.url, source: "claude-hook", snapshotDir: join(dir, ".snaps") },
      );

      const events = store.getSessionEvents("claude-sess-1");
      const editEv = events.find((e) => e.type === "file_edit");
      expect(editEv).toBeDefined();
      expect((editEv?.payload as { additions: number }).additions).toBe(1);
      expect((editEv?.payload as { deletions: number }).deletions).toBe(1);
    } finally {
      srv.stop();
      store.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("WorkspaceWatcher detects external file changes, computes diffs, and ignores .git and sensitive files", async () => {
    const dir = mkdtempSync(join(tmpdir(), "what-ai-do-watch-"));
    const srcFile = join(dir, "index.ts");
    const envFile = join(dir, ".env");
    writeFileSync(srcFile, "export const a = 1;\n", "utf8");
    writeFileSync(envFile, "API_KEY=old\n", "utf8");

    const captured: Array<{ path: string; additions: number; deletions: number; skippedReason?: string }> = [];
    const watcher = new WorkspaceWatcher(dir, (event) => {
      captured.push({
        path: event.path,
        additions: event.additions,
        deletions: event.deletions,
        skippedReason: event.skippedReason,
      });
    });

    try {
      watcher.start();
      await new Promise((r) => setTimeout(r, 80));

      writeFileSync(srcFile, "export const a = 2;\nexport const b = 3;\n", "utf8");
      writeFileSync(envFile, "API_KEY=new\n", "utf8");

      await new Promise((r) => setTimeout(r, 350));

      const srcHit = captured.find((c) => c.path.endsWith("index.ts"));
      expect(srcHit).toBeDefined();
      expect(srcHit?.additions).toBe(2);
      expect(srcHit?.deletions).toBe(1);

      const envHit = captured.find((c) => c.path.endsWith(".env"));
      if (envHit) {
        expect(envHit.skippedReason).toBe("sensitive");
        expect(envHit.additions).toBe(0);
      }
    } finally {
      watcher.stop();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
