import { existsSync } from "node:fs";
import { join } from "node:path";
import type { InstallAction, InstallContext, ProviderStatus } from "../types";
import {
  cliEntryPath,
  inspectHooksJson,
  inspectJsonMcp,
  installSkillDir,
  mergeHooksJsonFile,
  mergeMcpJsonFile,
} from "../../install";

const ANTIGRAVITY_EVENTS = ["PreToolUse", "PostToolUse", "UserPromptSubmit", "SessionEnd"] as const;

function antigravityPaths(ctx: InstallContext) {
  const baseDir =
    ctx.scope === "project"
      ? join(ctx.projectDir, ".agents")
      : join(ctx.homeDir, ".gemini", "config");
  const skillsDir =
    ctx.scope === "project"
      ? join(ctx.projectDir, ".agents", "skills")
      : join(ctx.homeDir, ".agents", "skills");
  return {
    baseDir,
    mcpPath: join(baseDir, "mcp_config.json"),
    hooksPath: join(baseDir, "hooks.json"),
    skillsDir,
  };
}

export function antigravityInstall(ctx: InstallContext): InstallAction[] {
  const p = antigravityPaths(ctx);
  const desiredMcp = {
    command: ctx.bunPath,
    args: ["run", cliEntryPath(ctx.packageRoot), "--stdio"],
  };
  return [
    mergeMcpJsonFile(ctx, "antigravity", p.mcpPath, desiredMcp, "mcpServers"),
    mergeHooksJsonFile(ctx, "antigravity", p.hooksPath, ANTIGRAVITY_EVENTS, "antigravity-hook"),
    installSkillDir(ctx, "antigravity", p.skillsDir),
  ];
}

export function antigravityInspect(ctx: InstallContext): ProviderStatus {
  const p = antigravityPaths(ctx);
  const detected =
    existsSync(join(ctx.homeDir, ".gemini", "config")) ||
    existsSync(join(ctx.projectDir, ".agents"));
  const mcp = inspectJsonMcp(p.mcpPath, "mcpServers");
  const hooks = inspectHooksJson(p.hooksPath, ANTIGRAVITY_EVENTS);
  const notes: string[] = [];
  if (mcp.note) notes.push(mcp.note);
  if (hooks.note) notes.push(hooks.note);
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
