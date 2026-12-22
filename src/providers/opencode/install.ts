import { existsSync } from "node:fs";
import { join } from "node:path";
import type { InstallAction, InstallContext, ProviderStatus } from "../types";
import { resolveHarnessPaths } from "../../harness/registry";
import {
  cliEntryPath,
  inspectJsonMcp,
  installShimFile,
  installSkillDir,
  mergeMcpJsonFile,
} from "../../install";

function opencodePaths(ctx: InstallContext) {
  const p = resolveHarnessPaths("opencode", ctx.scope, ctx.projectDir, ctx.homeDir);
  if (!p.mcpPath || !p.extensionPath) {
    throw new Error("OpenCode harness paths are incomplete");
  }
  return {
    configPath: p.mcpPath,
    pluginPath: p.extensionPath,
    skillsDir: p.skillsDir,
  };
}

function desiredOpencodeMcp(ctx: InstallContext): Record<string, unknown> {
  const command = [ctx.bunPath, "run", cliEntryPath(ctx.packageRoot), "--stdio"];
  if (ctx.scope === "project") {
    command.push("--db", join(ctx.projectDir, ".what-ai-do", "traces.db"));
  }
  return { type: "local", command };
}

export function opencodeInstall(ctx: InstallContext): InstallAction[] {
  const p = opencodePaths(ctx);
  const pluginSource = join(ctx.packageRoot, "adapters", "opencode-plugin.ts");
  return [
    mergeMcpJsonFile(ctx, "opencode", p.configPath, desiredOpencodeMcp(ctx), "mcp"),
    installShimFile(ctx, "opencode", "plugin", p.pluginPath, pluginSource),
    installSkillDir(ctx, "opencode", p.skillsDir),
  ];
}

export function opencodeInspect(ctx: InstallContext): ProviderStatus {
  const p = opencodePaths(ctx);
  const detected =
    ctx.scope === "project"
      ? existsSync(join(ctx.projectDir, ".opencode")) ||
        existsSync(join(ctx.projectDir, "opencode.json")) ||
        existsSync(join(ctx.projectDir, "opencode.jsonc"))
      : existsSync(join(ctx.homeDir, ".config", "opencode"));
  const mcp = inspectJsonMcp(p.configPath, "mcp");
  const hookInstalled = existsSync(p.pluginPath);
  const notes: string[] = [];
  if (mcp.note) notes.push(mcp.note);
  return {
    provider: "opencode",
    detected,
    mcpRegistered: mcp.registered,
    hookInstalled,
    validPaths: mcp.validPaths,
    duplicateHooks: false,
    notes,
  };
}
