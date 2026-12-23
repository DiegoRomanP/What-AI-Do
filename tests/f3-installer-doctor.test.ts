import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";
import { setupProviders, isTemporaryBunxPath } from "../src/install";
import { runDoctor, formatDoctorReport, inspectAllProviders } from "../src/server/doctor";
import { TraceStore } from "../src/store/sqlite";

const REPO_ROOT = resolve(import.meta.dir, "..");
const CLI_PATH = join(REPO_ROOT, "src", "cli.ts");
const tempRoots: string[] = [];

function makeEnvDirs() {
  const root = mkdtempSync(join(tmpdir(), "what-ai-do-f3-"));
  tempRoots.push(root);
  const homeDir = join(root, "home");
  const projectDir = join(root, "project");
  const dbPath = join(root, "traces.db");
  mkdirSync(homeDir, { recursive: true });
  mkdirSync(projectDir, { recursive: true });
  return { root, homeDir, projectDir, dbPath };
}

afterEach(() => {
  while (tempRoots.length > 0) {
    const root = tempRoots.pop();
    if (root) rmSync(root, { recursive: true, force: true });
  }
});

describe("F3 setup installer", () => {
  test("dry-run performs zero filesystem writes for all providers", () => {
    const { homeDir, projectDir } = makeEnvDirs();
    const res = setupProviders({
      provider: "all",
      scope: "project",
      homeDir,
      projectDir,
      dryRun: true,
    });
    expect(res.targets).toEqual(["claude", "codex", "antigravity", "pi", "opencode"]);
    expect(res.actions.length).toBeGreaterThan(0);
    expect(existsSync(join(projectDir, ".mcp.json"))).toBe(false);
    expect(existsSync(join(projectDir, ".claude"))).toBe(false);
    expect(existsSync(join(projectDir, ".codex"))).toBe(false);
    expect(existsSync(join(projectDir, ".agents"))).toBe(false);
    expect(existsSync(join(projectDir, ".pi"))).toBe(false);
    expect(existsSync(join(projectDir, ".opencode"))).toBe(false);
    expect(existsSync(join(projectDir, "opencode.json"))).toBe(false);
  });

  test("claude project setup merges safely, creates backup, is idempotent, and removes cleanly", () => {
    const { homeDir, projectDir } = makeEnvDirs();
    mkdirSync(join(projectDir, ".claude"), { recursive: true });
    const mcpPath = join(projectDir, ".mcp.json");
    const settingsPath = join(projectDir, ".claude", "settings.json");

    writeFileSync(
      mcpPath,
      JSON.stringify({ mcpServers: { other: { command: "other-cmd", args: [] } } }, null, 2),
    );
    writeFileSync(
      settingsPath,
      JSON.stringify(
        {
          model: "sonnet",
          hooks: {
            PreToolUse: [{ matcher: "Bash", hooks: [{ type: "command", command: "echo keep" }] }],
          },
        },
        null,
        2,
      ),
    );

    const first = setupProviders({ provider: "claude", scope: "project", homeDir, projectDir });
    expect(first.actions.every((a) => a.operation === "create" || a.operation === "update")).toBe(true);
    expect(existsSync(`${mcpPath}.bak`)).toBe(true);
    expect(existsSync(`${settingsPath}.bak`)).toBe(true);

    const mcp = JSON.parse(readFileSync(mcpPath, "utf8")) as { mcpServers: Record<string, { command: string; args: string[] }> };
    expect(mcp.mcpServers.other).toEqual({ command: "other-cmd", args: [] });
    expect(isAbsolute(mcp.mcpServers["what-ai-do"].command)).toBe(true);
    expect(mcp.mcpServers["what-ai-do"].args).toContain(CLI_PATH);

    const settings = JSON.parse(readFileSync(settingsPath, "utf8")) as {
      model: string;
      hooks: Record<string, Array<{ hooks: Array<{ command: string }> }>>;
    };
    expect(settings.model).toBe("sonnet");
    expect(settings.hooks.PreToolUse[0].hooks[0].command).toBe("echo keep");
    expect(settings.hooks.PostToolUseFailure.length).toBe(1);
    expect(settings.hooks.UserPromptSubmit.length).toBe(1);

    const second = setupProviders({ provider: "claude", scope: "project", homeDir, projectDir });
    expect(second.actions.every((a) => a.operation === "skip")).toBe(true);

    const removed = setupProviders({
      provider: "claude",
      scope: "project",
      homeDir,
      projectDir,
      remove: true,
    });
    expect(removed.actions.every((a) => a.operation === "remove")).toBe(true);
    const mcpAfter = JSON.parse(readFileSync(mcpPath, "utf8")) as { mcpServers: Record<string, unknown> };
    expect(mcpAfter.mcpServers.other).toBeDefined();
    expect(mcpAfter.mcpServers["what-ai-do"]).toBeUndefined();
    const settingsAfter = JSON.parse(readFileSync(settingsPath, "utf8")) as {
      hooks: Record<string, Array<{ hooks: Array<{ command: string }> }>>;
    };
    expect(settingsAfter.hooks.PreToolUse).toHaveLength(1);
    expect(settingsAfter.hooks.PreToolUse[0].hooks[0].command).toBe("echo keep");
  });

  test("codex setup writes config.toml and hooks.json preserving existing sections, and removes cleanly", () => {
    const { homeDir, projectDir } = makeEnvDirs();
    const codexDir = join(projectDir, ".codex");
    const tomlPath = join(codexDir, "config.toml");
    mkdirSync(codexDir, { recursive: true });
    writeFileSync(tomlPath, 'model = "o3"\n\n[mcp_servers.existing]\ncommand = "keep-me"\n');

    const first = setupProviders({ provider: "codex", scope: "project", homeDir, projectDir });
    expect(first.actions.some((a) => a.summary.includes("/hooks"))).toBe(true);
    const toml = readFileSync(tomlPath, "utf8");
    expect(toml).toContain('model = "o3"');
    expect(toml).toContain("[mcp_servers.existing]");
    expect(toml).toContain("[mcp_servers.what-ai-do]");
    expect(existsSync(`${tomlPath}.bak`)).toBe(true);

    const second = setupProviders({ provider: "codex", scope: "project", homeDir, projectDir });
    expect(second.actions.every((a) => a.operation === "skip")).toBe(true);

    setupProviders({ provider: "codex", scope: "project", homeDir, projectDir, remove: true });
    const tomlAfter = readFileSync(tomlPath, "utf8");
    expect(tomlAfter).toContain("[mcp_servers.existing]");
    expect(tomlAfter).not.toContain("[mcp_servers.what-ai-do]");
  });

  test("antigravity setup uses ~/.gemini/config for user scope and .agents plugin for project scope", () => {
    const { homeDir, projectDir } = makeEnvDirs();

    setupProviders({ provider: "antigravity", scope: "project", homeDir, projectDir });
    expect(existsSync(join(projectDir, ".agents", "plugins", "what-ai-do", "plugin.json"))).toBe(true);
    expect(existsSync(join(projectDir, ".agents", "plugins", "what-ai-do", "mcp_config.json"))).toBe(true);
    expect(existsSync(join(projectDir, ".agents", "hooks.json"))).toBe(true);
    expect(existsSync(join(projectDir, ".agents", "skills", "wad-improve", "SKILL.md"))).toBe(true);
    expect(existsSync(join(projectDir, ".agents", "skills", "wad-review", "SKILL.md"))).toBe(true);

    setupProviders({ provider: "antigravity", scope: "user", homeDir, projectDir });
    expect(existsSync(join(homeDir, ".gemini", "config", "mcp_config.json"))).toBe(true);
    expect(existsSync(join(homeDir, ".gemini", "config", "hooks.json"))).toBe(true);
    expect(existsSync(join(homeDir, ".agents", "skills", "wad-improve", "SKILL.md"))).toBe(true);

    const second = setupProviders({ provider: "antigravity", scope: "user", homeDir, projectDir });
    expect(second.actions.every((a) => a.operation === "skip")).toBe(true);
  });

  test("pi setup reuses mergePiMcpConfig, extension shim, and wadPaths skills dir", () => {
    const { homeDir, projectDir } = makeEnvDirs();
    const first = setupProviders({ provider: "pi", scope: "project", homeDir, projectDir });
    expect(first.actions.every((a) => a.operation === "create")).toBe(true);
    expect(existsSync(join(projectDir, ".pi", "mcp.json"))).toBe(true);
    expect(existsSync(join(projectDir, ".pi", "extensions", "mcp-what-ai-do.ts"))).toBe(true);
    expect(existsSync(join(projectDir, ".agents", "skills", "wad-improve", "SKILL.md"))).toBe(true);

    const second = setupProviders({ provider: "pi", scope: "project", homeDir, projectDir });
    expect(second.actions.every((a) => a.operation === "skip")).toBe(true);
  });

  test("opencode leaves JSONC untouched and returns manual snippet", () => {
    const { homeDir, projectDir } = makeEnvDirs();
    const jsoncPath = join(projectDir, "opencode.jsonc");
    const original = '{\n  // user comment\n  "mcp": {},\n}\n';
    writeFileSync(jsoncPath, original);

    const res = setupProviders({ provider: "opencode", scope: "project", homeDir, projectDir });
    const mcpAction = res.actions.find((a) => a.kind === "mcp");
    expect(mcpAction?.operation).toBe("manual");
    expect(mcpAction?.snippet).toContain("what-ai-do");
    expect(readFileSync(jsoncPath, "utf8")).toBe(original);
  });

  test("warns when running from temporary bunx cache path", () => {
    const { homeDir, projectDir } = makeEnvDirs();
    expect(isTemporaryBunxPath("/tmp/bunx-1000-mcp-what-ai-do")).toBe(true);
    const res = setupProviders({
      provider: "generic",
      homeDir,
      projectDir,
      packageRoot: "/tmp/bunx-1000-mcp-what-ai-do",
    });
    expect(res.warnings.some((w) => w.includes("bun add -g"))).toBe(true);
    expect(res.actions[0].operation).toBe("manual");
    expect(res.actions[0].snippet).toContain("what-ai-do");
  });

  test("project scope auto-detection ignores unrelated homeDir harnesses", () => {
    const { homeDir, projectDir } = makeEnvDirs();
    mkdirSync(join(homeDir, ".claude"), { recursive: true });
    mkdirSync(join(homeDir, ".codex"), { recursive: true });
    mkdirSync(join(projectDir, ".agents", "plugins"), { recursive: true });

    const res = setupProviders({ scope: "project", homeDir, projectDir, dryRun: true, env: {} });
    expect(res.targets).toEqual(["antigravity"]);
  });

  test("project scope auto-detection follows the harness marker in the given env", () => {
    const { homeDir, projectDir } = makeEnvDirs();
    const res = setupProviders({
      scope: "project",
      homeDir,
      projectDir,
      dryRun: true,
      env: { CODEX_HOME: "/tmp/codex" },
    });
    expect(res.targets).toEqual(["codex"]);
  });
});

describe("F3 CLI proposals and doctor", () => {
  test("proposals CLI lists, approves, and rejects following HUMAN_TRANSITIONS", () => {
    const { homeDir, projectDir, dbPath } = makeEnvDirs();
    const store = new TraceStore(dbPath);
    const p1 = store.createProposal(projectDir, {
      title: "Fix retry loop",
      problem: "Commands fail repeatedly without timeout",
      rootCause: "Missing timeout flag in test runner",
      evidence: [{ sessionId: "s1", eventIds: ["e1"], note: "Repeated failures" }],
      changes: [{ file: "src/app.ts", action: "modify", description: "Add timeout" }],
      acceptance: ["Tests finish under 5s"],
      risks: ["False timeout on slow CI"],
      effort: "S",
    });
    const p2 = store.createProposal(projectDir, {
      title: "Avoid duplicate hook",
      problem: "Duplicate events logged",
      rootCause: "Hooks registered twice",
      evidence: [{ sessionId: "s1", eventIds: ["e2"], note: "Duplicate call" }],
      changes: [{ file: ".claude/settings.json", action: "modify", description: "Deduplicate" }],
      acceptance: ["Single event per call"],
      risks: ["None"],
      effort: "S",
    });
    store.close();

    const env = { ...process.env, HOME: homeDir, WHAT_AI_DO_DB: dbPath };

    const listRun = Bun.spawnSync(
      ["bun", "run", CLI_PATH, "proposals", "list", "--workspace", projectDir, "--json"],
      { env },
    );
    expect(listRun.exitCode).toBe(0);
    const listed = JSON.parse(listRun.stdout.toString()) as Array<{ id: string }>;
    expect(listed).toHaveLength(2);

    const approveRun = Bun.spawnSync(
      ["bun", "run", CLI_PATH, "proposals", "approve", "--id", p1.id, "--note", "looks good", "--json"],
      { env },
    );
    expect(approveRun.exitCode).toBe(0);
    expect(JSON.parse(approveRun.stdout.toString()).status).toBe("approved");

    const reapprove = Bun.spawnSync(
      ["bun", "run", CLI_PATH, "proposals", "approve", "--id", p1.id],
      { env },
    );
    expect(reapprove.exitCode).toBe(1);

    const rejectRun = Bun.spawnSync(
      ["bun", "run", CLI_PATH, "proposals", "reject", "--id", p2.id, "--note", "not needed"],
      { env },
    );
    expect(rejectRun.exitCode).toBe(0);
  });

  test("doctor inspects providers, duplicate hooks, last event timestamp, and legacy db", async () => {
    const { homeDir, projectDir, dbPath } = makeEnvDirs();
    setupProviders({ provider: "claude", scope: "project", homeDir, projectDir });
    const localSettings = join(projectDir, ".claude", "settings.local.json");
    writeFileSync(
      localSettings,
      readFileSync(join(projectDir, ".claude", "settings.json"), "utf8"),
    );

    const store = new TraceStore(dbPath);
    const session = store.createSession({
      title: "Test",
      agentName: "claude",
      workspaceRoot: projectDir,
      source: "claude-hook",
    });
    const ev = store.appendEvent(session.id, {
      type: "command",
      source: "claude-hook",
      payload: { command: "echo hi", status: "ok" },
    });
    store.close();

    const legacyDir = join(projectDir, ".what-ai-do");
    mkdirSync(legacyDir, { recursive: true });
    writeFileSync(join(legacyDir, "traces.db"), "");

    const statuses = inspectAllProviders({ projectDir, homeDir, dbPath });
    const claude = statuses.find((s) => s.provider === "claude");
    expect(claude?.detected).toBe(true);
    expect(claude?.mcpRegistered).toBe(true);
    expect(claude?.hookInstalled).toBe(true);
    expect(claude?.validPaths).toBe(true);
    expect(claude?.duplicateHooks).toBe(true);
    expect(claude?.lastEventAt).toBe(ev.timestamp);

    const configuredReport = await runDoctor({
      url: "http://127.0.0.1:1",
      token: "",
      projectDir,
      homeDir,
      dbPath,
      timeoutMs: 2000,
    });
    expect(configuredReport.legacyDb).toBeUndefined();

    rmSync(join(legacyDir, "config.json"), { force: true });
    const report = await runDoctor({
      url: "http://127.0.0.1:1",
      token: "",
      projectDir,
      homeDir,
      dbPath,
      timeoutMs: 2000,
    });
    expect(report.legacyDb?.exists).toBe(true);
    const formatted = formatDoctorReport(report);
    expect(formatted).toContain("providers:");
    expect(formatted).toContain("duplicateHooks=true");
    expect(formatted).toContain("legacy-db");
  });
});
