import { describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { startHttpServer } from "../src/server/http";
import { TraceBus } from "../src/store/bus";
import { TraceStore } from "../src/store/sqlite";

describe("MCP Server, Auth & Ingest/SSE API", () => {
  test("ingests events over REST, compiles graph, exports excalidraw, and streams SSE", async () => {
    const store = new TraceStore(":memory:");
    const bus = new TraceBus();
    const srv = startHttpServer({
      store,
      bus,
      port: 0,
      host: "127.0.0.1",
    });

    try {
      const base = srv.url;

      const healthRes = await fetch(`${base}/health`);
      expect(healthRes.status).toBe(200);
      const health = (await healthRes.json()) as { ok: boolean; authRequired: boolean };
      expect(health.ok).toBe(true);
      expect(health.authRequired).toBe(false);

      const createRes = await fetch(`${base}/api/sessions`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          title: "HTTP test session",
          agentName: "pi",
          model: "claude-sonnet",
          source: "pi-bridge",
        }),
      });
      expect(createRes.status).toBe(201);
      const created = (await createRes.json()) as { id: string; viewerUrl: string };
      expect(created.id).toBeTruthy();

      // Open SSE stream before ingesting an event
      const sseController = new AbortController();
      const sseRes = await fetch(`${base}/api/sessions/${created.id}/stream`, {
        signal: sseController.signal,
      });
      expect(sseRes.status).toBe(200);
      expect(sseRes.headers.get("content-type")).toContain("text/event-stream");
      const reader = sseRes.body!.getReader();

      const ingestRes = await fetch(`${base}/api/ingest`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          sessionId: created.id,
          event: {
            type: "file_edit",
            source: "pi-bridge",
            toolCallId: "tc-edit-1",
            payload: {
              path: "src/hello.ts",
              before: "export const x = 1;\n",
              after: "export const x = 2;\nexport const y = 3;\n",
              summary: "Bump x and add y",
            },
          },
        }),
      });
      expect(ingestRes.status).toBe(200);
      const ingested = (await ingestRes.json()) as { eventId: string; seq: number };
      expect(ingested.seq).toBe(2);

      // Verify SSE delivered at least one event frame
      const decoder = new TextDecoder();
      let sseChunk = "";
      for (let i = 0; i < 4; i++) {
        const { value, done } = await reader.read();
        if (done) break;
        sseChunk += decoder.decode(value, { stream: true });
        if (sseChunk.includes("event: trace")) break;
      }
      sseController.abort();
      expect(sseChunk).toContain("event: trace");
      expect(sseChunk).toContain("src/hello.ts");

      // Check compiled graph
      const graphRes = await fetch(`${base}/api/sessions/${created.id}/graph?layout=wrapped`);
      expect(graphRes.status).toBe(200);
      const graph = (await graphRes.json()) as {
        nodes: Array<{ id: string; type: string; stats?: { additions?: number; deletions?: number } }>;
      };
      const editNode = graph.nodes.find((n) => n.type === "file_edit");
      expect(editNode?.stats?.additions).toBe(2);
      expect(editNode?.stats?.deletions).toBe(1);

      // Check event detail includes red/green diffHunks
      const evRes = await fetch(`${base}/api/sessions/${created.id}/events/${ingested.eventId}`);
      expect(evRes.status).toBe(200);
      const evDetail = (await evRes.json()) as { payload: { diffHunks: Array<{ lines: unknown[] }> } };
      expect(evDetail.payload.diffHunks.length).toBe(1);

      // Check .excalidraw export
      const exRes = await fetch(`${base}/api/sessions/${created.id}/export.excalidraw`);
      expect(exRes.status).toBe(200);
      const exDoc = (await exRes.json()) as { type: string; version: number; elements: unknown[] };
      expect(exDoc.type).toBe("excalidraw");
      expect(exDoc.version).toBe(2);
      expect(exDoc.elements.length).toBeGreaterThan(0);
    } finally {
      srv.stop();
      store.close();
    }
  });

  test("enforces Bearer token and cookie auth on /mcp, /api/*, and UI when authToken is configured", async () => {
    const store = new TraceStore(":memory:");
    const bus = new TraceBus();
    const token = "secret-test-token-123";
    const srv = startHttpServer({
      store,
      bus,
      port: 0,
      host: "127.0.0.1",
      authToken: token,
    });

    try {
      const base = srv.url;

      // /health stays unauthenticated
      expect((await fetch(`${base}/health`)).status).toBe(200);

      // Unauthenticated requests are rejected with 401
      expect((await fetch(`${base}/api/sessions`)).status).toBe(401);
      expect((await fetch(`${base}/`)).status).toBe(401);
      expect(
        (
          await fetch(`${base}/mcp`, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: "{}",
          })
        ).status,
      ).toBe(401);

      // Bearer token grants access to API
      const authed = await fetch(`${base}/api/sessions`, {
        headers: { authorization: `Bearer ${token}` },
      });
      expect(authed.status).toBe(200);

      // Visiting /?token=... redirects to / and sets HttpOnly cookie
      const loginRes = await fetch(`${base}/?token=${token}`, { redirect: "manual" });
      expect(loginRes.status).toBe(302);
      const setCookie = loginRes.headers.get("set-cookie") ?? "";
      expect(setCookie).toContain("what_ai_do_token=");
      expect(setCookie).toContain("HttpOnly");

      // Sending the cookie grants access to /api/sessions
      const cookieHeader = setCookie.split(";")[0];
      const withCookie = await fetch(`${base}/api/sessions`, {
        headers: { cookie: cookieHeader },
      });
      expect(withCookie.status).toBe(200);
    } finally {
      srv.stop();
      store.close();
    }
  });

  test("exposes strictly passive MCP tools over Streamable HTTP /mcp and records trace end-to-end", async () => {
    const store = new TraceStore(":memory:");
    const bus = new TraceBus();
    const token = "mcp-streamable-token";
    const srv = startHttpServer({
      store,
      bus,
      port: 0,
      host: "127.0.0.1",
      authToken: token,
    });

    try {
      const transport = new StreamableHTTPClientTransport(new URL(`${srv.url}/mcp`), {
        requestInit: {
          headers: { authorization: `Bearer ${token}` },
        },
      });
      const client = new Client({ name: "test-mcp-client", version: "1.0.0" });
      await client.connect(transport);

      const { tools } = await client.listTools();
      const toolNames = tools.map((t) => t.name).sort();
      expect(toolNames).toEqual([
        "analyze_session_process",
        "delete_all_sessions",
        "delete_event",
        "delete_session",
        "end_session",
        "get_session_events",
        "get_session_graph",
        "list_proposals",
        "list_sessions",
        "log_command",
        "log_explore",
        "log_file_edit",
        "log_file_read",
        "log_thought",
        "log_tool_call",
        "prepare_improvement",
        "save_proposal",
        "start_session",
        "update_proposal",
      ]);

      const startResult = await client.callTool({
        name: "start_session",
        arguments: { title: "MCP Client Session", agentName: "pi", model: "test-model" },
      });
      const startText = (startResult.content as Array<{ type: string; text: string }>)[0].text;
      const startJson = JSON.parse(startText) as { sessionId: string; viewerUrl: string };
      expect(startJson.sessionId).toBeTruthy();

      await client.callTool({
        name: "log_thought",
        arguments: {
          sessionId: startJson.sessionId,
          summary: "Checking architecture",
          detail: "Reading files before editing.",
        },
      });

      await client.callTool({
        name: "log_file_edit",
        arguments: {
          sessionId: startJson.sessionId,
          path: "src/demo.ts",
          before: "export const a = 1;\n",
          after: "export const a = 2;\n",
        },
      });

      const graphResult = await client.callTool({
        name: "get_session_graph",
        arguments: { sessionId: startJson.sessionId },
      });
      const graphJson = JSON.parse(
        (graphResult.content as Array<{ type: string; text: string }>)[0].text,
      ) as { summary: { filesEdited: number; totalAdditions: number; totalDeletions: number } };

      expect(graphJson.summary.filesEdited).toBe(1);
      expect(graphJson.summary.totalAdditions).toBe(1);
      expect(graphJson.summary.totalDeletions).toBe(1);

      await client.close();
    } finally {
      srv.stop();
      store.close();
    }
  });

  test("exposes read-only WAD MCP tools with redaction, child events and evidence-backed analysis", async () => {
    const store = new TraceStore(":memory:");
    const bus = new TraceBus();
    const token = "wad-mcp-token";
    const srv = startHttpServer({
      store,
      bus,
      port: 0,
      host: "127.0.0.1",
      authToken: token,
    });
    const projectDir = mkdtempSync(join(tmpdir(), "what-ai-do-mcp-wad-"));
    const secretToken = `ghp_${"Q".repeat(36)}`;

    try {
      const parent = store.createSession({
        title: `Parent ${secretToken}`,
        agentName: "pi",
        workspaceRoot: projectDir,
        source: "pi-bridge",
      });
      const errorCommand = {
        command: "bun test --path src/demo.ts",
        cwd: ".",
        exitCode: 1,
        stdout: "",
        stderr: `failed with ${secretToken}`,
        status: "error" as const,
      };
      const firstFailure = store.appendEvent(parent.id, {
        type: "command",
        source: "pi-bridge",
        payload: errorCommand,
      });
      store.appendEvent(parent.id, {
        type: "command",
        source: "pi-bridge",
        payload: errorCommand,
      });
      store.appendEvent(parent.id, {
        type: "command",
        source: "pi-bridge",
        payload: { ...errorCommand, exitCode: 0, status: "ok", stderr: "" },
      });
      const child = store.createSession({
        title: "Child explorer",
        agentName: "explorer",
        workspaceRoot: projectDir,
        parentSessionId: parent.id,
        source: "pi-bridge-child",
      });
      store.appendEvent(child.id, {
        type: "thought",
        source: "pi-bridge-child",
        payload: { summary: "child step", detail: "child detail", kind: "thinking" },
      });
      const sessionCountBefore = store.listSessions(10000).length;

      const transport = new StreamableHTTPClientTransport(new URL(`${srv.url}/mcp`), {
        requestInit: { headers: { authorization: `Bearer ${token}` } },
      });
      const client = new Client({ name: "wad-mcp-test", version: "1.0.0" });
      await client.connect(transport);

      const textOf = (result: Awaited<ReturnType<typeof client.callTool>>) =>
        (result.content as Array<{ type: string; text: string }>)[0].text;

      const listed = JSON.parse(
        textOf(
          await client.callTool({
            name: "list_sessions",
            arguments: { limit: 10, workspaceRoot: projectDir },
          }),
        ),
      ) as { ok: boolean; total: number; sessions: Array<{ id: string; title: string; status: string }> };
      expect(listed.ok).toBe(true);
      expect(listed.total).toBe(2);
      expect(listed.sessions.map((s) => s.id)).toEqual(expect.arrayContaining([parent.id, child.id]));
      expect(JSON.stringify(listed)).not.toContain(secretToken);

      const rootEvents = JSON.parse(
        textOf(
          await client.callTool({
            name: "get_session_events",
            arguments: { sessionId: parent.id, limit: 2 },
          }),
        ),
      ) as {
        ok: boolean;
        total: number;
        hasMore: boolean;
        events: Array<{ id: string; type: string; sessionId: string }>;
      };
      expect(rootEvents.ok).toBe(true);
      expect(rootEvents.total).toBe(6);
      expect(rootEvents.events).toHaveLength(2);
      expect(rootEvents.hasMore).toBe(true);
      expect(rootEvents.events[1].id).toBe(firstFailure.id);
      expect(JSON.stringify(rootEvents)).not.toContain(secretToken);

      const thoughtOnly = JSON.parse(
        textOf(
          await client.callTool({
            name: "get_session_events",
            arguments: { sessionId: parent.id, types: ["thought"] },
          }),
        ),
      ) as { total: number; events: Array<{ sessionId: string; type: string }> };
      expect(thoughtOnly.total).toBe(1);
      expect(thoughtOnly.events[0].sessionId).toBe(child.id);
      expect(thoughtOnly.events[0].type).toBe("thought");

      const withoutChildren = JSON.parse(
        textOf(
          await client.callTool({
            name: "get_session_events",
            arguments: { sessionId: parent.id, limit: 50, includeChildren: false },
          }),
        ),
      ) as { total: number };
      expect(withoutChildren.total).toBe(4);

      const analyzed = JSON.parse(
        textOf(
          await client.callTool({
            name: "analyze_session_process",
            arguments: { sessionId: parent.id, projectDir },
          }),
        ),
      ) as {
        analyzedSessions: string[];
        metrics: { retryLoops: number };
        findings: Array<{
          category: string;
          evidence: { eventIds: string[]; seqs: number[]; commands: string[] };
        }>;
        proposals: Array<{ kind: string; evidenceIds: string[] }>;
      };
      expect(analyzed.analyzedSessions).toEqual(expect.arrayContaining([parent.id, child.id]));
      expect(analyzed.metrics.retryLoops).toBeGreaterThanOrEqual(1);
      const retryFinding = analyzed.findings.find((f) => f.category === "command_retry");
      expect(retryFinding).toBeDefined();
      expect(retryFinding?.evidence.eventIds).toContain(firstFailure.id);
      expect(retryFinding?.evidence.seqs.length).toBeGreaterThan(0);
      expect(retryFinding?.evidence.commands).toContain("bun test --path src/demo.ts");
      expect(analyzed.proposals.length).toBeGreaterThan(0);
      for (const proposal of analyzed.proposals) {
        expect(["agent", "skill", "hook"]).toContain(proposal.kind);
        expect(proposal.evidenceIds.length).toBeGreaterThan(0);
      }
      expect(JSON.stringify(analyzed)).not.toContain(secretToken);

      // Strictly read-only: no workspace files/ledger written and no sessions created.
      expect(readdirSync(projectDir)).toEqual([]);
      expect(existsSync(join(projectDir, ".what-ai-do", "wad-learning.json"))).toBe(false);
      expect(store.listSessions(10000).length).toBe(sessionCountBefore);

      const missingEvents = JSON.parse(
        textOf(
          await client.callTool({
            name: "get_session_events",
            arguments: { sessionId: "missing-session" },
          }),
        ),
      ) as { ok: boolean; error: string };
      expect(missingEvents.ok).toBe(false);
      expect(missingEvents.error).toContain("missing-session");

      const missingAnalysis = JSON.parse(
        textOf(
          await client.callTool({
            name: "analyze_session_process",
            arguments: { sessionId: "missing-session" },
          }),
        ),
      ) as { ok: boolean; error: string };
      expect(missingAnalysis.ok).toBe(false);
      expect(missingAnalysis.error).toContain("missing-session");
      expect(store.listSessions(10000).length).toBe(sessionCountBefore);

      await client.close();
    } finally {
      srv.stop();
      store.close();
      rmSync(projectDir, { recursive: true, force: true });
    }
  });

  test("serves authenticated read-only WAD analysis endpoints with children, bounds and redaction", async () => {
    const store = new TraceStore(":memory:");
    const bus = new TraceBus();
    const token = "wad-http-token";
    const srv = startHttpServer({
      store,
      bus,
      port: 0,
      host: "127.0.0.1",
      authToken: token,
    });
    const secretToken = `sk-${"R".repeat(36)}`;
    const authHeaders = { authorization: `Bearer ${token}` };

    try {
      const older = store.createSession({
        title: "Older session",
        agentName: "pi",
        source: "pi-bridge",
      });
      store.appendEvent(older.id, {
        type: "command",
        source: "pi-bridge",
        payload: {
          command: `echo ${secretToken}`,
          cwd: ".",
          exitCode: 1,
          stdout: "",
          stderr: "boom",
          status: "error",
        },
      });
      await Bun.sleep(5);
      const parent = store.createSession({
        title: `Parent ${secretToken}`,
        agentName: "pi",
        source: "pi-bridge",
      });
      store.appendEvent(parent.id, {
        type: "command",
        source: "pi-bridge",
        payload: {
          command: "bun test --path src/app.ts",
          cwd: ".",
          exitCode: 1,
          stdout: "",
          stderr: "fail",
          status: "error",
        },
      });
      store.appendEvent(parent.id, {
        type: "command",
        source: "pi-bridge",
        payload: {
          command: "bun test --path src/app.ts",
          cwd: ".",
          exitCode: 1,
          stdout: "",
          stderr: "fail again",
          status: "error",
        },
      });
      store.appendEvent(parent.id, {
        type: "command",
        source: "pi-bridge",
        payload: {
          command: "bun test --path src/app.ts",
          cwd: ".",
          exitCode: 0,
          stdout: "ok",
          stderr: "",
          status: "ok",
        },
      });
      const child = store.createSession({
        title: "Child reviewer",
        agentName: "reviewer",
        parentSessionId: parent.id,
        source: "pi-bridge-child",
      });
      store.appendEvent(child.id, {
        type: "thought",
        source: "pi-bridge-child",
        payload: { summary: "reviewing child", detail: "child evidence", kind: "thinking" },
      });

      expect((await fetch(`${srv.url}/api/sessions/${parent.id}/analysis`)).status).toBe(401);
      expect((await fetch(`${srv.url}/api/wad/insights`)).status).toBe(401);

      const missing = await fetch(`${srv.url}/api/sessions/does-not-exist/analysis`, {
        headers: authHeaders,
      });
      expect(missing.status).toBe(404);

      const analysisRes = await fetch(`${srv.url}/api/sessions/${parent.id}/analysis`, {
        headers: authHeaders,
      });
      expect(analysisRes.status).toBe(200);
      const analysis = (await analysisRes.json()) as {
        analyzedSessions: string[];
        metrics: { retryLoops: number };
        findings: Array<{ category: string }>;
        proposals: Array<{ kind: string }>;
      };
      expect(analysis.analyzedSessions).toEqual(expect.arrayContaining([parent.id, child.id]));
      expect(analysis.analyzedSessions).not.toContain(older.id);
      expect(analysis.metrics.retryLoops).toBeGreaterThanOrEqual(1);
      expect(analysis.findings.some((f) => f.category === "command_retry")).toBe(true);
      expect(analysis.proposals.length).toBeGreaterThan(0);
      expect(JSON.stringify(analysis)).not.toContain(secretToken);

      const insightsRes = await fetch(`${srv.url}/api/wad/insights`, { headers: authHeaders });
      expect(insightsRes.status).toBe(200);
      const insights = (await insightsRes.json()) as {
        analyzedSessions: string[];
        findings: Array<{ category: string }>;
        proposals: Array<{ kind: string }>;
      };
      expect(insights.analyzedSessions).toEqual(
        expect.arrayContaining([older.id, parent.id, child.id]),
      );
      expect(insights.findings.length).toBeGreaterThan(0);
      expect(insights.proposals.length).toBeGreaterThan(0);
      expect(JSON.stringify(insights)).not.toContain(secretToken);

      const boundedRes = await fetch(`${srv.url}/api/wad/insights?last=1`, {
        headers: authHeaders,
      });
      expect(boundedRes.status).toBe(200);
      const bounded = (await boundedRes.json()) as { analyzedSessions: string[] };
      expect(bounded.analyzedSessions).not.toContain(older.id);
      expect(bounded.analyzedSessions.length).toBeGreaterThanOrEqual(1);
      expect(bounded.analyzedSessions.length).toBeLessThanOrEqual(2);
      for (const id of bounded.analyzedSessions) {
        expect([parent.id, child.id]).toContain(id);
      }
    } finally {
      srv.stop();
      store.close();
    }
  });

  test("sanitizes untrusted caller-supplied diffHunks on /api/ingest (sensitive, secret, binary, oversized)", async () => {
    const store = new TraceStore(":memory:");
    const srv = startHttpServer({
      store,
      bus: new TraceBus(),
      port: 0,
      host: "127.0.0.1",
      authToken: "probe-token",
    });

    const secretToken = "ghp_" + "Z".repeat(36);

    try {
      // 1. Sensitive filename (id_rsa_backup / service-credentials.json)
      for (const sensitivePath of ["id_rsa_backup", "service-credentials.json"]) {
        const res = await fetch(`${srv.url}/api/ingest`, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            authorization: "Bearer probe-token",
          },
          body: JSON.stringify({
            event: {
              type: "file_edit",
              source: "probe",
              payload: {
                path: sensitivePath,
                diffHunks: [
                  {
                    oldStart: 0,
                    oldLines: 0,
                    newStart: 1,
                    newLines: 1,
                    header: "@@ -0,0 +1,1 @@",
                    lines: [{ kind: "add", text: secretToken }],
                  },
                ],
                additions: 1,
                deletions: 0,
              },
            },
          }),
        });
        expect(res.status).toBe(200);
        const { sessionId, eventId } = (await res.json()) as {
          sessionId: string;
          eventId: string;
        };
        const detail = await (
          await fetch(`${srv.url}/api/sessions/${sessionId}/events/${eventId}`, {
            headers: { authorization: "Bearer probe-token" },
          })
        ).json();
        expect(JSON.stringify(detail)).not.toContain(secretToken);
        expect(detail.payload.diffHunks).toEqual([]);
        expect(detail.payload.skippedReason).toBe("sensitive");
      }

      // 2. Normal file with embedded secret in caller-supplied diffHunks -> redacted
      const secretRes = await fetch(`${srv.url}/api/ingest`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: "Bearer probe-token",
        },
        body: JSON.stringify({
          event: {
            type: "file_edit",
            source: "probe",
            payload: {
              path: "src/config.ts",
              diffHunks: [
                {
                  oldStart: 0,
                  oldLines: 0,
                  newStart: 1,
                  newLines: 1,
                  header: "@@ -0,0 +1,1 @@",
                  lines: [{ kind: "add", text: `const t = "${secretToken}";` }],
                },
              ],
              additions: 1,
              deletions: 0,
            },
          },
        }),
      });
      const secretBody = (await secretRes.json()) as { sessionId: string; eventId: string };
      const secretDetail = await (
        await fetch(
          `${srv.url}/api/sessions/${secretBody.sessionId}/events/${secretBody.eventId}`,
          { headers: { authorization: "Bearer probe-token" } },
        )
      ).json();
      expect(JSON.stringify(secretDetail)).not.toContain(secretToken);
      expect(secretDetail.payload.redacted).toBe(true);

      // 3. Oversized caller-supplied diffHunks (> 512 KB) -> stripped
      const bigRes = await fetch(`${srv.url}/api/ingest`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: "Bearer probe-token",
        },
        body: JSON.stringify({
          event: {
            type: "file_edit",
            source: "probe",
            payload: {
              path: "src/oversized.ts",
              diffHunks: [
                {
                  oldStart: 0,
                  oldLines: 0,
                  newStart: 1,
                  newLines: 1,
                  header: "@@ -0,0 +1,1 @@",
                  lines: [{ kind: "add", text: "x".repeat(512 * 1024 + 10) }],
                },
              ],
              additions: 1,
              deletions: 0,
            },
          },
        }),
      });
      const bigBody = (await bigRes.json()) as { sessionId: string; eventId: string };
      const bigDetail = await (
        await fetch(`${srv.url}/api/sessions/${bigBody.sessionId}/events/${bigBody.eventId}`, {
          headers: { authorization: "Bearer probe-token" },
        })
      ).json();
      expect(bigDetail.payload.diffHunks).toEqual([]);
      expect(bigDetail.payload.skippedReason).toBe("too_large");
    } finally {
      srv.stop();
      store.close();
    }
  });

  test("deletes single events, whole sessions, and purges all via REST", async () => {
    const store = new TraceStore(":memory:");
    const bus = new TraceBus();
    const deletedKinds: string[] = [];
    bus.subscribeAll((msg) => deletedKinds.push(msg.kind));
    const srv = startHttpServer({ store, bus, port: 0, host: "127.0.0.1" });

    try {
      const base = srv.url;

      const createRes = await fetch(`${base}/api/sessions`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ title: "Deletable", agentName: "pi", source: "pi-bridge" }),
      });
      const created = (await createRes.json()) as { id: string };

      const ingestRes = await fetch(`${base}/api/ingest`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          sessionId: created.id,
          event: {
            type: "thought",
            source: "pi-bridge",
            payload: { summary: "step", detail: "d", kind: "thinking" },
          },
        }),
      });
      const ingested = (await ingestRes.json()) as { eventId: string };

      // Single event deletion
      const delEvent = await fetch(
        `${base}/api/sessions/${created.id}/events/${ingested.eventId}`,
        { method: "DELETE" },
      );
      expect(delEvent.status).toBe(200);
      const delEventBody = (await delEvent.json()) as { ok: boolean; deletedEventId: string };
      expect(delEventBody.ok).toBe(true);
      expect(
        (await fetch(`${base}/api/sessions/${created.id}/events/${ingested.eventId}`)).status,
      ).toBe(404);

      // Missing event -> 404
      expect(
        (
          await fetch(`${base}/api/sessions/${created.id}/events/${ingested.eventId}`, {
            method: "DELETE",
          })
        ).status,
      ).toBe(404);

      // Whole session deletion (cascades events)
      const delSession = await fetch(`${base}/api/sessions/${created.id}`, { method: "DELETE" });
      expect(delSession.status).toBe(200);
      expect((await (delSession.json() as Promise<{ deletedSessions: number }>)).deletedSessions).toBe(1);
      expect(store.getSession(created.id)).toBeNull();
      expect(
        (await fetch(`${base}/api/sessions/${created.id}`, { method: "DELETE" })).status,
      ).toBe(404);

      // Purge-all requires confirmation
      expect((await fetch(`${base}/api/sessions`, { method: "DELETE" })).status).toBe(400);

      // Seed two sessions then purge all
      await fetch(`${base}/api/sessions`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ title: "A", agentName: "pi" }),
      });
      await fetch(`${base}/api/sessions`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ title: "B", agentName: "pi" }),
      });
      const purge = await fetch(`${base}/api/sessions?confirm=all`, { method: "DELETE" });
      expect(purge.status).toBe(200);
      expect((await (purge.json() as Promise<{ deletedCount: number }>)).deletedCount).toBe(2);
      expect(store.listSessions()).toEqual([]);

      expect(deletedKinds).toContain("event_deleted");
      expect(deletedKinds).toContain("session_deleted");
    } finally {
      srv.stop();
      store.close();
    }
  });

  test("returns explicit 404 JSON for OAuth discovery and registration routes even when authToken is active", async () => {
    const store = new TraceStore(":memory:");
    const srv = startHttpServer({
      store,
      bus: new TraceBus(),
      port: 0,
      host: "127.0.0.1",
      authToken: "discovery-token",
    });

    const oauthPaths = [
      "/.well-known/oauth-protected-resource",
      "/.well-known/oauth-protected-resource/mcp",
      "/.well-known/oauth-authorization-server",
      "/.well-known/oauth-authorization-server/mcp",
      "/.well-known/openid-configuration",
      "/.well-known/openid-configuration/mcp",
      "/register",
    ];

    try {
      for (const path of oauthPaths) {
        for (const method of ["GET", "POST"]) {
          const res = await fetch(`${srv.url}${path}`, { method });
          expect(res.status).toBe(404);
          expect(await res.json()).toEqual({
            error: "OAuth not supported; use Bearer token authentication",
          });
        }
      }
    } finally {
      srv.stop();
      store.close();
    }
  });

  test("/mcp unauthorized responses return Bearer challenge and JSON-RPC error while REST keeps plain 401", async () => {
    const store = new TraceStore(":memory:");
    const srv = startHttpServer({
      store,
      bus: new TraceBus(),
      port: 0,
      host: "127.0.0.1",
      authToken: "auth-contract-token",
    });

    try {
      const mcpPost = await fetch(`${srv.url}/mcp`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: "{}",
      });
      expect(mcpPost.status).toBe(401);
      expect(mcpPost.headers.get("www-authenticate")).toBe('Bearer realm="mcp-what-ai-do"');
      expect(await mcpPost.json()).toEqual({
        jsonrpc: "2.0",
        error: { code: -32001, message: "Unauthorized: valid Bearer token required" },
        id: null,
      });

      const mcpGet = await fetch(`${srv.url}/mcp`);
      expect(mcpGet.status).toBe(401);
      expect(mcpGet.headers.get("www-authenticate")).toBe('Bearer realm="mcp-what-ai-do"');

      const rest = await fetch(`${srv.url}/api/sessions`);
      expect(rest.status).toBe(401);
      expect(rest.headers.get("www-authenticate")).toBeNull();
      expect(await rest.json()).toEqual({ error: "Unauthorized" });
    } finally {
      srv.stop();
      store.close();
    }
  });

  test("GET /mcp without session returns 405 and OPTIONS returns controlled local CORS headers", async () => {
    const store = new TraceStore(":memory:");
    const srv = startHttpServer({
      store,
      bus: new TraceBus(),
      port: 0,
      host: "127.0.0.1",
    });

    try {
      const getRes = await fetch(`${srv.url}/mcp`);
      expect(getRes.status).toBe(405);
      expect(getRes.headers.get("allow")).toBe("POST, DELETE");
      const getBody = (await getRes.json()) as { jsonrpc: string; error: { code: number } };
      expect(getBody.jsonrpc).toBe("2.0");

      const optionsRes = await fetch(`${srv.url}/mcp`, {
        method: "OPTIONS",
        headers: {
          origin: "http://localhost:3000",
          "access-control-request-method": "POST",
          "access-control-request-headers": "content-type, mcp-session-id, authorization",
        },
      });
      expect(optionsRes.status).toBe(204);
      expect(optionsRes.headers.get("access-control-allow-origin")).toBe("http://localhost:3000");
      expect(optionsRes.headers.get("access-control-expose-headers")).toContain("Mcp-Session-Id");
      expect(optionsRes.headers.get("access-control-allow-methods")).toContain("POST");
      expect(optionsRes.headers.get("access-control-allow-methods")).toContain("DELETE");
      const allowedHeaders = optionsRes.headers.get("access-control-allow-headers") ?? "";
      expect(allowedHeaders).toContain("Authorization");
      expect(allowedHeaders).toContain("Mcp-Session-Id");

      const foreignPreflight = await fetch(`${srv.url}/mcp`, {
        method: "OPTIONS",
        headers: { origin: "https://evil.example" },
      });
      expect(foreignPreflight.status).toBe(204);
      expect(foreignPreflight.headers.get("access-control-allow-origin")).toBeNull();
    } finally {
      srv.stop();
      store.close();
    }
  });

  test("Streamable HTTP MCP works without authToken (initialize, tools/list, callTool)", async () => {
    const store = new TraceStore(":memory:");
    const srv = startHttpServer({
      store,
      bus: new TraceBus(),
      port: 0,
      host: "127.0.0.1",
    });

    try {
      const transport = new StreamableHTTPClientTransport(new URL(`${srv.url}/mcp`));
      const client = new Client({ name: "test-mcp-client-no-auth", version: "1.0.0" });
      await client.connect(transport);

      const { tools } = await client.listTools();
      expect(tools.length).toBe(19);
      expect(tools.map((tool) => tool.name)).toContain("get_session_graph");
      expect(tools.map((tool) => tool.name)).toContain("analyze_session_process");

      const startResult = await client.callTool({
        name: "start_session",
        arguments: { title: "No Auth HTTP Session", agentName: "pi" },
      });
      const startJson = JSON.parse(
        (startResult.content as Array<{ type: string; text: string }>)[0].text,
      ) as { sessionId: string };
      expect(startJson.sessionId).toBeTruthy();

      const thoughtResult = await client.callTool({
        name: "log_thought",
        arguments: { sessionId: startJson.sessionId, summary: "No auth call tool works" },
      });
      const thoughtJson = JSON.parse(
        (thoughtResult.content as Array<{ type: string; text: string }>)[0].text,
      ) as { ok: boolean; eventId: string };
      expect(thoughtJson.ok).toBe(true);

      await client.close();
    } finally {
      srv.stop();
      store.close();
    }
  });

  test("DELETE /mcp closes a known session cleanly and rejects reuse", async () => {
    const store = new TraceStore(":memory:");
    const srv = startHttpServer({
      store,
      bus: new TraceBus(),
      port: 0,
      host: "127.0.0.1",
      authToken: "delete-session-token",
    });

    const headers = {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      authorization: "Bearer delete-session-token",
    };

    try {
      const initRes = await fetch(`${srv.url}/mcp`, {
        method: "POST",
        headers,
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "initialize",
          params: {
            protocolVersion: "2025-03-26",
            capabilities: {},
            clientInfo: { name: "raw-mcp-test", version: "1.0.0" },
          },
        }),
      });
      expect(initRes.status).toBe(200);
      const sessionId = initRes.headers.get("mcp-session-id");
      expect(sessionId).toBeTruthy();

      const deleteRes = await fetch(`${srv.url}/mcp`, {
        method: "DELETE",
        headers: { ...headers, "mcp-session-id": sessionId! },
      });
      expect(deleteRes.status).toBe(200);

      const reuseRes = await fetch(`${srv.url}/mcp`, {
        method: "POST",
        headers: { ...headers, "mcp-session-id": sessionId! },
        body: JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list", params: {} }),
      });
      expect(reuseRes.status).toBe(404);
      const reuseBody = (await reuseRes.json()) as { error: { message: string } };
      expect(reuseBody.error.message).toContain("Unknown MCP session");
    } finally {
      srv.stop();
      store.close();
    }
  });

  test("malformed or probe POSTs to /mcp never initialize a session and still allow a clean handshake", async () => {
    const store = new TraceStore(":memory:");
    const srv = startHttpServer({
      store,
      bus: new TraceBus(),
      port: 0,
      host: "127.0.0.1",
    });

    const baseHeaders = {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
    };

    try {
      const invalidBodies = [
        "{not json",
        "[]",
        JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }),
        JSON.stringify({ jsonrpc: "2.0", id: 2, method: "server/discover", params: {} }),
      ];
      for (const body of invalidBodies) {
        for (let attempt = 0; attempt < 3; attempt += 1) {
          const res = await fetch(`${srv.url}/mcp`, {
            method: "POST",
            headers: baseHeaders,
            body,
          });
          expect(res.status).toBeGreaterThanOrEqual(400);
          expect(res.headers.get("mcp-session-id")).toBeNull();
          await res.text();
        }
      }

      // No probe leaked a session: GET still reports 405 and a fresh initialize works.
      expect((await fetch(`${srv.url}/mcp`)).status).toBe(405);

      const initRes = await fetch(`${srv.url}/mcp`, {
        method: "POST",
        headers: baseHeaders,
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "initialize",
          params: {
            protocolVersion: "2025-03-26",
            capabilities: {},
            clientInfo: { name: "cleanup-test", version: "1.0.0" },
          },
        }),
      });
      expect(initRes.status).toBe(200);
      const sessionId = initRes.headers.get("mcp-session-id");
      expect(sessionId).toBeTruthy();

      const deleteRes = await fetch(`${srv.url}/mcp`, {
        method: "DELETE",
        headers: { ...baseHeaders, "mcp-session-id": sessionId! },
      });
      expect(deleteRes.status).toBe(200);
    } finally {
      srv.stop();
      store.close();
    }
  });
});
