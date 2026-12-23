import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import piBridgeExtension from "../adapters/pi-bridge";
import { handleHookPayload } from "../adapters/hook-cli";
import opencodePlugin, {
  handleOpencodeSessionEvent,
  handleOpencodeToolAfter,
} from "../adapters/opencode-plugin";
import { startHttpServer } from "../src/server/http";
import { TraceBus } from "../src/store/bus";
import { TraceStore } from "../src/store/sqlite";

async function waitFor(predicate: () => boolean, timeoutMs = 2000): Promise<void> {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error("Timed out waiting for condition");
}

function createFakePi() {
  const handlers = new Map<string, (event: unknown, ctx: unknown) => unknown>();
  const fakePi = {
    on(name: string, fn: (event: unknown, ctx: unknown) => unknown) {
      handlers.set(name, fn);
    },
  };
  return { handlers, fakePi };
}

describe("Subagent capture adapters", () => {
  test("pi-bridge child registers explicit session id with parent link and ingests child events", async () => {
    const dir = mkdtempSync(join(tmpdir(), "what-ai-do-pi-child-"));
    const file = join(dir, "app.ts");
    writeFileSync(file, "export const v = 1;\n", "utf8");

    const store = new TraceStore(":memory:");
    const bus = new TraceBus();
    const srv = startHttpServer({ store, bus, port: 0, host: "127.0.0.1" });

    const savedEnv = {
      WHAT_AI_DO_URL: process.env.WHAT_AI_DO_URL,
      WHAT_AI_DO_TOKEN: process.env.WHAT_AI_DO_TOKEN,
      WHAT_AI_DO_SESSION_ID: process.env.WHAT_AI_DO_SESSION_ID,
      WHAT_AI_DO_TITLE: process.env.WHAT_AI_DO_TITLE,
      PI_SUBAGENT_CHILD: process.env.PI_SUBAGENT_CHILD,
      PI_SUBAGENT_PARENT_SESSION: process.env.PI_SUBAGENT_PARENT_SESSION,
    };

    try {
      process.env.WHAT_AI_DO_URL = srv.url;
      delete process.env.WHAT_AI_DO_TOKEN;
      delete process.env.WHAT_AI_DO_SESSION_ID;
      delete process.env.WHAT_AI_DO_TITLE;
      process.env.PI_SUBAGENT_CHILD = "1";
      process.env.PI_SUBAGENT_PARENT_SESSION = "parent-1";

      const { handlers, fakePi } = createFakePi();
      piBridgeExtension(fakePi as never);
      expect(handlers.has("tool_call")).toBe(false);
      expect(handlers.has("context")).toBe(false);

      const ctx = { cwd: dir, model: { id: "test-model" }, sessionId: "pi-child-1" };
      expect(await handlers.get("session_start")?.({}, ctx)).toBeUndefined();
      expect(
        await handlers.get("tool_execution_start")?.(
          { toolCallId: "tc-read", toolName: "read", args: { path: file } },
          ctx,
        ),
      ).toBeUndefined();
      expect(
        await handlers.get("tool_execution_end")?.(
          {
            toolCallId: "tc-read",
            toolName: "read",
            args: { path: file },
            result: { content: [{ type: "text", text: "export const v = 1;\n" }] },
            isError: false,
          },
          ctx,
        ),
      ).toBeUndefined();
      await handlers.get("session_shutdown")?.({}, ctx);

      const child = store.getSession("pi-child-1");
      expect(child).toBeDefined();
      expect(child?.parentSessionId).toBe("parent-1");
      expect(child?.agentType).toBe("subagent");
      expect(child?.agentName).toBe("pi-subagent");
      expect(child?.workspaceRoot).toBe(dir);
      expect(child?.title).toBe(`Subagente · ${basename(dir)}`);

      const events = store.getSessionEvents("pi-child-1");
      const readEv = events.find((event) => event.type === "file_read");
      expect(readEv).toBeDefined();
      expect(readEv?.source).toBe("pi-bridge-child");
      expect((readEv?.payload as { path: string }).path).toBe("app.ts");
    } finally {
      if (savedEnv.WHAT_AI_DO_URL === undefined) delete process.env.WHAT_AI_DO_URL;
      else process.env.WHAT_AI_DO_URL = savedEnv.WHAT_AI_DO_URL;
      if (savedEnv.WHAT_AI_DO_TOKEN === undefined) delete process.env.WHAT_AI_DO_TOKEN;
      else process.env.WHAT_AI_DO_TOKEN = savedEnv.WHAT_AI_DO_TOKEN;
      if (savedEnv.WHAT_AI_DO_SESSION_ID === undefined) delete process.env.WHAT_AI_DO_SESSION_ID;
      else process.env.WHAT_AI_DO_SESSION_ID = savedEnv.WHAT_AI_DO_SESSION_ID;
      if (savedEnv.WHAT_AI_DO_TITLE === undefined) delete process.env.WHAT_AI_DO_TITLE;
      else process.env.WHAT_AI_DO_TITLE = savedEnv.WHAT_AI_DO_TITLE;
      if (savedEnv.PI_SUBAGENT_CHILD === undefined) delete process.env.PI_SUBAGENT_CHILD;
      else process.env.PI_SUBAGENT_CHILD = savedEnv.PI_SUBAGENT_CHILD;
      if (savedEnv.PI_SUBAGENT_PARENT_SESSION === undefined) {
        delete process.env.PI_SUBAGENT_PARENT_SESSION;
      } else {
        process.env.PI_SUBAGENT_PARENT_SESSION = savedEnv.PI_SUBAGENT_PARENT_SESSION;
      }
      srv.stop();
      store.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("pi-bridge subagent_spawn emits subagent event with runId and toolCallId instead of generic tool_call", async () => {
    const dir = mkdtempSync(join(tmpdir(), "what-ai-do-pi-spawn-"));
    const store = new TraceStore(":memory:");
    const bus = new TraceBus();
    const srv = startHttpServer({ store, bus, port: 0, host: "127.0.0.1" });

    const savedEnv = {
      WHAT_AI_DO_URL: process.env.WHAT_AI_DO_URL,
      WHAT_AI_DO_SESSION_ID: process.env.WHAT_AI_DO_SESSION_ID,
      PI_SUBAGENT_CHILD: process.env.PI_SUBAGENT_CHILD,
      PI_SUBAGENT_PARENT_SESSION: process.env.PI_SUBAGENT_PARENT_SESSION,
    };

    try {
      process.env.WHAT_AI_DO_URL = srv.url;
      process.env.WHAT_AI_DO_SESSION_ID = "pi-parent-spawn";
      delete process.env.PI_SUBAGENT_CHILD;
      delete process.env.PI_SUBAGENT_PARENT_SESSION;

      const { handlers, fakePi } = createFakePi();
      piBridgeExtension(fakePi as never);
      const ctx = { cwd: dir, model: { id: "test-model" } };

      await handlers.get("session_start")?.({}, ctx);
      await handlers.get("tool_execution_start")?.(
        {
          toolCallId: "tc-spawn",
          toolName: "subagent_spawn",
          args: { agent: "researcher", task: "Find files", prompt: "Find all ts files" },
        },
        ctx,
      );
      await handlers.get("tool_execution_end")?.(
        {
          toolCallId: "tc-spawn",
          toolName: "subagent_spawn",
          args: { agent: "researcher", task: "Find files", prompt: "Find all ts files" },
          result: { content: [{ type: "text", text: JSON.stringify({ runId: "run-42" }) }] },
          isError: false,
        },
        ctx,
      );
      await handlers.get("session_shutdown")?.({}, ctx);

      const events = store.getSessionEvents("pi-parent-spawn");
      const spawnEv = events.find((event) => event.type === "subagent");
      expect(spawnEv).toBeDefined();
      expect(spawnEv?.toolCallId).toBe("tc-spawn");
      expect(spawnEv?.source).toBe("pi-bridge");
      const payload = spawnEv?.payload as {
        agentName: string;
        task: string;
        prompt?: string;
        status: string;
        runId?: string;
      };
      expect(payload.agentName).toBe("researcher");
      expect(payload.task).toBe("Find files");
      expect(payload.prompt).toBe("Find all ts files");
      expect(payload.status).toBe("ok");
      expect(payload.runId).toBe("run-42");
      expect(events.some((event) => event.type === "tool_call" && event.toolCallId === "tc-spawn")).toBe(
        false,
      );
    } finally {
      if (savedEnv.WHAT_AI_DO_URL === undefined) delete process.env.WHAT_AI_DO_URL;
      else process.env.WHAT_AI_DO_URL = savedEnv.WHAT_AI_DO_URL;
      if (savedEnv.WHAT_AI_DO_SESSION_ID === undefined) delete process.env.WHAT_AI_DO_SESSION_ID;
      else process.env.WHAT_AI_DO_SESSION_ID = savedEnv.WHAT_AI_DO_SESSION_ID;
      if (savedEnv.PI_SUBAGENT_CHILD === undefined) delete process.env.PI_SUBAGENT_CHILD;
      else process.env.PI_SUBAGENT_CHILD = savedEnv.PI_SUBAGENT_CHILD;
      if (savedEnv.PI_SUBAGENT_PARENT_SESSION === undefined) {
        delete process.env.PI_SUBAGENT_PARENT_SESSION;
      } else {
        process.env.PI_SUBAGENT_PARENT_SESSION = savedEnv.PI_SUBAGENT_PARENT_SESSION;
      }
      srv.stop();
      store.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("hook-cli tracks Claude subagent lifecycle, child edits, parent Task spawns, and SubagentStop", async () => {
    const dir = mkdtempSync(join(tmpdir(), "what-ai-do-claude-sub-"));
    const file = join(dir, "main.ts");
    writeFileSync(file, "const count = 0;\n", "utf8");

    const store = new TraceStore(":memory:");
    const bus = new TraceBus();
    const srv = startHttpServer({ store, bus, port: 0, host: "127.0.0.1" });
    const options = {
      serverUrl: srv.url,
      source: "claude-hook" as const,
      snapshotDir: join(dir, ".snaps"),
    };

    try {
      await handleHookPayload(
        {
          hook_event_name: "SubagentStart",
          session_id: "parent-s",
          cwd: dir,
          agent_id: "agent-1",
          agent_type: "Explore",
        },
        options,
      );

      const child = store.getSession("parent-s::agent-1");
      expect(child).toBeDefined();
      expect(child?.parentSessionId).toBe("parent-s");
      expect(child?.agentType).toBe("Explore");
      expect(child?.runId).toBe("agent-1");
      expect(child?.agentName).toBe("claude-Explore");
      expect(child?.title).toBe(`Subagente · Explore · ${basename(dir)}`);

      await handleHookPayload(
        {
          hook_event_name: "PreToolUse",
          session_id: "parent-s",
          agent_id: "agent-1",
          agent_type: "Explore",
          cwd: dir,
          tool_use_id: "tu-edit",
          tool_name: "Edit",
          tool_input: { file_path: file },
        },
        options,
      );
      writeFileSync(file, "const count = 1;\n", "utf8");
      await handleHookPayload(
        {
          hook_event_name: "PostToolUse",
          session_id: "parent-s",
          agent_id: "agent-1",
          agent_type: "Explore",
          cwd: dir,
          tool_use_id: "tu-edit",
          tool_name: "Edit",
          tool_input: { file_path: file },
          tool_response: { ok: true },
        },
        options,
      );

      const childEvents = store.getSessionEvents("parent-s::agent-1");
      const editEv = childEvents.find((event) => event.type === "file_edit");
      expect(editEv).toBeDefined();
      expect(editEv?.source).toBe("claude-hook-child");
      expect((editEv?.payload as { additions: number }).additions).toBe(1);

      await handleHookPayload(
        {
          hook_event_name: "PostToolUse",
          session_id: "parent-s",
          cwd: dir,
          tool_use_id: "tu-task",
          tool_name: "Task",
          tool_input: {
            subagent_type: "Explore",
            description: "Inspect repo",
            prompt: "List files",
          },
          tool_response: { agent_id: "agent-1" },
        },
        options,
      );

      const parentEvents = store.getSessionEvents("parent-s");
      const spawnEv = parentEvents.find((event) => event.type === "subagent");
      expect(spawnEv).toBeDefined();
      expect(spawnEv?.toolCallId).toBe("tu-task");
      const spawnPayload = spawnEv?.payload as {
        agentName: string;
        task: string;
        prompt?: string;
        status: string;
        runId?: string;
      };
      expect(spawnPayload.agentName).toBe("Explore");
      expect(spawnPayload.task).toBe("Inspect repo");
      expect(spawnPayload.prompt).toBe("List files");
      expect(spawnPayload.status).toBe("ok");
      expect(spawnPayload.runId).toBe("agent-1");
      expect(store.getSession("parent-s::agent-1")?.originToolCallId).toBe("tu-task");

      await handleHookPayload(
        {
          hook_event_name: "SubagentStop",
          session_id: "parent-s",
          cwd: dir,
          agent_id: "agent-1",
          agent_type: "Explore",
          reason: "done",
        },
        options,
      );

      const stoppedEvents = store.getSessionEvents("parent-s::agent-1");
      const endEv = stoppedEvents.find((event) => event.type === "session_end");
      expect(endEv).toBeDefined();
      expect(endEv?.source).toBe("claude-hook-child");
      expect((endEv?.payload as { status: string; summary?: string }).summary).toBe("done");
    } finally {
      srv.stop();
      store.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("opencode plugin registers child sessions and ingests read/bash events in the child session", async () => {
    const dir = mkdtempSync(join(tmpdir(), "what-ai-do-opencode-"));
    const file = join(dir, "sample.txt");
    writeFileSync(file, "hello world\n", "utf8");

    const store = new TraceStore(":memory:");
    const bus = new TraceBus();
    const srv = startHttpServer({ store, bus, port: 0, host: "127.0.0.1" });
    const options = { serverUrl: srv.url, cwd: dir };

    try {
      const plugin = opencodePlugin(options);
      expect(plugin.id).toBe("mcp-what-ai-do");
      expect(typeof plugin.event).toBe("function");
      expect(typeof plugin["tool.execute.after"]).toBe("function");

      handleOpencodeSessionEvent(
        {
          event: {
            type: "session.created",
            properties: {
              info: { id: "oc-child-1", parentID: "oc-parent-1", agent: "build", title: "Fix bug" },
            },
          },
        },
        options,
      );

      await waitFor(() => Boolean(store.getSession("oc-child-1")));
      const child = store.getSession("oc-child-1");
      expect(child?.parentSessionId).toBe("oc-parent-1");
      expect(child?.agentType).toBe("build");
      expect(child?.agentName).toBe("opencode-build");
      expect(child?.workspaceRoot).toBe(dir);
      expect(child?.title).toBe("Subagente · build · Fix bug");

      handleOpencodeToolAfter(
        {
          sessionID: "oc-child-1",
          tool: "read",
          callID: "call-read",
          args: { filePath: file },
        },
        { output: "hello world\n", metadata: { filePath: file } },
        options,
      );

      await waitFor(() =>
        store.getSessionEvents("oc-child-1").some((event) => event.type === "file_read"),
      );
      const readEv = store
        .getSessionEvents("oc-child-1")
        .find((event) => event.type === "file_read");
      expect(readEv?.source).toBe("opencode-plugin");
      expect(readEv?.toolCallId).toBe("call-read");
      const readPayload = readEv?.payload as { path: string; preview?: string };
      expect(readPayload.path).toBe("sample.txt");
      expect(readPayload.preview).toBe("hello world\n");

      handleOpencodeToolAfter(
        {
          sessionID: "oc-child-1",
          tool: "bash",
          callID: "call-bash",
          args: { command: "echo hi" },
        },
        { output: "hi\n", metadata: { exitCode: 0 } },
        options,
      );

      await waitFor(() =>
        store.getSessionEvents("oc-child-1").some((event) => event.type === "command"),
      );
      const cmdEv = store
        .getSessionEvents("oc-child-1")
        .find((event) => event.type === "command");
      const cmdPayload = cmdEv?.payload as {
        command: string;
        cwd?: string;
        exitCode?: number;
        stdout?: string;
        status: string;
      };
      expect(cmdPayload.command).toBe("echo hi");
      expect(cmdPayload.cwd).toBe(dir);
      expect(cmdPayload.exitCode).toBe(0);
      expect(cmdPayload.stdout).toBe("hi\n");
      expect(cmdPayload.status).toBe("ok");
      expect(cmdEv?.source).toBe("opencode-plugin");
    } finally {
      srv.stop();
      store.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
