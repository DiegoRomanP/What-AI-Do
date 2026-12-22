import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { Database } from "bun:sqlite";
import { packageRoot } from "../paths";
import { inspectProvider, resolveBunPath } from "../install";
import type { InstallContext, ProviderId, ProviderStatus } from "../providers/types";

export type DoctorStatus = "ok" | "warn" | "fail";

export interface DoctorCheck {
  id: string;
  status: DoctorStatus;
  message: string;
  guidance?: string;
  details?: Record<string, unknown>;
}

export interface DoctorOptions {
  url?: string;
  token?: string;
  projectDir?: string;
  homeDir?: string;
  dbPath?: string;
  json?: boolean;
  timeoutMs?: number;
}

export interface LegacyDbNotice {
  path: string;
  exists: boolean;
  message?: string;
}

export interface DoctorReport {
  ok: boolean;
  url: string;
  projectDir: string;
  homeDir: string;
  checks: DoctorCheck[];
  summary: { ok: number; warn: number; fail: number };
  providers: ProviderStatus[];
  legacyDb?: LegacyDbNotice;
}

export interface PiMcpConfigInspection {
  path: string;
  exists: boolean;
  valid: boolean;
  error?: string;
  hasServer: boolean;
  transport?: "stdio" | "http";
  url?: string;
  hardcodedSecrets: string[];
  missingBearer: boolean;
  bearerTokenEnv?: string;
}

export interface PiMcpCacheInspection {
  path: string;
  exists: boolean;
  discoveryFailed: boolean;
  error?: string;
}

const REPO_ROOT = resolve(import.meta.dir, "..", "..");
const CLI_PATH = join(REPO_ROOT, "src", "cli.ts");
const PI_MCP_SERVER_NAME = "what-ai-do";

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function withTimeout<T>(promise: Promise<T>, timeoutMs: number, label: string): Promise<T> {
  return new Promise<T>((resolvePromise, rejectPromise) => {
    const timer = setTimeout(() => {
      rejectPromise(new Error(`${label} timed out after ${timeoutMs}ms`));
    }, timeoutMs);
    promise.then(
      (value) => {
        clearTimeout(timer);
        resolvePromise(value);
      },
      (error) => {
        clearTimeout(timer);
        rejectPromise(error);
      },
    );
  });
}

function scanForHardcodedSecrets(
  value: unknown,
  path: string[] = [],
  found: string[] = [],
): string[] {
  if (typeof value === "string") {
    const key = path[path.length - 1] ?? "";
    if (key === "bearerTokenEnv") return found;
    const trimmed = value.trim();
    const referencesEnv = /\$\{[A-Za-z_][A-Za-z0-9_]*\}/.test(trimmed);
    if (/^bearer\s+\S+/i.test(trimmed) && !referencesEnv) {
      found.push(path.join("."));
    } else if (
      /^(authorization|token|bearer_?token|api_?key|secret|password|auth_?token)$/i.test(key) &&
      trimmed !== "" &&
      !referencesEnv
    ) {
      found.push(path.join("."));
    }
    return found;
  }
  if (Array.isArray(value)) {
    value.forEach((item, index) => {
      scanForHardcodedSecrets(item, [...path, String(index)], found);
    });
    return found;
  }
  if (value && typeof value === "object") {
    for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
      scanForHardcodedSecrets(item, [...path, key], found);
    }
  }
  return found;
}

export function inspectPiMcpConfig(configPath: string): PiMcpConfigInspection {
  const base: PiMcpConfigInspection = {
    path: configPath,
    exists: false,
    valid: true,
    hasServer: false,
    hardcodedSecrets: [],
    missingBearer: false,
  };
  if (!existsSync(configPath)) return base;

  const present: PiMcpConfigInspection = { ...base, exists: true };
  let raw: string;
  try {
    raw = readFileSync(configPath, "utf8");
  } catch (error) {
    return { ...present, valid: false, error: `could not read file: ${errorMessage(error)}` };
  }
  if (raw.trim() === "") {
    return { ...present, valid: false, error: "file is empty" };
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (error) {
    return { ...present, valid: false, error: `invalid JSON: ${errorMessage(error)}` };
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return { ...present, valid: false, error: "root value must be a JSON object" };
  }

  const servers = (parsed as Record<string, unknown>).mcpServers;
  if (servers === undefined) return present;
  if (!servers || typeof servers !== "object" || Array.isArray(servers)) {
    return { ...present, valid: false, error: "mcpServers must be a JSON object" };
  }

  const entry = (servers as Record<string, unknown>)[PI_MCP_SERVER_NAME];
  if (!entry || typeof entry !== "object" || Array.isArray(entry)) return present;

  const server = entry as Record<string, unknown>;
  let transport: "stdio" | "http" | undefined;
  if (typeof server.url === "string" && server.url.trim() !== "") {
    transport = "http";
  } else if (typeof server.command === "string" && server.command.trim() !== "") {
    transport = "stdio";
  }

  const hardcodedSecrets = scanForHardcodedSecrets(server, ["mcpServers", PI_MCP_SERVER_NAME]);
  let missingBearer = false;
  let bearerTokenEnv: string | undefined;
  if (transport === "http") {
    const envName = server.bearerTokenEnv;
    if (typeof envName === "string") bearerTokenEnv = envName;
    missingBearer =
      server.auth !== "bearer" || typeof envName !== "string" || envName.trim() === "";
  }

  return {
    ...present,
    hasServer: true,
    transport,
    url: transport === "http" ? String(server.url) : undefined,
    hardcodedSecrets,
    missingBearer,
    bearerTokenEnv,
  };
}

export function inspectPiMcpCache(homeDir: string): PiMcpCacheInspection {
  const cachePath = join(homeDir, ".pi", "agent", "mcp-cache.json");
  if (!existsSync(cachePath)) {
    return { path: cachePath, exists: false, discoveryFailed: false };
  }
  try {
    const parsed: unknown = JSON.parse(readFileSync(cachePath, "utf8"));
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return { path: cachePath, exists: true, discoveryFailed: false, error: "root value is not a JSON object" };
    }
    const servers = (parsed as Record<string, unknown>).servers;
    if (!servers || typeof servers !== "object" || Array.isArray(servers)) {
      return { path: cachePath, exists: true, discoveryFailed: false };
    }
    const entry = (servers as Record<string, unknown>)[PI_MCP_SERVER_NAME];
    const discoveryFailed =
      Boolean(entry) &&
      typeof entry === "object" &&
      !Array.isArray(entry) &&
      (entry as Record<string, unknown>).discoveryFailed === true;
    return { path: cachePath, exists: true, discoveryFailed };
  } catch (error) {
    return {
      path: cachePath,
      exists: true,
      discoveryFailed: false,
      error: `invalid JSON: ${errorMessage(error)}`,
    };
  }
}

interface HealthProbe {
  reachable: boolean;
  error?: string;
  authRequired?: boolean;
  sessions?: number;
}

async function probeHealth(baseUrl: string, timeoutMs: number): Promise<HealthProbe> {
  try {
    const response = await fetch(`${baseUrl}/health`, {
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!response.ok) {
      return { reachable: false, error: `GET /health returned HTTP ${response.status}` };
    }
    const body = (await response.json()) as {
      ok?: unknown;
      authRequired?: unknown;
      sessions?: unknown;
    };
    if (body.ok !== true) {
      return { reachable: false, error: "GET /health did not report ok: true" };
    }
    return {
      reachable: true,
      authRequired: body.authRequired === true,
      sessions: typeof body.sessions === "number" ? body.sessions : undefined,
    };
  } catch (error) {
    return { reachable: false, error: errorMessage(error) };
  }
}

interface McpProbeResult {
  ok: boolean;
  tools?: string[];
  error?: string;
}

async function probeHttpMcp(
  baseUrl: string,
  token: string | undefined,
  timeoutMs: number,
): Promise<McpProbeResult> {
  const transport = new StreamableHTTPClientTransport(new URL(`${baseUrl}/mcp`), {
    requestInit: token ? { headers: { Authorization: `Bearer ${token}` } } : undefined,
  });
  const client = new Client({ name: "mcp-what-ai-do-doctor", version: "0.1.0" });
  try {
    await withTimeout(client.connect(transport), timeoutMs, "HTTP MCP initialize");
    const result = await withTimeout(client.listTools(), timeoutMs, "HTTP MCP tools/list");
    return { ok: true, tools: result.tools.map((tool) => tool.name) };
  } catch (error) {
    return { ok: false, error: errorMessage(error) };
  } finally {
    try {
      await client.close();
    } catch {
      // Ignore cleanup failures.
    }
    try {
      await transport.close();
    } catch {
      // Ignore cleanup failures.
    }
  }
}

async function probeStdioMcp(timeoutMs: number): Promise<McpProbeResult> {
  const tempDir = mkdtempSync(join(tmpdir(), "what-ai-do-doctor-"));
  const dbPath = join(tempDir, "traces.db");
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (typeof value === "string") env[key] = value;
  }

  const transport = new StdioClientTransport({
    command: "bun",
    args: ["run", CLI_PATH, "--stdio", "--no-http", "--db", dbPath],
    cwd: tempDir,
    env,
    stderr: "pipe",
  });
  let stderrText = "";
  try {
    const stderrStream = transport.stderr;
    if (stderrStream && typeof stderrStream.on === "function") {
      stderrStream.on("data", (chunk: Buffer | string) => {
        stderrText += chunk.toString();
        if (stderrText.length > 4000) stderrText = stderrText.slice(-4000);
      });
    }
  } catch {
    // Stderr capture is best effort for diagnostics.
  }

  const client = new Client({ name: "mcp-what-ai-do-doctor-stdio", version: "0.1.0" });
  try {
    await withTimeout(client.connect(transport), timeoutMs, "stdio MCP initialize");
    const result = await withTimeout(client.listTools(), timeoutMs, "stdio MCP tools/list");
    return { ok: true, tools: result.tools.map((tool) => tool.name) };
  } catch (error) {
    const baseMessage = errorMessage(error);
    const stderr = stderrText.trim();
    return { ok: false, error: stderr ? `${baseMessage} (stderr: ${stderr})` : baseMessage };
  } finally {
    try {
      await client.close();
    } catch {
      // Ignore cleanup failures.
    }
    try {
      await transport.close();
    } catch {
      // Ignore cleanup failures.
    }
    try {
      rmSync(tempDir, { recursive: true, force: true });
    } catch {
      // Ignore cleanup failures.
    }
  }
}

function addPiConfigChecks(
  checks: DoctorCheck[],
  inspection: PiMcpConfigInspection,
  scope: "project" | "user",
): void {
  const label = scope === "project" ? "Project Pi config" : "User Pi config";
  const idBase = scope === "project" ? "pi-config-project" : "pi-config-user";

  if (!inspection.exists) {
    checks.push({
      id: idBase,
      status: "warn",
      message: `${label} not found at ${inspection.path}`,
      guidance:
        scope === "project"
          ? "Run `bun run src/cli.ts install pi --mcp --project` to create a project-scoped stdio config."
          : "Run `bun run src/cli.ts install pi --mcp` to create a user-scoped config.",
    });
    return;
  }

  if (!inspection.valid) {
    checks.push({
      id: idBase,
      status: "fail",
      message: `${label} at ${inspection.path} is invalid: ${inspection.error ?? "unknown error"}`,
      guidance: "Fix or remove the file, then re-run `bun run src/cli.ts install pi --mcp`.",
    });
    return;
  }

  if (!inspection.hasServer) {
    checks.push({
      id: idBase,
      status: "warn",
      message: `${label} at ${inspection.path} has no ${PI_MCP_SERVER_NAME} server entry`,
      guidance:
        "Run `bun run src/cli.ts install pi --mcp` (add `--project` for project scope) to add it.",
    });
    return;
  }

  if (!inspection.transport) {
    checks.push({
      id: idBase,
      status: "fail",
      message: `${label} at ${inspection.path} has a ${PI_MCP_SERVER_NAME} entry without a command or url`,
      guidance: "Regenerate the entry with `bun run src/cli.ts install pi --mcp --transport stdio|http`.",
    });
    return;
  }

  if (inspection.hardcodedSecrets.length > 0) {
    checks.push({
      id: idBase,
      status: "fail",
      message: `${label} at ${inspection.path} contains hardcoded secret(s): ${inspection.hardcodedSecrets.join(", ")}`,
      guidance:
        'Remove the plaintext token and use `auth: "bearer"` with `bearerTokenEnv: "WHAT_AI_DO_TOKEN"` or the stdio transport; rotate the exposed token.',
    });
  }

  if (inspection.transport === "http" && inspection.missingBearer) {
    checks.push({
      id: `${idBase}-bearer`,
      status: "warn",
      message: `${label} at ${inspection.path} configures HTTP without bearer env auth`,
      guidance:
        'Add `"auth": "bearer"` and `"bearerTokenEnv": "WHAT_AI_DO_TOKEN"` (or re-run `bun run src/cli.ts install pi --mcp --transport http`).',
    });
  }

  if (
    inspection.hardcodedSecrets.length === 0 &&
    !(inspection.transport === "http" && inspection.missingBearer)
  ) {
    checks.push({
      id: idBase,
      status: "ok",
      message: `${label} at ${inspection.path} uses ${inspection.transport} transport${
        inspection.transport === "http" ? ` (${inspection.url})` : ""
      } without hardcoded secrets`,
    });
  }
}

const PROVIDER_SOURCES: Record<ProviderId, string[]> = {
  claude: ["claude-hook"],
  codex: ["codex-hook"],
  antigravity: ["antigravity-hook"],
  pi: ["pi-extension"],
  opencode: ["opencode-plugin"],
};

function loadLastEventTimestamps(dbPath: string): Map<string, number> {
  const result = new Map<string, number>();
  if (!existsSync(dbPath)) return result;
  let db: Database | null = null;
  try {
    db = new Database(dbPath, { readonly: true });
    const rows = db
      .query<{ source: string; last_ts: number | null }, []>(
        "SELECT source, MAX(timestamp) AS last_ts FROM events GROUP BY source",
      )
      .all();
    for (const row of rows) {
      if (row.source && typeof row.last_ts === "number") {
        result.set(row.source, row.last_ts);
      }
    }
  } catch {
  } finally {
    try {
      db?.close();
    } catch {
    }
  }
  return result;
}

function resolveCentralDbPath(homeDir: string): string {
  const configured = process.env.WHAT_AI_DO_HOME?.trim();
  const dir = configured ? resolve(configured) : join(homeDir, ".what-ai-do");
  return join(dir, "traces.db");
}

export function inspectAllProviders(opts: {
  projectDir: string;
  homeDir: string;
  dbPath?: string;
  scope?: "user" | "project";
}): ProviderStatus[] {
  const ctx: InstallContext = {
    scope: opts.scope ?? "project",
    projectDir: resolve(opts.projectDir),
    homeDir: opts.homeDir,
    packageRoot: packageRoot(),
    bunPath: resolveBunPath(),
    dryRun: true,
  };
  const dbPath = opts.dbPath ?? resolveCentralDbPath(opts.homeDir);
  const lastBySource = loadLastEventTimestamps(dbPath);
  const ids: ProviderId[] = ["claude", "codex", "antigravity", "pi", "opencode"];
  return ids.map((id) => {
    const status = inspectProvider(id, ctx);
    let lastEventAt: number | undefined;
    for (const source of PROVIDER_SOURCES[id]) {
      const ts = lastBySource.get(source);
      if (ts !== undefined && (lastEventAt === undefined || ts > lastEventAt)) {
        lastEventAt = ts;
      }
    }
    if (lastEventAt !== undefined) {
      return { ...status, lastEventAt };
    }
    return status;
  });
}

function checkLegacyProjectDb(projectDir: string, homeDir: string): LegacyDbNotice | undefined {
  const legacyPath = join(resolve(projectDir), ".what-ai-do", "traces.db");
  if (!existsSync(legacyPath)) return undefined;
  return {
    path: legacyPath,
    exists: true,
    message: `Legacy per-project database found at ${legacyPath}. Open it with \`--db ${legacyPath}\` (central DB is ${resolveCentralDbPath(homeDir)}).`,
  };
}

export async function runDoctor(opts: DoctorOptions = {}): Promise<DoctorReport> {
  const url = (opts.url ?? process.env.WHAT_AI_DO_URL ?? "http://127.0.0.1:4317").replace(
    /\/+$/,
    "",
  );
  const token = opts.token ?? process.env.WHAT_AI_DO_TOKEN ?? undefined;
  const projectDir = resolve(opts.projectDir ?? process.cwd());
  const homeDir = opts.homeDir ?? homedir();
  const timeoutMs = opts.timeoutMs ?? 4000;
  const checks: DoctorCheck[] = [];

  const health = await probeHealth(url, timeoutMs);
  if (health.reachable) {
    checks.push({
      id: "http-health",
      status: "ok",
      message: `HTTP server reachable at ${url} (authRequired: ${Boolean(health.authRequired)})`,
      details: { authRequired: Boolean(health.authRequired), sessions: health.sessions },
    });

    const httpProbe = await probeHttpMcp(url, token, timeoutMs);
    if (httpProbe.ok) {
      checks.push({
        id: "http-mcp",
        status: "ok",
        message: `MCP initialize + tools/list succeeded over HTTP (${httpProbe.tools?.length ?? 0} tools)`,
        details: { tools: httpProbe.tools },
      });
    } else {
      const guidance = health.authRequired
        ? token
          ? "Verify that --token / WHAT_AI_DO_TOKEN matches the server token."
          : "The server requires Bearer auth: pass --token or set WHAT_AI_DO_TOKEN."
        : "Check the server logs and confirm /mcp supports Streamable HTTP.";
      checks.push({
        id: "http-mcp",
        status: "fail",
        message: `MCP initialize + tools/list failed over HTTP: ${httpProbe.error ?? "unknown error"}`,
        guidance,
      });
    }
  } else {
    checks.push({
      id: "http-health",
      status: "warn",
      message: `HTTP server not reachable at ${url}: ${health.error ?? "connection failed"}`,
      guidance:
        "Start it with `bun run src/cli.ts serve` or use the stdio transport, which does not require a server.",
    });
    checks.push({
      id: "http-mcp",
      status: "warn",
      message: "Skipped HTTP MCP handshake because the server is not reachable",
      guidance:
        "Start the HTTP server or configure Pi with the stdio transport (`install pi --mcp --transport stdio`).",
    });
  }

  if (health.reachable && health.authRequired) {
    const centralTokenPath = join(
      process.env.WHAT_AI_DO_HOME?.trim() ? resolve(process.env.WHAT_AI_DO_HOME.trim()) : join(homeDir, ".what-ai-do"),
      "token",
    );
    const hasHookToken = Boolean(token || existsSync(centralTokenPath));
    checks.push(
      hasHookToken
        ? {
            id: "hook-token",
            status: "ok",
            message: `Hook auth token available (${token ? "env/flag" : centralTokenPath})`,
          }
        : {
            id: "hook-token",
            status: "fail",
            message: `Server requires Bearer auth but no token found at ${centralTokenPath} or WHAT_AI_DO_TOKEN (hooks will get HTTP 401)`,
            guidance: "Restart the tunnel with `--persist-token` so the token is written to ~/.what-ai-do/token.",
          },
    );
  }

  const stdioProbe = await probeStdioMcp(Math.max(timeoutMs, 15_000));
  if (stdioProbe.ok) {
    checks.push({
      id: "stdio-mcp",
      status: "ok",
      message: `MCP initialize + tools/list succeeded over --stdio (${stdioProbe.tools?.length ?? 0} tools)`,
      details: { tools: stdioProbe.tools },
    });
  } else {
    checks.push({
      id: "stdio-mcp",
      status: "fail",
      message: `MCP initialize + tools/list failed over --stdio: ${stdioProbe.error ?? "unknown error"}`,
      guidance: `Run \`bun run src/cli.ts --stdio --no-http --db /tmp/doctor-test.db\` manually to inspect startup errors.`,
    });
  }

  const projectConfig = inspectPiMcpConfig(join(projectDir, ".pi", "mcp.json"));
  const homeConfig = inspectPiMcpConfig(join(homeDir, ".pi", "agent", "mcp.json"));
  addPiConfigChecks(checks, projectConfig, "project");
  addPiConfigChecks(checks, homeConfig, "user");

  if (
    projectConfig.exists &&
    homeConfig.exists &&
    projectConfig.transport === "http" &&
    homeConfig.transport === "http" &&
    projectConfig.url &&
    homeConfig.url &&
    projectConfig.url.replace(/\/+$/, "") !== homeConfig.url.replace(/\/+$/, "")
  ) {
    checks.push({
      id: "pi-config-url-conflict",
      status: "warn",
      message: `Project Pi MCP URL (${projectConfig.url}) conflicts with user Pi MCP URL (${homeConfig.url})`,
      guidance:
        "Keep a single authoritative what-ai-do entry or set both project and user configs to the same endpoint.",
    });
  }

  const cache = inspectPiMcpCache(homeDir);
  if (!cache.exists) {
    checks.push({
      id: "pi-mcp-cache",
      status: "ok",
      message: `No Pi MCP cache found at ${cache.path}`,
    });
  } else if (cache.error) {
    checks.push({
      id: "pi-mcp-cache",
      status: "warn",
      message: `Pi MCP cache at ${cache.path} could not be parsed: ${cache.error}`,
      guidance: "Inspect or remove the cache file; Pi recreates it on next discovery.",
    });
  } else if (cache.discoveryFailed) {
    checks.push({
      id: "pi-mcp-cache",
      status: "warn",
      message: `Pi MCP cache at ${cache.path} has discoveryFailed: true for ${PI_MCP_SERVER_NAME}`,
      guidance: `Remove the "${PI_MCP_SERVER_NAME}" entry from ${cache.path} (or delete the cache file), verify the config, then restart Pi / re-run MCP discovery.`,
    });
  } else {
    checks.push({
      id: "pi-mcp-cache",
      status: "ok",
      message: `Pi MCP cache at ${cache.path} has no discoveryFailed flag for ${PI_MCP_SERVER_NAME}`,
    });
  }

  const summary = {
    ok: checks.filter((check) => check.status === "ok").length,
    warn: checks.filter((check) => check.status === "warn").length,
    fail: checks.filter((check) => check.status === "fail").length,
  };

  const providers = inspectAllProviders({
    projectDir,
    homeDir,
    dbPath: opts.dbPath,
  });
  const legacyDb = checkLegacyProjectDb(projectDir, homeDir);

  return {
    ok: summary.fail === 0,
    url,
    projectDir,
    homeDir,
    checks,
    summary,
    providers,
    legacyDb,
  };
}

export function formatDoctorReport(report: DoctorReport): string {
  const lines: string[] = [];
  lines.push(`MCP doctor · HTTP ${report.url} · project ${report.projectDir}`);
  for (const check of report.checks) {
    const tag = check.status === "ok" ? "[OK]" : check.status === "warn" ? "[WARN]" : "[FAIL]";
    lines.push(`${tag} ${check.id} — ${check.message}`);
    if (check.guidance) lines.push(`     -> ${check.guidance}`);
  }
  if (report.providers.length > 0) {
    lines.push("providers:");
    for (const p of report.providers) {
      const last = p.lastEventAt ? new Date(p.lastEventAt).toISOString() : "never";
      lines.push(
        `  ${p.provider}: detected=${p.detected} mcp=${p.mcpRegistered} hook=${p.hookInstalled} validPaths=${p.validPaths} duplicateHooks=${p.duplicateHooks} lastEvent=${last}`,
      );
      for (const note of p.notes) {
        lines.push(`     -> ${note}`);
      }
    }
  }
  if (report.legacyDb?.exists) {
    lines.push(`[INFO] legacy-db — ${report.legacyDb.message ?? report.legacyDb.path}`);
  }
  lines.push(
    `summary: ${report.summary.ok} ok, ${report.summary.warn} warn, ${report.summary.fail} fail`,
  );
  return lines.join("\n");
}
