import { existsSync, readdirSync, rmSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import type { HarnessAdapter, HarnessPaths } from "../types";
import type { InstallAction, InstallContext, ProviderStatus } from "../../providers/types";
import {
  antigravityHookResponse,
  normalizeAntigravityHook,
} from "../../providers/antigravity/normalize";
import type { VerificationCheck, VerificationContext } from "../../verification/types";
import {
  SERVER_NAME,
  atomicWriteFile,
  canonicalJson,
  cliEntryPath,
  hookCliPath,
  isOwnedHookCommand,
  isPlainObject,
  isValidAbsoluteHookCommand,
  readJsonObject,
  shellQuote,
} from "../../infra/fs";
import { inspectJsonMcp, manageJsonKey, mergeMcpJsonFile } from "../../infra/codecs";
import { installSkillDir } from "../../infra/skills";
import { scanForHardcodedSecrets } from "../../infra/secrets";

const ANTIGRAVITY_EVENTS = ["PreToolUse", "PostToolUse", "Stop"] as const;
const ANTIGRAVITY_MATCHER_EVENTS = ["PreToolUse", "PostToolUse"] as const;

function resolveAntigravityPaths(
  scope: "project" | "user",
  projectDir: string,
  homeDir: string = homedir(),
): HarnessPaths {
  const project = resolve(projectDir);
  const home = resolve(homeDir);
  const isProject = scope === "project";
  const baseDir = isProject ? join(project, ".agents") : join(home, ".gemini", "config");
  const pluginDir = isProject ? join(baseDir, "plugins", "what-ai-do") : null;
  const mcpPath = isProject
    ? join(pluginDir as string, "mcp_config.json")
    : join(baseDir, "mcp_config.json");
  return {
    harness: "antigravity",
    scope,
    baseDir,
    mcpPath,
    pluginDir,
    pluginManifestPath: pluginDir ? join(pluginDir, "plugin.json") : null,
    hooksPath: join(baseDir, "hooks.json"),
    localHooksPath: null,
    skillsDir: isProject ? join(project, ".agents", "skills") : join(home, ".agents", "skills"),
    agentsDir: null,
    commandsDir: null,
    extensionPath: null,
    notes: [
      "Antigravity usa hooks en .agents/hooks.json y plugin MCP en .agents/plugins/what-ai-do (project) o ~/.gemini/config/mcp_config.json (user).",
    ],
  };
}

function buildAntigravityHookCommand(ctx: InstallContext): string {
  return `${shellQuote(ctx.bunPath)} ${shellQuote(hookCliPath(ctx.packageRoot))} --provider antigravity`;
}

function desiredAntigravityHooks(command: string): Record<string, unknown> {
  return {
    PreToolUse: [{ matcher: ".*", hooks: [{ type: "command", command }] }],
    PostToolUse: [{ matcher: ".*", hooks: [{ type: "command", command }] }],
    Stop: [{ type: "command", command }],
  };
}

function managePluginManifest(
  ctx: InstallContext,
  manifestPath: string,
  pluginDir: string,
): InstallAction {
  const desired = { name: SERVER_NAME };
  const snippet = JSON.stringify(desired, null, 2);

  if (ctx.remove) {
    if (!existsSync(manifestPath)) {
      return {
        provider: "antigravity",
        target: manifestPath,
        kind: "plugin",
        operation: "skip",
        summary: `Plugin manifest not present at ${manifestPath}`,
      };
    }
    if (!ctx.dryRun) {
      rmSync(manifestPath, { force: true });
      if (existsSync(pluginDir) && readdirSync(pluginDir).length === 0) {
        rmSync(pluginDir, { recursive: true, force: true });
      }
    }
    return {
      provider: "antigravity",
      target: manifestPath,
      kind: "plugin",
      operation: "remove",
      summary: `Removed plugin manifest at ${manifestPath}`,
    };
  }

  const parsed = readJsonObject(manifestPath);
  if (!parsed.ok) {
    return {
      provider: "antigravity",
      target: manifestPath,
      kind: "plugin",
      operation: "manual",
      summary: `${parsed.reason}; update ${manifestPath} manually`,
      snippet,
    };
  }

  if (parsed.existed && canonicalJson(parsed.data) === canonicalJson(desired)) {
    return {
      provider: "antigravity",
      target: manifestPath,
      kind: "plugin",
      operation: "skip",
      summary: `Plugin manifest already up to date at ${manifestPath}`,
    };
  }

  if (!ctx.dryRun) {
    atomicWriteFile(manifestPath, `${snippet}\n`, parsed.existed);
  }
  return {
    provider: "antigravity",
    target: manifestPath,
    kind: "plugin",
    operation: parsed.existed ? "update" : "create",
    summary: `Write Antigravity plugin manifest at ${manifestPath}`,
  };
}

function manageAntigravityHooks(ctx: InstallContext, hooksPath: string): InstallAction {
  const command = buildAntigravityHookCommand(ctx);
  const desired = desiredAntigravityHooks(command);
  return manageJsonKey(ctx, "antigravity", "hook", hooksPath, SERVER_NAME, desired, {
    createSummary: `Configured Antigravity native hooks in ${hooksPath}`,
    skipSummary: `Hooks already up to date in ${hooksPath}`,
    removeSummary: `Removed ${SERVER_NAME} hooks from ${hooksPath}`,
    removeSkipSummary: `No ${SERVER_NAME} hooks found in ${hooksPath}`,
  });
}

function extractOwnedCommands(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  const commands: string[] = [];
  for (const entry of value) {
    if (!isPlainObject(entry)) continue;
    if (isOwnedHookCommand(entry.command)) {
      commands.push(entry.command as string);
    }
    if (Array.isArray(entry.hooks)) {
      for (const hook of entry.hooks) {
        if (isPlainObject(hook) && isOwnedHookCommand(hook.command)) {
          commands.push(hook.command as string);
        }
      }
    }
  }
  return commands;
}

function inspectAntigravityHooks(hooksPath: string): {
  installed: boolean;
  validPaths: boolean;
  duplicateHooks: boolean;
  notes: string[];
} {
  if (!existsSync(hooksPath)) {
    return { installed: false, validPaths: true, duplicateHooks: false, notes: [] };
  }
  const parsed = readJsonObject(hooksPath);
  if (!parsed.ok) {
    return {
      installed: false,
      validPaths: false,
      duplicateHooks: false,
      notes: [`${hooksPath}: ${parsed.reason}`],
    };
  }

  const ownedKeys: string[] = [];
  let validPaths = true;
  const notes: string[] = [];

  for (const [key, value] of Object.entries(parsed.data)) {
    if (!isPlainObject(value)) continue;
    let keyOwned = false;
    for (const eventValue of Object.values(value)) {
      const commands = extractOwnedCommands(eventValue);
      if (commands.length > 0) {
        keyOwned = true;
        for (const cmd of commands) {
          if (!isValidAbsoluteHookCommand(cmd)) validPaths = false;
        }
      }
    }
    if (keyOwned) ownedKeys.push(key);
  }

  const duplicateHooks = ownedKeys.length > 1;
  if (duplicateHooks) {
    notes.push(`Multiple owned hook keys in ${hooksPath}: ${ownedKeys.join(", ")}`);
  }

  const ownEntry = parsed.data[SERVER_NAME];
  if (!isPlainObject(ownEntry)) {
    return { installed: false, validPaths, duplicateHooks, notes };
  }

  const missingEvents = ANTIGRAVITY_EVENTS.filter(
    (event) => extractOwnedCommands(ownEntry[event]).length === 0,
  );
  if (missingEvents.length > 0) {
    notes.push(`Missing Antigravity hook event(s) in ${hooksPath}: ${missingEvents.join(", ")}`);
  }

  return {
    installed: missingEvents.length === 0,
    validPaths,
    duplicateHooks,
    notes,
  };
}

export function antigravityInstall(ctx: InstallContext): InstallAction[] {
  const p = resolveAntigravityPaths(ctx.scope, ctx.projectDir, ctx.homeDir);
  const mcpPath = p.mcpPath as string;
  const hooksPath = p.hooksPath as string;
  const args =
    ctx.scope === "project"
      ? [
          "run",
          cliEntryPath(ctx.packageRoot),
          "--stdio",
          "--db",
          join(ctx.projectDir, ".what-ai-do", "traces.db"),
        ]
      : ["run", cliEntryPath(ctx.packageRoot), "--stdio"];
  const desiredMcp = {
    command: ctx.bunPath,
    args,
  };

  const actions: InstallAction[] = [];
  if (ctx.scope === "project" && p.pluginManifestPath && p.pluginDir) {
    actions.push(managePluginManifest(ctx, p.pluginManifestPath, p.pluginDir));
  }
  actions.push(mergeMcpJsonFile(ctx, "antigravity", mcpPath, desiredMcp, "mcpServers"));
  actions.push(manageAntigravityHooks(ctx, hooksPath));
  actions.push(installSkillDir(ctx, "antigravity", p.skillsDir));
  return actions;
}

export function antigravityInspect(ctx: InstallContext): ProviderStatus {
  const p = resolveAntigravityPaths(ctx.scope, ctx.projectDir, ctx.homeDir);
  const mcpPath = p.mcpPath as string;
  const hooksPath = p.hooksPath as string;
  const detected =
    ctx.scope === "project"
      ? existsSync(join(ctx.projectDir, ".agents", "hooks.json")) ||
        existsSync(join(ctx.projectDir, ".agents", "plugins"))
      : existsSync(join(ctx.homeDir, ".gemini", "config"));
  const mcp = inspectJsonMcp(mcpPath, "mcpServers");
  const hooks = inspectAntigravityHooks(hooksPath);
  const notes: string[] = [];
  if (mcp.note) notes.push(mcp.note);
  if (p.pluginManifestPath && mcp.registered && !existsSync(p.pluginManifestPath)) {
    notes.push(`Missing Antigravity plugin manifest at ${p.pluginManifestPath}`);
  }
  notes.push(...hooks.notes);
  return {
    provider: "antigravity",
    detected,
    mcpRegistered: mcp.registered,
    hookInstalled: hooks.installed,
    validPaths: mcp.validPaths && hooks.validPaths,
    duplicateHooks: hooks.duplicateHooks,
    notes,
  };
}

function validateOwnAntigravityHookSchema(own: Record<string, unknown>): {
  schemaErrors: string[];
  invalidPaths: string[];
} {
  const schemaErrors: string[] = [];
  const invalidPaths: string[] = [];

  for (const event of ANTIGRAVITY_MATCHER_EVENTS) {
    const entries = own[event];
    if (!Array.isArray(entries)) {
      schemaErrors.push(`${event} must be an array`);
      continue;
    }
    for (const entry of entries) {
      if (!isPlainObject(entry) || typeof entry.matcher !== "string" || !Array.isArray(entry.hooks)) {
        schemaErrors.push(`${event} entries must have matcher and hooks array`);
        continue;
      }
      for (const hook of entry.hooks) {
        if (!isPlainObject(hook) || typeof hook.command !== "string") {
          schemaErrors.push(`${event}.hooks entries must have command string`);
          continue;
        }
        if (isOwnedHookCommand(hook.command) && !isValidAbsoluteHookCommand(hook.command)) {
          invalidPaths.push(`${event}: ${hook.command}`);
        }
      }
    }
  }

  const stopEntries = own.Stop;
  if (!Array.isArray(stopEntries)) {
    schemaErrors.push("Stop must be an array");
  } else {
    for (const entry of stopEntries) {
      if (
        !isPlainObject(entry) ||
        typeof entry.command !== "string" ||
        entry.matcher !== undefined ||
        entry.hooks !== undefined
      ) {
        schemaErrors.push("Stop entries must be flat objects with command string");
        continue;
      }
      if (isOwnedHookCommand(entry.command) && !isValidAbsoluteHookCommand(entry.command)) {
        invalidPaths.push(`Stop: ${entry.command}`);
      }
    }
  }

  return { schemaErrors, invalidPaths };
}

function verifyAntigravity(ctx: VerificationContext): VerificationCheck[] {
  const p = resolveAntigravityPaths(ctx.scope, ctx.projectDir, ctx.homeDir);
  const mcpPath = p.mcpPath as string;
  const hooksPath = p.hooksPath as string;
  const checks: VerificationCheck[] = [];

  if (ctx.scope === "project" && p.pluginManifestPath && existsSync(p.pluginManifestPath)) {
    const manifest = readJsonObject(p.pluginManifestPath);
    if (!manifest.ok) {
      checks.push({
        id: "antigravity-plugin-invalid",
        status: "fail",
        message: `${p.pluginManifestPath}: ${manifest.reason}`,
        guidance: `Fix JSON syntax in ${p.pluginManifestPath}`,
        harness: "antigravity",
      });
    } else if (manifest.data.name !== SERVER_NAME) {
      checks.push({
        id: "antigravity-plugin-invalid",
        status: "fail",
        message: `Expected plugin manifest name "${SERVER_NAME}" in ${p.pluginManifestPath}`,
        guidance: `Set { "name": "${SERVER_NAME}" } in ${p.pluginManifestPath}`,
        harness: "antigravity",
      });
    } else {
      checks.push({
        id: "antigravity-plugin",
        status: "ok",
        message: `Antigravity plugin manifest valid at ${p.pluginManifestPath}`,
        harness: "antigravity",
      });
    }
  }

  if (existsSync(mcpPath)) {
    const parsedMcp = readJsonObject(mcpPath);
    if (!parsedMcp.ok) {
      checks.push({
        id: "antigravity-mcp-invalid",
        status: "fail",
        message: `${mcpPath}: ${parsedMcp.reason}`,
        guidance: `Fix JSON syntax in ${mcpPath}`,
        harness: "antigravity",
      });
    } else {
      const secrets = scanForHardcodedSecrets(parsedMcp.data);
      if (secrets.length > 0) {
        checks.push({
          id: "antigravity-mcp-secrets",
          status: "fail",
          message: `Hardcoded secret(s) detected in ${mcpPath}: ${secrets.join(", ")}`,
          guidance: "Replace hardcoded secrets with environment variable references",
          details: { file: mcpPath, paths: secrets },
          harness: "antigravity",
        });
      } else {
        const mcpInfo = inspectJsonMcp(mcpPath, "mcpServers");
        if (mcpInfo.registered && !mcpInfo.validPaths) {
          checks.push({
            id: "antigravity-mcp-paths",
            status: "fail",
            message: mcpInfo.note ?? `Invalid MCP executable or script path in ${mcpPath}`,
            guidance: "Re-run setup to regenerate valid absolute MCP paths",
            harness: "antigravity",
          });
        } else if (mcpInfo.registered) {
          checks.push({
            id: "antigravity-mcp",
            status: "ok",
            message: `Antigravity MCP config valid at ${mcpPath}`,
            harness: "antigravity",
          });
        }
      }
    }
  }

  if (existsSync(hooksPath)) {
    const parsedHooks = readJsonObject(hooksPath);
    if (!parsedHooks.ok) {
      checks.push({
        id: "antigravity-hooks-invalid",
        status: "fail",
        message: `${hooksPath}: ${parsedHooks.reason}`,
        guidance: `Fix JSON syntax in ${hooksPath}`,
        harness: "antigravity",
      });
    } else {
      const hookInfo = inspectAntigravityHooks(hooksPath);
      if (hookInfo.duplicateHooks) {
        checks.push({
          id: "antigravity-duplicate-hooks",
          status: "warn",
          message: hookInfo.notes.join("; "),
          guidance: `Keep only the "${SERVER_NAME}" hook key in ${hooksPath}`,
          harness: "antigravity",
        });
      }
      const own = parsedHooks.data[SERVER_NAME];
      if (own !== undefined) {
        if (!isPlainObject(own)) {
          checks.push({
            id: "antigravity-hooks-schema",
            status: "fail",
            message: `Top-level "${SERVER_NAME}" entry in ${hooksPath} must be an object`,
            guidance: "Re-run setup to regenerate Antigravity hooks",
            harness: "antigravity",
          });
        } else {
          const { schemaErrors, invalidPaths } = validateOwnAntigravityHookSchema(own);
          if (schemaErrors.length > 0) {
            checks.push({
              id: "antigravity-hooks-schema",
              status: "fail",
              message: `Invalid Antigravity hook schema in ${hooksPath}: ${schemaErrors.join("; ")}`,
              guidance: "Use matcher entries for PreToolUse/PostToolUse and flat entries for Stop",
              harness: "antigravity",
            });
          } else if (invalidPaths.length > 0 || !hookInfo.validPaths) {
            checks.push({
              id: "antigravity-hooks-paths",
              status: "fail",
              message: `Invalid Antigravity hook executable or script path in ${hooksPath}`,
              guidance: "Re-run setup to regenerate valid absolute hook paths",
              details: invalidPaths.length > 0 ? { invalidPaths } : undefined,
              harness: "antigravity",
            });
          } else if (!hookInfo.duplicateHooks) {
            checks.push({
              id: "antigravity-hooks",
              status: "ok",
              message: `Antigravity hooks valid at ${hooksPath}`,
              harness: "antigravity",
            });
          }
        }
      }
    }
  }

  return checks;
}

export const antigravityAdapter: HarnessAdapter = {
  id: "antigravity",
  concrete: true,
  eventSources: ["antigravity-hook"],
  envMarkers: [
    "ANTIGRAVITY_AGENT",
    "ANTIGRAVITY_CONVERSATION_ID",
    "ANTIGRAVITY_APP_DATA_DIR",
    "ANTIGRAVITY_PROJECT_ID",
    "ANTIGRAVITY_TRAJECTORY_ID",
    "ANTIGRAVITY_CLI",
    "AGY_HOME",
  ],
  projectMarkers: [".agents/hooks.json", ".agents/plugins"],
  userMarkers: [".gemini/config"],
  resolvePaths: resolveAntigravityPaths,
  install: antigravityInstall,
  inspect: antigravityInspect,
  verify: verifyAntigravity,
  normalizeHook: normalizeAntigravityHook,
  hookResponse: antigravityHookResponse,
};
