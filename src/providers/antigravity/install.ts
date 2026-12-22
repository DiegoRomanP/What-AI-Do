import { existsSync, readdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import type { InstallAction, InstallContext, ProviderStatus } from "../types";
import { resolveHarnessPaths } from "../../harness/registry";
import {
  SERVER_NAME,
  atomicWriteFile,
  canonicalJson,
  cliEntryPath,
  hookCliPath,
  inspectJsonMcp,
  installSkillDir,
  isOwnedHookCommand,
  isValidAbsoluteHookCommand,
  mergeMcpJsonFile,
  readJsonObject,
} from "../../install";

const ANTIGRAVITY_EVENTS = ["PreToolUse", "PostToolUse", "Stop"] as const;

function shellQuote(value: string): string {
  return `"${value.replace(/(["\\$`])/g, "\\$1")}"`;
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

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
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
  const snippet = JSON.stringify({ [SERVER_NAME]: desired }, null, 2);

  const parsed = readJsonObject(hooksPath);
  if (!parsed.ok) {
    return {
      provider: "antigravity",
      target: hooksPath,
      kind: "hook",
      operation: "manual",
      summary: `${parsed.reason}; add hooks manually to ${hooksPath}`,
      snippet,
    };
  }

  if (ctx.remove) {
    if (!(SERVER_NAME in parsed.data)) {
      return {
        provider: "antigravity",
        target: hooksPath,
        kind: "hook",
        operation: "skip",
        summary: `No ${SERVER_NAME} hooks found in ${hooksPath}`,
      };
    }
    const next = { ...parsed.data };
    delete next[SERVER_NAME];
    if (!ctx.dryRun) {
      atomicWriteFile(hooksPath, `${JSON.stringify(next, null, 2)}\n`, true);
    }
    return {
      provider: "antigravity",
      target: hooksPath,
      kind: "hook",
      operation: "remove",
      summary: `Removed ${SERVER_NAME} hooks from ${hooksPath}`,
    };
  }

  if (
    SERVER_NAME in parsed.data &&
    canonicalJson(parsed.data[SERVER_NAME]) === canonicalJson(desired)
  ) {
    return {
      provider: "antigravity",
      target: hooksPath,
      kind: "hook",
      operation: "skip",
      summary: `Hooks already up to date in ${hooksPath}`,
    };
  }

  const next = { ...parsed.data, [SERVER_NAME]: desired };
  if (!ctx.dryRun) {
    atomicWriteFile(hooksPath, `${JSON.stringify(next, null, 2)}\n`, parsed.existed);
  }
  return {
    provider: "antigravity",
    target: hooksPath,
    kind: "hook",
    operation: parsed.existed ? "update" : "create",
    summary: `Configured Antigravity native hooks in ${hooksPath}`,
  };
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
  const p = resolveHarnessPaths("antigravity", ctx.scope, ctx.projectDir, ctx.homeDir);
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
  const p = resolveHarnessPaths("antigravity", ctx.scope, ctx.projectDir, ctx.homeDir);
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
