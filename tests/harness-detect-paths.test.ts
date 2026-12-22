import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  dataDir,
  defaultDbPath,
  hasProjectScope,
  projectConfigPath,
  readProjectConfig,
  tokenFilePath,
  writeProjectConfig,
} from "../src/paths";
import { readAuthToken } from "../adapters/core";
import { detectHarness } from "../src/harness/detect";
import { resolveHarnessPaths } from "../src/harness/registry";

const tempDirs: string[] = [];
const originalHome = process.env.WHAT_AI_DO_HOME;
const originalToken = process.env.WHAT_AI_DO_TOKEN;
const originalOsHome = process.env.HOME;

function makeTempPair() {
  const root = mkdtempSync(join(tmpdir(), "wad-harness-f0-"));
  tempDirs.push(root);
  const home = join(root, "home");
  const project = join(root, "project");
  mkdirSync(home, { recursive: true });
  mkdirSync(project, { recursive: true });
  return { root, home, project };
}

afterEach(() => {
  if (originalHome === undefined) delete process.env.WHAT_AI_DO_HOME;
  else process.env.WHAT_AI_DO_HOME = originalHome;
  if (originalToken === undefined) delete process.env.WHAT_AI_DO_TOKEN;
  else process.env.WHAT_AI_DO_TOKEN = originalToken;
  if (originalOsHome === undefined) delete process.env.HOME;
  else process.env.HOME = originalOsHome;
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

describe("F0 project-first paths", () => {
  test("dataDir resolves to project .what-ai-do when project scope is initialized", () => {
    delete process.env.WHAT_AI_DO_HOME;
    const { home, project } = makeTempPair();
    process.env.HOME = home;
    mkdirSync(join(project, ".git"), { recursive: true });
    const nested = join(project, "src", "nested");
    mkdirSync(nested, { recursive: true });

    expect(hasProjectScope(project)).toBe(false);
    expect(dataDir({ projectDir: nested, homeDir: home, create: false })).toBe(join(home, ".what-ai-do"));

    const cfgPath = writeProjectConfig(project, { harness: "antigravity" });
    expect(cfgPath).toBe(projectConfigPath(project));
    expect(hasProjectScope(nested)).toBe(true);
    expect(readProjectConfig(project)).toEqual({
      version: 1,
      scope: "project",
      harness: "antigravity",
      dbPath: ".what-ai-do/traces.db",
    });

    expect(dataDir({ projectDir: nested, homeDir: home, create: false })).toBe(join(project, ".what-ai-do"));
    expect(defaultDbPath({ projectDir: nested, homeDir: home, create: false })).toBe(
      join(project, ".what-ai-do", "traces.db"),
    );
    expect(tokenFilePath({ projectDir: nested, homeDir: home, create: false })).toBe(
      join(project, ".what-ai-do", "token"),
    );
    expect(dataDir({ projectDir: nested, homeDir: home, scope: "user", create: false })).toBe(
      join(home, ".what-ai-do"),
    );
    expect(existsSync(join(home, ".what-ai-do"))).toBe(false);
  });

  test("readAuthToken prefers project token over home token when project scope exists", () => {
    delete process.env.WHAT_AI_DO_HOME;
    delete process.env.WHAT_AI_DO_TOKEN;
    const { home, project } = makeTempPair();
    process.env.HOME = home;
    mkdirSync(join(home, ".what-ai-do"), { recursive: true });
    writeFileSync(join(home, ".what-ai-do", "token"), "home-secret\n");
    writeProjectConfig(project, { harness: "claude" });
    writeFileSync(join(project, ".what-ai-do", "token"), "project-secret\n");

    expect(readAuthToken(undefined, project)).toBe("project-secret");
    expect(readAuthToken("explicit-secret", project)).toBe("explicit-secret");
  });

  test("dataDir preserves WHAT_AI_DO_HOME precedence over project scope", () => {
    const { root, project } = makeTempPair();
    const override = join(root, "override");
    process.env.WHAT_AI_DO_HOME = override;
    writeProjectConfig(project, { harness: "pi" });

    expect(dataDir({ projectDir: project, scope: "project", create: false })).toBe(override);
  });
});

describe("F0 harness detection and registry", () => {
  test("detects env first, then project markers, without leaking user home markers", () => {
    const { home, project } = makeTempPair();
    mkdirSync(join(home, ".claude"), { recursive: true });
    mkdirSync(join(home, ".codex"), { recursive: true });

    const emptyProject = detectHarness({ env: {}, cwd: project, homeDir: home });
    expect(emptyProject.harness).toBe("generic");
    expect(emptyProject.scope).toBe("default");
    expect(emptyProject.detectedProjectHarnesses).toEqual([]);
    expect(emptyProject.detectedUserHarnesses).toEqual(["claude", "codex"]);

    mkdirSync(join(project, ".agents", "plugins"), { recursive: true });
    const agProject = detectHarness({ env: {}, cwd: project, homeDir: home });
    expect(agProject.harness).toBe("antigravity");
    expect(agProject.scope).toBe("project");
    expect(agProject.detectedProjectHarnesses).toEqual(["antigravity"]);

    const envWins = detectHarness({ env: { CLAUDECODE: "1" }, cwd: project, homeDir: home });
    expect(envWins.harness).toBe("claude");
    expect(envWins.scope).toBe("env");
  });

  test("resolveHarnessPaths returns native project and user layouts", () => {
    const { home, project } = makeTempPair();

    const agProject = resolveHarnessPaths("antigravity", "project", project, home);
    expect(agProject.mcpPath).toBe(join(project, ".agents", "plugins", "what-ai-do", "mcp_config.json"));
    expect(agProject.pluginManifestPath).toBe(join(project, ".agents", "plugins", "what-ai-do", "plugin.json"));
    expect(agProject.hooksPath).toBe(join(project, ".agents", "hooks.json"));

    const agUser = resolveHarnessPaths("antigravity", "user", project, home);
    expect(agUser.mcpPath).toBe(join(home, ".gemini", "config", "mcp_config.json"));
    expect(agUser.pluginDir).toBeNull();

    const ocProject = resolveHarnessPaths("opencode", "project", project, home);
    expect(ocProject.pluginDir).toBe(join(project, ".opencode", "plugins"));
    expect(ocProject.hooksPath).toBe(join(project, ".opencode", "plugins", "wad-hooks.ts"));
    expect(ocProject.extensionPath).toBe(join(project, ".opencode", "plugins", "mcp-what-ai-do.ts"));

    const piProject = resolveHarnessPaths("pi", "project", project, home);
    expect(piProject.extensionPath).toBe(join(project, ".pi", "extensions", "mcp-what-ai-do.ts"));
    expect(piProject.mcpPath).toBe(join(project, ".pi", "mcp.json"));
  });
});
