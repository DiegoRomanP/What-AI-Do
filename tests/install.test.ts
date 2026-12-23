import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { installForPlatform } from "../src/install";

const REPO_ROOT = resolve(import.meta.dir, "..");
const PI_BRIDGE_PATH = join(REPO_ROOT, "adapters", "pi-bridge.ts");
const HOOK_CLI_PATH = join(REPO_ROOT, "adapters", "hook-cli.ts");
const OPENCODE_PLUGIN_PATH = join(REPO_ROOT, "adapters", "opencode-plugin.ts");
const CLAUDE_HOOK_EVENTS = [
  "PreToolUse",
  "PostToolUse",
  "PostToolUseFailure",
  "UserPromptSubmit",
  "SubagentStart",
  "SubagentStop",
  "Stop",
  "SessionEnd",
];
const SERVER_URL = "http://127.0.0.1:4317";

const tempRoots: string[] = [];
let savedEnv: { url?: string; token?: string };

function makeTempDirs(): { homeDir: string; projectDir: string } {
  const root = mkdtempSync(join(tmpdir(), "what-ai-do-install-"));
  tempRoots.push(root);
  const homeDir = join(root, "home");
  const projectDir = join(root, "project");
  mkdirSync(homeDir, { recursive: true });
  mkdirSync(projectDir, { recursive: true });
  return { homeDir, projectDir };
}

beforeEach(() => {
  savedEnv = { url: process.env.WHAT_AI_DO_URL, token: process.env.WHAT_AI_DO_TOKEN };
  delete process.env.WHAT_AI_DO_URL;
  delete process.env.WHAT_AI_DO_TOKEN;
});

afterEach(() => {
  if (savedEnv.url === undefined) delete process.env.WHAT_AI_DO_URL;
  else process.env.WHAT_AI_DO_URL = savedEnv.url;
  if (savedEnv.token === undefined) delete process.env.WHAT_AI_DO_TOKEN;
  else process.env.WHAT_AI_DO_TOKEN = savedEnv.token;

  while (tempRoots.length > 0) {
    const root = tempRoots.pop();
    if (root) rmSync(root, { recursive: true, force: true });
  }
});

describe("installForPlatform", () => {
  test("dry-run returns planned actions and writes nothing", () => {
    const { homeDir, projectDir } = makeTempDirs();

    const pi = installForPlatform("pi", { homeDir, projectDir, serverUrl: SERVER_URL, dryRun: true });
    expect(pi.platform).toBe("pi");
    expect(pi.actions).toHaveLength(1);
    expect(pi.actions[0].kind).toBe("write");
    expect(pi.actions[0].path).toBe(join(homeDir, ".pi", "agent", "extensions", "mcp-what-ai-do.ts"));
    expect(existsSync(join(homeDir, ".pi"))).toBe(false);

    const claude = installForPlatform("claude", {
      homeDir,
      projectDir,
      serverUrl: SERVER_URL,
      dryRun: true,
    });
    expect(claude.actions).toHaveLength(1);
    expect(claude.actions[0].kind).toBe("merge");
    expect(claude.actions[0].path).toBe(join(homeDir, ".claude", "settings.json"));
    expect(claude.notes.some((note) => note.includes("planned"))).toBe(true);
    expect(existsSync(join(homeDir, ".claude", "settings.json"))).toBe(false);

    const opencode = installForPlatform("opencode", {
      homeDir,
      projectDir,
      serverUrl: SERVER_URL,
      dryRun: true,
    });
    expect(opencode.actions).toHaveLength(1);
    expect(opencode.actions[0].kind).toBe("write");
    expect(opencode.actions[0].path).toBe(
      join(homeDir, ".config", "opencode", "plugins", "mcp-what-ai-do.ts"),
    );
    expect(existsSync(join(homeDir, ".config", "opencode"))).toBe(false);
  });

  test("pi writes extension shim re-exporting the absolute pi-bridge path", () => {
    const { homeDir, projectDir } = makeTempDirs();
    const shimPath = join(homeDir, ".pi", "agent", "extensions", "mcp-what-ai-do.ts");

    const result = installForPlatform("pi", { homeDir, projectDir, serverUrl: SERVER_URL });

    expect(result.platform).toBe("pi");
    expect(result.actions).toHaveLength(1);
    expect(result.actions[0]).toMatchObject({ kind: "write", path: shimPath });
    const content = readFileSync(shimPath, "utf8");
    expect(content).toBe(`export { default } from ${JSON.stringify(PI_BRIDGE_PATH)};\n`);
    expect(content).toContain(PI_BRIDGE_PATH);
    expect(result.notes.join("\n")).toContain("pi -e adapters/pi-bridge.ts");
    expect(result.notes.join("\n")).toContain("PI_SUBAGENT_PARENT_SESSION");

    const second = installForPlatform("pi", { homeDir, projectDir, serverUrl: SERVER_URL });
    expect(second.actions[0].kind).toBe("skip");
  });

  test("claude creates settings.json with every hook event and absolute hook-cli path", () => {
    const { homeDir, projectDir } = makeTempDirs();
    const settingsPath = join(homeDir, ".claude", "settings.json");

    const result = installForPlatform("claude", {
      homeDir,
      projectDir,
      serverUrl: SERVER_URL,
      authToken: "tok-123",
    });

    expect(result.actions).toHaveLength(2);
    expect(result.actions[0]).toMatchObject({ kind: "merge", path: settingsPath });

    const raw = readFileSync(settingsPath, "utf8");
    expect(raw.endsWith("\n")).toBe(true);
    const parsed = JSON.parse(raw) as {
      hooks: Record<
        string,
        Array<{ matcher?: string; hooks: Array<{ type: string; command: string }> }>
      >;
    };
    const expectedCommand = `bun "${HOOK_CLI_PATH}" --source claude-hook`;

    for (const event of CLAUDE_HOOK_EVENTS) {
      const entries = parsed.hooks[event];
      expect(Array.isArray(entries)).toBe(true);
      expect(entries).toHaveLength(1);
      if (event === "PreToolUse" || event === "PostToolUse" || event === "PostToolUseFailure") {
        expect(entries[0].matcher).toBe("*");
      } else {
        expect(entries[0].matcher).toBeUndefined();
      }
      expect(entries[0].hooks).toEqual([{ type: "command", command: expectedCommand }]);
      expect(entries[0].hooks[0].command).toContain(HOOK_CLI_PATH);
    }
  });

  test("claude is idempotent and preserves unrelated settings and pre-existing hooks", () => {
    const { homeDir, projectDir } = makeTempDirs();
    const settingsPath = join(homeDir, ".claude", "settings.json");
    mkdirSync(join(homeDir, ".claude"), { recursive: true });
    writeFileSync(
      settingsPath,
      `${JSON.stringify(
        {
          model: "claude-sonnet",
          permissions: { allow: ["Bash"] },
          hooks: {
            PreToolUse: [{ matcher: "Bash", hooks: [{ type: "command", command: "echo existing" }] }],
            Notification: [{ hooks: [{ type: "command", command: "echo notify" }] }],
          },
        },
        null,
        2,
      )}\n`,
      "utf8",
    );

    const first = installForPlatform("claude", { homeDir, projectDir, serverUrl: SERVER_URL });
    expect(first.actions[0].kind).toBe("merge");

    const afterFirst = JSON.parse(readFileSync(settingsPath, "utf8")) as {
      model: string;
      permissions: { allow: string[] };
      hooks: Record<string, Array<{ hooks: Array<{ type: string; command: string }> }>>;
    };
    expect(afterFirst.model).toBe("claude-sonnet");
    expect(afterFirst.permissions).toEqual({ allow: ["Bash"] });
    expect(afterFirst.hooks.Notification).toEqual([
      { hooks: [{ type: "command", command: "echo notify" }] },
    ]);
    expect(afterFirst.hooks.PreToolUse).toHaveLength(2);
    expect(afterFirst.hooks.PreToolUse[0].hooks[0].command).toBe("echo existing");
    for (const event of CLAUDE_HOOK_EVENTS) {
      expect(afterFirst.hooks[event]).toHaveLength(event === "PreToolUse" ? 2 : 1);
    }

    const second = installForPlatform("claude", { homeDir, projectDir, serverUrl: SERVER_URL });
    expect(second.actions[0].kind).toBe("skip");

    const afterSecond = JSON.parse(readFileSync(settingsPath, "utf8")) as typeof afterFirst;
    for (const event of CLAUDE_HOOK_EVENTS) {
      expect(afterSecond.hooks[event]).toHaveLength(afterFirst.hooks[event].length);
    }
  });

  test("claude supports project-scoped settings", () => {
    const { homeDir, projectDir } = makeTempDirs();
    const projectSettingsPath = join(projectDir, ".claude", "settings.json");

    const result = installForPlatform("claude", {
      homeDir,
      projectDir,
      serverUrl: SERVER_URL,
      project: true,
    });

    expect(result.actions[0]).toMatchObject({ kind: "merge", path: projectSettingsPath });
    expect(existsSync(projectSettingsPath)).toBe(true);
    expect(existsSync(join(homeDir, ".claude", "settings.json"))).toBe(false);
  });

  test("claude handles invalid JSON settings gracefully without throwing", () => {
    const { homeDir, projectDir } = makeTempDirs();
    const settingsPath = join(homeDir, ".claude", "settings.json");
    mkdirSync(join(homeDir, ".claude"), { recursive: true });
    writeFileSync(settingsPath, "{ this is not valid json", "utf8");

    let result: ReturnType<typeof installForPlatform> | undefined;
    expect(() => {
      result = installForPlatform("claude", { homeDir, projectDir, serverUrl: SERVER_URL });
    }).not.toThrow();

    expect(result?.platform).toBe("claude");
    expect(result?.actions).toHaveLength(1);
    expect(result?.actions[0].kind).toBe("skip");
    expect(result?.actions[0].description.toLowerCase()).toContain("manual");
    expect(result?.notes.join("\n").toLowerCase()).toContain("not valid json");
    expect(readFileSync(settingsPath, "utf8")).toBe("{ this is not valid json");
  });

  test("opencode writes plugin shim re-exporting the absolute opencode-plugin path", () => {
    const { homeDir, projectDir } = makeTempDirs();
    const shimPath = join(homeDir, ".config", "opencode", "plugins", "mcp-what-ai-do.ts");

    const result = installForPlatform("opencode", {
      homeDir,
      projectDir,
      serverUrl: SERVER_URL,
    });

    expect(result.platform).toBe("opencode");
    expect(result.actions).toHaveLength(1);
    expect(result.actions[0]).toMatchObject({ kind: "write", path: shimPath });
    const content = readFileSync(shimPath, "utf8");
    expect(content).toBe(`export { default } from ${JSON.stringify(OPENCODE_PLUGIN_PATH)};\n`);
    expect(content).toContain(OPENCODE_PLUGIN_PATH);
    expect(result.notes.join("\n")).toContain("parentID");
    expect(result.notes.join("\n")).toContain("session.created");
    expect(result.notes.join("\n")).toContain("tool.execute.after");

    const customConfigDir = join(homeDir, "custom-opencode");
    const custom = installForPlatform("opencode", {
      homeDir,
      projectDir,
      serverUrl: SERVER_URL,
      configDir: customConfigDir,
    });
    const customShim = join(customConfigDir, "plugins", "mcp-what-ai-do.ts");
    expect(custom.actions[0]).toMatchObject({ kind: "write", path: customShim });
    expect(existsSync(customShim)).toBe(true);
  });

  test("pi --mcp writes user-scoped stdio config without secrets and is idempotent", () => {
    const { homeDir, projectDir } = makeTempDirs();
    const result = installForPlatform("pi", {
      homeDir,
      projectDir,
      serverUrl: SERVER_URL,
      authToken: "super-secret-token",
      mcp: true,
    });

    const configPath = join(homeDir, ".pi", "agent", "mcp.json");
    expect(result.actions).toHaveLength(2);
    expect(result.actions[1]).toMatchObject({ kind: "write", path: configPath });
    const raw = readFileSync(configPath, "utf8");
    expect(raw).not.toContain("super-secret-token");
    const parsed = JSON.parse(raw) as { mcpServers: Record<string, unknown> };
    expect(parsed.mcpServers["what-ai-do"]).toEqual({
      command: "bun",
      args: ["run", join(REPO_ROOT, "src", "cli.ts"), "--stdio"],
    });
    expect(existsSync(join(projectDir, ".pi", "mcp.json"))).toBe(false);

    const second = installForPlatform("pi", {
      homeDir,
      projectDir,
      serverUrl: SERVER_URL,
      authToken: "super-secret-token",
      mcp: true,
    });
    expect(second.actions[1]).toMatchObject({ kind: "skip", path: configPath });
    expect(readFileSync(configPath, "utf8")).toBe(raw);
  });

  test("pi --mcp --transport http writes project-scoped bearer env config and merges without secrets", () => {
    const { homeDir, projectDir } = makeTempDirs();
    const configPath = join(projectDir, ".pi", "mcp.json");
    mkdirSync(join(projectDir, ".pi"), { recursive: true });
    writeFileSync(
      configPath,
      JSON.stringify(
        {
          theme: "dark",
          mcpServers: {
            other: { command: "other-mcp", args: [] },
            "what-ai-do": {
              url: "http://127.0.0.1:9999/mcp",
              headers: { Authorization: "Bearer old-secret" },
            },
          },
        },
        null,
        2,
      ),
    );

    const result = installForPlatform("pi", {
      homeDir,
      projectDir,
      serverUrl: SERVER_URL,
      authToken: "new-secret",
      mcp: true,
      transport: "http",
      project: true,
    });

    expect(result.actions).toHaveLength(2);
    expect(result.actions[1]).toMatchObject({ kind: "merge", path: configPath });
    const raw = readFileSync(configPath, "utf8");
    expect(raw).not.toContain("old-secret");
    expect(raw).not.toContain("new-secret");
    const parsed = JSON.parse(raw) as {
      theme: string;
      mcpServers: Record<string, unknown>;
    };
    expect(parsed.theme).toBe("dark");
    expect(parsed.mcpServers.other).toEqual({ command: "other-mcp", args: [] });
    expect(parsed.mcpServers["what-ai-do"]).toEqual({
      url: `${SERVER_URL}/mcp`,
      auth: "bearer",
      bearerTokenEnv: "WHAT_AI_DO_TOKEN",
    });
    expect(existsSync(join(homeDir, ".pi", "agent", "mcp.json"))).toBe(false);
    expect(result.notes.join("\n")).toContain("WHAT_AI_DO_TOKEN");

    const second = installForPlatform("pi", {
      homeDir,
      projectDir,
      serverUrl: SERVER_URL,
      authToken: "new-secret",
      mcp: true,
      transport: "http",
      project: true,
    });
    expect(second.actions[1]).toMatchObject({ kind: "skip", path: configPath });
  });

  test("pi --mcp warns when the Pi MCP cache reports discoveryFailed for what-ai-do", () => {
    const { homeDir, projectDir } = makeTempDirs();
    const cachePath = join(homeDir, ".pi", "agent", "mcp-cache.json");
    mkdirSync(join(homeDir, ".pi", "agent"), { recursive: true });
    writeFileSync(
      cachePath,
      JSON.stringify({
        version: 1,
        servers: {
          "what-ai-do": { discoveryFailed: true },
          other: { discoveryFailed: false },
        },
      }),
    );

    const failed = installForPlatform("pi", {
      homeDir,
      projectDir,
      serverUrl: SERVER_URL,
      mcp: true,
    });
    expect(failed.notes.join("\n")).toContain("discoveryFailed: true");

    writeFileSync(
      cachePath,
      JSON.stringify({
        version: 1,
        servers: { "what-ai-do": { discoveryFailed: false } },
      }),
    );
    const healthy = installForPlatform("pi", {
      homeDir,
      projectDir,
      serverUrl: SERVER_URL,
      mcp: true,
    });
    expect(healthy.notes.join("\n")).not.toContain("discoveryFailed: true");
  });

  test("pi --mcp leaves invalid existing mcp.json untouched without throwing", () => {
    const { homeDir, projectDir } = makeTempDirs();
    const configPath = join(homeDir, ".pi", "agent", "mcp.json");
    mkdirSync(join(homeDir, ".pi", "agent"), { recursive: true });
    writeFileSync(configPath, "{ not valid json");

    const result = installForPlatform("pi", {
      homeDir,
      projectDir,
      serverUrl: SERVER_URL,
      mcp: true,
    });
    expect(result.actions[1]).toMatchObject({ kind: "skip", path: configPath });
    expect(result.actions[1].description).toContain("not valid JSON");
    expect(readFileSync(configPath, "utf8")).toBe("{ not valid json");
  });
});
