import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import type { EventSource } from "../../graph/types";
import { SERVER_NAME, cliEntryPath } from "../../infra/fs";
import { inspectJsonMcp, installShimFile, mergeMcpJsonFile } from "../../infra/codecs";
import { scanForHardcodedSecrets } from "../../infra/secrets";
import { installSkillDir } from "../../infra/skills";
import { normalizePiHook } from "../../providers/pi/normalize";
import type { InstallAction, InstallContext, ProviderStatus } from "../../providers/types";
import type { VerificationCheck, VerificationContext } from "../../verification/types";
import type { HarnessAdapter, HarnessPaths } from "../types";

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

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function resolvePiPaths(
  scope: "project" | "user",
  projectDir: string,
  homeDir: string = homedir(),
): HarnessPaths {
  const project = resolve(projectDir);
  const home = resolve(homeDir);
  const isProject = scope === "project";
  const baseDir = isProject ? join(project, ".pi") : join(home, ".pi", "agent");
  return {
    harness: "pi",
    scope,
    baseDir,
    mcpPath: join(baseDir, "mcp.json"),
    pluginDir: null,
    pluginManifestPath: null,
    hooksPath: join(baseDir, "extensions", "wad-hooks.ts"),
    localHooksPath: null,
    skillsDir: isProject ? join(project, ".agents", "skills") : join(home, ".agents", "skills"),
    agentsDir: join(baseDir, "agents"),
    commandsDir: null,
    extensionPath: join(baseDir, "extensions", "mcp-what-ai-do.ts"),
    notes: [
      "Pi usa una extensión para exponer /wad:improve, /wad:review y /wad:doctor.",
      "Los hooks de Pi se registran mediante una extensión en .pi/extensions/wad-hooks.ts.",
    ],
  };
}

function desiredPiMcp(ctx: InstallContext): Record<string, unknown> {
  const args = ["run", cliEntryPath(ctx.packageRoot), "--stdio"];
  if (ctx.scope === "project") {
    args.push("--db", join(ctx.projectDir, ".what-ai-do", "traces.db"));
  }
  return { command: ctx.bunPath, args };
}

export function piInstall(ctx: InstallContext): InstallAction[] {
  const p = resolvePiPaths(ctx.scope, ctx.projectDir, ctx.homeDir);
  const bridgePath = join(ctx.packageRoot, "adapters", "pi-bridge.ts");
  return [
    mergeMcpJsonFile(ctx, "pi", p.mcpPath as string, desiredPiMcp(ctx), "mcpServers"),
    installShimFile(ctx, "pi", "extension", p.extensionPath as string, bridgePath),
    installSkillDir(ctx, "pi", p.skillsDir),
  ];
}

export function piInspect(ctx: InstallContext): ProviderStatus {
  const p = resolvePiPaths(ctx.scope, ctx.projectDir, ctx.homeDir);
  const detected =
    ctx.scope === "project"
      ? existsSync(join(ctx.projectDir, ".pi"))
      : existsSync(join(ctx.homeDir, ".pi"));
  const mcp = inspectJsonMcp(p.mcpPath as string, "mcpServers");
  const hookInstalled = existsSync(p.extensionPath as string);
  const notes: string[] = [];
  if (mcp.note) notes.push(mcp.note);
  if (mcp.registered && !hookInstalled) {
    notes.push(`MCP ${SERVER_NAME} is registered but extension shim is missing at ${p.extensionPath}`);
  }
  return {
    provider: "pi",
    detected,
    mcpRegistered: mcp.registered,
    hookInstalled,
    validPaths: mcp.validPaths,
    duplicateHooks: false,
    notes,
  };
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

  const entry = (servers as Record<string, unknown>)[SERVER_NAME];
  if (!entry || typeof entry !== "object" || Array.isArray(entry)) return present;

  const server = entry as Record<string, unknown>;
  let transport: "stdio" | "http" | undefined;
  if (typeof server.url === "string" && server.url.trim() !== "") {
    transport = "http";
  } else if (typeof server.command === "string" && server.command.trim() !== "") {
    transport = "stdio";
  }

  const hardcodedSecrets = scanForHardcodedSecrets(server, ["mcpServers", SERVER_NAME]);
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
    const entry = (servers as Record<string, unknown>)[SERVER_NAME];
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

function addPiConfigChecks(
  checks: VerificationCheck[],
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
      harness: "pi",
    });
    return;
  }

  if (!inspection.valid) {
    checks.push({
      id: idBase,
      status: "fail",
      message: `${label} at ${inspection.path} is invalid: ${inspection.error ?? "unknown error"}`,
      guidance: "Fix or remove the file, then re-run `bun run src/cli.ts install pi --mcp`.",
      harness: "pi",
    });
    return;
  }

  if (!inspection.hasServer) {
    checks.push({
      id: idBase,
      status: "warn",
      message: `${label} at ${inspection.path} has no ${SERVER_NAME} server entry`,
      guidance:
        "Run `bun run src/cli.ts install pi --mcp` (add `--project` for project scope) to add it.",
      harness: "pi",
    });
    return;
  }

  if (!inspection.transport) {
    checks.push({
      id: idBase,
      status: "fail",
      message: `${label} at ${inspection.path} has a ${SERVER_NAME} entry without a command or url`,
      guidance: "Regenerate the entry with `bun run src/cli.ts install pi --mcp --transport stdio|http`.",
      harness: "pi",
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
      harness: "pi",
    });
  }

  if (inspection.transport === "http" && inspection.missingBearer) {
    checks.push({
      id: `${idBase}-bearer`,
      status: "warn",
      message: `${label} at ${inspection.path} configures HTTP without bearer env auth`,
      guidance:
        'Add `"auth": "bearer"` and `"bearerTokenEnv": "WHAT_AI_DO_TOKEN"` (or re-run `bun run src/cli.ts install pi --mcp --transport http`).',
      harness: "pi",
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
      harness: "pi",
    });
  }
}

function verifyPi(ctx: VerificationContext): VerificationCheck[] {
  const checks: VerificationCheck[] = [];
  const projectConfig = inspectPiMcpConfig(join(resolve(ctx.projectDir), ".pi", "mcp.json"));
  const homeConfig = inspectPiMcpConfig(join(resolve(ctx.homeDir), ".pi", "agent", "mcp.json"));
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
      harness: "pi",
    });
  }

  const cache = inspectPiMcpCache(ctx.homeDir);
  if (!cache.exists) {
    checks.push({
      id: "pi-mcp-cache",
      status: "ok",
      message: `No Pi MCP cache found at ${cache.path}`,
      harness: "pi",
    });
  } else if (cache.error) {
    checks.push({
      id: "pi-mcp-cache",
      status: "warn",
      message: `Pi MCP cache at ${cache.path} could not be parsed: ${cache.error}`,
      guidance: "Inspect or remove the cache file; Pi recreates it on next discovery.",
      harness: "pi",
    });
  } else if (cache.discoveryFailed) {
    checks.push({
      id: "pi-mcp-cache",
      status: "warn",
      message: `Pi MCP cache at ${cache.path} has discoveryFailed: true for ${SERVER_NAME}`,
      guidance: `Remove the "${SERVER_NAME}" entry from ${cache.path} (or delete the cache file), verify the config, then restart Pi / re-run MCP discovery.`,
      harness: "pi",
    });
  } else {
    checks.push({
      id: "pi-mcp-cache",
      status: "ok",
      message: `Pi MCP cache at ${cache.path} has no discoveryFailed flag for ${SERVER_NAME}`,
      harness: "pi",
    });
  }

  return checks;
}

export const piAdapter: HarnessAdapter = {
  id: "pi",
  concrete: true,
  eventSources: ["pi-extension" as EventSource, "pi-bridge", "pi-bridge-child"],
  envMarkers: ["PI_SESSION_ID", "PI_CODING_AGENT", "PI_PROVIDER"],
  projectMarkers: [".pi"],
  userMarkers: [".pi"],
  resolvePaths: resolvePiPaths,
  install: piInstall,
  inspect: piInspect,
  verify: verifyPi,
  normalizeHook: normalizePiHook,
};
