import { existsSync } from "node:fs";
import { join } from "node:path";
import type { InstallAction, InstallContext, ProviderStatus } from "../types";
import {
  cliEntryPath,
  inspectJsonMcp,
  installShimFile,
  installSkillDir,
  mergeMcpJsonFile,
} from "../../install";

function resolveOpencodeConfigPath(baseDir: string): string {
  const jsonc = join(baseDir, "opencode.jsonc");
  if (existsSync(jsonc)) return jsonc;
  return join(baseDir, "opencode.json");
}

function opencodePaths(ctx: InstallContext) {
  const configBase =
    ctx.scope === "project" ? ctx.projectDir : join(ctx.homeDir, ".config", "opencode");
  const pluginPath =
    ctx.scope === "project"
      ? join(ctx.projectDir, ".opencode", "plugins", "mcp-what-ai-do.ts")
      : join(ctx.homeDir, ".config", "opencode", "plugins", "mcp-what-ai-do.ts");
  const skillsDir =
    ctx.scope === "project"
      ? join(ctx.projectDir, ".agents", "skills")
      : join(ctx.homeDir, ".agents", "skills");
  return {
    configPath: resolveOpencodeConfigPath(configBase),
    pluginPath,
    skillsDir,
  };
}

export function opencodeInstall(ctx: InstallContext): InstallAction[] {
  const p = opencodePaths(ctx);
  const pluginSource = join(ctx.packageRoot, "adapters", "opencode-plugin.ts");
  const desiredMcp = {
    type: "local",
    command: [ctx.bunPath, "run", cliEntryPath(ctx.packageRoot), "--stdio"],
  };
  return [
    mergeMcpJsonFile(ctx, "opencode", p.configPath, desiredMcp, "mcp"),
    installShimFile(ctx, "opencode", "plugin", p.pluginPath, pluginSource),
    installSkillDir(ctx, "opencode", p.skillsDir),
  ];
}

export function opencodeInspect(ctx: InstallContext): ProviderStatus {
  const p = opencodePaths(ctx);
  const detected =
    existsSync(join(ctx.projectDir, ".opencode")) ||
    existsSync(join(ctx.homeDir, ".config", "opencode"));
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
