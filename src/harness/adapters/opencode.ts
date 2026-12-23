import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { SERVER_NAME, cliEntryPath, readJsonObject } from "../../infra/fs";
import {
  inspectJsonMcp,
  inspectShimFile,
  installShimFile,
  mergeMcpJsonFile,
} from "../../infra/codecs";
import { scanForHardcodedSecrets, scanTextForSecrets } from "../../infra/secrets";
import { installSkillDir } from "../../infra/skills";
import { normalizeOpencodeHook } from "../../providers/opencode/normalize";
import type { InstallAction, InstallContext, ProviderStatus } from "../../providers/types";
import type { VerificationCheck, VerificationContext } from "../../verification/types";
import type { HarnessAdapter, HarnessPaths } from "../types";

function resolveOpencodeConfigPath(baseDir: string): string {
  const jsonc = join(baseDir, "opencode.jsonc");
  if (existsSync(jsonc)) return jsonc;
  return join(baseDir, "opencode.json");
}

function resolveOpencodePaths(
  scope: "project" | "user",
  projectDir: string,
  homeDir: string = homedir(),
): HarnessPaths {
  const project = resolve(projectDir);
  const home = resolve(homeDir);
  const isProject = scope === "project";
  const baseDir = isProject ? join(project, ".opencode") : join(home, ".config", "opencode");
  const configBase = isProject ? project : baseDir;
  return {
    harness: "opencode",
    scope,
    baseDir,
    mcpPath: resolveOpencodeConfigPath(configBase),
    pluginDir: join(baseDir, "plugins"),
    pluginManifestPath: null,
    hooksPath: join(baseDir, "plugins", "wad-hooks.ts"),
    localHooksPath: null,
    skillsDir: isProject ? join(project, ".agents", "skills") : join(home, ".agents", "skills"),
    agentsDir: join(baseDir, "agents"),
    commandsDir: join(baseDir, "commands", "wad"),
    extensionPath: join(baseDir, "plugins", "mcp-what-ai-do.ts"),
    notes: [
      "OpenCode usa comandos en .opencode/commands/wad y plugins en .opencode/plugins/.",
    ],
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
  const p = resolveOpencodePaths(ctx.scope, ctx.projectDir, ctx.homeDir);
  const pluginSource = join(ctx.packageRoot, "adapters", "opencode-plugin.ts");
  return [
    mergeMcpJsonFile(ctx, "opencode", p.mcpPath as string, desiredOpencodeMcp(ctx), "mcp"),
    installShimFile(ctx, "opencode", "plugin", p.extensionPath as string, pluginSource),
    installSkillDir(ctx, "opencode", p.skillsDir),
  ];
}

export function opencodeInspect(ctx: InstallContext): ProviderStatus {
  const p = resolveOpencodePaths(ctx.scope, ctx.projectDir, ctx.homeDir);
  const detected =
    ctx.scope === "project"
      ? existsSync(join(ctx.projectDir, ".opencode")) ||
        existsSync(join(ctx.projectDir, "opencode.json")) ||
        existsSync(join(ctx.projectDir, "opencode.jsonc"))
      : existsSync(join(ctx.homeDir, ".config", "opencode"));
  const mcp = inspectJsonMcp(p.mcpPath as string, "mcp");
  const hookInstalled = existsSync(p.extensionPath as string);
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

function verifyOpencode(ctx: VerificationContext): VerificationCheck[] {
  const checks: VerificationCheck[] = [];
  const p = resolveOpencodePaths(ctx.scope, ctx.projectDir, ctx.homeDir);
  const mcpPath = p.mcpPath as string;
  const pluginPath = p.extensionPath as string;
  let mcpRegistered = false;

  if (existsSync(mcpPath)) {
    if (mcpPath.endsWith(".jsonc")) {
      try {
        const raw = readFileSync(mcpPath, "utf8");
        const secretHits = scanTextForSecrets(raw);
        if (secretHits.length > 0) {
          checks.push({
            id: "opencode-config",
            status: "fail",
            message: `OpenCode config at ${mcpPath} contains potential hardcoded secret(s): ${secretHits.join(", ")}`,
            guidance: "Remove hardcoded secrets and reference environment variables instead.",
            harness: "opencode",
          });
        } else {
          checks.push({
            id: "opencode-config",
            status: "ok",
            message: `OpenCode JSONC config at ${mcpPath} passed secret scan (strict JSON parse skipped)`,
            harness: "opencode",
          });
        }
      } catch (error) {
        checks.push({
          id: "opencode-config",
          status: "warn",
          message: `OpenCode config at ${mcpPath} could not be read: ${error instanceof Error ? error.message : String(error)}`,
          harness: "opencode",
        });
      }
    } else {
      const parsed = readJsonObject(mcpPath);
      if (!parsed.ok) {
        checks.push({
          id: "opencode-config",
          status: "fail",
          message: `OpenCode config at ${mcpPath} is invalid: ${parsed.reason}`,
          guidance: "Fix the JSON syntax or regenerate with `bun run src/cli.ts install opencode`.",
          harness: "opencode",
        });
      } else {
        const secrets = scanForHardcodedSecrets(parsed.data);
        const mcp = inspectJsonMcp(mcpPath, "mcp");
        mcpRegistered = mcp.registered;
        if (secrets.length > 0) {
          checks.push({
            id: "opencode-config",
            status: "fail",
            message: `OpenCode config at ${mcpPath} contains hardcoded secret(s): ${secrets.join(", ")}`,
            guidance: "Remove plaintext secrets from opencode.json and use environment variables.",
            harness: "opencode",
          });
        } else if (mcp.registered && !mcp.validPaths) {
          checks.push({
            id: "opencode-config",
            status: "fail",
            message: `OpenCode config at ${mcpPath} registers ${SERVER_NAME} with invalid executable or script paths`,
            guidance: "Re-run `bun run src/cli.ts install opencode` to refresh the MCP entry.",
            harness: "opencode",
          });
        } else if (mcp.registered) {
          checks.push({
            id: "opencode-config",
            status: "ok",
            message: `OpenCode config at ${mcpPath} registers ${SERVER_NAME} with valid paths and no hardcoded secrets`,
            harness: "opencode",
          });
        } else {
          checks.push({
            id: "opencode-config",
            status: "warn",
            message: `OpenCode config at ${mcpPath} has no ${SERVER_NAME} entry`,
            guidance: "Run `bun run src/cli.ts install opencode` to register it.",
            harness: "opencode",
          });
        }
      }
    }
  }

  const pluginInfo = inspectShimFile(pluginPath);
  if (pluginInfo.exists) {
    if (pluginInfo.target && !existsSync(pluginInfo.target)) {
      checks.push({
        id: "opencode-plugin",
        status: "fail",
        message: `OpenCode plugin shim at ${pluginPath} points to missing target ${pluginInfo.target}`,
        guidance: "Re-run `bun run src/cli.ts install opencode` to regenerate the plugin shim.",
        harness: "opencode",
      });
    } else {
      checks.push({
        id: "opencode-plugin",
        status: "ok",
        message: `OpenCode plugin shim present at ${pluginPath}`,
        harness: "opencode",
      });
    }
  } else if (mcpRegistered) {
    checks.push({
      id: "opencode-plugin",
      status: "warn",
      message: `OpenCode MCP ${SERVER_NAME} is registered but plugin shim is missing at ${pluginPath}`,
      guidance: "Run `bun run src/cli.ts install opencode` to install the plugin shim.",
      harness: "opencode",
    });
  }

  return checks;
}

export const opencodeAdapter: HarnessAdapter = {
  id: "opencode",
  concrete: true,
  eventSources: ["opencode-plugin"],
  envMarkers: ["OPENCODE", "OPENCODE_BIN", "OPENCODE_SESSION"],
  projectMarkers: [".opencode", "opencode.json", "opencode.jsonc"],
  userMarkers: [".config/opencode"],
  resolvePaths: resolveOpencodePaths,
  install: opencodeInstall,
  inspect: opencodeInspect,
  verify: verifyOpencode,
  normalizeHook: normalizeOpencodeHook,
};
