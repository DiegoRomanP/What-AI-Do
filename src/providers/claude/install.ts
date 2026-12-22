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

const CLAUDE_EVENTS = [
  "PreToolUse",
  "PostToolUse",
  "PostToolUseFailure",
  "UserPromptSubmit",
  "SubagentStart",
  "SubagentStop",
  "Stop",
  "SessionEnd",
] as const;

const CLAUDE_MATCHER_EVENTS = ["PreToolUse", "PostToolUse", "PostToolUseFailure"] as const;

function claudePaths(ctx: InstallContext) {
  const baseDir =
    ctx.scope === "project" ? join(ctx.projectDir, ".claude") : join(ctx.homeDir, ".claude");
  const mcpPath =
    ctx.scope === "project" ? join(ctx.projectDir, ".mcp.json") : join(ctx.homeDir, ".claude.json");
  return {
    baseDir,
    mcpPath,
    hooksPath: join(baseDir, "settings.json"),
    localHooksPath: join(baseDir, "settings.local.json"),
    skillsDir: join(baseDir, "skills"),
  };
}

export function claudeInstall(ctx: InstallContext): InstallAction[] {
  const p = claudePaths(ctx);
  const desiredMcp = {
    command: ctx.bunPath,
    args: ["run", cliEntryPath(ctx.packageRoot), "--stdio"],
  };
  return [
    mergeMcpJsonFile(ctx, "claude", p.mcpPath, desiredMcp, "mcpServers"),
    mergeHooksJsonFile(ctx, "claude", p.hooksPath, CLAUDE_EVENTS, "claude-hook", {
      matcherEvents: CLAUDE_MATCHER_EVENTS,
    }),
    installSkillDir(ctx, "claude", p.skillsDir),
  ];
}

export function claudeInspect(ctx: InstallContext): ProviderStatus {
  const p = claudePaths(ctx);
  const detected =
    existsSync(join(ctx.projectDir, ".claude")) ||
    existsSync(join(ctx.homeDir, ".claude")) ||
    existsSync(join(ctx.homeDir, ".claude.json"));
  const mcp = inspectJsonMcp(p.mcpPath, "mcpServers");
  const hooks = inspectHooksJson(p.hooksPath, CLAUDE_EVENTS);
  const localHooks = inspectHooksJson(p.localHooksPath, CLAUDE_EVENTS);
  const duplicateHooks =
    hooks.duplicateHooks || localHooks.duplicateHooks || (hooks.installed && localHooks.installed);
  const notes: string[] = [];
  if (mcp.note) notes.push(mcp.note);
  if (hooks.note) notes.push(hooks.note);
  if (localHooks.note) notes.push(localHooks.note);
  if (hooks.installed && localHooks.installed) {
    notes.push(`Hooks installed in both ${p.hooksPath} and ${p.localHooksPath}`);
  }
  return {
    provider: "claude",
    detected,
    mcpRegistered: mcp.registered,
    hookInstalled: hooks.installed || localHooks.installed,
    validPaths: mcp.validPaths && hooks.validPaths && localHooks.validPaths,
    duplicateHooks,
    notes,
  };
}
