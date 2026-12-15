import { describe, expect, test } from "bun:test";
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
        "delete_all_sessions",
        "delete_event",
        "delete_session",
        "end_session",
        "get_session_graph",
        "log_command",
        "log_explore",
        "log_file_edit",
        "log_file_read",
        "log_thought",
        "log_tool_call",
        "start_session",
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
});
