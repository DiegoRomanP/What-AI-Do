import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { installForPlatform, setupProviders } from "../src/install";
import {
  acceptsWorkspace,
  dbScope,
  findProjectRoot,
  projectServerPort,
  readProjectConfig,
  resolveServerUrl,
  writeProjectConfig,
} from "../src/paths";
import { runDoctor } from "../src/server/doctor";
import { startHttpServer, type RunningHttpServer } from "../src/server/http";
import { createMcpServer } from "../src/server/mcp";
import { TraceBus } from "../src/store/bus";
import { TraceStore } from "../src/store/sqlite";
import { server as opencodeServer } from "../adapters/opencode-plugin";

const REPO_ROOT = resolve(import.meta.dir, "..");
const HOOK_CLI = join(REPO_ROOT, "adapters", "hook-cli.ts");
const DEFAULT_URL = "http://127.0.0.1:4317";
const ENV_KEYS = ["WHAT_AI_DO_URL", "WHAT_AI_DO_TOKEN", "WHAT_AI_DO_HOME"] as const;

const tempRoots: string[] = [];
const running: Array<{ server: RunningHttpServer; store: TraceStore }> = [];
let savedEnv: Array<[string, string | undefined]> = [];

beforeEach(() => {
  savedEnv = ENV_KEYS.map((key) => [key, process.env[key]]);
  for (const key of ENV_KEYS) delete process.env[key];
});

afterEach(() => {
  for (const { server, store } of running.splice(0)) {
    server.stop();
    store.close();
  }
  for (const root of tempRoots.splice(0)) rmSync(root, { recursive: true, force: true });
  for (const [key, value] of savedEnv) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
});

function tempDir(): string {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "wad-iso-")));
  tempRoots.push(root);
  return root;
}

function git(cwd: string, ...args: string[]): void {
  const result = Bun.spawnSync(["git", "-c", "user.email=t@t", "-c", "user.name=t", ...args], { cwd });
  if (result.exitCode !== 0) throw new Error(result.stderr.toString());
}

function makeRepo(parent: string, name: string): string {
  const repo = join(parent, name);
  mkdirSync(repo, { recursive: true });
  git(repo, "init", "-q");
  git(repo, "commit", "-q", "--allow-empty", "-m", "init");
  return repo;
}

function scopedRepo(parent: string, name: string, serverUrl?: string): string {
  const repo = makeRepo(parent, name);
  writeProjectConfig(repo, serverUrl ? { serverUrl } : {});
  return repo;
}

function serve(dbPath: string): { url: string; store: TraceStore } {
  const store = new TraceStore(dbPath);
  const server = startHttpServer({ store, bus: new TraceBus(), port: 0 });
  running.push({ server, store });
  return { url: server.url, store };
}

function post(url: string, path: string, body: unknown): Promise<Response> {
  return fetch(`${url}${path}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
}

function ingest(url: string, sessionId: string, workspaceRoot: string): Promise<Response> {
  return post(url, "/api/ingest", {
    sessionId,
    session: { title: "t", agentName: "a", workspaceRoot },
    event: { type: "command", source: "claude-hook", payload: { command: "ls" } },
  });
}

describe("project root resolution", () => {
  test("a git worktree resolves to its main repository", () => {
    const base = tempDir();
    const repo = makeRepo(base, "main");
    const worktree = join(base, "wt");
    git(repo, "worktree", "add", "-q", worktree);
    mkdirSync(join(worktree, "src"), { recursive: true });
    expect(findProjectRoot(join(worktree, "src"))).toBe(repo);
  });

  test("a forged .git pointer without back-reference stays on its own directory", () => {
    const base = tempDir();
    const repo = makeRepo(base, "victim");
    git(repo, "worktree", "add", "-q", join(base, "real-wt"));
    const forged = join(base, "forged");
    mkdirSync(forged);
    writeFileSync(join(forged, ".git"), `gitdir: ${join(repo, ".git", "worktrees", "real-wt")}\n`);
    expect(findProjectRoot(forged)).toBe(forged);
  });

  test("a scoped directory without git resolves from its subdirectories", () => {
    const base = tempDir();
    const project = join(base, "plain");
    mkdirSync(join(project, "sub"), { recursive: true });
    writeProjectConfig(project, {});
    expect(findProjectRoot(join(project, "sub"))).toBe(project);
  });

  test("a project config owned by another user is ignored", () => {
    const shared = join(tempDir(), "shared");
    mkdirSync(join(shared, "work"), { recursive: true });
    writeProjectConfig(shared, { serverUrl: "http://127.0.0.1:5010" });
    const getuid = process.getuid!;
    process.getuid = () => getuid() + 1;
    try {
      expect(findProjectRoot(join(shared, "work"))).toBe(join(shared, "work"));
      expect(resolveServerUrl(shared)).toBe(DEFAULT_URL);
    } finally {
      process.getuid = getuid;
    }
    expect(resolveServerUrl(join(shared, "work"))).toBe("http://127.0.0.1:5010");
  });
});

describe("server URL resolution", () => {
  test("only loopback serverUrl values are read from project config", () => {
    const repo = scopedRepo(tempDir(), "p");
    const configPath = join(repo, ".what-ai-do", "config.json");
    const write = (serverUrl: string) =>
      writeFileSync(
        configPath,
        JSON.stringify({ version: 1, scope: "project", dbPath: ".what-ai-do/traces.db", serverUrl }),
      );
    for (const bad of [
      "http://evil.example",
      "http://127.0.0.1.evil.example:4317",
      "http://127.0.0.1@evil.example",
      "http://user:pw@127.0.0.1:4317",
      "file:///etc/passwd",
      "http://0.0.0.0:4317",
      "not a url",
    ]) {
      write(bad);
      expect(readProjectConfig(repo)?.serverUrl).toBeUndefined();
      expect(resolveServerUrl(repo)).toBe(DEFAULT_URL);
    }
    for (const good of ["http://127.0.0.1:5000", "http://localhost:5000", "http://[::1]:5000"]) {
      write(good);
      expect(resolveServerUrl(repo)).toBe(good);
    }
  });

  test("env wins over project config, which wins over the default", () => {
    const repo = scopedRepo(tempDir(), "p", "http://127.0.0.1:5001");
    expect(resolveServerUrl(repo)).toBe("http://127.0.0.1:5001");
    process.env.WHAT_AI_DO_URL = "http://127.0.0.1:5002/";
    expect(resolveServerUrl(repo)).toBe("http://127.0.0.1:5002");
  });

  test("project setup stores a stable port, keeps it, and rejects non-loopback URLs", () => {
    const base = tempDir();
    const homeDir = join(base, "home");
    const repo = makeRepo(base, "p");
    const other = makeRepo(base, "q");
    const run = (projectDir: string, serverUrl?: string) =>
      setupProviders({ provider: "claude", scope: "project", homeDir, projectDir, serverUrl, env: {} });

    run(repo);
    const stored = readProjectConfig(repo)?.serverUrl as string;
    expect(stored).toMatch(/^http:\/\/127\.0\.0\.1:2\d{4}$/);
    run(repo);
    expect(readProjectConfig(repo)?.serverUrl).toBe(stored);
    run(other);
    expect(readProjectConfig(other)?.serverUrl).not.toBe(stored);

    const rejected = run(repo, "http://evil.example:9999");
    expect(readProjectConfig(repo)?.serverUrl).toBe(stored);
    expect(rejected.warnings.join("\n")).toContain("loopback");

    run(repo, "http://127.0.0.1:5003");
    expect(readProjectConfig(repo)?.serverUrl).toBe("http://127.0.0.1:5003");
  });

  test("serve takes its port from the project that owns the database", () => {
    const base = tempDir();
    const repo = scopedRepo(base, "p", "http://127.0.0.1:5004");
    expect(projectServerPort(join(repo, ".what-ai-do", "traces.db"))).toBe(5004);
    expect(projectServerPort(join(base, "copy.db"))).toBeUndefined();
  });
});

describe("server isolation", () => {
  test("a database kept in a subdirectory or linked worktree still accepts its repository", () => {
    const base = tempDir();
    const repo = makeRepo(base, "p");
    const worktree = join(base, "wt");
    git(repo, "worktree", "add", "-q", worktree);
    const other = makeRepo(base, "q");
    for (const dir of [join(repo, "packages", "app"), worktree]) {
      const scope = dbScope(join(dir, ".what-ai-do", "traces.db"));
      expect([repo, worktree, other].map((root) => acceptsWorkspace(scope, root))).toEqual([true, true, false]);
    }
  });

  test("a project Pi install points its HTTP MCP entry at the project server", () => {
    const base = tempDir();
    const repo = scopedRepo(base, "p", "http://127.0.0.1:5011");
    installForPlatform("pi", {
      homeDir: join(base, "home"),
      projectDir: repo,
      project: true,
      mcp: true,
      transport: "http",
    });
    const config = JSON.parse(readFileSync(join(repo, ".pi", "mcp.json"), "utf8"));
    expect(Object.values<{ url: string }>(config.mcpServers)[0].url).toBe("http://127.0.0.1:5011/mcp");
  });

  test("a project server stores nothing from another project but accepts its own worktrees", async () => {
    const base = tempDir();
    const a = scopedRepo(base, "a");
    const b = scopedRepo(base, "b");
    const worktree = join(base, "a-wt");
    git(a, "worktree", "add", "-q", worktree);
    const { url, store } = serve(join(a, ".what-ai-do", "traces.db"));

    const created = await post(url, "/api/sessions", { id: "b1", workspaceRoot: b });
    expect(created.status).toBe(409);
    expect((await ingest(url, "b2", b)).status).toBe(409);
    expect(store.listSessions(10)).toHaveLength(0);

    expect((await ingest(url, "a1", a)).status).toBe(200);
    expect((await ingest(url, "a2", worktree)).status).toBe(200);
    expect(store.listSessions(10).map((s) => s.id).sort()).toEqual(["a1", "a2"]);
  });

  test("events of an accepted session keep flowing when its cwd drifts", async () => {
    const base = tempDir();
    const a = scopedRepo(base, "a");
    const { url, store } = serve(join(a, ".what-ai-do", "traces.db"));
    await ingest(url, "a1", a);
    expect((await ingest(url, "a1", base)).status).toBe(200);
    expect(store.getSessionEvents("a1").filter((e) => e.type === "command")).toHaveLength(2);
  });

  test("an existing session with a foreign root cannot receive events", async () => {
    const base = tempDir();
    const a = scopedRepo(base, "a");
    const b = scopedRepo(base, "b");
    const { url, store } = serve(join(a, ".what-ai-do", "traces.db"));
    store.createSession({ id: "old-b", title: "t", agentName: "a", workspaceRoot: b, source: "mcp" });
    expect((await ingest(url, "old-b", b)).status).toBe(409);
  });

  test("a user server accepts unscoped projects and rejects scoped ones", async () => {
    const base = tempDir();
    process.env.WHAT_AI_DO_HOME = join(base, "userdata");
    const scoped = scopedRepo(base, "a");
    const unscoped = makeRepo(base, "plain");
    const { url } = serve(join(base, "userdata", "traces.db"));
    expect((await ingest(url, "s1", scoped)).status).toBe(409);
    expect((await ingest(url, "s2", unscoped)).status).toBe(200);
  });

  test("MCP start_session refuses a foreign workspace", async () => {
    const base = tempDir();
    const a = scopedRepo(base, "a");
    const b = scopedRepo(base, "b");
    const store = new TraceStore(join(a, ".what-ai-do", "traces.db"));
    const mcp = createMcpServer({ store, bus: new TraceBus(), viewerBaseUrl: () => DEFAULT_URL });
    const client = new Client({ name: "t", version: "1" });
    const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
    await mcp.connect(serverSide);
    await client.connect(clientSide);
    try {
      const refused = await client.callTool({
        name: "start_session",
        arguments: { title: "x", workspaceRoot: b },
      });
      expect(refused.isError).toBe(true);
      await client.callTool({ name: "start_session", arguments: { title: "y", workspaceRoot: a } });
      expect(store.listSessions(10).map((s) => s.title)).toEqual(["y"]);
    } finally {
      await client.close();
      await mcp.close();
      store.close();
    }
  });

  test("health identifies the project without exposing its path, and doctor warns on a foreign URL", async () => {
    const base = tempDir();
    const a = scopedRepo(base, "a");
    const b = scopedRepo(base, "b");
    const { url } = serve(join(a, ".what-ai-do", "traces.db"));
    const health = await (await fetch(`${url}/health`)).text();
    expect(health).not.toContain(a);
    const check = async (projectDir: string) =>
      (await runDoctor({ url, projectDir, homeDir: join(base, "home"), timeoutMs: 4000 })).checks.find(
        (c) => c.id === "project-server",
      );
    expect((await check(b))?.status).toBe("warn");
    expect(await check(a)).toBeUndefined();
  }, 60_000);
});

describe("hooks and plugins target their project server", () => {
  async function runHook(cwd: string, sessionId: string, env: Record<string, string> = {}) {
    const proc = Bun.spawn(["bun", "run", HOOK_CLI, "--source", "claude-hook"], {
      stdin: new TextEncoder().encode(
        JSON.stringify({
          hook_event_name: "PostToolUse",
          session_id: sessionId,
          cwd,
          tool_name: "Bash",
          tool_use_id: `tu-${sessionId}`,
          tool_input: { command: "ls" },
          tool_response: "ok",
        }),
      ),
      env: { PATH: process.env.PATH ?? "", HOME: tempDir(), ...env },
    });
    await proc.exited;
  }

  async function twoProjects() {
    const base = tempDir();
    const a = scopedRepo(base, "a");
    const b = scopedRepo(base, "b");
    const serverA = serve(join(a, ".what-ai-do", "traces.db"));
    const serverB = serve(join(b, ".what-ai-do", "traces.db"));
    writeProjectConfig(a, { serverUrl: serverA.url });
    writeProjectConfig(b, { serverUrl: serverB.url });
    return { base, a, b, serverA, serverB };
  }

  const ids = (store: TraceStore) => store.listSessions(10).map((s) => s.id);

  test("hook-cli sends each project to its own server", async () => {
    const { a, b, serverA, serverB } = await twoProjects();
    await runHook(a, "from-a");
    await runHook(b, "from-b");
    expect(ids(serverA.store)).toEqual(["from-a"]);
    expect(ids(serverB.store)).toEqual(["from-b"]);
  }, 30_000);

  test("hook-cli keeps a Claude session on its project when the agent changes directory", async () => {
    const { base, a, serverA } = await twoProjects();
    await runHook(base, "drift", { CLAUDE_PROJECT_DIR: a });
    expect(ids(serverA.store)).toEqual(["drift"]);
    expect(serverA.store.getSession("drift")?.workspaceRoot).toBe(a);
  }, 30_000);

  test("the OpenCode plugin targets the project server of its working directory", async () => {
    const { a, serverA } = await twoProjects();
    const previous = process.cwd();
    process.chdir(a);
    try {
      const plugin = opencodeServer();
      await plugin["tool.execute.before"]({ sessionID: "oc-1", callID: "c1", tool: "bash", args: { command: "ls" } });
      for (let i = 0; i < 50 && ids(serverA.store).length === 0; i++) await Bun.sleep(40);
    } finally {
      process.chdir(previous);
    }
    expect(ids(serverA.store)).toEqual(["oc-1"]);
  });
});

describe("Claude install never writes the token into settings", () => {
  const settingsPath = (homeDir: string) => join(homeDir, ".claude", "settings.json");

  test("the token goes to a 0600 file and settings stay clean", () => {
    const base = tempDir();
    const homeDir = join(base, "home");
    const result = installForPlatform("claude", { homeDir, projectDir: base, authToken: "tok-secret-123456" });
    expect(readFileSync(settingsPath(homeDir), "utf8")).not.toContain("tok-secret-123456");
    const tokenPath = join(homeDir, ".what-ai-do", "token");
    expect(readFileSync(tokenPath, "utf8").trim()).toBe("tok-secret-123456");
    expect(statSync(tokenPath).mode & 0o777).toBe(0o600);
    expect(result.notes.join("\n")).not.toContain("tok-secret-123456");
  });

  test("dry run writes no token file", () => {
    const base = tempDir();
    const homeDir = join(base, "home");
    const result = installForPlatform("claude", {
      homeDir,
      projectDir: base,
      authToken: "tok-secret-123456",
      dryRun: true,
    });
    expect(existsSync(join(homeDir, ".what-ai-do"))).toBe(false);
    expect(JSON.stringify(result)).not.toContain("tok-secret-123456");
  });

  test("reinstalling removes the old embedded token and asks to rotate it", () => {
    const base = tempDir();
    const homeDir = join(base, "home");
    mkdirSync(join(homeDir, ".claude"), { recursive: true });
    const old = `WHAT_AI_DO_URL="${DEFAULT_URL}" WHAT_AI_DO_TOKEN="old-token-abcdef" bun "${HOOK_CLI}" --source claude-hook`;
    writeFileSync(
      settingsPath(homeDir),
      JSON.stringify({
        hooks: {
          PreToolUse: [
            { matcher: "Bash", hooks: [{ type: "command", command: "echo keep" }] },
            { matcher: "*", hooks: [{ type: "command", command: old }] },
          ],
        },
      }),
    );
    const result = installForPlatform("claude", { homeDir, projectDir: base });
    const text = readFileSync(settingsPath(homeDir), "utf8");
    expect(text).not.toContain("old-token-abcdef");
    expect(text).toContain("echo keep");
    expect(JSON.parse(text).hooks.PreToolUse).toHaveLength(2);
    expect(result.notes.join("\n").toLowerCase()).toContain("rotate");
    expect(result.notes.join("\n")).not.toContain("old-token-abcdef");
  });
});
