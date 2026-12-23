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
import { join, relative, resolve } from "node:path";
import { listHarnesses } from "../src/harness/registry";
import type { HarnessAdapter } from "../src/harness/types";
import type { InstallContext } from "../src/providers/types";
import { TraceStore } from "../src/store/sqlite";

const REPO_ROOT = resolve(import.meta.dir, "..");
const tempRoots: string[] = [];

function makeEnv() {
  const root = mkdtempSync(join(tmpdir(), "wad-tck-"));
  tempRoots.push(root);
  const homeDir = join(root, "home");
  const projectDir = join(root, "project");
  const dbDir = join(projectDir, ".what-ai-do");
  const dbPath = join(dbDir, "traces.db");
  mkdirSync(homeDir, { recursive: true });
  mkdirSync(projectDir, { recursive: true });
  return { root, homeDir, projectDir, dbDir, dbPath };
}

function makeCtx(
  env: ReturnType<typeof makeEnv>,
  overrides?: Partial<InstallContext>,
): InstallContext {
  return {
    scope: "project",
    projectDir: env.projectDir,
    homeDir: env.homeDir,
    packageRoot: REPO_ROOT,
    bunPath: process.execPath,
    dryRun: false,
    ...overrides,
  };
}

function listFilesRecursive(dir: string, root = dir): string[] {
  if (!existsSync(dir)) return [];
  const out: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      out.push(...listFilesRecursive(full, root));
    } else if (entry.isFile()) {
      out.push(relative(root, full));
    }
  }
  return out.sort();
}

function injectSecret(adapter: HarnessAdapter, mcpPath: string): void {
  const fakeSecret = "sk-tcksecretvalue1234567890abcdef";
  if (adapter.id === "codex") {
    const existing = readFileSync(mcpPath, "utf8");
    writeFileSync(mcpPath, `${existing}\napi_key = "${fakeSecret}"\n`, "utf8");
    return;
  }
  const parsed = JSON.parse(readFileSync(mcpPath, "utf8")) as Record<string, unknown>;
  const containerKey = adapter.id === "opencode" ? "mcp" : "mcpServers";
  const container = (parsed[containerKey] ?? {}) as Record<string, unknown>;
  const entry = (container["what-ai-do"] ?? {}) as Record<string, unknown>;
  entry.token = fakeSecret;
  container["what-ai-do"] = entry;
  parsed[containerKey] = container;
  writeFileSync(mcpPath, `${JSON.stringify(parsed, null, 2)}\n`, "utf8");
}

afterEach(() => {
  while (tempRoots.length > 0) {
    const root = tempRoots.pop();
    if (root) rmSync(root, { recursive: true, force: true });
  }
});

const harnesses = listHarnesses();

describe("harness contract TCK registry", () => {
  test("covers all 6 built-in harness adapters", () => {
    expect(harnesses.map((h) => h.id).sort()).toEqual([
      "antigravity",
      "claude",
      "codex",
      "generic",
      "opencode",
      "pi",
    ]);
  });
});

for (const adapter of harnesses) {
  describe(`harness contract: ${adapter.id}`, () => {
    test("M1: scope=project writes zero files under isolated HOME", () => {
      const env = makeEnv();
      adapter.install(makeCtx(env));
      expect(listFilesRecursive(env.homeDir)).toEqual([]);
    });

    test("M2: second install() call is idempotent", () => {
      const env = makeEnv();
      const ctx = makeCtx(env);
      adapter.install(ctx);
      const second = adapter.install(ctx);
      expect(second.length).toBeGreaterThan(0);
      for (const action of second) {
        expect(action.operation === "skip" || action.operation === "manual").toBe(true);
      }
    });

    test("M3: install({ remove: true }) removes managed entries while preserving traces.db", () => {
      const env = makeEnv();
      const store = new TraceStore(env.dbPath);
      const session = store.createSession({
        id: `tck-keep-${adapter.id}`,
        title: "Keep me",
        agentName: adapter.id,
        workspaceRoot: env.projectDir,
        source: "mcp",
      });
      store.close();

      adapter.install(makeCtx(env));
      adapter.install(makeCtx(env, { remove: true }));

      expect(existsSync(env.dbPath)).toBe(true);
      const reopened = new TraceStore(env.dbPath);
      try {
        expect(reopened.getSession(session.id)?.id).toBe(session.id);
      } finally {
        reopened.close();
      }

      if (adapter.concrete) {
        const status = adapter.inspect(makeCtx(env));
        expect(status.mcpRegistered).toBe(false);
        expect(status.hookInstalled).toBe(false);
      }
    });

    test("M4: inspect() reflects installed state consistently", () => {
      const env = makeEnv();
      const ctx = makeCtx(env);
      adapter.install(ctx);
      const status = adapter.inspect(ctx);
      expect(status.validPaths).toBe(true);
      if (adapter.concrete) {
        expect(status.mcpRegistered).toBe(true);
        expect(status.hookInstalled).toBe(true);
      } else {
        expect(status.mcpRegistered).toBe(false);
        expect(status.hookInstalled).toBe(false);
      }
    });

    test("M5: verify() has zero fail checks after clean install and catches injected secrets", () => {
      const env = makeEnv();
      const ctx = makeCtx(env);
      adapter.install(ctx);

      const cleanChecks = adapter.verify({
        scope: "project",
        projectDir: env.projectDir,
        homeDir: env.homeDir,
      });
      expect(cleanChecks.filter((check) => check.status === "fail")).toEqual([]);

      if (adapter.concrete) {
        const paths = adapter.resolvePaths("project", env.projectDir, env.homeDir);
        expect(paths.mcpPath).not.toBeNull();
        injectSecret(adapter, paths.mcpPath as string);
        const secretChecks = adapter.verify({
          scope: "project",
          projectDir: env.projectDir,
          homeDir: env.homeDir,
        });
        expect(
          secretChecks.some(
            (check) => check.status === "fail" && /secret/i.test(`${check.id} ${check.message}`),
          ),
        ).toBe(true);
      }
    });
  });
}
