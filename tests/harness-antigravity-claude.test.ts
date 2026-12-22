import { afterEach, describe, expect, test } from "bun:test";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import type { InstallContext } from "../src/providers/types";
import { antigravityInspect, antigravityInstall } from "../src/providers/antigravity/install";
import { claudeInspect, claudeInstall } from "../src/providers/claude/install";

const REPO_ROOT = resolve(import.meta.dir, "..");
const CLI_PATH = join(REPO_ROOT, "src", "cli.ts");
const tempRoots: string[] = [];

function makeCtx(
  scope: "project" | "user",
  overrides: Partial<InstallContext> = {},
): InstallContext {
  const root = mkdtempSync(join(tmpdir(), "wad-f1-ag-claude-"));
  tempRoots.push(root);
  const projectDir = join(root, "project");
  const homeDir = join(root, "home");
  mkdirSync(projectDir, { recursive: true });
  mkdirSync(homeDir, { recursive: true });
  return {
    scope,
    projectDir,
    homeDir,
    packageRoot: REPO_ROOT,
    bunPath: process.execPath,
    dryRun: false,
    ...overrides,
  };
}

afterEach(() => {
  while (tempRoots.length > 0) {
    const dir = tempRoots.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

describe("antigravity installer", () => {
  test("project scope installs plugin manifest, mcp_config with --db, native hooks preserving siblings, stays isolated from homeDir, is idempotent, and removes cleanly", () => {
    const ctx = makeCtx("project");
    const pluginDir = join(ctx.projectDir, ".agents", "plugins", "what-ai-do");
    const manifestPath = join(pluginDir, "plugin.json");
    const mcpPath = join(pluginDir, "mcp_config.json");
    const hooksPath = join(ctx.projectDir, ".agents", "hooks.json");

    mkdirSync(pluginDir, { recursive: true });
    writeFileSync(
      mcpPath,
      JSON.stringify({ mcpServers: { sibling: { command: "other-mcp", args: [] } } }, null, 2),
    );
    writeFileSync(
      hooksPath,
      JSON.stringify(
        {
          "sibling-plugin": {
            PreToolUse: [{ matcher: "Bash", hooks: [{ type: "command", command: "echo keep" }] }],
          },
        },
        null,
        2,
      ),
    );

    const first = antigravityInstall(ctx);
    expect(first.every((a) => a.operation === "create" || a.operation === "update")).toBe(true);
    expect(readdirSync(ctx.homeDir)).toEqual([]);

    expect(JSON.parse(readFileSync(manifestPath, "utf8"))).toEqual({ name: "what-ai-do" });

    const mcp = JSON.parse(readFileSync(mcpPath, "utf8")) as {
      mcpServers: Record<string, { command: string; args: string[] }>;
    };
    expect(mcp.mcpServers.sibling).toEqual({ command: "other-mcp", args: [] });
    expect(mcp.mcpServers["what-ai-do"].command).toBe(ctx.bunPath);
    expect(mcp.mcpServers["what-ai-do"].args).toEqual([
      "run",
      CLI_PATH,
      "--stdio",
      "--db",
      join(ctx.projectDir, ".what-ai-do", "traces.db"),
    ]);

    const hooks = JSON.parse(readFileSync(hooksPath, "utf8")) as Record<string, unknown>;
    expect(hooks["sibling-plugin"]).toEqual({
      PreToolUse: [{ matcher: "Bash", hooks: [{ type: "command", command: "echo keep" }] }],
    });
    expect(hooks.hooks).toBeUndefined();

    const own = hooks["what-ai-do"] as {
      PreToolUse: Array<{ matcher: string; hooks: Array<{ type: string; command: string }> }>;
      PostToolUse: Array<{ matcher: string; hooks: Array<{ type: string; command: string }> }>;
      Stop: Array<{ type: string; command: string; matcher?: string; hooks?: unknown }>;
    };
    expect(own.PreToolUse).toHaveLength(1);
    expect(own.PreToolUse[0].matcher).toBe(".*");
    expect(own.PreToolUse[0].hooks[0].type).toBe("command");
    expect(own.PreToolUse[0].hooks[0].command).toContain("--provider antigravity");
    expect(own.PostToolUse).toHaveLength(1);
    expect(own.PostToolUse[0].matcher).toBe(".*");
    expect(own.PostToolUse[0].hooks[0].command).toContain("--provider antigravity");
    expect(own.Stop).toHaveLength(1);
    expect(own.Stop[0].matcher).toBeUndefined();
    expect(own.Stop[0].hooks).toBeUndefined();
    expect(own.Stop[0].type).toBe("command");
    expect(own.Stop[0].command).toContain("--provider antigravity");

    const status = antigravityInspect(ctx);
    expect(status.detected).toBe(true);
    expect(status.mcpRegistered).toBe(true);
    expect(status.hookInstalled).toBe(true);
    expect(status.validPaths).toBe(true);
    expect(status.duplicateHooks).toBe(false);
    expect(status.notes).toEqual([]);

    const second = antigravityInstall(ctx);
    expect(second.every((a) => a.operation === "skip")).toBe(true);

    const removed = antigravityInstall({ ...ctx, remove: true });
    expect(removed.every((a) => a.operation === "remove")).toBe(true);
    expect(existsSync(manifestPath)).toBe(false);

    const mcpAfter = JSON.parse(readFileSync(mcpPath, "utf8")) as {
      mcpServers: Record<string, unknown>;
    };
    expect(mcpAfter.mcpServers.sibling).toBeDefined();
    expect(mcpAfter.mcpServers["what-ai-do"]).toBeUndefined();

    const hooksAfter = JSON.parse(readFileSync(hooksPath, "utf8")) as Record<string, unknown>;
    expect(hooksAfter["sibling-plugin"]).toBeDefined();
    expect(hooksAfter["what-ai-do"]).toBeUndefined();
  });

  test("user scope writes ~/.gemini/config without --db or plugin manifest", () => {
    const ctx = makeCtx("user");
    const mcpPath = join(ctx.homeDir, ".gemini", "config", "mcp_config.json");
    const hooksPath = join(ctx.homeDir, ".gemini", "config", "hooks.json");

    const first = antigravityInstall(ctx);
    expect(first.every((a) => a.operation === "create")).toBe(true);
    expect(readdirSync(ctx.projectDir)).toEqual([]);
    expect(existsSync(join(ctx.homeDir, ".gemini", "config", "plugin.json"))).toBe(false);

    const mcp = JSON.parse(readFileSync(mcpPath, "utf8")) as {
      mcpServers: Record<string, { command: string; args: string[] }>;
    };
    expect(mcp.mcpServers["what-ai-do"].args).toEqual(["run", CLI_PATH, "--stdio"]);
    expect(mcp.mcpServers["what-ai-do"].args).not.toContain("--db");

    const hooks = JSON.parse(readFileSync(hooksPath, "utf8")) as Record<string, unknown>;
    expect(hooks["what-ai-do"]).toBeDefined();

    const status = antigravityInspect(ctx);
    expect(status.detected).toBe(true);
    expect(status.mcpRegistered).toBe(true);
    expect(status.hookInstalled).toBe(true);
    expect(status.validPaths).toBe(true);
    expect(status.duplicateHooks).toBe(false);

    const second = antigravityInstall(ctx);
    expect(second.every((a) => a.operation === "skip")).toBe(true);
  });

  test("inspect is scope-aware and flags duplicate owned keys and missing plugin manifest", () => {
    const ctx = makeCtx("project");
    mkdirSync(join(ctx.homeDir, ".gemini", "config"), { recursive: true });
    expect(antigravityInspect(ctx).detected).toBe(false);
    expect(antigravityInspect({ ...ctx, scope: "user" }).detected).toBe(true);

    antigravityInstall(ctx);
    const manifestPath = join(ctx.projectDir, ".agents", "plugins", "what-ai-do", "plugin.json");
    rmSync(manifestPath);
    const missingManifest = antigravityInspect(ctx);
    expect(missingManifest.notes.some((n) => n.includes("plugin manifest"))).toBe(true);

    const hooksPath = join(ctx.projectDir, ".agents", "hooks.json");
    const hooks = JSON.parse(readFileSync(hooksPath, "utf8")) as Record<string, unknown>;
    hooks["what-ai-do-dup"] = {
      Stop: [{ type: "command", command: `"/nonexistent/bun" "/nonexistent/hook-cli.ts" --provider antigravity` }],
    };
    writeFileSync(hooksPath, JSON.stringify(hooks, null, 2));

    const dupStatus = antigravityInspect(ctx);
    expect(dupStatus.duplicateHooks).toBe(true);
    expect(dupStatus.validPaths).toBe(false);
  });

  test("returns manual action on invalid hooks.json without mutating it", () => {
    const ctx = makeCtx("project");
    const hooksPath = join(ctx.projectDir, ".agents", "hooks.json");
    mkdirSync(join(ctx.projectDir, ".agents"), { recursive: true });
    writeFileSync(hooksPath, "{ invalid json");

    const actions = antigravityInstall(ctx);
    const hookAction = actions.find((a) => a.kind === "hook");
    expect(hookAction?.operation).toBe("manual");
    expect(hookAction?.snippet).toContain('"what-ai-do"');
    expect(readFileSync(hooksPath, "utf8")).toBe("{ invalid json");
  });
});

describe("claude installer", () => {
  test("project scope writes .mcp.json with --db and .claude/settings.json preserving siblings, stays isolated from homeDir, is idempotent, and removes cleanly", () => {
    const ctx = makeCtx("project");
    const mcpPath = join(ctx.projectDir, ".mcp.json");
    const settingsPath = join(ctx.projectDir, ".claude", "settings.json");

    mkdirSync(join(ctx.projectDir, ".claude"), { recursive: true });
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

    const first = claudeInstall(ctx);
    expect(first.every((a) => a.operation === "create" || a.operation === "update")).toBe(true);
    expect(readdirSync(ctx.homeDir)).toEqual([]);

    const mcp = JSON.parse(readFileSync(mcpPath, "utf8")) as {
      mcpServers: Record<string, { command: string; args: string[] }>;
    };
    expect(mcp.mcpServers.other).toEqual({ command: "other-cmd", args: [] });
    expect(mcp.mcpServers["what-ai-do"].args).toEqual([
      "run",
      CLI_PATH,
      "--stdio",
      "--db",
      join(ctx.projectDir, ".what-ai-do", "traces.db"),
    ]);

    const settings = JSON.parse(readFileSync(settingsPath, "utf8")) as {
      model: string;
      hooks: Record<string, Array<{ hooks: Array<{ command: string }> }>>;
    };
    expect(settings.model).toBe("sonnet");
    expect(settings.hooks.PreToolUse[0].hooks[0].command).toBe("echo keep");
    expect(settings.hooks.PostToolUseFailure).toHaveLength(1);
    expect(settings.hooks.UserPromptSubmit).toHaveLength(1);

    const second = claudeInstall(ctx);
    expect(second.every((a) => a.operation === "skip")).toBe(true);

    const removed = claudeInstall({ ...ctx, remove: true });
    expect(removed.every((a) => a.operation === "remove")).toBe(true);

    const mcpAfter = JSON.parse(readFileSync(mcpPath, "utf8")) as {
      mcpServers: Record<string, unknown>;
    };
    expect(mcpAfter.mcpServers.other).toBeDefined();
    expect(mcpAfter.mcpServers["what-ai-do"]).toBeUndefined();

    const settingsAfter = JSON.parse(readFileSync(settingsPath, "utf8")) as {
      hooks: Record<string, Array<{ hooks: Array<{ command: string }> }>>;
    };
    expect(settingsAfter.hooks.PreToolUse).toHaveLength(1);
    expect(settingsAfter.hooks.PreToolUse[0].hooks[0].command).toBe("echo keep");
  });

  test("user scope writes ~/.claude.json without --db", () => {
    const ctx = makeCtx("user");
    const mcpPath = join(ctx.homeDir, ".claude.json");

    claudeInstall(ctx);
    const mcp = JSON.parse(readFileSync(mcpPath, "utf8")) as {
      mcpServers: Record<string, { command: string; args: string[] }>;
    };
    expect(mcp.mcpServers["what-ai-do"].args).toEqual(["run", CLI_PATH, "--stdio"]);
    expect(mcp.mcpServers["what-ai-do"].args).not.toContain("--db");
  });

  test("inspect is scope-aware", () => {
    const ctx = makeCtx("project");
    mkdirSync(join(ctx.homeDir, ".claude"), { recursive: true });
    writeFileSync(join(ctx.homeDir, ".claude.json"), "{}");

    expect(claudeInspect(ctx).detected).toBe(false);
    expect(claudeInspect({ ...ctx, scope: "user" }).detected).toBe(true);

    writeFileSync(join(ctx.projectDir, ".mcp.json"), "{}");
    expect(claudeInspect(ctx).detected).toBe(true);
  });
});
