import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { SERVER_NAME, cliEntryPath } from "../../infra/fs";
import { TomlConfigCodec } from "../../infra/codecs";
import { inspectHooksJson, mergeHooksJsonFile } from "../../infra/hooks-json";
import { scanTextForSecrets } from "../../infra/secrets";
import { installSkillDir } from "../../infra/skills";
import { normalizeCodexHook } from "../../providers/codex/normalize";
import type { InstallAction, InstallContext, ProviderStatus } from "../../providers/types";
import type { VerificationCheck, VerificationContext } from "../../verification/types";
import type { HarnessAdapter, HarnessPaths } from "../types";

const CODEX_EVENTS = ["PreToolUse", "PostToolUse", "UserPromptSubmit", "SessionEnd"] as const;

function codexSectionHeader(): string {
  return `[mcp_servers.${SERVER_NAME}]`;
}

function resolveCodexPaths(
  scope: "project" | "user",
  projectDir: string,
  homeDir: string = homedir(),
): HarnessPaths {
  const project = resolve(projectDir);
  const home = resolve(homeDir);
  const isProject = scope === "project";
  const baseDir = isProject ? join(project, ".codex") : join(home, ".codex");
  return {
    harness: "codex",
    scope,
    baseDir,
    mcpPath: join(baseDir, "config.toml"),
    pluginDir: null,
    pluginManifestPath: null,
    hooksPath: join(baseDir, "hooks.json"),
    localHooksPath: null,
    skillsDir: isProject ? join(project, ".agents", "skills") : join(home, ".agents", "skills"),
    agentsDir: join(baseDir, "agents"),
    commandsDir: join(baseDir, "prompts", "wad"),
    extensionPath: null,
    notes: [
      "Codex usa prompts en .codex/prompts/wad y hooks en .codex/hooks.json.",
    ],
  };
}

function buildCodexTomlSection(ctx: InstallContext): string {
  const rawArgs = ["run", cliEntryPath(ctx.packageRoot), "--stdio"];
  if (ctx.scope === "project") {
    rawArgs.push("--db", join(ctx.projectDir, ".what-ai-do", "traces.db"));
  }
  const args = rawArgs.map(TomlConfigCodec.tomlString).join(", ");
  return `${codexSectionHeader()}\ncommand = ${TomlConfigCodec.tomlString(ctx.bunPath)}\nargs = [${args}]\n`;
}

export function codexInstall(ctx: InstallContext): InstallAction[] {
  const p = resolveCodexPaths(ctx.scope, ctx.projectDir, ctx.homeDir);
  const header = codexSectionHeader();
  const section = buildCodexTomlSection(ctx);
  return [
    TomlConfigCodec.upsertSection(ctx, "codex", p.mcpPath as string, header, section),
    mergeHooksJsonFile(ctx, "codex", p.hooksPath as string, CODEX_EVENTS, "codex-hook", {
      extraNote: "approve hooks inside Codex with /hooks",
    }),
    installSkillDir(ctx, "codex", p.skillsDir),
  ];
}

export function codexInspect(ctx: InstallContext): ProviderStatus {
  const p = resolveCodexPaths(ctx.scope, ctx.projectDir, ctx.homeDir);
  const detected =
    ctx.scope === "project"
      ? existsSync(join(ctx.projectDir, ".codex"))
      : existsSync(join(ctx.homeDir, ".codex"));
  const mcp = TomlConfigCodec.inspectSection(p.mcpPath as string, codexSectionHeader());
  const hooks = inspectHooksJson(p.hooksPath as string, CODEX_EVENTS);
  const notes: string[] = [];
  if (mcp.note) notes.push(mcp.note);
  if (hooks.note) notes.push(hooks.note);
  if (hooks.installed) notes.push("Remember to approve Codex hooks with /hooks.");
  return {
    provider: "codex",
    detected,
    mcpRegistered: mcp.registered,
    hookInstalled: hooks.installed,
    validPaths: mcp.validPaths && hooks.validPaths,
    duplicateHooks: hooks.duplicateHooks,
    notes,
  };
}

function verifyCodex(ctx: VerificationContext): VerificationCheck[] {
  const checks: VerificationCheck[] = [];
  const p = resolveCodexPaths(ctx.scope, ctx.projectDir, ctx.homeDir);
  const configPath = p.mcpPath as string;
  const hooksPath = p.hooksPath as string;
  const hooksExist = existsSync(hooksPath);

  if (existsSync(configPath)) {
    let raw: string | null = null;
    try {
      raw = readFileSync(configPath, "utf8");
    } catch (error) {
      checks.push({
        id: "codex-config",
        status: "fail",
        message: `Codex config at ${configPath} could not be read: ${error instanceof Error ? error.message : String(error)}`,
        harness: "codex",
      });
    }

    if (raw !== null) {
      const mcp = TomlConfigCodec.inspectSection(configPath, codexSectionHeader());
      const secretHits = scanTextForSecrets(raw);
      if (secretHits.length > 0) {
        checks.push({
          id: "codex-config",
          status: "fail",
          message: `Codex config at ${configPath} contains potential hardcoded secret(s): ${secretHits.join(", ")}`,
          guidance: "Remove hardcoded secrets from config.toml and use environment variables.",
          harness: "codex",
        });
      } else if (mcp.registered && !mcp.validPaths) {
        checks.push({
          id: "codex-config",
          status: "fail",
          message: `Codex config at ${configPath} registers ${codexSectionHeader()} with invalid executable or script paths`,
          guidance: "Re-run `bun run src/cli.ts install codex` to refresh the MCP section.",
          harness: "codex",
        });
      } else if (mcp.registered) {
        checks.push({
          id: "codex-config",
          status: "ok",
          message: `Codex config at ${configPath} registers ${codexSectionHeader()} with valid paths and no hardcoded secrets`,
          harness: "codex",
        });
      } else {
        checks.push({
          id: "codex-config",
          status: "warn",
          message: `Codex config at ${configPath} has no ${codexSectionHeader()} section`,
          guidance: "Run `bun run src/cli.ts install codex` to add it.",
          harness: "codex",
        });
      }

      if (/^\s*\[hooks\]\s*$/m.test(raw) && hooksExist) {
        checks.push({
          id: "codex-inline-hooks-conflict",
          status: "warn",
          message: `Codex config at ${configPath} defines inline [hooks] alongside ${hooksPath}`,
          guidance: "Keep hooks exclusively in hooks.json to avoid duplicate hook execution.",
          harness: "codex",
        });
      }
    }
  }

  if (hooksExist) {
    const hooks = inspectHooksJson(hooksPath, CODEX_EVENTS);
    if (hooks.note || !hooks.validPaths) {
      checks.push({
        id: "codex-hooks",
        status: "fail",
        message: hooks.note ?? `Codex hooks at ${hooksPath} contain invalid command paths`,
        guidance: "Re-run `bun run src/cli.ts install codex` to repair hooks.json.",
        harness: "codex",
      });
    } else if (hooks.duplicateHooks) {
      checks.push({
        id: "codex-hooks",
        status: "warn",
        message: `Codex hooks at ${hooksPath} contain duplicate ${SERVER_NAME} hook entries`,
        guidance: "Re-run `bun run src/cli.ts install codex` to deduplicate hook entries.",
        harness: "codex",
      });
    } else if (hooks.installed) {
      checks.push({
        id: "codex-hooks",
        status: "ok",
        message: `Codex hooks at ${hooksPath} are configured with valid paths`,
        harness: "codex",
      });
    } else {
      checks.push({
        id: "codex-hooks",
        status: "warn",
        message: `Codex hooks at ${hooksPath} have no ${SERVER_NAME} entries`,
        guidance: "Run `bun run src/cli.ts install codex` to add them.",
        harness: "codex",
      });
    }
  }

  return checks;
}

export const codexAdapter: HarnessAdapter = {
  id: "codex",
  concrete: true,
  eventSources: ["codex-hook"],
  envMarkers: ["CODEX_HOME", "CODEX_SANDBOX", "CODEX_THREAD_ID"],
  projectMarkers: [".codex"],
  userMarkers: [".codex"],
  resolvePaths: resolveCodexPaths,
  install: codexInstall,
  inspect: codexInspect,
  verify: verifyCodex,
  normalizeHook: normalizeCodexHook,
};
