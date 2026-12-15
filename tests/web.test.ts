import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startHttpServer, type RunningHttpServer } from "../src/server/http";
import { TraceBus } from "../src/store/bus";
import { TraceStore } from "../src/store/sqlite";

describe("built web viewer", () => {
  let tmpDir: string;
  let store: TraceStore;
  let running: RunningHttpServer;

  beforeAll(() => {
    tmpDir = mkdtempSync(join(tmpdir(), "what-ai-do-web-"));
    store = new TraceStore(join(tmpDir, "trace.db"));
    const bus = new TraceBus();
    running = startHttpServer({
      store,
      bus,
      host: "127.0.0.1",
      port: 0,
    });
  });

  afterAll(async () => {
    await running.stop();
    store.close();
    rmSync(tmpDir, { recursive: true, force: true });
  });

  test("serves built index.html, styles.css, and bundled app.js", async () => {
    expect(existsSync(join(process.cwd(), "dist", "web", "app.js"))).toBe(true);

    const htmlRes = await fetch(`${running.url}/`);
    expect(htmlRes.status).toBe(200);
    const html = await htmlRes.text();
    expect(html).toContain('id="graph-svg"');
    expect(html).toContain('id="inspector"');
    expect(html).toContain("Export .excalidraw");

    const cssRes = await fetch(`${running.url}/styles.css`);
    expect(cssRes.status).toBe(200);
    expect(await cssRes.text()).toContain(".diff-add");

    const jsRes = await fetch(`${running.url}/app.js`);
    expect(jsRes.status).toBe(200);
    const js = await jsRes.text();
    expect(js.length).toBeGreaterThan(5000);
    expect(js).toContain("export.excalidraw");
  });

  test("serves the sessions home at /sessions and links it from the viewer", async () => {
    const pageRes = await fetch(`${running.url}/sessions`);
    expect(pageRes.status).toBe(200);
    expect(pageRes.headers.get("content-type")).toContain("text/html");
    const page = await pageRes.text();
    expect(page).toContain('id="session-list"');
    expect(page).toContain('src="/sessions.js"');

    const jsRes = await fetch(`${running.url}/sessions.js`);
    expect(jsRes.status).toBe(200);
    const js = await jsRes.text();
    expect(js).toContain("/api/sessions");
    expect(js).toContain("/api/stream");

    const viewer = await (await fetch(`${running.url}/`)).text();
    expect(viewer).toContain('href="/sessions"');
  });

  test("built viewer supports subagent branches and hierarchical sessions", async () => {
    const html = await (await fetch(`${running.url}/`)).text();
    expect(html).toContain('data-filter="subagent"');
    expect(html).toContain(">Subagents<");

    const css = await (await fetch(`${running.url}/styles.css`)).text();
    expect(css).toContain(".branch-frame");
    expect(css).toContain(".session-child");
    expect(css).toContain(".session-subagent-badge");

    const appJs = await (await fetch(`${running.url}/app.js`)).text();
    expect(appJs).toContain("toggleBranch");
    expect(appJs).toContain("isBranchCollapsed");
    expect(appJs).toContain("branch-frame");
    expect(appJs).toContain("SUBAGENT");
    expect(appJs).toContain("subagent");

    const sessionsJs = await (await fetch(`${running.url}/sessions.js`)).text();
    expect(sessionsJs).toContain("session-child");
    expect(sessionsJs).toContain("session-subagent-badge");
    expect(sessionsJs).toContain("↳");
  });
});
