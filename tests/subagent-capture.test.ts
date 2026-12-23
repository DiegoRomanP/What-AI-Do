import { describe, expect, test } from "bun:test";
import { appendFileSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { handleHookPayload, type HookPayload } from "../adapters/hook-cli";
import { handleOpencodeSessionEvent, handleOpencodeToolAfter } from "../adapters/opencode-plugin";
import { compileActivity } from "../src/graph/activity";
import type { ProviderId } from "../src/providers/types";
import { normalizeAntigravityHook } from "../src/providers/antigravity/normalize";
import { startHttpServer } from "../src/server/http";
import { TraceBus } from "../src/store/bus";
import { TraceStore } from "../src/store/sqlite";

const CHILD_A = "69d26904-aaaa-4c1e-9b0a-000000000001";
const CHILD_B = "69d26904-bbbb-4c1e-9b0a-000000000002";

function spawnResult(...ids: string[]): string {
  const blocks = ids
    .map((id) =>
      JSON.stringify(
        { conversationId: id, logAbsoluteUri: `file:///logs/${id}`, workspaceUris: ["file:///w"] },
        null,
        2,
      ),
    )
    .join("\n");
  return `Created the following subagent:\n${blocks}\nThe subagent will send you a message when it finishes.`;
}

function agPayload(
  event: string,
  extra: Record<string, unknown> = {},
): Record<string, unknown> {
  return {
    hookEventName: event,
    conversationId: "root-conv",
    rootConversationId: "root-conv",
    workspacePaths: ["/w/other", "/w/proj"],
    cwd: "/w/proj/src",
    modelName: "gemini-3-pro",
    ...extra,
  };
}

describe("antigravity documented hook format", () => {
  test("reads project dir, model and provisional parent", () => {
    const root = normalizeAntigravityHook(
      agPayload("PreToolUse", { toolCall: { id: "c", name: "view_file", args: {} } }),
    );
    expect(root?.projectDir).toBe("/w/proj");
    expect(root?.model).toBe("gemini-3-pro");
    expect(root?.parentSessionId).toBeUndefined();

    const child = normalizeAntigravityHook(
      agPayload("PreToolUse", {
        conversationId: CHILD_A,
        cwd: "/elsewhere",
        toolCall: { id: "c", name: "view_file", args: {} },
      }),
    );
    expect(child?.parentSessionId).toBe("root-conv");
    expect(child?.projectDir).toBe("/w/other");
  });

  test("an empty error string does not hide the result", () => {
    const hook = normalizeAntigravityHook(
      agPayload("PostToolUse", {
        toolCall: { id: "c", name: "run_command", args: { CommandLine: "ls" } },
        result: "file-a",
        error: "",
      }),
    );
    expect(hook?.outcome).toEqual({ status: "ok", text: "file-a" });
  });

  test("invoke_subagent lists every subagent and every child conversation id", () => {
    const many = normalizeAntigravityHook(
      agPayload("PostToolUse", {
        toolCall: {
          id: "c1",
          name: "invoke_subagent",
          args: {
            Subagents: [
              { Prompt: "Review UI", Role: "Reviewer", TypeName: "browser" },
              { Prompt: "Run tests", TypeName: "research" },
            ],
          },
        },
        result: spawnResult(CHILD_A, CHILD_B),
        error: "",
      }),
    );
    expect(many?.tool?.subagents).toMatchObject([
      { agent: "Reviewer", task: "Review UI", prompt: "Review UI" },
      { agent: "research", task: "Run tests", prompt: "Run tests" },
    ]);
    expect(many?.outcome?.runIds).toEqual([CHILD_A, CHILD_B]);

    const flat = normalizeAntigravityHook(
      agPayload("PreToolUse", {
        toolCall: {
          id: "c2",
          name: "invoke_subagent",
          args: { Prompt: "Map repo", Role: "Explorer", TypeName: "research", Model: "pro" },
        },
      }),
    );
    expect(flat?.tool?.subagents).toMatchObject([
      { agent: "Explorer", task: "Map repo", prompt: "Map repo" },
    ]);

    const empty = normalizeAntigravityHook(
      agPayload("PreToolUse", { toolCall: { id: "c3", name: "invoke_subagent", args: { Subagents: [] } } }),
    );
    expect(empty?.tool?.subagents).toHaveLength(1);
  });

  test("lastUserInput travels with every phase", () => {
    const hook = normalizeAntigravityHook(
      agPayload("PreToolUse", {
        lastUserInput: "Fix the bug",
        toolCall: { id: "c", name: "view_file", args: {} },
      }),
    );
    expect(hook?.prompt).toBe("Fix the bug");
  });

  test("only a fully idle child Stop ends a subagent", () => {
    const child = (fullyIdle: boolean, error = "") =>
      normalizeAntigravityHook(
        agPayload("Stop", {
          conversationId: CHILD_A,
          executionNum: 1,
          terminationReason: "model_stop",
          fullyIdle,
          error,
        }),
      );
    expect(child(true)?.phase).toBe("subagent_stop");
    expect(child(true)?.outcome).toEqual({ status: "ok" });
    expect(child(true, "quota exceeded")?.outcome).toEqual({ status: "error", text: "quota exceeded" });
    expect(child(false)?.phase).toBe("turn_stop");
    expect(normalizeAntigravityHook(agPayload("Stop", { fullyIdle: true }))?.phase).toBe("turn_stop");
  });
});

interface Capture {
  dir: string;
  store: TraceStore;
  claude: (payload: HookPayload) => Promise<void>;
  antigravity: (payload: HookPayload) => Promise<void>;
}

const serverUrls = new Map<string, string>();

const serverUrlOf = (dir: string): string => serverUrls.get(dir)!;

async function waitFor(predicate: () => boolean, timeoutMs = 2000): Promise<void> {
  const started = Date.now();
  while (!predicate()) {
    if (Date.now() - started > timeoutMs) throw new Error("Timed out waiting for condition");
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

async function withCapture(run: (capture: Capture) => Promise<void>): Promise<void> {
  const dir = mkdtempSync(join(tmpdir(), "what-ai-do-capture-"));
  const store = new TraceStore(join(dir, "traces.db"));
  const srv = startHttpServer({ store, bus: new TraceBus(), port: 0, host: "127.0.0.1" });
  serverUrls.set(dir, srv.url);
  const hook = (provider: ProviderId) => (payload: HookPayload) =>
    handleHookPayload(payload, {
      serverUrl: srv.url,
      source: provider === "claude" ? "claude-hook" : "antigravity-hook",
      provider,
      snapshotDir: join(dir, ".snaps"),
    });
  try {
    await run({ dir, store, claude: hook("claude"), antigravity: hook("antigravity") });
  } finally {
    srv.stop();
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
}

function inConversation(dir: string, conversationId: string) {
  return (event: string, extra: Record<string, unknown> = {}): HookPayload => ({
    hookEventName: event,
    conversationId,
    rootConversationId: "root-conv",
    workspacePaths: [dir],
    cwd: join(dir, "src"),
    modelName: "gemini-3-pro",
    ...extra,
  });
}

function payloadsOf(store: TraceStore, sessionId: string, type: string): Array<Record<string, unknown>> {
  return store
    .getSessionEvents(sessionId)
    .filter((event) => event.type === type)
    .map((event) => event.payload as unknown as Record<string, unknown>);
}

describe("hook capture", () => {
  test("uses the workspace as project root and the cwd for relative paths", async () => {
    await withCapture(async ({ dir, store, antigravity }) => {
      const root = inConversation(dir, "root-conv");
      await antigravity(
        root("PostToolUse", { toolCall: { id: "r1", name: "view_file", args: { Path: "a.ts" } }, result: "x" }),
      );
      expect(store.getSession("root-conv")?.workspaceRoot).toBe(dir);
      expect(store.getSession("root-conv")?.model).toBe("gemini-3-pro");
      expect(payloadsOf(store, "root-conv", "file_read")[0].path).toBe("a.ts");
    });
  });

  test("a data argument called description is not read as the agent sentence", async () => {
    await withCapture(async ({ dir, store, claude }) => {
      await claude({
        session_id: "desc",
        cwd: dir,
        hook_event_name: "PostToolUse",
        tool_name: "mcp__github__create_issue",
        tool_use_id: "m1",
        tool_input: { title: "Bug", description: "## Steps to reproduce" },
        tool_response: "ok",
      });
      expect(payloadsOf(store, "desc", "tool_call")[0].description).toBeUndefined();
    });
  });

  test("a failed edit, read or search is shown as failed", async () => {
    await withCapture(async ({ dir, store, claude }) => {
      const failed = (tool: string, id: string) => ({
        session_id: "fail",
        cwd: dir,
        hook_event_name: "PostToolUseFailure",
        tool_name: tool,
        tool_use_id: id,
        tool_input: { file_path: join(dir, "missing.ts"), pattern: "x" },
        error: "String to replace not found",
      });
      await claude(failed("Edit", "e1"));
      await claude(failed("Read", "r1"));
      await claude(failed("Grep", "g1"));
      const actions = compileActivity(store.getSessionTree("fail")!).groups.flatMap((g) => g.actions);
      expect(actions.map((a) => a.status)).toEqual(["error", "error", "error"]);
    });
  });

  test("keeps the agent description on running and finished actions", async () => {
    await withCapture(async ({ dir, store, antigravity, claude }) => {
      const root = inConversation(dir, "root-conv");
      const calls = [
        { name: "view_file", args: { Path: "a.ts" } },
        { name: "grep", args: { pattern: "x" } },
        { name: "run_command", args: { CommandLine: "bun test" } },
        { name: "write_file", args: { Path: "b.ts" } },
        { name: "send_message", args: { Recipient: "root-conv", Message: "All green" } },
      ];
      for (const [index, call] of calls.entries()) {
        const toolCall = { id: `d${index}`, name: call.name, args: { ...call.args, toolSummary: `Step ${index}` } };
        await antigravity(root("PreToolUse", { toolCall }));
        expect(store.getSessionEvents("root-conv").at(-1)?.payload).toMatchObject({
          description: `Step ${index}`,
        });
        await antigravity(root("PostToolUse", { toolCall, result: "ok", error: "" }));
        expect(store.getSessionEvents("root-conv").at(-1)?.payload).toMatchObject({
          description: `Step ${index}`,
        });
      }
      expect(payloadsOf(store, "root-conv", "tool_call")[0].args).toMatchObject({
        Recipient: "root-conv",
        Message: "All green",
      });

      await claude({
        hook_event_name: "PostToolUse",
        session_id: "claude-root",
        cwd: dir,
        tool_use_id: "t1",
        tool_name: "Bash",
        tool_input: { command: "ls", description: "List the project" },
        tool_response: { stdout: "a" },
      });
      expect(payloadsOf(store, "claude-root", "command")[0].description).toBe("List the project");
    });
  });

  test("records one subagent event per spawned subagent", async () => {
    await withCapture(async ({ dir, store, antigravity }) => {
      const root = inConversation(dir, "root-conv");
      const toolCall = {
        id: "c1",
        name: "invoke_subagent",
        args: {
          toolSummary: "Delegate review",
          Subagents: [
            { Prompt: "Review UI", Role: "Reviewer" },
            { Prompt: "Run tests", TypeName: "research" },
          ],
        },
      };
      await antigravity(root("PreToolUse", { toolCall }));
      const running = store.getSessionEvents("root-conv").filter((e) => e.type === "subagent");
      expect(running.map((e) => [e.toolCallId, e.state])).toEqual([
        ["c1", "running"],
        ["c1#1", "running"],
      ]);

      await antigravity(root("PostToolUse", { toolCall, result: spawnResult(CHILD_A, CHILD_B), error: "" }));
      const done = store.getSessionEvents("root-conv").filter((e) => e.type === "subagent");
      expect(done.map((e) => e.toolCallId)).toEqual(["c1", "c1#1"]);
      expect(done.map((e) => e.state)).toEqual([undefined, undefined]);
      expect(done.map((e) => e.payload)).toEqual([
        {
          agentName: "Reviewer",
          task: "Review UI",
          prompt: "Review UI",
          status: "ok",
          runId: CHILD_A,
          description: "Delegate review",
        },
        {
          agentName: "research",
          task: "Run tests",
          prompt: "Run tests",
          status: "ok",
          runId: CHILD_B,
          description: "Delegate review",
        },
      ]);
    });
  });

  test("labels an Antigravity child session and ends it when fully idle", async () => {
    await withCapture(async ({ dir, store, antigravity }) => {
      const child = inConversation(dir, CHILD_A);
      await antigravity(
        child("PostToolUse", { toolCall: { id: "r1", name: "view_file", args: { Path: "a.ts" } }, result: "x" }),
      );
      const session = store.getSession(CHILD_A);
      expect(session).toMatchObject({
        parentSessionId: "root-conv",
        runId: CHILD_A,
        agentName: "antigravity-subagent",
        agentType: "subagent",
      });
      expect(session?.title).toStartWith("Subagente · Antigravity · ");
      expect(store.getSessionEvents(CHILD_A).map((e) => e.source)).toEqual([
        "antigravity-hook",
        "antigravity-hook",
      ]);

      await antigravity(child("Stop", { fullyIdle: true, error: "" }));
      expect(store.getSession(CHILD_A)?.status).toBe("completed");
      expect(payloadsOf(store, CHILD_A, "session_end")).toHaveLength(1);
    });
  });

  test("stores a prompt only when it changes and never for subagents", async () => {
    await withCapture(async ({ dir, store, antigravity }) => {
      const root = inConversation(dir, "root-conv");
      const step = (id: string, prompt: string) => ({
        lastUserInput: prompt,
        toolCall: { id, name: "view_file", args: { Path: "a.ts" } },
      });
      await antigravity(root("PreToolUse", step("p1", "Fix the bug")));
      await antigravity(root("PostToolUse", { ...step("p1", "Fix the bug"), result: "x" }));
      await antigravity(root("Stop", { lastUserInput: "Fix the bug", fullyIdle: true }));
      await antigravity(root("PreToolUse", step("p2", "Now add tests")));

      expect(payloadsOf(store, "root-conv", "thought")).toEqual([
        { summary: "Fix the bug", detail: "Fix the bug", kind: "prompt" },
        { summary: "Now add tests", detail: "Now add tests", kind: "prompt" },
      ]);
      expect(store.getSession("root-conv")?.prompt).toBe("Fix the bug");
      expect(store.getSessionEvents("root-conv").map((e) => e.type)).toEqual([
        "session_start",
        "thought",
        "file_read",
        "thought",
        "file_read",
      ]);

      await antigravity(inConversation(dir, CHILD_A)("PreToolUse", step("p3", "Parent prompt")));
      expect(payloadsOf(store, CHILD_A, "thought")).toEqual([]);
      expect(store.getSession(CHILD_A)?.prompt).toBeUndefined();
    });
  });

  test("stores the Claude prompt and the subagent final message", async () => {
    await withCapture(async ({ dir, store, claude }) => {
      await claude({ hook_event_name: "UserPromptSubmit", session_id: "cl", cwd: dir, prompt: "Ship it" });
      expect(payloadsOf(store, "cl", "thought")).toMatchObject([
        { summary: "Ship it", detail: "Ship it", kind: "prompt" },
      ]);

      await claude({
        hook_event_name: "SubagentStop",
        session_id: "cl",
        cwd: dir,
        agent_id: "agent-1",
        agent_type: "Explore",
        last_assistant_message: "Found 3 files",
      });
      expect(payloadsOf(store, "cl::agent-1", "session_end")[0].summary).toBe("Found 3 files");
      expect(store.getSession("cl::agent-1")?.summary).toBe("Found 3 files");
    });
  });
});

async function inStore(run: (store: TraceStore) => void | Promise<void>): Promise<void> {
  const store = new TraceStore(":memory:");
  try {
    await run(store);
  } finally {
    store.close();
  }
}

function addSession(
  store: TraceStore,
  id: string,
  extra: { parentSessionId?: string; runId?: string } = {},
): void {
  store.createSession({ id, title: id, agentName: "agent", ...extra });
}

function addSpawn(store: TraceStore, sessionId: string, toolCallId: string, runId: string): void {
  store.appendEvent(sessionId, {
    type: "subagent",
    source: "mcp",
    toolCallId,
    payload: { agentName: "worker", task: "Work", status: "ok", runId },
  });
}

const linkOf = (store: TraceStore, id: string) => {
  const session = store.getSession(id);
  return [session?.parentSessionId, session?.originToolCallId];
};

describe("existing harness linking", () => {
  test("Codex spawn results link a child registered with the same run id", async () => {
    await withCapture(async ({ dir, store }) => {
      addSession(store, "cx-child", { parentSessionId: "cx-root", runId: "cx-run" });
      await handleHookPayload(
        {
          hook_event_name: "PostToolUse",
          session_id: "cx-root",
          cwd: dir,
          tool_use_id: "cx-call",
          tool_name: "task",
          tool_input: { description: "Scan", prompt: "Scan all" },
          tool_response: { agent_id: "cx-run" },
        },
        { serverUrl: serverUrlOf(dir), source: "codex-hook", provider: "codex", snapshotDir: join(dir, ".snaps") },
      );
      expect(linkOf(store, "cx-child")).toEqual(["cx-root", "cx-call"]);
    });
  });

  test("OpenCode children keep their parent after the task result", async () => {
    await withCapture(async ({ dir, store }) => {
      const options = { serverUrl: serverUrlOf(dir), cwd: dir };
      handleOpencodeSessionEvent(
        { event: { type: "session.created", properties: { info: { id: "oc-kid", parentID: "oc-root" } } } },
        options,
      );
      await waitFor(() => Boolean(store.getSession("oc-kid")));
      handleOpencodeToolAfter(
        { sessionID: "oc-root", tool: "task", callID: "oc-call", args: { description: "Fix" } },
        { output: "done" },
        options,
      );
      await waitFor(() => payloadsOf(store, "oc-root", "subagent").length === 1);
      expect(linkOf(store, "oc-kid")[0]).toBe("oc-root");
      expect(store.listChildSessions("oc-root").map((s) => s.id)).toEqual(["oc-kid"]);
    });
  });

  test("Pi children link to the parent spawn by run id in either order", async () => {
    await inStore((store) => {
      addSession(store, "pi-root");
      addSession(store, "pi-early", { parentSessionId: "pi-root", runId: "r1" });
      addSpawn(store, "pi-root", "call-1", "r1");
      addSpawn(store, "pi-root", "call-2", "r2");
      addSession(store, "pi-late", { parentSessionId: "pi-root", runId: "r2" });
      expect(linkOf(store, "pi-early")).toEqual(["pi-root", "call-1"]);
      expect(linkOf(store, "pi-late")).toEqual(["pi-root", "call-2"]);
    });
  });
});

describe("store subagent linking", () => {
  test("adopts a child by session id, scoped id or run id of an ancestor", async () => {
    await inStore((store) => {
      addSession(store, "root");
      addSession(store, "root::a", { parentSessionId: "root", runId: "a" });
      addSession(store, "conv-b", { parentSessionId: "root", runId: "conv-b" });
      addSession(store, "root::c", { parentSessionId: "root", runId: "c" });
      addSession(store, "kid-d", { parentSessionId: "root", runId: "d" });
      addSpawn(store, "root::a", "s-b", "conv-b");
      addSpawn(store, "root::a", "s-c", "c");
      addSpawn(store, "root::a", "s-d", "d");
      expect(linkOf(store, "conv-b")).toEqual(["root::a", "s-b"]);
      expect(linkOf(store, "root::c")).toEqual(["root::a", "s-c"]);
      expect(linkOf(store, "kid-d")).toEqual(["root::a", "s-d"]);
    });
  });

  test("replaces the provisional parent when the child appears after the spawn", async () => {
    await inStore((store) => {
      addSession(store, "root");
      addSession(store, "root::a", { parentSessionId: "root", runId: "a" });
      addSpawn(store, "root::a", "s-b", "conv-b");
      addSpawn(store, "root::a", "s-c", "c");
      addSession(store, "conv-b", { parentSessionId: "root", runId: "conv-b" });
      addSession(store, "root::c", { parentSessionId: "root", runId: "c" });
      expect(linkOf(store, "conv-b")).toEqual(["root::a", "s-b"]);
      expect(linkOf(store, "root::c")).toEqual(["root::a", "s-c"]);
    });
  });

  test("never creates a parent cycle", async () => {
    await inStore((store) => {
      addSession(store, "root");
      addSession(store, "mid", { parentSessionId: "root" });
      addSpawn(store, "mid", "s-root", "root");
      addSpawn(store, "mid", "s-self", "mid");
      expect(store.getSession("root")?.parentSessionId).toBeUndefined();
      expect(store.getSession("mid")?.parentSessionId).toBe("root");
    });
  });

  test("reactivates an ended session only on newer activity", async () => {
    await inStore((store) => {
      addSession(store, "s");
      store.endSession("s", { status: "completed" }, "mcp", Date.now() + 1000);
      const endedAt = store.getSession("s")!.endedAt!;
      const thought = (timestamp: number) =>
        store.appendEvent("s", {
          type: "thought",
          source: "mcp",
          timestamp,
          payload: { summary: `${timestamp}`, detail: `${timestamp}` },
        });

      thought(endedAt - 1);
      expect(store.getSession("s")?.status).toBe("completed");
      thought(endedAt);
      expect(store.getSession("s")).toMatchObject({ status: "active", endedAt: undefined });

      store.appendEvent("s", {
        type: "command",
        source: "mcp",
        toolCallId: "late",
        state: "running",
        payload: { command: "ls", status: "ok" },
      });
      store.endSession("s", { status: "completed" }, "mcp", Date.now() + 1000);
      expect(store.getSession("s")?.status).toBe("completed");
    });
  });
});

describe("antigravity subagents end to end", () => {
  test("two parallel subagents and a nested one keep name, task and parent", async () => {
    await withCapture(async ({ dir, store, antigravity }) => {
      const nested = "69d26904-cccc-4c1e-9b0a-000000000003";
      const root = inConversation(dir, "root-conv");
      const childA = inConversation(dir, CHILD_A);
      const childB = inConversation(dir, CHILD_B);
      const childC = inConversation(dir, nested);
      const view = (id: string) => ({ toolCall: { id, name: "view_file", args: { Path: "a.ts" } }, result: "x" });
      const spawnBoth = {
        id: "c1",
        name: "invoke_subagent",
        args: {
          Subagents: [
            { Prompt: "Review UI", Role: "Reviewer", TypeName: "browser" },
            { Prompt: "Run tests", Role: "Tester", TypeName: "research" },
          ],
        },
      };
      const spawnNested = {
        id: "c2",
        name: "invoke_subagent",
        args: { Prompt: "Map repo", Role: "Explorer", TypeName: "research" },
      };

      await antigravity(root("PreToolUse", { toolCall: spawnBoth }));
      await antigravity(childA("PostToolUse", view("a1")));
      await antigravity(root("PostToolUse", { toolCall: spawnBoth, result: spawnResult(CHILD_A, CHILD_B), error: "" }));
      await antigravity(childB("PostToolUse", view("b1")));
      await antigravity(childA("PreToolUse", { toolCall: spawnNested }));
      await antigravity(childC("PostToolUse", view("n1")));
      await antigravity(childA("PostToolUse", { toolCall: spawnNested, result: spawnResult(nested), error: "" }));

      expect(linkOf(store, CHILD_A)).toEqual(["root-conv", "c1"]);
      expect(linkOf(store, CHILD_B)).toEqual(["root-conv", "c1#1"]);
      expect(linkOf(store, nested)).toEqual([CHILD_A, "c2"]);
      const spawned = [...payloadsOf(store, "root-conv", "subagent"), ...payloadsOf(store, CHILD_A, "subagent")];
      expect(spawned.map((p) => [p.agentName, p.task, p.runId])).toEqual([
        ["Reviewer", "Review UI", CHILD_A],
        ["Tester", "Run tests", CHILD_B],
        ["Explorer", "Map repo", nested],
      ]);
    });
  });

  test("parallel Claude Agent calls render as one delegation each, with its subagent", async () => {
    await withCapture(async ({ dir, store, claude }) => {
      const base = { session_id: "par", cwd: dir };
      const call = (event: string, tool: string, description: string, extra: Record<string, unknown> = {}) => ({
        ...base,
        hook_event_name: event,
        tool_name: "Agent",
        tool_use_id: tool,
        tool_input: { description, prompt: `${description} a fondo`, subagent_type: "general-purpose" },
        ...extra,
      });
      const sub = (event: string, agentId: string, extra: Record<string, unknown> = {}) => ({
        ...base,
        hook_event_name: event,
        agent_id: agentId,
        agent_type: "general-purpose",
        ...extra,
      });
      const done = (agentId: string, text: string) => ({
        tool_response: { status: "completed", agentId, content: [{ type: "text", text }] },
      });

      await claude(call("PreToolUse", "tu-1", "Revisar src"));
      await claude(sub("SubagentStart", "a111"));
      await claude(call("PreToolUse", "tu-2", "Revisar docs"));
      await claude(sub("SubagentStart", "a222"));
      await Bun.sleep(5);
      await claude(sub("SubagentStop", "a111", { last_assistant_message: "Exporta add" }));
      await claude(call("PostToolUse", "tu-1", "Revisar src", done("a111", "Exporta add")));
      await claude(sub("SubagentStop", "a222", { last_assistant_message: "Es una demo" }));
      await claude(call("PostToolUse", "tu-2", "Revisar docs", done("a222", "Es una demo")));

      const actions = compileActivity(store.getSessionTree("par")!).groups.flatMap((g) => g.actions);
      expect(
        actions.map((a) => [a.number, a.sentence, a.subagent?.sessionId, a.subagent?.result, a.parallelWith]),
      ).toEqual([
        ["1", "Revisar src", "par::a111", "Exporta add", ["2"]],
        ["2", "Revisar docs", "par::a222", "Es una demo", ["1"]],
      ]);
    });
  });

  test("an internal Claude subagent stop with no agent type records nothing", async () => {
    await withCapture(async ({ dir, store, claude }) => {
      const stop = { hook_event_name: "SubagentStop", session_id: "int", cwd: dir, last_assistant_message: "Resumen" };
      await claude({ ...stop, agent_id: "compact", agent_type: "" });
      await claude({ ...stop, agent_id: "suggest" });

      expect(store.listSessions()).toEqual([]);
    });
  });

  test("a Claude task notification is not recorded as a user request", async () => {
    await withCapture(async ({ dir, store, claude }) => {
      const prompt = (text: string) => ({
        session_id: "note",
        cwd: dir,
        hook_event_name: "UserPromptSubmit",
        prompt: text,
      });
      await claude(prompt("Revisa el proyecto"));
      await claude(prompt("<task-notification>\n<task-id>a111</task-id>\n<status>completed</status>"));

      const tree = compileActivity(store.getSessionTree("note")!);
      expect(tree.groups.map((group) => group.prompt)).toEqual(["Revisa el proyecto"]);
    });
  });

  test("a Claude subagent hand-back is not recorded as a user request", async () => {
    await withCapture(async ({ dir, store, claude }) => {
      const prompt = (text: string) => ({
        session_id: "back",
        cwd: dir,
        hook_event_name: "UserPromptSubmit",
        prompt: text,
      });
      await claude(prompt("Revisa el proyecto"));
      await claude(prompt('<agent-message from="a111">\n[Subagent hand-back] Exporta add\n</agent-message>'));

      const tree = compileActivity(store.getSessionTree("back")!);
      expect(tree.groups.map((group) => group.prompt)).toEqual(["Revisa el proyecto"]);
    });
  });

  test("a nested Claude subagent hangs from its spawner", async () => {
    await withCapture(async ({ dir, store, claude }) => {
      const hook = (event: string, agentId: string, extra: Record<string, unknown> = {}) => ({
        hook_event_name: event,
        session_id: "cl",
        cwd: dir,
        agent_id: agentId,
        agent_type: "Explore",
        ...extra,
      });
      await claude(hook("SubagentStart", "outer"));
      await claude(hook("SubagentStart", "inner"));
      await claude(
        hook("PostToolUse", "outer", {
          tool_use_id: "tu-inner",
          tool_name: "Task",
          tool_input: { description: "Dig", prompt: "Dig deeper" },
          tool_response: { agent_id: "inner" },
        }),
      );
      expect(linkOf(store, "cl::inner")).toEqual(["cl::outer", "tu-inner"]);
    });
  });
});

describe("repeated user requests", () => {
  const groupsOf = (store: TraceStore, sessionId: string) =>
    compileActivity(store.getSessionTree(sessionId)!).groups.map((group) => group.prompt);

  test("every Claude submission is recorded, even with the same text", async () => {
    await withCapture(async ({ dir, store, claude }) => {
      const submit = (promptId?: string) =>
        claude({
          hook_event_name: "UserPromptSubmit",
          session_id: "rep",
          cwd: dir,
          prompt: "continúa",
          ...(promptId ? { prompt_id: promptId } : {}),
        });
      await submit("p-1");
      await submit("p-1");
      await submit("p-2");
      await submit();
      expect(groupsOf(store, "rep")).toEqual(["continúa", "continúa", "continúa"]);
    });
  });

  test("an Antigravity request is recorded once per user input in its transcript", async () => {
    await withCapture(async ({ dir, store, antigravity }) => {
      const transcriptPath = join(dir, "transcript_full.jsonl");
      const line = (step: number, type: string) => `${JSON.stringify({ step_index: step, type })}\n`;
      writeFileSync(transcriptPath, line(0, "USER_INPUT") + line(1, "PLANNER_RESPONSE"));
      const root = inConversation(dir, "root-conv");
      const read = (id: string) =>
        antigravity(
          root("PreToolUse", {
            transcriptPath,
            lastUserInput: "continúa",
            toolCall: { id, name: "view_file", args: { Path: "a.ts" } },
          }),
        );
      await read("a");
      await read("b");
      expect(groupsOf(store, "root-conv")).toEqual(["continúa"]);
      appendFileSync(transcriptPath, line(10, "USER_INPUT"));
      await read("c");
      expect(groupsOf(store, "root-conv")).toEqual(["continúa", "continúa"]);
    });
  });
});
