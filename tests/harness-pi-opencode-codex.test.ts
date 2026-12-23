import { afterEach, describe, expect, test } from "bun:test";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import type { InstallContext } from "../src/providers/types";
import { piInspect, piInstall } from "../src/providers/pi/install";
import { opencodeInspect, opencodeInstall } from "../src/providers/opencode/install";
import { codexInspect, codexInstall } from "../src/providers/codex/install";

const REPO_ROOT = resolve(import.meta.dir, "..");
const CLI_PATH = join(REPO_ROOT, "src", "cli.ts");
const tempRoots: string[] = [];

function makeEnvDirs() {
  const root = mkdtempSync(join(tmpdir(), "wad-f2-"));
  tempRoots.push(root);
  const homeDir = join(root, "home");
  const projectDir = join(root, "project");
  mkdirSync(homeDir, { recursive: true });
  mkdirSync(projectDir, { recursive: true });
  return { root, homeDir, projectDir };
}

function makeCtx(
  scope: "project" | "user",
  projectDir: string,
  homeDir: string,
  extra: Partial<InstallContext> = {},
): InstallContext {
  return {
    scope,
    projectDir,
    homeDir,
    packageRoot: REPO_ROOT,
    bunPath: process.execPath,
    dryRun: false,
    ...extra,
  };
}

afterEach(() => {
  while (tempRoots.length > 0) {
    const root = tempRoots.pop();
    if (root) rmSync(root, { recursive: true, force: true });
  }
});

describe("F2 Pi installer", () => {
  test("project scope installs strictly inside projectDir with --db, is idempotent, and removes cleanly", () => {
    const { homeDir, projectDir } = makeEnvDirs();
    const mcpPath = join(projectDir, ".pi", "mcp.json");
    const extPath = join(projectDir, ".pi", "extensions", "mcp-what-ai-do.ts");
    const skillPath = join(projectDir, ".agents", "skills", "wad-improve", "SKILL.md");
    mkdirSync(join(projectDir, ".pi"), { recursive: true });
    writeFileSync(
      mcpPath,
      JSON.stringify({ mcpServers: { sibling: { command: "echo", args: ["ok"] } } }, null, 2),
    );

    const ctx = makeCtx("project", projectDir, homeDir);
    const first = piInstall(ctx);
    expect(first.map((a) => a.operation)).toEqual(["update", "create", "create"]);
    expect(readdirSync(homeDir)).toEqual([]);
    expect(existsSync(extPath)).toBe(true);
    expect(existsSync(join(homeDir, ".pi", "agent", "extensions", "mcp-what-ai-do.ts"))).toBe(false);
    expect(existsSync(skillPath)).toBe(true);

    const mcp = JSON.parse(readFileSync(mcpPath, "utf8")) as {
      mcpServers: Record<string, { command: string; args: string[] }>;
    };
    expect(mcp.mcpServers.sibling).toEqual({ command: "echo", args: ["ok"] });
    expect(mcp.mcpServers["what-ai-do"].command).toBe(process.execPath);
    expect(mcp.mcpServers["what-ai-do"].args).toEqual([
      "run",
      CLI_PATH,
      "--stdio",
      "--db",
      join(projectDir, ".what-ai-do", "traces.db"),
    ]);

    const second = piInstall(ctx);
    expect(second.every((a) => a.operation === "skip")).toBe(true);

    const removed = piInstall(makeCtx("project", projectDir, homeDir, { remove: true }));
    expect(removed.every((a) => a.operation === "remove")).toBe(true);
    const mcpAfter = JSON.parse(readFileSync(mcpPath, "utf8")) as {
      mcpServers: Record<string, unknown>;
    };
    expect(mcpAfter.mcpServers.sibling).toBeDefined();
    expect(mcpAfter.mcpServers["what-ai-do"]).toBeUndefined();
    expect(existsSync(extPath)).toBe(false);
    expect(existsSync(skillPath)).toBe(false);
  });

  test("user scope omits --db and writes under homeDir", () => {
    const { homeDir, projectDir } = makeEnvDirs();
    piInstall(makeCtx("user", projectDir, homeDir));
    const mcpPath = join(homeDir, ".pi", "agent", "mcp.json");
    const mcp = JSON.parse(readFileSync(mcpPath, "utf8")) as {
      mcpServers: Record<string, { args: string[] }>;
    };
    expect(mcp.mcpServers["what-ai-do"].args).toEqual(["run", CLI_PATH, "--stdio"]);
    expect(mcp.mcpServers["what-ai-do"].args).not.toContain("--db");
    expect(existsSync(join(homeDir, ".pi", "agent", "extensions", "mcp-what-ai-do.ts"))).toBe(true);
    expect(existsSync(join(homeDir, ".agents", "skills", "wad-improve", "SKILL.md"))).toBe(true);
    expect(readdirSync(projectDir)).toEqual([]);
  });

  test("inspect is scope-aware", () => {
    const { homeDir, projectDir } = makeEnvDirs();
    mkdirSync(join(homeDir, ".pi"), { recursive: true });
    expect(piInspect(makeCtx("project", projectDir, homeDir)).detected).toBe(false);
    expect(piInspect(makeCtx("user", projectDir, homeDir)).detected).toBe(true);
    mkdirSync(join(projectDir, ".pi"), { recursive: true });
    expect(piInspect(makeCtx("project", projectDir, homeDir)).detected).toBe(true);
  });
});

describe("F2 OpenCode installer", () => {
  test("project scope writes opencode.json with --db and plural plugins/, is idempotent, and removes cleanly", () => {
    const { homeDir, projectDir } = makeEnvDirs();
    const configPath = join(projectDir, "opencode.json");
    const pluginPath = join(projectDir, ".opencode", "plugins", "mcp-what-ai-do.ts");
    const skillPath = join(projectDir, ".agents", "skills", "wad-improve", "SKILL.md");
    writeFileSync(
      configPath,
      JSON.stringify({ mcp: { sibling: { type: "local", command: ["echo"] } } }, null, 2),
    );

    const ctx = makeCtx("project", projectDir, homeDir);
    const first = opencodeInstall(ctx);
    expect(first.map((a) => a.operation)).toEqual(["update", "create", "create"]);
    expect(readdirSync(homeDir)).toEqual([]);
    expect(existsSync(pluginPath)).toBe(true);
    expect(existsSync(join(projectDir, ".opencode", "plugin", "mcp-what-ai-do.ts"))).toBe(false);
    expect(existsSync(skillPath)).toBe(true);

    const cfg = JSON.parse(readFileSync(configPath, "utf8")) as {
      mcp: Record<string, { type: string; command: string[] }>;
    };
    expect(cfg.mcp.sibling).toEqual({ type: "local", command: ["echo"] });
    expect(cfg.mcp["what-ai-do"]).toEqual({
      type: "local",
      command: [
        process.execPath,
        "run",
        CLI_PATH,
        "--stdio",
        "--db",
        join(projectDir, ".what-ai-do", "traces.db"),
      ],
    });

    const second = opencodeInstall(ctx);
    expect(second.every((a) => a.operation === "skip")).toBe(true);

    const removed = opencodeInstall(makeCtx("project", projectDir, homeDir, { remove: true }));
    expect(removed.every((a) => a.operation === "remove")).toBe(true);
    const cfgAfter = JSON.parse(readFileSync(configPath, "utf8")) as { mcp: Record<string, unknown> };
    expect(cfgAfter.mcp.sibling).toBeDefined();
    expect(cfgAfter.mcp["what-ai-do"]).toBeUndefined();
    expect(existsSync(pluginPath)).toBe(false);
    expect(existsSync(skillPath)).toBe(false);
  });

  test("leaves opencode.jsonc untouched and returns manual snippet", () => {
    const { homeDir, projectDir } = makeEnvDirs();
    const jsoncPath = join(projectDir, "opencode.jsonc");
    const original = '{\n  // user comment\n  "mcp": {},\n}\n';
    writeFileSync(jsoncPath, original);

    const actions = opencodeInstall(makeCtx("project", projectDir, homeDir));
    const mcpAction = actions.find((a) => a.kind === "mcp");
    expect(mcpAction?.operation).toBe("manual");
    expect(mcpAction?.snippet).toContain("what-ai-do");
    expect(mcpAction?.snippet).toContain("--db");
    expect(readFileSync(jsoncPath, "utf8")).toBe(original);
    expect(readdirSync(homeDir)).toEqual([]);
  });

  test("user scope omits --db and writes under homeDir", () => {
    const { homeDir, projectDir } = makeEnvDirs();
    opencodeInstall(makeCtx("user", projectDir, homeDir));
    const configPath = join(homeDir, ".config", "opencode", "opencode.json");
    const cfg = JSON.parse(readFileSync(configPath, "utf8")) as {
      mcp: Record<string, { type: string; command: string[] }>;
    };
    expect(cfg.mcp["what-ai-do"]).toEqual({
      type: "local",
      command: [process.execPath, "run", CLI_PATH, "--stdio"],
    });
    expect(cfg.mcp["what-ai-do"].command).not.toContain("--db");
    expect(existsSync(join(homeDir, ".config", "opencode", "plugins", "mcp-what-ai-do.ts"))).toBe(true);
    expect(existsSync(join(homeDir, ".agents", "skills", "wad-improve", "SKILL.md"))).toBe(true);
    expect(readdirSync(projectDir)).toEqual([]);
  });

  test("inspect is scope-aware and detects opencode.json/opencode.jsonc in project scope", () => {
    const { homeDir, projectDir } = makeEnvDirs();
    mkdirSync(join(homeDir, ".config", "opencode"), { recursive: true });
    expect(opencodeInspect(makeCtx("project", projectDir, homeDir)).detected).toBe(false);
    expect(opencodeInspect(makeCtx("user", projectDir, homeDir)).detected).toBe(true);

    writeFileSync(join(projectDir, "opencode.json"), "{}\n");
    expect(opencodeInspect(makeCtx("project", projectDir, homeDir)).detected).toBe(true);

    rmSync(join(projectDir, "opencode.json"));
    writeFileSync(join(projectDir, "opencode.jsonc"), "{}\n");
    expect(opencodeInspect(makeCtx("project", projectDir, homeDir)).detected).toBe(true);
  });
});

describe("F2 Codex installer", () => {
  test("project scope writes config.toml with --db and no inline [hooks], writes hooks.json, is idempotent, and removes cleanly", () => {
    const { homeDir, projectDir } = makeEnvDirs();
    const codexDir = join(projectDir, ".codex");
    const tomlPath = join(codexDir, "config.toml");
    const hooksPath = join(codexDir, "hooks.json");
    const skillPath = join(projectDir, ".agents", "skills", "wad-improve", "SKILL.md");
    mkdirSync(codexDir, { recursive: true });
    writeFileSync(tomlPath, 'model = "o3"\n\n[mcp_servers.existing]\ncommand = "keep-me"\n');
    writeFileSync(
      hooksPath,
      JSON.stringify(
        {
          hooks: {
            PreToolUse: [{ hooks: [{ type: "command", command: "echo keep" }] }],
          },
        },
        null,
        2,
      ),
    );

    const ctx = makeCtx("project", projectDir, homeDir);
    const first = codexInstall(ctx);
    expect(first.map((a) => a.operation)).toEqual(["update", "update", "create"]);
    expect(first.some((a) => a.summary.includes("/hooks"))).toBe(true);
    expect(readdirSync(homeDir)).toEqual([]);
    expect(existsSync(skillPath)).toBe(true);

    const toml = readFileSync(tomlPath, "utf8");
    expect(toml).toContain('model = "o3"');
    expect(toml).toContain("[mcp_servers.existing]");
    expect(toml).toContain("[mcp_servers.what-ai-do]");
    expect(toml).toContain('"--db"');
    expect(toml).toContain(JSON.stringify(join(projectDir, ".what-ai-do", "traces.db")));
    expect(toml).not.toContain("[hooks]");

    const hooks = JSON.parse(readFileSync(hooksPath, "utf8")) as {
      hooks: Record<string, Array<{ hooks: Array<{ command: string }> }>>;
    };
    expect(hooks.hooks.PreToolUse[0].hooks[0].command).toBe("echo keep");
    expect(hooks.hooks.PreToolUse.length).toBe(2);
    expect(hooks.hooks.PostToolUse.length).toBe(1);
    expect(hooks.hooks.UserPromptSubmit.length).toBe(1);
    expect(hooks.hooks.SessionEnd.length).toBe(1);

    const second = codexInstall(ctx);
    expect(second.every((a) => a.operation === "skip")).toBe(true);

    const removed = codexInstall(makeCtx("project", projectDir, homeDir, { remove: true }));
    expect(removed.every((a) => a.operation === "remove")).toBe(true);
    const tomlAfter = readFileSync(tomlPath, "utf8");
    expect(tomlAfter).toContain("[mcp_servers.existing]");
    expect(tomlAfter).not.toContain("[mcp_servers.what-ai-do]");
    const hooksAfter = JSON.parse(readFileSync(hooksPath, "utf8")) as {
      hooks: Record<string, Array<{ hooks: Array<{ command: string }> }>>;
    };
    expect(hooksAfter.hooks.PreToolUse).toHaveLength(1);
    expect(hooksAfter.hooks.PreToolUse[0].hooks[0].command).toBe("echo keep");
    expect(hooksAfter.hooks.PostToolUse).toBeUndefined();
    expect(existsSync(skillPath)).toBe(false);
  });

  test("user scope omits --db and writes under homeDir", () => {
    const { homeDir, projectDir } = makeEnvDirs();
    codexInstall(makeCtx("user", projectDir, homeDir));
    const tomlPath = join(homeDir, ".codex", "config.toml");
    const toml = readFileSync(tomlPath, "utf8");
    expect(toml).toContain("[mcp_servers.what-ai-do]");
    expect(toml).not.toContain("--db");
    expect(toml).not.toContain("[hooks]");
    expect(existsSync(join(homeDir, ".codex", "hooks.json"))).toBe(true);
    expect(existsSync(join(homeDir, ".agents", "skills", "wad-improve", "SKILL.md"))).toBe(true);
    expect(readdirSync(projectDir)).toEqual([]);
  });

  test("inspect is scope-aware", () => {
    const { homeDir, projectDir } = makeEnvDirs();
    mkdirSync(join(homeDir, ".codex"), { recursive: true });
    expect(codexInspect(makeCtx("project", projectDir, homeDir)).detected).toBe(false);
    expect(codexInspect(makeCtx("user", projectDir, homeDir)).detected).toBe(true);
    mkdirSync(join(projectDir, ".codex"), { recursive: true });
    expect(codexInspect(makeCtx("project", projectDir, homeDir)).detected).toBe(true);
  });
});
