import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import type { HarnessAdapter, HarnessPaths } from "../types";
import type { InstallAction, InstallContext, ProviderStatus } from "../../providers/types";
import { normalizeClaudeHook } from "../../providers/claude/normalize";
import type { VerificationCheck, VerificationContext } from "../../verification/types";
import { cliEntryPath, readJsonObject } from "../../infra/fs";
import { inspectJsonMcp, mergeMcpJsonFile } from "../../infra/codecs";
import { inspectHooksJson, mergeHooksJsonFile } from "../../infra/hooks-json";
import { installSkillDir } from "../../infra/skills";
import { scanForHardcodedSecrets } from "../../infra/secrets";

export const CLAUDE_EVENTS = [
  "PreToolUse",
  "PostToolUse",
  "PostToolUseFailure",
  "UserPromptSubmit",
  "SubagentStart",
  "SubagentStop",
  "Stop",
  "SessionEnd",
] as const;

export const CLAUDE_MATCHER_EVENTS = ["PreToolUse", "PostToolUse", "PostToolUseFailure"] as const;

function resolveClaudePaths(
  scope: "project" | "user",
  projectDir: string,
  homeDir: string = homedir(),
): HarnessPaths {
  const project = resolve(projectDir);
  const home = resolve(homeDir);
  const isProject = scope === "project";
  const baseDir = isProject ? join(project, ".claude") : join(home, ".claude");
  const mcpPath = isProject ? join(project, ".mcp.json") : join(home, ".claude.json");
  return {
    harness: "claude",
    scope,
    baseDir,
    mcpPath,
    pluginDir: null,
    pluginManifestPath: null,
    hooksPath: join(baseDir, "settings.json"),
    localHooksPath: join(baseDir, "settings.local.json"),
    skillsDir: join(baseDir, "skills"),
    agentsDir: join(baseDir, "agents"),
    commandsDir: join(baseDir, "commands", "wad"),
    extensionPath: null,
    notes: [
      "Claude usa comandos slash en .claude/commands/wad y hooks en .claude/settings.json.",
    ],
  };
}

export function claudeInstall(ctx: InstallContext): InstallAction[] {
  const p = resolveClaudePaths(ctx.scope, ctx.projectDir, ctx.homeDir);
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
  const p = resolveClaudePaths(ctx.scope, ctx.projectDir, ctx.homeDir);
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

function verifyClaude(ctx: VerificationContext): VerificationCheck[] {
  const p = resolveClaudePaths(ctx.scope, ctx.projectDir, ctx.homeDir);
  const mcpPath = p.mcpPath as string;
  const hooksPath = p.hooksPath as string;
  const localHooksPath = p.localHooksPath as string;
  const checks: VerificationCheck[] = [];

  let mcpClean = false;
  let mcpValidPaths = true;
  if (existsSync(mcpPath)) {
    const parsed = readJsonObject(mcpPath);
    if (!parsed.ok) {
      checks.push({
        id: "claude-mcp-invalid",
        status: "fail",
        message: `${mcpPath}: ${parsed.reason}`,
        guidance: `Fix JSON syntax in ${mcpPath}`,
        harness: "claude",
      });
    } else {
      const secrets = scanForHardcodedSecrets(parsed.data);
      if (secrets.length > 0) {
        checks.push({
          id: "claude-mcp-secrets",
          status: "fail",
          message: `Hardcoded secret(s) detected in ${mcpPath}: ${secrets.join(", ")}`,
          guidance: "Replace hardcoded secrets with environment variable references",
          details: { file: mcpPath, paths: secrets },
          harness: "claude",
        });
      } else {
        const mcpInfo = inspectJsonMcp(mcpPath, "mcpServers");
        mcpValidPaths = mcpInfo.validPaths;
        mcpClean = mcpInfo.validPaths;
        if (!mcpInfo.validPaths) {
          checks.push({
            id: "claude-mcp-paths",
            status: "fail",
            message: mcpInfo.note ?? `Invalid MCP executable or script path in ${mcpPath}`,
            guidance: "Re-run setup to regenerate valid absolute MCP paths",
            harness: "claude",
          });
        }
      }
    }
  }

  const hooks = inspectHooksJson(hooksPath, CLAUDE_EVENTS);
  const localHooks = inspectHooksJson(localHooksPath, CLAUDE_EVENTS);
  const hasDuplicates =
    hooks.duplicateHooks || localHooks.duplicateHooks || (hooks.installed && localHooks.installed);
  if (hasDuplicates) {
    checks.push({
      id: "claude-duplicate-hooks",
      status: "warn",
      message:
        hooks.installed && localHooks.installed
          ? `Hooks installed in both ${hooksPath} and ${localHooksPath}`
          : "Duplicate Claude hook entries detected",
      guidance: "Remove duplicate hook entries so each event is captured once",
      harness: "claude",
    });
  }

  if (existsSync(mcpPath) && mcpClean && mcpValidPaths && hooks.validPaths && localHooks.validPaths) {
    checks.push({
      id: "claude-config",
      status: "ok",
      message: `Claude configuration valid at ${mcpPath}`,
      harness: "claude",
    });
  }

  return checks;
}

export const claudeAdapter: HarnessAdapter = {
  id: "claude",
  concrete: true,
  eventSources: ["claude-hook", "claude-hook-child"],
  envMarkers: ["CLAUDECODE", "CLAUDE_CODE_ENTRYPOINT", "CLAUDE_CODE_SSE_PORT"],
  projectMarkers: [".claude", ".mcp.json"],
  userMarkers: [".claude", ".claude.json"],
  resolvePaths: resolveClaudePaths,
  install: claudeInstall,
  inspect: claudeInspect,
  verify: verifyClaude,
  normalizeHook: normalizeClaudeHook,
};
