import { existsSync } from "node:fs";
import { join } from "node:path";
import type { InstallAction, InstallContext, ProviderStatus } from "../types";
import { wadPaths } from "../../wad/platform";
import {
  SERVER_NAME,
  inspectJsonMcp,
  installShimFile,
  installSkillDir,
  mergeMcpJsonFile,
  mergePiMcpConfig,
} from "../../install";

function piPaths(ctx: InstallContext) {
  const w = wadPaths(ctx.projectDir, "pi");
  const mcpPath =
    ctx.scope === "project"
      ? join(ctx.projectDir, ".pi", "mcp.json")
      : join(ctx.homeDir, ".pi", "agent", "mcp.json");
  const extensionPath =
    ctx.scope === "project"
      ? join(ctx.projectDir, ".pi", "extensions", "mcp-what-ai-do.ts")
      : join(ctx.homeDir, ".pi", "agent", "extensions", "mcp-what-ai-do.ts");
  const skillsDir =
    ctx.scope === "project" ? w.skillsDir : join(ctx.homeDir, ".agents", "skills");
  return { mcpPath, extensionPath, skillsDir };
}

export function piInstall(ctx: InstallContext): InstallAction[] {
  const p = piPaths(ctx);
  const bridgePath = join(ctx.packageRoot, "adapters", "pi-bridge.ts");
  const actions: InstallAction[] = [];

  if (ctx.remove) {
    actions.push(
      mergeMcpJsonFile(ctx, "pi", p.mcpPath, {}, "mcpServers"),
      installShimFile(ctx, "pi", "extension", p.extensionPath, bridgePath),
      installSkillDir(ctx, "pi", p.skillsDir),
    );
    return actions;
  }

  const merged = mergePiMcpConfig(
    {
      homeDir: ctx.homeDir,
      projectDir: ctx.projectDir,
      serverUrl: ctx.serverUrl,
      dryRun: ctx.dryRun,
      project: ctx.scope === "project",
      mcp: true,
      transport: "stdio",
    },
    {
      homeDir: ctx.homeDir,
      projectDir: ctx.projectDir,
      serverUrl: (ctx.serverUrl ?? "http://127.0.0.1:4317").replace(/\/+$/, ""),
      dryRun: ctx.dryRun,
    },
    "stdio",
  );
  actions.push({
    provider: "pi",
    target: merged.path,
    kind: "mcp",
    operation:
      merged.kind === "skip"
        ? merged.description.toLowerCase().includes("manually")
          ? "manual"
          : "skip"
        : merged.kind === "merge"
          ? "update"
          : "create",
    summary: merged.description,
  });
  actions.push(installShimFile(ctx, "pi", "extension", p.extensionPath, bridgePath));
  actions.push(installSkillDir(ctx, "pi", p.skillsDir));
  return actions;
}

export function piInspect(ctx: InstallContext): ProviderStatus {
  const p = piPaths(ctx);
  const detected =
    existsSync(join(ctx.projectDir, ".pi")) || existsSync(join(ctx.homeDir, ".pi"));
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
