import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import type { HarnessAdapter, HarnessPaths } from "../types";
import type { InstallAction, InstallContext, ProviderStatus } from "../../providers/types";
import type { VerificationCheck, VerificationContext } from "../../verification/types";
import { SERVER_NAME, cliEntryPath } from "../../infra/fs";

function resolveGenericPaths(
  scope: "project" | "user",
  projectDir: string,
  homeDir: string = homedir(),
): HarnessPaths {
  const project = resolve(projectDir);
  const home = resolve(homeDir);
  const isProject = scope === "project";
  return {
    harness: "generic",
    scope,
    baseDir: null,
    mcpPath: null,
    pluginDir: null,
    pluginManifestPath: null,
    hooksPath: null,
    localHooksPath: null,
    skillsDir: isProject ? join(project, ".agents", "skills") : join(home, ".agents", "skills"),
    agentsDir: null,
    commandsDir: null,
    extensionPath: null,
    notes: [
      "Plataforma genérica: solo se instalan skills en .agents/skills (sin agentes, comandos ni hooks nativos).",
    ],
  };
}

function genericInstall(ctx: InstallContext): InstallAction[] {
  const snippet = JSON.stringify(
    {
      mcpServers: {
        [SERVER_NAME]: {
          command: ctx.bunPath,
          args: ["run", cliEntryPath(ctx.packageRoot), "--stdio"],
        },
      },
    },
    null,
    2,
  );
  return [
    {
      provider: "generic",
      target: "manual",
      kind: "mcp",
      operation: "manual",
      summary: "Generic MCP client: register the server snippet and use log_* tools for capture",
      snippet,
    },
  ];
}

function genericInspect(ctx: InstallContext): ProviderStatus {
  const p = resolveGenericPaths(ctx.scope, ctx.projectDir, ctx.homeDir);
  return {
    provider: "generic",
    detected: existsSync(p.skillsDir),
    mcpRegistered: false,
    hookInstalled: false,
    validPaths: true,
    duplicateHooks: false,
    notes: p.notes,
  };
}

function verifyGeneric(ctx: VerificationContext): VerificationCheck[] {
  const p = resolveGenericPaths(ctx.scope, ctx.projectDir, ctx.homeDir);
  if (!existsSync(p.skillsDir)) return [];
  return [
    {
      id: "generic-skills",
      status: "ok",
      message: `Generic skills directory present at ${p.skillsDir}`,
      harness: "generic",
    },
  ];
}

export const genericAdapter: HarnessAdapter = {
  id: "generic",
  concrete: false,
  eventSources: [],
  envMarkers: [],
  projectMarkers: [],
  userMarkers: [],
  resolvePaths: resolveGenericPaths,
  install: genericInstall,
  inspect: genericInspect,
  verify: verifyGeneric,
};
