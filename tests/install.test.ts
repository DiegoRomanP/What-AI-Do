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
      join(homeDir, ".config", "opencode", "plugin", "mcp-what-ai-do.ts"),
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

  test("claude creates settings.json with all six hook events and absolute hook-cli path", () => {
    const { homeDir, projectDir } = makeTempDirs();
    const settingsPath = join(homeDir, ".claude", "settings.json");

    const result = installForPlatform("claude", {
      homeDir,
      projectDir,
      serverUrl: SERVER_URL,
      authToken: "tok-123",
    });

    expect(result.actions).toHaveLength(1);
    expect(result.actions[0]).toMatchObject({ kind: "merge", path: settingsPath });

    const raw = readFileSync(settingsPath, "utf8");
    expect(raw.endsWith("\n")).toBe(true);
    const parsed = JSON.parse(raw) as {
      hooks: Record<
        string,
        Array<{ matcher?: string; hooks: Array<{ type: string; command: string }> }>
      >;
    };
    const expectedCommand = `WHAT_AI_DO_URL="${SERVER_URL}" WHAT_AI_DO_TOKEN="tok-123" bun "${HOOK_CLI_PATH}" --source claude-hook`;

    for (const event of CLAUDE_HOOK_EVENTS) {
      const entries = parsed.hooks[event];
      expect(Array.isArray(entries)).toBe(true);
      expect(entries).toHaveLength(1);
      if (event === "PreToolUse" || event === "PostToolUse") {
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
    const shimPath = join(homeDir, ".config", "opencode", "plugin", "mcp-what-ai-do.ts");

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
    const customShim = join(customConfigDir, "plugin", "mcp-what-ai-do.ts");
    expect(custom.actions[0]).toMatchObject({ kind: "write", path: customShim });
    expect(existsSync(customShim)).toBe(true);
  });
});
