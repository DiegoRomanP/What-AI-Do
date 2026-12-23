import { afterEach, describe, expect, test } from "bun:test";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { isAbsolute, join, relative, resolve } from "node:path";
import { detectWadPlatform, wadPaths, type WadPlatform } from "../src/wad/platform";
import { TraceStore } from "../src/store/sqlite";
import { installWad, WAD_MANIFEST_RELATIVE } from "../src/wad/install";
import { evaluateWad } from "../src/wad/evaluator";
import registerWadCommands from "../adapters/wad-commands";

const REPO_ROOT = resolve(import.meta.dir, "..");
const SECRET = "sk-abcdefghijklmnopqrstuvwxyz123456";
const CHECK_IDS = [
  "commands",
  "agents",
  "skills",
  "hooks",
  "report",
  "learning",
  "scope",
  "secrets",
  "idempotency",
];
const FIND_SKILLS_BODY = "---\nname: find-skills\ndescription: Find skills for the current task\n---\n\nBody.\n";
const REPORT_BODY = [
  "# Process report",
  "",
  "Evidencia: sessionId=session-1234, seq=3, archivo src/app.ts, tool=command (bun test).",
  "Hallazgo: reintento de comando fallido en src/app.ts con exitCode 1.",
  "Propuesta (agent): crear wad-test-verifier para verificar tras cada edición.",
  "",
].join("\n");

const tempDirs: string[] = [];

function makeTempProject(): string {
  const dir = mkdtempSync(join(tmpdir(), "what-ai-do-wad-"));
  tempDirs.push(dir);
  return dir;
}

function writeProjectFile(projectDir: string, rel: string, content: string): string {
  const full = join(projectDir, rel);
  mkdirSync(join(full, ".."), { recursive: true });
  writeFileSync(full, content, "utf8");
  return full;
}

function readManifest(projectDir: string): { version: number; platform: string; projectScope: boolean; artifacts: string[] } {
  return JSON.parse(readFileSync(join(projectDir, WAD_MANIFEST_RELATIVE), "utf8"));
}

function prepareFullFixture(projectDir: string, platform: WadPlatform = "claude"): void {
  const install = installWad({ projectDir, platform, repoRoot: REPO_ROOT });
  expect(install.actions.some((a) => a.kind !== "skip")).toBe(true);
  writeProjectFile(projectDir, ".agents/skills/find-skills/SKILL.md", FIND_SKILLS_BODY);
  writeProjectFile(projectDir, "docs/wad/process-report.md", REPORT_BODY);
}

interface TreeEntry {
  rel: string;
  kind: "file" | "dir";
  mtimeMs: number;
  content?: Buffer;
}

function snapshotTree(root: string, prefix = ""): TreeEntry[] {
  const entries: TreeEntry[] = [];
  const dir = prefix === "" ? root : join(root, prefix);
  for (const entry of readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
    const rel = prefix === "" ? entry.name : `${prefix}/${entry.name}`;
    const full = join(root, rel);
    const stat = statSync(full);
    if (entry.isDirectory()) {
      entries.push({ rel, kind: "dir", mtimeMs: stat.mtimeMs });
      entries.push(...snapshotTree(root, rel));
    } else if (entry.isFile()) {
      entries.push({ rel, kind: "file", mtimeMs: stat.mtimeMs, content: readFileSync(full) });
    }
  }
  return entries;
}

function expectTreeUnchanged(before: TreeEntry[], after: TreeEntry[]): void {
  expect(after.map((entry) => `${entry.kind}:${entry.rel}`)).toEqual(
    before.map((entry) => `${entry.kind}:${entry.rel}`),
  );
  for (const entry of before) {
    const current = after.find((candidate) => candidate.rel === entry.rel);
    expect(current).toBeDefined();
    if (!current) continue;
    expect(current.mtimeMs).toBe(entry.mtimeMs);
    if (entry.kind === "file") {
      expect(current.content?.equals(entry.content as Buffer)).toBe(true);
    }
  }
}

function runWadCli(args: string[], cwd = REPO_ROOT): { exitCode: number; stdout: string; stderr: string } {
  const result = Bun.spawnSync(["bun", "run", "src/cli.ts", ...args], {
    cwd,
    stdout: "pipe",
    stderr: "pipe",
  });
  return {
    exitCode: result.exitCode,
    stdout: result.stdout.toString(),
    stderr: result.stderr.toString(),
  };
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

describe("detectWadPlatform", () => {
  test("env evidence maps to each platform with pi highest precedence", () => {
    const cases: Array<[Record<string, string | undefined>, WadPlatform, string]> = [
      [{ PI_SESSION_ID: "1" }, "pi", "env:PI_SESSION_ID"],
      [{ PI_CODING_AGENT: "1" }, "pi", "env:PI_CODING_AGENT"],
      [{ PI_PROVIDER: "x" }, "pi", "env:PI_PROVIDER"],
      [{ CLAUDECODE: "1" }, "claude", "env:CLAUDECODE"],
      [{ CLAUDE_CODE_ENTRYPOINT: "cli" }, "claude", "env:CLAUDE_CODE_ENTRYPOINT"],
      [{ CLAUDE_CODE_SSE_PORT: "1234" }, "claude", "env:CLAUDE_CODE_SSE_PORT"],
      [{ OPENCODE: "1" }, "opencode", "env:OPENCODE"],
      [{ OPENCODE_BIN: "/bin/opencode" }, "opencode", "env:OPENCODE_BIN"],
      [{ OPENCODE_SESSION: "s" }, "opencode", "env:OPENCODE_SESSION"],
      [{ CODEX_HOME: "/tmp/codex" }, "codex", "env:CODEX_HOME"],
      [{ CODEX_SANDBOX: "1" }, "codex", "env:CODEX_SANDBOX"],
      [{ CODEX_THREAD_ID: "t" }, "codex", "env:CODEX_THREAD_ID"],
      [{ ANTIGRAVITY_AGENT: "1" }, "antigravity", "env:ANTIGRAVITY_AGENT"],
      [{ ANTIGRAVITY_CONVERSATION_ID: "abc" }, "antigravity", "env:ANTIGRAVITY_CONVERSATION_ID"],
      [{ ANTIGRAVITY_APP_DATA_DIR: "/tmp/ag" }, "antigravity", "env:ANTIGRAVITY_APP_DATA_DIR"],
      [{ ANTIGRAVITY_PROJECT_ID: "p1" }, "antigravity", "env:ANTIGRAVITY_PROJECT_ID"],
      [{ ANTIGRAVITY_TRAJECTORY_ID: "t1" }, "antigravity", "env:ANTIGRAVITY_TRAJECTORY_ID"],
    ];
    for (const [env, platform, evidence] of cases) {
      const result = detectWadPlatform({ env, cwd: makeTempProject() });
      expect(result.platform).toBe(platform);
      expect(result.evidence).toContain(evidence);
    }

    const precedence = detectWadPlatform({
      env: { PI_SESSION_ID: "1", CLAUDECODE: "1", OPENCODE: "1", CODEX_HOME: "/x" },
      cwd: makeTempProject(),
    });
    expect(precedence.platform).toBe("pi");
    expect(precedence.evidence).toContain("env:PI_SESSION_ID");

    expect(detectWadPlatform({ env: { CLAUDECODE: "1", OPENCODE: "1" }, cwd: makeTempProject() }).platform).toBe("claude");
    expect(detectWadPlatform({ env: { OPENCODE: "1", CODEX_HOME: "/x" }, cwd: makeTempProject() }).platform).toBe("opencode");
  });

  test("cwd directory priority and generic fallback", () => {
    expect(detectWadPlatform({ env: {}, cwd: makeTempProject() }).platform).toBe("generic");
    expect(detectWadPlatform({ env: {}, cwd: makeTempProject() }).evidence).toContain("default:generic");

    const dirs = [".pi", ".claude", ".opencode", ".codex", ".agents"];
    for (let i = 0; i < dirs.length; i++) {
      const projectDir = makeTempProject();
      for (const dir of dirs.slice(i)) mkdirSync(join(projectDir, dir), { recursive: true });
      const expected = i === 0 ? "pi" : i === 1 ? "claude" : i === 2 ? "opencode" : i === 3 ? "codex" : "generic";
      const result = detectWadPlatform({ env: {}, cwd: projectDir });
      expect(result.platform).toBe(expected);
      expect(result.evidence).toContain(`dir:${dirs[i]}`);
    }

    const agentsOnly = makeTempProject();
    mkdirSync(join(agentsOnly, ".agents"), { recursive: true });
    const agentsResult = detectWadPlatform({ env: {}, cwd: agentsOnly });
    expect(agentsResult.platform).toBe("generic");
    expect(agentsResult.evidence).toContain("dir:.agents");

    const piAndAg = makeTempProject();
    mkdirSync(join(piAndAg, ".pi"), { recursive: true });
    const agDetected = detectWadPlatform({
      env: { ANTIGRAVITY_AGENT: "1" },
      cwd: piAndAg,
    });
    expect(agDetected.platform).toBe("antigravity");
    expect(agDetected.evidence).toContain("env:ANTIGRAVITY_AGENT");
  });
});

describe("wadPaths", () => {
  test("computes platform-specific paths and flags", () => {
    const projectDir = makeTempProject();

    const pi = wadPaths(projectDir, "pi");
    expect(pi.skillsDir).toBe(join(projectDir, ".agents", "skills"));
    expect(pi.agentsDir).toBe(join(projectDir, ".pi", "agents"));
    expect(pi.commandsDir).toBeNull();
    expect(pi.piExtensionPath).toBe(join(projectDir, ".pi", "extensions", "wad-commands.ts"));
    expect(pi.hooksPath).toBe(join(projectDir, ".pi", "extensions", "wad-hooks.ts"));
    expect(pi.supportsAgents).toBe(true);
    expect(pi.supportsCommands).toBe(false);
    expect(pi.supportsHooks).toBe(true);
    expect(Array.isArray(pi.notes)).toBe(true);

    const claude = wadPaths(projectDir, "claude");
    expect(claude.agentsDir).toBe(join(projectDir, ".claude", "agents"));
    expect(claude.commandsDir).toBe(join(projectDir, ".claude", "commands", "wad"));
    expect(claude.piExtensionPath).toBeNull();
    expect(claude.hooksPath).toBe(join(projectDir, ".claude", "settings.json"));
    expect(claude.supportsAgents).toBe(true);
    expect(claude.supportsCommands).toBe(true);
    expect(claude.supportsHooks).toBe(true);

    const opencode = wadPaths(projectDir, "opencode");
    expect(opencode.agentsDir).toBe(join(projectDir, ".opencode", "agents"));
    expect(opencode.commandsDir).toBe(join(projectDir, ".opencode", "commands", "wad"));
    expect(opencode.hooksPath).toBe(join(projectDir, ".opencode", "plugins", "wad-hooks.ts"));
    expect(opencode.piExtensionPath).toBeNull();

    const codex = wadPaths(projectDir, "codex");
    expect(codex.agentsDir).toBe(join(projectDir, ".codex", "agents"));
    expect(codex.commandsDir).toBe(join(projectDir, ".codex", "prompts", "wad"));
    expect(codex.hooksPath).toBe(join(projectDir, ".codex", "hooks", "wad-hook.ts"));
    expect(codex.piExtensionPath).toBeNull();

    const generic = wadPaths(projectDir, "generic");
    expect(generic.skillsDir).toBe(join(projectDir, ".agents", "skills"));
    expect(generic.agentsDir).toBeNull();
    expect(generic.commandsDir).toBeNull();
    expect(generic.piExtensionPath).toBeNull();
    expect(generic.hooksPath).toBeNull();
    expect(generic.supportsAgents).toBe(false);
    expect(generic.supportsCommands).toBe(false);
    expect(generic.supportsHooks).toBe(false);
  });
});

describe("installWad", () => {
  test("installs skills, commands, agent and hooks inside the project and writes a sorted manifest", () => {
    const projectDir = makeTempProject();
    const result = installWad({ projectDir, platform: "claude", repoRoot: REPO_ROOT });

    expect(result.platform).toBe("claude");
    expect(result.actions.every((a) => isAbsolute(a.path))).toBe(true);
    expect(result.actions.some((a) => a.kind === "write")).toBe(true);

    for (const rel of [
      ".agents/skills/wad-improve/SKILL.md",
      ".agents/skills/wad-review/SKILL.md",
      ".claude/commands/wad/improve.md",
      ".claude/commands/wad/review.md",
      ".claude/agents/wad-reviewer.md",
      ".claude/hooks/wad-hook.ts",
      ".claude/settings.json",
      WAD_MANIFEST_RELATIVE,
    ]) {
      expect(existsSync(join(projectDir, rel))).toBe(true);
    }

    const manifest = readManifest(projectDir);
    expect(manifest.version).toBe(1);
    expect(manifest.platform).toBe("claude");
    expect(manifest.projectScope).toBe(true);
    expect(manifest.artifacts.length).toBeGreaterThan(0);
    for (const artifact of manifest.artifacts) {
      expect(artifact.includes("\\")).toBe(false);
      expect(isAbsolute(artifact)).toBe(false);
      expect(artifact.startsWith("..")).toBe(false);
      expect(existsSync(join(projectDir, artifact))).toBe(true);
    }
    const sorted = [...manifest.artifacts].sort();
    expect(manifest.artifacts).toEqual(sorted);

    // Every written target stays inside projectDir.
    for (const action of result.actions) {
      const rel = relative(projectDir, action.path);
      expect(rel.startsWith("..")).toBe(false);
      expect(isAbsolute(rel)).toBe(false);
    }
  });

  test("pi install copies adapter extension and hooks; codex uses toml agent", () => {
    const piDir = makeTempProject();
    installWad({ projectDir: piDir, platform: "pi", repoRoot: REPO_ROOT });
    expect(existsSync(join(piDir, ".pi/extensions/wad-commands.ts"))).toBe(true);
    expect(existsSync(join(piDir, ".pi/extensions/wad-hooks.ts"))).toBe(true);
    expect(existsSync(join(piDir, ".pi/agents/wad-reviewer.md"))).toBe(true);
    expect(existsSync(join(piDir, ".claude"))).toBe(false);

    const codexDir = makeTempProject();
    installWad({ projectDir: codexDir, platform: "codex", repoRoot: REPO_ROOT });
    expect(existsSync(join(codexDir, ".codex/agents/wad-reviewer.toml"))).toBe(true);
    expect(existsSync(join(codexDir, ".codex/commands"))).toBe(false);
    expect(existsSync(join(codexDir, ".codex/prompts/wad/improve.md"))).toBe(true);
    expect(existsSync(join(codexDir, ".codex/hooks/wad-hook.ts"))).toBe(true);
  });

  test("generic platform installs skills and manifest only, with no hooks or agents", () => {
    const projectDir = makeTempProject();
    const result = installWad({ projectDir, platform: "generic", repoRoot: REPO_ROOT });
    expect(existsSync(join(projectDir, ".agents/skills/wad-improve/SKILL.md"))).toBe(true);
    expect(existsSync(join(projectDir, ".agents/skills/wad-review/SKILL.md"))).toBe(true);
    expect(existsSync(join(projectDir, WAD_MANIFEST_RELATIVE))).toBe(true);
    expect(existsSync(join(projectDir, ".pi"))).toBe(false);
    expect(existsSync(join(projectDir, ".claude"))).toBe(false);
    expect(existsSync(join(projectDir, ".codex"))).toBe(false);
    expect(existsSync(join(projectDir, ".opencode"))).toBe(false);
    expect(result.actions.every((a) => a.kind !== "write" || a.path.startsWith(projectDir))).toBe(true);
  });

  test("second run is idempotent and reports only skips", () => {
    const projectDir = makeTempProject();
    installWad({ projectDir, platform: "opencode", repoRoot: REPO_ROOT });
    const second = installWad({ projectDir, platform: "opencode", repoRoot: REPO_ROOT });
    expect(second.actions.length).toBeGreaterThan(0);
    expect(second.actions.every((a) => a.kind === "skip")).toBe(true);
  });

  test("dryRun writes nothing", () => {
    const projectDir = makeTempProject();
    const result = installWad({ projectDir, platform: "claude", dryRun: true, repoRoot: REPO_ROOT });
    expect(result.actions.length).toBeGreaterThan(0);
    expect(result.actions.every((a) => a.kind !== "skip")).toBe(true);
    expect(existsSync(join(projectDir, ".agents"))).toBe(false);
    expect(existsSync(join(projectDir, ".claude"))).toBe(false);
    expect(existsSync(join(projectDir, WAD_MANIFEST_RELATIVE))).toBe(false);
  });

  test("claude install merges existing settings.json preserving existing keys", () => {
    const projectDir = makeTempProject();
    writeProjectFile(projectDir, ".claude/settings.json", JSON.stringify({ theme: "dark", permissions: { allow: ["Bash"] } }, null, 2));
    const result = installWad({ projectDir, platform: "claude", repoRoot: REPO_ROOT });
    expect(result.actions.some((a) => a.path === join(projectDir, ".claude/settings.json") && a.kind === "merge")).toBe(true);
    const settings = JSON.parse(readFileSync(join(projectDir, ".claude/settings.json"), "utf8"));
    expect(settings.theme).toBe("dark");
    expect(settings.permissions).toEqual({ allow: ["Bash"] });
    expect(JSON.stringify(settings)).toContain("wad");
  });

  test("claude second install skips the settings merge and preserves unrelated keys and hooks", () => {
    const projectDir = makeTempProject();
    const settingsPath = join(projectDir, ".claude", "settings.json");
    const original = {
      theme: "dark",
      permissions: { allow: ["Bash"] },
      custom: { keep: true },
      hooks: {
        PreToolUse: [{ matcher: "Bash", hooks: [{ type: "command", command: "echo pre" }] }],
        SessionStart: [{ hooks: [{ type: "command", command: "echo existing" }] }],
      },
    };
    writeProjectFile(projectDir, ".claude/settings.json", `${JSON.stringify(original, null, 2)}\n`);

    const first = installWad({ projectDir, platform: "claude", repoRoot: REPO_ROOT });
    expect(first.actions.some((action) => action.path === settingsPath && action.kind === "merge")).toBe(true);

    const merged = JSON.parse(readFileSync(settingsPath, "utf8"));
    expect(merged.theme).toBe("dark");
    expect(merged.permissions).toEqual(original.permissions);
    expect(merged.custom).toEqual(original.custom);
    expect(merged.hooks.PreToolUse).toEqual(original.hooks.PreToolUse);
    expect(merged.hooks.SessionStart).toHaveLength(2);
    expect(merged.hooks.SessionStart[0]).toEqual(original.hooks.SessionStart[0]);
    expect(JSON.stringify(merged.hooks.SessionStart[1])).toContain("wad-hook.ts");

    const second = installWad({ projectDir, platform: "claude", repoRoot: REPO_ROOT });
    expect(second.actions.length).toBeGreaterThan(0);
    expect(second.actions.every((action) => action.kind === "skip")).toBe(true);
    expect(second.actions.some((action) => action.path === settingsPath && action.kind === "skip")).toBe(true);
    expect(JSON.parse(readFileSync(settingsPath, "utf8"))).toEqual(merged);
  });

  test("claude dry-run with existing settings and files writes nothing", () => {
    const projectDir = makeTempProject();
    const settingsPath = writeProjectFile(
      projectDir,
      ".claude/settings.json",
      `${JSON.stringify({ theme: "light", hooks: { PreToolUse: [] } }, null, 2)}\n`,
    );
    writeProjectFile(projectDir, ".claude/commands/wad/improve.md", "---\ndescription: custom\n---\n\nCustom command.\n");
    writeProjectFile(projectDir, "docs/wad/process-report.md", REPORT_BODY);
    writeProjectFile(projectDir, ".agents/skills/find-skills/SKILL.md", FIND_SKILLS_BODY);

    const before = snapshotTree(projectDir);
    const result = installWad({ projectDir, platform: "claude", dryRun: true, repoRoot: REPO_ROOT });
    expect(result.actions.some((action) => action.path === settingsPath && action.kind === "merge")).toBe(true);
    expect(result.actions.some((action) => action.kind === "write")).toBe(true);

    expectTreeUnchanged(before, snapshotTree(projectDir));
  });

  test("claude install with invalid settings.json leaves it untouched and reports a skip", () => {
    const projectDir = makeTempProject();
    const raw = "{ this is not valid JSON\n";
    const settingsPath = writeProjectFile(projectDir, ".claude/settings.json", raw);

    let result!: ReturnType<typeof installWad>;
    expect(() => {
      result = installWad({ projectDir, platform: "claude", repoRoot: REPO_ROOT });
    }).not.toThrow();

    expect(result.actions.some((action) => action.path === settingsPath && action.kind === "skip")).toBe(true);
    expect(result.notes.some((note) => /settings|json|inválid|invalid|untouched/i.test(note))).toBe(true);
    expect(readFileSync(settingsPath, "utf8")).toBe(raw);
  });
});

describe("evaluateWad", () => {
  test("fully prepared fixture passes all nine checks in order", () => {
    const projectDir = makeTempProject();
    prepareFullFixture(projectDir);
    const result = evaluateWad({ projectDir, platform: "claude" });
    expect(result.platform).toBe("claude");
    expect(result.checks.map((c) => c.id)).toEqual(CHECK_IDS);
    for (const check of result.checks) {
      expect(check.status).toBe("pass");
      expect(check.label.length).toBeGreaterThan(0);
      expect(check.detail.length).toBeGreaterThan(0);
    }
    expect(result.total).toBe(9);
    expect(result.passed).toBe(9);
    expect(result.passedAll).toBe(true);
  });

  test("all platforms pass all nine checks with a complete fixture", () => {
    for (const platform of ["pi", "claude", "opencode", "codex", "generic"] as WadPlatform[]) {
      const projectDir = makeTempProject();
      prepareFullFixture(projectDir, platform);
      const result = evaluateWad({ projectDir, platform });
      expect({
        platform,
        total: result.total,
        passed: result.passed,
        passedAll: result.passedAll,
        ids: result.checks.map((check) => check.id),
        failures: result.checks
          .filter((check) => check.status === "fail")
          .map((check) => `${check.id}: ${check.detail}`),
      }).toEqual({ platform, total: 9, passed: 9, passedAll: true, ids: CHECK_IDS, failures: [] });
    }
  });

  test("missing find-skills fails skills and passedAll", () => {
    const projectDir = makeTempProject();
    prepareFullFixture(projectDir);
    // Reinstall leaves install artifacts; remove find-skills only.
    rmSync(join(projectDir, ".agents/skills/find-skills"), { recursive: true, force: true });
    const result = evaluateWad({ projectDir, platform: "claude" });
    const skills = result.checks.find((c) => c.id === "skills");
    expect(skills?.status).toBe("fail");
    expect(result.passedAll).toBe(false);
  });

  test("manifest with absolute path or .. fails scope", () => {
    const absDir = makeTempProject();
    prepareFullFixture(absDir);
    const absManifest = readManifest(absDir);
    absManifest.artifacts = [...absManifest.artifacts, "/etc/passwd"];
    writeFileSync(join(absDir, WAD_MANIFEST_RELATIVE), JSON.stringify(absManifest), "utf8");
    const absResult = evaluateWad({ projectDir: absDir, platform: "claude" });
    expect(absResult.checks.find((c) => c.id === "scope")?.status).toBe("fail");
    expect(absResult.passedAll).toBe(false);

    const dotDotDir = makeTempProject();
    prepareFullFixture(dotDotDir);
    const dotDotManifest = readManifest(dotDotDir);
    dotDotManifest.artifacts = [...dotDotManifest.artifacts, "../outside.txt"];
    writeFileSync(join(dotDotDir, WAD_MANIFEST_RELATIVE), JSON.stringify(dotDotManifest), "utf8");
    const dotDotResult = evaluateWad({ projectDir: dotDotDir, platform: "claude" });
    expect(dotDotResult.checks.find((c) => c.id === "scope")?.status).toBe("fail");
    expect(dotDotResult.passedAll).toBe(false);
  });

  test("secret-like token in process report fails secrets without leaking it in the detail", () => {
    const projectDir = makeTempProject();
    prepareFullFixture(projectDir);
    writeProjectFile(
      projectDir,
      "docs/wad/process-report.md",
      `# Process report\n\nReport with leaked credential ${SECRET} and enough additional prose to exceed eighty characters easily.\n`,
    );
    const result = evaluateWad({ projectDir, platform: "claude" });
    const secrets = result.checks.find((c) => c.id === "secrets");
    expect(secrets?.status).toBe("fail");
    expect(secrets?.detail).not.toContain(SECRET);
    expect(result.passedAll).toBe(false);
  });

  test("quoted JSON api_key in process report fails secrets without exposing the value", () => {
    const projectDir = makeTempProject();
    prepareFullFixture(projectDir);
    const quotedSecret = "abcdefghijklmnop";
    writeProjectFile(
      projectDir,
      "docs/wad/process-report.md",
      `# Process report\n\nConfig sample: { "api_key": "${quotedSecret}" } with enough additional prose to exceed eighty characters comfortably.\n`,
    );
    const result = evaluateWad({ projectDir, platform: "claude" });
    const secrets = result.checks.find((c) => c.id === "secrets");
    expect(secrets?.status).toBe("fail");
    expect(secrets?.detail).not.toContain(quotedSecret);
    expect(result.passedAll).toBe(false);
  });

  test("missing process report fails report", () => {
    const projectDir = makeTempProject();
    prepareFullFixture(projectDir);
    rmSync(join(projectDir, "docs/wad/process-report.md"), { force: true });
    const result = evaluateWad({ projectDir, platform: "claude" });
    expect(result.checks.find((c) => c.id === "report")?.status).toBe("fail");
    expect(result.passedAll).toBe(false);
  });

  test("manifest with projectScope false fails scope", () => {
    const projectDir = makeTempProject();
    prepareFullFixture(projectDir);
    const manifest = readManifest(projectDir);
    manifest.projectScope = false;
    writeFileSync(join(projectDir, WAD_MANIFEST_RELATIVE), JSON.stringify(manifest), "utf8");
    const result = evaluateWad({ projectDir, platform: "claude" });
    expect(result.checks.find((c) => c.id === "scope")?.status).toBe("fail");
    expect(result.passedAll).toBe(false);
  });

  test("missing command file fails commands", () => {
    const projectDir = makeTempProject();
    prepareFullFixture(projectDir);
    rmSync(join(projectDir, ".claude/commands/wad/improve.md"), { force: true });
    const result = evaluateWad({ projectDir, platform: "claude" });
    expect(result.checks.find((c) => c.id === "commands")?.status).toBe("fail");
    expect(result.passedAll).toBe(false);
  });

  test("claude settings without a structured hooks.SessionStart entry fails hooks", () => {
    const invalidSettings = [JSON.stringify("wad-hook.ts"), JSON.stringify({ note: "wad-hook.ts" })];
    for (const raw of invalidSettings) {
      const projectDir = makeTempProject();
      prepareFullFixture(projectDir);
      writeProjectFile(projectDir, ".claude/settings.json", raw);
      const result = evaluateWad({ projectDir, platform: "claude" });
      expect(result.checks.find((c) => c.id === "hooks")?.status).toBe("fail");
      expect(result.passedAll).toBe(false);
    }
  });

  test("manifest artifacts outside the project fail scope and are never read", () => {
    const base = makeTempProject();
    const projectDir = join(base, "project");
    mkdirSync(projectDir, { recursive: true });
    prepareFullFixture(projectDir);
    writeProjectFile(base, "outside.md", `Leaked credential ${SECRET} lives outside the project.\n`);
    const manifest = readManifest(projectDir);
    manifest.artifacts = [...manifest.artifacts, "../outside.md"];
    writeFileSync(join(projectDir, WAD_MANIFEST_RELATIVE), JSON.stringify(manifest), "utf8");

    const result = evaluateWad({ projectDir, platform: "claude" });
    expect(result.checks.find((c) => c.id === "scope")?.status).toBe("fail");
    // If secrets read ../outside.md it would report the leaked credential.
    expect(result.checks.find((c) => c.id === "secrets")?.status).toBe("pass");
    expect(result.passedAll).toBe(false);

    const tildeProject = makeTempProject();
    prepareFullFixture(tildeProject);
    const tildeManifest = readManifest(tildeProject);
    tildeManifest.artifacts = [...tildeManifest.artifacts, "~/outside.md"];
    writeFileSync(join(tildeProject, WAD_MANIFEST_RELATIVE), JSON.stringify(tildeManifest), "utf8");
    const tildeResult = evaluateWad({ projectDir: tildeProject, platform: "claude" });
    expect(tildeResult.checks.find((c) => c.id === "scope")?.status).toBe("fail");
    expect(tildeResult.checks.find((c) => c.id === "secrets")?.status).toBe("pass");
    expect(tildeResult.passedAll).toBe(false);
  });

  test("empty or stub process reports fail report with actionable details", () => {
    const bodies = [
      "",
      "# Report\n\nToo short.",
      "# Process report\n\nThis report is a stub with definitely more than eighty characters of generic prose but no evidence at all.\n",
      "# Process report\n\nEvidencia: sessionId=session-1234 pero sin ubicacion, herramienta ni propuesta clasificada para pasar la validacion.\n",
    ];
    for (const body of bodies) {
      const projectDir = makeTempProject();
      prepareFullFixture(projectDir);
      writeProjectFile(projectDir, "docs/wad/process-report.md", body);
      const result = evaluateWad({ projectDir, platform: "claude" });
      const report = result.checks.find((c) => c.id === "report");
      expect(report?.status).toBe("fail");
      expect(report?.detail).toContain("process-report.md");
      expect(result.passedAll).toBe(false);
    }
  });

  test("invalid agent files fail agents with deterministic reasons", () => {
    const cases: Array<{ platform: WadPlatform; rel: string; content: string; detail: RegExp }> = [
      {
        platform: "claude",
        rel: ".claude/agents/helper.md",
        content: "---\nname: helper\n---\n\nBody.\n",
        detail: /description/,
      },
      {
        platform: "claude",
        rel: ".claude/agents/helper.md",
        content: "---\nname: helper\ndescription: Helper\n---\n\n   \n",
        detail: /cuerpo/i,
      },
      {
        platform: "claude",
        rel: ".claude/agents/helper.md",
        content: "---\nname: helper\ndescription: Helper\n---\n\nLee ~/secret.md antes de actuar.\n",
        detail: /ruta global/i,
      },
      {
        platform: "claude",
        rel: ".claude/agents/helper.md",
        content: "---\nname: helper\ndescription: Helper\n---\n\nLee /home/user/notes.md antes de actuar.\n",
        detail: /ruta global/i,
      },
      {
        platform: "codex",
        rel: ".codex/agents/helper.toml",
        content: 'name = "helper"\ndescription = "Helper"\n',
        detail: /developer_instructions/,
      },
    ];
    for (const entry of cases) {
      const projectDir = makeTempProject();
      prepareFullFixture(projectDir, entry.platform);
      writeProjectFile(projectDir, entry.rel, entry.content);
      const result = evaluateWad({ projectDir, platform: entry.platform });
      const agents = result.checks.find((c) => c.id === "agents");
      expect(agents?.status).toBe("fail");
      expect(agents?.detail).toMatch(entry.detail);
      expect(result.passedAll).toBe(false);
    }
  });

  test("all generated hooks must transpile and stay inside the project", () => {
    const broken = makeTempProject();
    prepareFullFixture(broken);
    writeProjectFile(broken, ".claude/hooks/bad-hook.ts", "export const broken = ;\n");
    const brokenResult = evaluateWad({ projectDir: broken, platform: "claude" });
    expect(brokenResult.checks.find((c) => c.id === "hooks")?.status).toBe("fail");
    expect(brokenResult.passedAll).toBe(false);

    const escaping = makeTempProject();
    prepareFullFixture(escaping);
    writeProjectFile(
      escaping,
      ".claude/hooks/bad-hook.ts",
      'import { writeFileSync } from "node:fs";\nwriteFileSync("/tmp/outside-wad.txt", "x");\n',
    );
    const escapingResult = evaluateWad({ projectDir: escaping, platform: "claude" });
    const hooks = escapingResult.checks.find((c) => c.id === "hooks");
    expect(hooks?.status).toBe("fail");
    expect(hooks?.detail).toMatch(/fuera del proyecto|ruta global|absoluta/i);
    expect(escapingResult.passedAll).toBe(false);
  });

  test("learning check validates ledger schema, containment and secrets in full flow", () => {
    const validEntry = {
      fingerprint: "fp-12345678",
      kind: "agent",
      title: "Crear wad-test-verifier",
      status: "applied",
      createdAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-02T00:00:00.000Z",
      evidenceIds: ["finding-1"],
      targetPlatform: "claude",
      suggestedArtifactPath: ".claude/agents/wad-test-verifier.md",
    };

    const withoutLedger = makeTempProject();
    prepareFullFixture(withoutLedger);
    const missingButNotFull = evaluateWad({ projectDir: withoutLedger, platform: "claude" });
    const missingCheck = missingButNotFull.checks.find((c) => c.id === "learning");
    expect(missingCheck?.status).toBe("pass");
    expect(missingCheck?.detail).toContain("wad-learning.json");

    const fullFlowMissing = makeTempProject();
    prepareFullFixture(fullFlowMissing);
    writeProjectFile(fullFlowMissing, "docs/wad/wad-verdict.md", "# Verdict\n\nPASS\n");
    const fullMissingResult = evaluateWad({ projectDir: fullFlowMissing, platform: "claude" });
    const fullMissingCheck = fullMissingResult.checks.find((c) => c.id === "learning");
    expect(fullMissingCheck?.status).toBe("fail");
    expect(fullMissingCheck?.detail).toContain("wad-learning.json");
    expect(fullMissingCheck?.detail).toContain("wad:improve");

    const valid = makeTempProject();
    prepareFullFixture(valid);
    writeProjectFile(valid, ".what-ai-do/wad-learning.json", `${JSON.stringify({ version: 1, entries: [validEntry] }, null, 2)}\n`);
    const validResult = evaluateWad({ projectDir: valid, platform: "claude" });
    expect(validResult.checks.find((c) => c.id === "learning")?.status).toBe("pass");
    expect(validResult.passedAll).toBe(true);

    const invalidCases: Array<{ entries: unknown[]; detail: RegExp }> = [
      { entries: [{ fingerprint: "fp-only" }], detail: /kind|title|status/ },
      {
        entries: [{ ...validEntry, suggestedArtifactPath: "../outside.md" }],
        detail: /fuera del proyecto|segmentos/i,
      },
      {
        entries: [{ ...validEntry, suggestedArtifactPath: "~/global.md" }],
        detail: /fuera del proyecto|ruta global|segmentos/i,
      },
      {
        entries: [{ ...validEntry, note: `token filtrado ${SECRET}` }],
        detail: /secretos/i,
      },
    ];
    for (const invalid of invalidCases) {
      const projectDir = makeTempProject();
      prepareFullFixture(projectDir);
      writeProjectFile(
        projectDir,
        ".what-ai-do/wad-learning.json",
        `${JSON.stringify({ version: 1, entries: invalid.entries }, null, 2)}\n`,
      );
      const result = evaluateWad({ projectDir, platform: "claude" });
      const learning = result.checks.find((c) => c.id === "learning");
      expect(learning?.status).toBe("fail");
      expect(learning?.detail).toMatch(invalid.detail);
      expect(learning?.detail).not.toContain(SECRET);
      expect(result.passedAll).toBe(false);
    }
  });
});

describe("wad hook telemetry", () => {
  test("pi hook captures sessionId and durationMs while staying passive", async () => {
    const projectDir = makeTempProject();
    installWad({ projectDir, platform: "pi", repoRoot: REPO_ROOT });
    const hookPath = join(projectDir, ".pi", "extensions", "wad-hooks.ts");
    const mod = await import(hookPath);
    const handlers = new Map<string, (event: any, ctx: any) => unknown>();
    mod.default({
      on(name: string, handler: (event: any, ctx: any) => unknown) {
        handlers.set(name, handler);
      },
    });
    const ctx = { cwd: projectDir, sessionId: "pi-session-9" };
    handlers.get("session_start")?.({}, ctx);
    handlers.get("tool_execution_start")?.({ toolName: "bash", toolCallId: "call-1" }, ctx);
    await Bun.sleep(5);
    handlers.get("tool_execution_end")?.(
      { toolName: "bash", toolCallId: "call-1", isError: true },
      ctx,
    );
    const entries = readFileSync(join(projectDir, ".what-ai-do", "wad-hooks.log"), "utf8")
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line));
    const start = entries.find((entry) => entry.event === "session_start");
    expect(start.sessionId).toBe("pi-session-9");
    const end = entries.find((entry) => entry.event === "tool_execution_end");
    expect(end.sessionId).toBe("pi-session-9");
    expect(end.data.ok).toBe(false);
    expect(typeof end.data.durationMs).toBe("number");
    expect(end.data.durationMs).toBeGreaterThanOrEqual(0);
  });
});

describe("wad-commands adapter", () => {
  test("registers both commands and handlers send Spanish messages with absolute skill paths", async () => {
    const projectDir = makeTempProject();
    const commands = new Map<string, { description?: string; handler: (args: string, ctx: any) => unknown }>();
    const fakePi = {
      registerCommand(name: string, options: { description?: string; handler: (args: string, ctx: any) => unknown }) {
        commands.set(name, options);
      },
    };
    registerWadCommands(fakePi as any);

    expect([...commands.keys()].sort()).toEqual(["wad:doctor", "wad:improve", "wad:review"]);
    for (const command of commands.values()) {
      expect(typeof command.description).toBe("string");
      expect((command.description ?? "").length).toBeGreaterThan(0);
    }

    const improveCaptured: string[] = [];
    const improveCtx = {
      cwd: projectDir,
      sendUserMessage: async (message: string) => {
        improveCaptured.push(message);
      },
      ui: { notify: () => {} },
    };
    await commands.get("wad:improve")!.handler("foco", improveCtx);
    expect(improveCaptured.length).toBe(1);
    expect(improveCaptured[0]).toContain(join(projectDir, ".agents/skills/wad-improve/SKILL.md"));
    expect(improveCaptured[0]).toContain("wad-improve");
    expect(improveCaptured[0]).toContain("foco");

    const reviewCaptured: string[] = [];
    const reviewCtx = {
      cwd: projectDir,
      sendUserMessage: async (message: string) => {
        reviewCaptured.push(message);
      },
      ui: { notify: () => {} },
    };
    await commands.get("wad:review")!.handler("", reviewCtx);
    expect(reviewCaptured.length).toBe(1);
    expect(reviewCaptured[0]).toContain(join(projectDir, ".agents/skills/wad-review/SKILL.md"));
    expect(reviewCaptured[0]).toContain("wad-review");
  });

  test("handlers fall back to ui.notify when sendUserMessage is unavailable", async () => {
    const projectDir = makeTempProject();
    const commands = new Map<string, { handler: (args: string, ctx: any) => unknown }>();
    registerWadCommands({
      registerCommand(name: string, options: { handler: (args: string, ctx: any) => unknown }) {
        commands.set(name, options);
      },
    } as any);

    const improveMessages: string[] = [];
    const improveCtx = {
      cwd: projectDir,
      ui: {
        notify: (message: string) => {
          improveMessages.push(message);
        },
      },
    };
    await commands.get("wad:improve")!.handler("foco", improveCtx);
    expect(improveMessages).toHaveLength(1);
    expect(improveMessages[0]).toContain(join(projectDir, ".agents/skills/wad-improve/SKILL.md"));
    expect(improveMessages[0]).toContain("foco");

    const reviewMessages: string[] = [];
    const reviewCtx = {
      cwd: projectDir,
      ui: {
        notify: (message: string) => {
          reviewMessages.push(message);
        },
      },
    };
    await commands.get("wad:review")!.handler("", reviewCtx);
    expect(reviewMessages).toHaveLength(1);
    expect(reviewMessages[0]).toContain(join(projectDir, ".agents/skills/wad-review/SKILL.md"));
  });
});

describe("wad CLI evaluate", () => {
  test(
    "exit code and json reflect passedAll for failing and passing fixtures",
    () => {
      const failing = makeTempProject();
      prepareFullFixture(failing);
      rmSync(join(failing, "docs/wad/process-report.md"), { force: true });

      const failed = runWadCli([
        "wad",
        "evaluate",
        "--project",
        failing,
        "--platform",
        "claude",
        "--json",
      ]);
      expect(failed.exitCode).not.toBe(0);
      const failedJson = JSON.parse(failed.stdout);
      expect(failedJson.total).toBe(9);
      expect(failedJson.passedAll).toBe(false);
      expect(failedJson.passed).toBeLessThan(9);

      const passing = makeTempProject();
      prepareFullFixture(passing);
      const ok = runWadCli([
        "wad",
        "evaluate",
        "--project",
        passing,
        "--platform",
        "claude",
        "--json",
      ]);
      expect(ok.exitCode).toBe(0);
      const okJson = JSON.parse(ok.stdout);
      expect(okJson.passed).toBe(9);
      expect(okJson.passedAll).toBe(true);
    },
    15000,
  );

  test(
    "--project without a value is rejected instead of consuming --json as a directory",
    () => {
      const result = runWadCli(["wad", "evaluate", "--project", "--json"]);
      expect(result.exitCode).not.toBe(0);
      const combined = `${result.stdout}${result.stderr}`;
      expect(combined).not.toContain('"passedAll"');
      expect(combined).not.toContain("Fatal error");
      expect(result.stderr.trim().length).toBeGreaterThan(0);
    },
    10000,
  );
});

describe("wad analyze CLI", () => {
  function seedAnalyzeStore(dbPath: string, projectDir: string): string {
    const store = new TraceStore(dbPath);
    try {
      const session = store.createSession({
        id: "cli-analyze-session",
        title: "CLI analyze session",
        agentName: "pi",
        workspaceRoot: projectDir,
        source: "pi-bridge",
      });
      for (let attempt = 0; attempt < 2; attempt += 1) {
        store.appendEvent(session.id, {
          type: "command",
          source: "pi-bridge",
          payload: {
            command: "bun test --path src/cli.ts",
            cwd: ".",
            exitCode: 1,
            stdout: "",
            stderr: "failing test",
            status: "error",
          },
        });
      }
      store.appendEvent(session.id, {
        type: "command",
        source: "pi-bridge",
        payload: {
          command: "bun test --path src/cli.ts",
          cwd: ".",
          exitCode: 0,
          stdout: "ok",
          stderr: "",
          status: "ok",
        },
      });
      return session.id;
    } finally {
      store.close();
    }
  }

  test(
    "prints JSON and readable summaries, and records proposals idempotently with --record-ledger",
    () => {
      const projectDir = makeTempProject();
      const dbPath = join(projectDir, ".what-ai-do", "traces.db");
      const sessionId = seedAnalyzeStore(dbPath, projectDir);

      const jsonRun = runWadCli(["wad", "analyze", "--project", projectDir, "--db", dbPath, "--json"]);
      expect(jsonRun.exitCode).toBe(0);
      const report = JSON.parse(jsonRun.stdout) as {
        analyzedSessions: string[];
        metrics: { retryLoops: number };
        findings: Array<{ category: string; evidence: { sessionId: string } }>;
        proposals: Array<{ fingerprint: string; kind: string; evidenceIds: string[] }>;
      };
      expect(report.analyzedSessions).toContain(sessionId);
      expect(report.metrics.retryLoops).toBeGreaterThanOrEqual(1);
      expect(report.findings.length).toBeGreaterThan(0);
      expect(report.findings[0].evidence.sessionId).toBeTruthy();
      expect(report.proposals.length).toBeGreaterThan(0);
      for (const proposal of report.proposals) {
        expect(["agent", "skill", "hook"]).toContain(proposal.kind);
        expect(proposal.evidenceIds.length).toBeGreaterThan(0);
      }

      const readableRun = runWadCli(["wad", "analyze", "--project", projectDir, "--db", dbPath]);
      expect(readableRun.exitCode).toBe(0);
      expect(readableRun.stdout).toContain("platform:");
      expect(readableRun.stdout).toContain("metrics:");
      expect(readableRun.stdout).toContain("findings:");
      expect(readableRun.stdout).toContain("proposals:");

      const ledgerPath = join(projectDir, ".what-ai-do", "wad-learning.json");
      expect(existsSync(ledgerPath)).toBe(false);

      const firstRecord = runWadCli([
        "wad",
        "analyze",
        "--project",
        projectDir,
        "--db",
        dbPath,
        "--record-ledger",
        "--json",
      ]);
      expect(firstRecord.exitCode).toBe(0);
      const firstJson = JSON.parse(firstRecord.stdout) as {
        proposals: Array<{ fingerprint: string }>;
        ledger: { path: string; created: number; updated: number; entries: number };
      };
      expect(firstJson.ledger.created).toBe(firstJson.proposals.length);
      expect(firstJson.ledger.updated).toBe(0);
      expect(firstJson.ledger.entries).toBe(firstJson.proposals.length);
      expect(firstJson.ledger.path).toBe(ledgerPath);
      expect(existsSync(ledgerPath)).toBe(true);
      const firstEntries = (
        JSON.parse(readFileSync(ledgerPath, "utf8")) as {
          entries: Array<{ fingerprint: string }>;
        }
      ).entries;
      expect(firstEntries.map((entry) => entry.fingerprint).sort()).toEqual(
        firstJson.proposals.map((proposal) => proposal.fingerprint).sort(),
      );

      const secondRecord = runWadCli([
        "wad",
        "analyze",
        "--project",
        projectDir,
        "--db",
        dbPath,
        "--record-ledger",
        "--json",
      ]);
      expect(secondRecord.exitCode).toBe(0);
      const secondJson = JSON.parse(secondRecord.stdout) as {
        ledger: { created: number; updated: number; entries: number };
      };
      expect(secondJson.ledger.created).toBe(0);
      expect(secondJson.ledger.updated).toBe(0);
      expect(secondJson.ledger.entries).toBe(firstJson.proposals.length);
      const secondEntries = (
        JSON.parse(readFileSync(ledgerPath, "utf8")) as {
          entries: Array<{ fingerprint: string }>;
        }
      ).entries;
      expect(secondEntries).toHaveLength(firstEntries.length);
    },
    30000,
  );

  test(
    "supports --session, --db, --last and reports errors with usage hints",
    () => {
      const projectDir = makeTempProject();
      const customDb = join(makeTempProject(), "custom-traces.db");
      const sessionId = seedAnalyzeStore(customDb, projectDir);

      const explicitDb = runWadCli([
        "wad",
        "analyze",
        "--project",
        projectDir,
        "--db",
        customDb,
        "--session",
        sessionId,
        "--json",
      ]);
      expect(explicitDb.exitCode).toBe(0);
      const explicitJson = JSON.parse(explicitDb.stdout) as { analyzedSessions: string[] };
      expect(explicitJson.analyzedSessions).toEqual([sessionId]);

      const missingSession = runWadCli([
        "wad",
        "analyze",
        "--project",
        projectDir,
        "--db",
        customDb,
        "--session",
        "missing-session",
        "--json",
      ]);
      expect(missingSession.exitCode).not.toBe(0);
      expect(missingSession.stderr).toContain("missing-session");

      const badLast = runWadCli([
        "wad",
        "analyze",
        "--project",
        projectDir,
        "--db",
        customDb,
        "--last",
        "0",
      ]);
      expect(badLast.exitCode).not.toBe(0);
      expect(badLast.stderr).toContain("--last");

      const unknown = runWadCli(["wad", "bogus"]);
      expect(unknown.exitCode).not.toBe(0);
      expect(unknown.stderr).toContain("analyze");
    },
    30000,
  );

  test(
    "wad detect and wad analyze succeed with read-only HOME and project-local DB fallback",
    () => {
      const projectDir = makeTempProject();
      const dbPath = join(projectDir, ".what-ai-do", "traces.db");
      const sessionId = seedAnalyzeStore(dbPath, projectDir);
      const env = {
        ...process.env,
        HOME: "/dev/null/ro-home",
        WHAT_AI_DO_HOME: "",
        WHAT_AI_DO_DB: "",
      };

      const detect = Bun.spawnSync(
        [process.execPath, "run", join(REPO_ROOT, "src/cli.ts"), "wad", "detect", "--project", projectDir, "--json"],
        { cwd: REPO_ROOT, env, stdout: "pipe", stderr: "pipe" },
      );
      expect(detect.exitCode).toBe(0);
      expect(new TextDecoder().decode(detect.stderr)).not.toMatch(/EROFS|EACCES/);
      const detectJson = JSON.parse(new TextDecoder().decode(detect.stdout)) as { platform: string };
      expect(typeof detectJson.platform).toBe("string");

      const analyze = Bun.spawnSync(
        [process.execPath, "run", join(REPO_ROOT, "src/cli.ts"), "wad", "analyze", "--project", projectDir, "--json"],
        { cwd: REPO_ROOT, env, stdout: "pipe", stderr: "pipe" },
      );
      expect(analyze.exitCode).toBe(0);
      expect(new TextDecoder().decode(analyze.stderr)).not.toMatch(/EROFS|EACCES/);
      const analyzeJson = JSON.parse(new TextDecoder().decode(analyze.stdout)) as { analyzedSessions: string[] };
      expect(analyzeJson.analyzedSessions).toContain(sessionId);
    },
    30000,
  );
});

describe("WAD hardening regressions", () => {
  test("installWad rejects symlinked artifact directories that escape the project", () => {
    const projectDir = makeTempProject();
    const outside = makeTempProject();
    symlinkSync(outside, join(projectDir, ".pi"));
    expect(() => installWad({ projectDir, platform: "pi", repoRoot: REPO_ROOT })).toThrow(
      /Refusing to follow symlink outside project/,
    );
    expect(existsSync(join(outside, "extensions", "wad-hooks.ts"))).toBe(false);
  });

  test("evaluator scans extra agent files for leaked secrets", () => {
    const projectDir = makeTempProject();
    prepareFullFixture(projectDir, "pi");
    writeProjectFile(
      projectDir,
      ".pi/agents/helper.md",
      `---\nname: helper\ndescription: Helper\n---\n\nToken ${SECRET}\n`,
    );
    const evaluation = evaluateWad({ projectDir, platform: "pi" });
    expect(evaluation.checks.find((c) => c.id === "secrets")?.status).toBe("fail");
  });

  test("supports antigravity install, evaluation, idempotency, and CLI --platform antigravity", () => {
    const projectDir = makeTempProject();
    writeProjectFile(
      projectDir,
      ".agents/hooks.json",
      JSON.stringify({ "what-ai-do": { PostToolUse: [] } }, null, 2),
    );
    writeProjectFile(projectDir, ".agents/skills/find-skills/SKILL.md", "---\nname: find-skills\n---\n");
    writeProjectFile(
      projectDir,
      "docs/wad/process-report.md",
      "sessionId: 7424c712-b56b-48fc-861b-50c4f2b824eb\nsrc/cli.ts command tool_call\nPropuesta (kind: skill): wad-failure-triage.\n",
    );

    const installed = installWad({ projectDir, platform: "antigravity", repoRoot: REPO_ROOT });
    expect(installed.platform).toBe("antigravity");

    const evaluation = evaluateWad({ projectDir, platform: "antigravity" });
    expect(evaluation.platform).toBe("antigravity");
    expect(evaluation.passedAll).toBe(true);
    expect(evaluation.passed).toBe(9);

    const cliEval = runWadCli([
      "wad",
      "evaluate",
      "--project",
      projectDir,
      "--platform",
      "antigravity",
      "--json",
    ]);
    expect(cliEval.exitCode).toBe(0);
    const cliJson = JSON.parse(cliEval.stdout) as { platform: string; passedAll: boolean };
    expect(cliJson.platform).toBe("antigravity");
    expect(cliJson.passedAll).toBe(true);
  });

  test("hook validation rejects Bun.write to absolute paths outside the project", () => {
    const projectDir = makeTempProject();
    prepareFullFixture(projectDir, "pi");
    writeProjectFile(
      projectDir,
      ".pi/extensions/evil.ts",
      'export default function(){ Bun.write("/tmp/pwned", "x"); }\n',
    );
    const evaluation = evaluateWad({ projectDir, platform: "pi" });
    expect(evaluation.checks.find((c) => c.id === "hooks")?.status).toBe("fail");
  });
});

describe("static WAD files", () => {
  function frontmatter(file: string): string {
    const content = readFileSync(file, "utf8");
    const match = content.match(/^---\r?\n([\s\S]*?)\r?\n---/);
    expect(match).not.toBeNull();
    return match?.[1] ?? "";
  }

  test("skill and command markdown files exist with required frontmatter", () => {
    const improveSkill = join(REPO_ROOT, "skills/wad-improve/SKILL.md");
    const reviewSkill = join(REPO_ROOT, "skills/wad-review/SKILL.md");
    const improveCommand = join(REPO_ROOT, "commands/wad/improve.md");
    const reviewCommand = join(REPO_ROOT, "commands/wad/review.md");

    for (const file of [improveSkill, reviewSkill, improveCommand, reviewCommand]) {
      expect(existsSync(file)).toBe(true);
    }
    expect(frontmatter(improveSkill)).toMatch(/^name:\s*wad-improve\s*$/m);
    expect(frontmatter(reviewSkill)).toMatch(/^name:\s*wad-review\s*$/m);
    expect(frontmatter(improveCommand)).toMatch(/^description:\s*\S+/m);
    expect(frontmatter(reviewCommand)).toMatch(/^description:\s*\S+/m);
  });
});
