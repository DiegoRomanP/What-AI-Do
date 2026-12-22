import { existsSync } from "node:fs";
import { join } from "node:path";
import type { InstallAction, InstallContext, ProviderStatus } from "../types";
import { resolveHarnessPaths } from "../../harness/registry";
import {
  SERVER_NAME,
  cliEntryPath,
  inspectJsonMcp,
  installShimFile,
  installSkillDir,
  mergeMcpJsonFile,
} from "../../install";

function piPaths(ctx: InstallContext) {
  const p = resolveHarnessPaths("pi", ctx.scope, ctx.projectDir, ctx.homeDir);
  if (!p.mcpPath || !p.extensionPath) {
    throw new Error("Pi harness paths are incomplete");
  }
  return { mcpPath: p.mcpPath, extensionPath: p.extensionPath, skillsDir: p.skillsDir };
}

function desiredPiMcp(ctx: InstallContext): Record<string, unknown> {
  const args = ["run", cliEntryPath(ctx.packageRoot), "--stdio"];
  if (ctx.scope === "project") {
    args.push("--db", join(ctx.projectDir, ".what-ai-do", "traces.db"));
  }
  return { command: ctx.bunPath, args };
}

export function piInstall(ctx: InstallContext): InstallAction[] {
  const p = piPaths(ctx);
  const bridgePath = join(ctx.packageRoot, "adapters", "pi-bridge.ts");
  return [
    mergeMcpJsonFile(ctx, "pi", p.mcpPath, desiredPiMcp(ctx), "mcpServers"),
    installShimFile(ctx, "pi", "extension", p.extensionPath, bridgePath),
    installSkillDir(ctx, "pi", p.skillsDir),
  ];
}

export function piInspect(ctx: InstallContext): ProviderStatus {
  const p = piPaths(ctx);
  const detected =
    ctx.scope === "project"
      ? existsSync(join(ctx.projectDir, ".pi"))
      : existsSync(join(ctx.homeDir, ".pi"));
  const mcp = inspectJsonMcp(p.mcpPath, "mcpServers");
  const hookInstalled = existsSync(p.extensionPath);
  const notes: string[] = [];
  if (mcp.note) notes.push(mcp.note);
  if (mcp.registered && !hookInstalled) {
    notes.push(`MCP ${SERVER_NAME} is registered but extension shim is missing at ${p.extensionPath}`);
  }
  return {
    provider: "pi",
    detected,
    mcpRegistered: mcp.registered,
    hookInstalled,
    validPaths: mcp.validPaths,
    duplicateHooks: false,
    notes,
  };
}
