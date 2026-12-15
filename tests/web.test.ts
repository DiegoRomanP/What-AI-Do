import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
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

  test("delete controls use a native dialog, toasts, and non-overlapping session actions", async () => {
    const distDir = join(process.cwd(), "dist", "web");
    const appBundle = readFileSync(join(distDir, "app.js"), "utf8");
    const sessionsBundle = readFileSync(join(distDir, "sessions.js"), "utf8");
    const cssFile = readFileSync(join(distDir, "styles.css"), "utf8");
    const viewerHtml = readFileSync(join(distDir, "index.html"), "utf8");
    const sessionsHtml = readFileSync(join(distDir, "sessions.html"), "utf8");

    expect(viewerHtml).toContain('<svg class="brand-mark"');
    expect(viewerHtml).toContain('id="delete-session-btn"');
    expect(viewerHtml).toContain('aria-label="Delete this interaction"');
    expect(sessionsHtml).toContain('class="sessions-title-group"');
    expect(sessionsHtml).toContain('id="delete-all-btn"');
    expect(sessionsHtml).toContain("<svg");
    expect(viewerHtml).not.toContain("🗑");
    expect(sessionsHtml).not.toContain("🗑");

    for (const bundle of [appBundle, sessionsBundle]) {
      expect(bundle).toContain("<dialog");
      expect(bundle).toContain("confirm-dialog");
      expect(bundle).toContain("toast-region");
      expect(bundle).not.toContain("window.confirm");
    }
    expect(sessionsBundle).toContain("session-actions");

    expect(cssFile).toContain(".session-actions");
    expect(cssFile).toContain("dialog.confirm-dialog");
    expect(cssFile).toContain("dialog.confirm-dialog::backdrop");
    expect(cssFile).toContain(".toast-region");
    expect(cssFile).toContain(".session-list > li:hover .session-delete");
    expect(cssFile).toContain(".session-list > li:focus-within .session-delete");
    expect(cssFile).toContain("@media (hover: none)");
    expect(cssFile).not.toContain(".session-row:hover + .session-delete");
    expect(cssFile).not.toContain("position: absolute;\n  right: 10px;");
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
