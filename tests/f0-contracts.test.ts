import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { dataDir, defaultDbPath, findProjectRoot, packageRoot, tokenFilePath } from "../src/paths";
import { ProposalInputSchema } from "../src/improvement/schema";
import { isProviderId } from "../src/providers/registry";
import { TraceStore } from "../src/store/sqlite";

const tempDirs: string[] = [];
const originalHome = process.env.WHAT_AI_DO_HOME;

afterEach(() => {
  if (originalHome === undefined) {
    delete process.env.WHAT_AI_DO_HOME;
  } else {
    process.env.WHAT_AI_DO_HOME = originalHome;
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

describe("F0 paths, contracts, and store foundations", () => {
  test("dataDir honors WHAT_AI_DO_HOME and sets 0700 permissions", () => {
    const base = mkdtempSync(join(tmpdir(), "wad-home-"));
    tempDirs.push(base);
    const home = join(base, "state");
    process.env.WHAT_AI_DO_HOME = home;

    expect(dataDir()).toBe(home);
    expect(existsSync(home)).toBe(true);
    expect(statSync(home).mode & 0o777).toBe(0o700);
    expect(defaultDbPath()).toBe(join(home, "traces.db"));
    expect(tokenFilePath()).toBe(join(home, "token"));
    expect(existsSync(join(packageRoot(), "package.json"))).toBe(true);
  });

  test("findProjectRoot walks up to .git and falls back to cwd", () => {
    const base = mkdtempSync(join(tmpdir(), "wad-root-"));
    tempDirs.push(base);
    const repo = join(base, "repo");
    const nested = join(repo, "packages", "app");
    mkdirSync(join(repo, ".git"), { recursive: true });
    mkdirSync(nested, { recursive: true });

    expect(findProjectRoot(nested)).toBe(repo);
    expect(findProjectRoot(base)).toBe(base);
  });

  test("validates provider ids and proposal schema", () => {
    expect(isProviderId("antigravity")).toBe(true);
    expect(isProviderId("codex")).toBe(true);
    expect(isProviderId("unknown")).toBe(false);

    const parsed = ProposalInputSchema.safeParse({
      title: "Fix retry loop in tests",
      problem: "Repeated failures in parser",
      rootCause: "Missing fixture validation",
      evidence: [{ sessionId: "s1", eventIds: ["e1"], note: "Failed command" }],
      changes: [{ file: "src/parser.ts", action: "modify", description: "Handle null" }],
      acceptance: ["bun test passes"],
      risks: ["Low risk"],
      effort: "S",
    });
    expect(parsed.success).toBe(true);
  });

  test("deduplicates events by (sessionId, toolCallId, type, path) allowing multi-file edits", () => {
    const store = new TraceStore(":memory:");
    const session = store.createSession({
      id: "s1",
      title: "Multi-file patch",
      agentName: "codex",
      workspaceRoot: "/tmp/proj-a",
    });

    const editA1 = store.appendEvent(session.id, {
      type: "file_edit",
      source: "codex-hook",
      toolCallId: "patch-1",
      payload: {
        path: "src/a.ts",
        changeType: "modify",
        diffHunks: [],
        additions: 1,
        deletions: 0,
      },
    });
    const editADup = store.appendEvent(session.id, {
      type: "file_edit",
      source: "codex-hook",
      toolCallId: "patch-1",
      payload: {
        path: "src/a.ts",
        changeType: "modify",
        diffHunks: [],
        additions: 1,
        deletions: 0,
      },
    });
    const editB = store.appendEvent(session.id, {
      type: "file_edit",
      source: "codex-hook",
      toolCallId: "patch-1",
      payload: {
        path: "src/b.ts",
        changeType: "modify",
        diffHunks: [],
        additions: 2,
        deletions: 0,
      },
    });

    expect(editADup.id).toBe(editA1.id);
    expect(editB.id).not.toBe(editA1.id);
    expect(store.getSessionEvents(session.id).filter((e) => e.type === "file_edit").length).toBe(2);
    store.close();
  });

  test("supports workspace queries, late prompt binding, and proposal CRUD", () => {
    const store = new TraceStore(":memory:");
    const a = store.createSession({
      id: "a1",
      title: "A",
      agentName: "claude",
      workspaceRoot: "/tmp/alpha",
    });
    store.createSession({
      id: "b1",
      title: "B",
      agentName: "claude",
      workspaceRoot: "/tmp/beta",
    });

    expect(store.listSessionsByWorkspace("/tmp/alpha").map((s) => s.id)).toEqual(["a1"]);
    expect(store.listWorkspaces()).toEqual(["/tmp/alpha", "/tmp/beta"]);

    expect(store.setSessionPromptIfEmpty(a.id, "Fix bug")).toBe(true);
    expect(store.setSessionPromptIfEmpty(a.id, "Overwrite attempt")).toBe(false);
    expect(store.getSession(a.id)?.prompt).toBe("Fix bug");

    const proposal = store.createProposal("/tmp/alpha", {
      title: "Add input check",
      problem: "Null crash",
      rootCause: "Missing guard",
      evidence: [{ sessionId: "a1", eventIds: ["e1"], note: "Stack trace" }],
      changes: [{ file: "src/index.ts", action: "modify", description: "Check null" }],
      acceptance: ["Tests pass"],
      risks: [],
      effort: "S",
    });
    expect(proposal.status).toBe("proposed");
    expect(store.listProposals("/tmp/alpha").length).toBe(1);
    expect(store.listProposals("/tmp/beta").length).toBe(0);

    const approved = store.updateProposal(proposal.id, { status: "approved" });
    expect(approved?.status).toBe("approved");
    expect(approved?.approvedAt).toBeDefined();
    store.close();
  });
});
