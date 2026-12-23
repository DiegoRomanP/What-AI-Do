import { describe, expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { ProposalRecord } from "../src/improvement/schema";
import { buildImplementationPrompt, buildProposePrompt } from "../web/src/improve";

describe("F4 Improve panel helpers", () => {
  test("buildProposePrompt emits a neutral MCP prompt with sessionId and workspaceRoot", () => {
    const prompt = buildProposePrompt("sess-123", "/repo/demo");
    expect(prompt).toBe(
      'Use the mcp-what-ai-do tool prepare_improvement with sessionId "sess-123" and workspaceRoot "/repo/demo" then save_proposal.',
    );
  });

  test("buildImplementationPrompt includes proposal id, title, changes, acceptance, and update hint", () => {
    const proposal: ProposalRecord = {
      id: "prop-42",
      workspaceRoot: "/repo/demo",
      status: "approved",
      title: "Add retry timeout test",
      problem: "Timeout handling is untested.",
      rootCause: "No unit test covers aborted fetch.",
      evidence: [{ sessionId: "sess-1", eventIds: ["ev-1"], note: "Timeout failed twice" }],
      changes: [
        {
          file: "tests/timeout.test.ts",
          action: "create",
          description: "Cover request timeout rejection",
        },
      ],
      acceptance: ["bun test tests/timeout.test.ts passes"],
      risks: ["Flaky timer on slow CI"],
      effort: "S",
      createdAt: 1000,
      updatedAt: 2000,
      approvedAt: 2000,
    };

    const prompt = buildImplementationPrompt(proposal);
    expect(prompt).toContain("prop-42");
    expect(prompt).toContain("Add retry timeout test");
    expect(prompt).toContain("[create] tests/timeout.test.ts: Cover request timeout rejection");
    expect(prompt).toContain("bun test tests/timeout.test.ts passes");
    expect(prompt).toContain('update_proposal');
    expect(prompt).toContain('"applied"');
  });
});

describe("F4 built web viewer assets", () => {
  const distDir = join(process.cwd(), "dist", "web");

  test("index.html wires Improve toggle button and panel landmark", () => {
    const htmlPath = join(distDir, "index.html");
    expect(existsSync(htmlPath)).toBe(true);
    const html = readFileSync(htmlPath, "utf8");
    expect(html).toContain('id="improve-btn"');
    expect(html).toContain('aria-controls="improve-panel"');
    expect(html).toContain('id="improve-panel"');
    expect(html).toContain('aria-labelledby="improve-title"');
  });

  test("app.js bundles Findings and Proposals tabs, highlighting, confirm dialog actions, and safe DOM rendering", () => {
    const appPath = join(distDir, "app.js");
    expect(existsSync(appPath)).toBe(true);
    const appJs = readFileSync(appPath, "utf8");
    expect(appJs).toContain("/analysis");
    expect(appJs).toContain("/api/proposals");
    expect(appJs).toContain("Proponer mejora");
    expect(appJs).toContain("prepare_improvement");
    expect(appJs).toContain("save_proposal");
    expect(appJs).toContain("Copiar prompt de implementación");
    expect(appJs).toContain("focusEventIds");
    expect(appJs).toContain("clearHighlights");
    expect(appJs).toContain("role");
    expect(appJs).toContain("tablist");
    expect(appJs).toContain("tabpanel");
    expect(appJs).toContain("aria-selected");
    expect(appJs).toContain('addEventListener("focus"');
    expect(appJs).toContain("PATCH");
    expect(appJs).toContain("approved");
    expect(appJs).toContain("rejected");
    expect(appJs).not.toContain("window.confirm");

    const improveSrc = readFileSync(join(process.cwd(), "web", "src", "improve.ts"), "utf8");
    expect(improveSrc).not.toContain("innerHTML");
    expect(improveSrc).not.toContain("outerHTML");
    expect(improveSrc).not.toContain("insertAdjacentHTML");
  });

  test("styles.css includes Improve panel, status badges, and graph highlight rules", () => {
    const cssPath = join(distDir, "styles.css");
    expect(existsSync(cssPath)).toBe(true);
    const css = readFileSync(cssPath, "utf8");
    expect(css).toContain(".improve-panel");
    expect(css).toContain(".improve-tab");
    expect(css).toContain(".improve-finding-card");
    expect(css).toContain(".improve-proposal-card");
    expect(css).toContain(".proposal-status-approved");
    expect(css).toContain(".proposal-status-verified");
    expect(css).toContain(".proposal-status-rejected");
    expect(css).toContain(".graph-node.highlighted");
    expect(css).toContain(".graph-node.highlight-dimmed");
  });
});
