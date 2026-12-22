import { existsSync } from "node:fs";
import { join } from "node:path";
import type { InstallAction, InstallContext, ProviderStatus } from "../types";
import { resolveHarnessPaths } from "../../harness/registry";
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

export function claudeInstall(ctx: InstallContext): InstallAction[] {
  const p = resolveHarnessPaths("claude", ctx.scope, ctx.projectDir, ctx.homeDir);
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
  return [
    mergeMcpJsonFile(ctx, "claude", mcpPath, desiredMcp, "mcpServers"),
    mergeHooksJsonFile(ctx, "claude", hooksPath, CLAUDE_EVENTS, "claude-hook", {
      matcherEvents: CLAUDE_MATCHER_EVENTS,
    }),
    installSkillDir(ctx, "claude", p.skillsDir),
  ];
}

export function claudeInspect(ctx: InstallContext): ProviderStatus {
  const p = resolveHarnessPaths("claude", ctx.scope, ctx.projectDir, ctx.homeDir);
  const mcpPath = p.mcpPath as string;
  const hooksPath = p.hooksPath as string;
  const localHooksPath = p.localHooksPath as string;
  const detected =
    ctx.scope === "project"
      ? existsSync(join(ctx.projectDir, ".claude")) || existsSync(join(ctx.projectDir, ".mcp.json"))
      : existsSync(join(ctx.homeDir, ".claude")) || existsSync(join(ctx.homeDir, ".claude.json"));
  const mcp = inspectJsonMcp(mcpPath, "mcpServers");
  const hooks = inspectHooksJson(hooksPath, CLAUDE_EVENTS);
  const localHooks = inspectHooksJson(localHooksPath, CLAUDE_EVENTS);
  const duplicateHooks =
    hooks.duplicateHooks || localHooks.duplicateHooks || (hooks.installed && localHooks.installed);
  const notes: string[] = [];
  if (mcp.note) notes.push(mcp.note);
  if (hooks.note) notes.push(hooks.note);
  if (localHooks.note) notes.push(localHooks.note);
  if (hooks.installed && localHooks.installed) {
    notes.push(`Hooks installed in both ${hooksPath} and ${localHooksPath}`);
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
