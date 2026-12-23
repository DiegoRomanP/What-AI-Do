import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import type { ConcreteHarnessId, HarnessAdapter, HarnessId, HarnessPaths } from "./types";

export const CONCRETE_HARNESS_IDS: readonly ConcreteHarnessId[] = [
  "claude",
  "codex",
  "antigravity",
  "pi",
  "opencode",
];

export const HARNESS_IDS: readonly HarnessId[] = [
  ...CONCRETE_HARNESS_IDS,
  "generic",
];

const harnessAdapters = new Map<HarnessId, HarnessAdapter>();

export function registerHarness(adapter: HarnessAdapter): void {
  harnessAdapters.set(adapter.id, adapter);
}

export function getHarness(id: HarnessId): HarnessAdapter | undefined {
  return harnessAdapters.get(id);
}

export function listHarnesses(): HarnessAdapter[] {
  return Array.from(harnessAdapters.values());
}

export function listConcreteHarnesses(): HarnessAdapter[] {
  return listHarnesses().filter((adapter) => adapter.concrete);
}

export function resolveHarnessBySource(source: string): HarnessId | undefined {
  for (const adapter of harnessAdapters.values()) {
    if ((adapter.eventSources as readonly string[]).includes(source)) {
      return adapter.id;
    }
  }
  return DEFAULT_SOURCE_MAP[source];
}

const DEFAULT_SOURCE_MAP: Partial<Record<string, HarnessId>> = {
  "antigravity-hook": "antigravity",
  "claude-hook": "claude",
  "claude-hook-child": "claude",
  "codex-hook": "codex",
  "opencode-plugin": "opencode",
  "pi-extension": "pi",
  "pi-bridge": "pi",
  "pi-bridge-child": "pi",
};

export function isConcreteHarnessId(value: string): value is ConcreteHarnessId {
  return (CONCRETE_HARNESS_IDS as readonly string[]).includes(value);
}

export const isProviderId = isConcreteHarnessId;

export function isHarnessId(value: string): value is HarnessId {
  return (HARNESS_IDS as readonly string[]).includes(value);
}

function resolveOpencodeConfigPath(baseDir: string): string {
  const jsonc = join(baseDir, "opencode.jsonc");
  if (existsSync(jsonc)) return jsonc;
  return join(baseDir, "opencode.json");
}

function resolveFallbackHarnessPaths(
  harness: HarnessId,
  scope: "project" | "user",
  projectDir: string,
  homeDir: string = homedir(),
): HarnessPaths {
  const project = resolve(projectDir);
  const home = resolve(homeDir);
  const isProject = scope === "project";

  switch (harness) {
    case "claude": {
      const baseDir = isProject ? join(project, ".claude") : join(home, ".claude");
      const mcpPath = isProject ? join(project, ".mcp.json") : join(home, ".claude.json");
      return {
        harness,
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
    case "antigravity": {
      const baseDir = isProject ? join(project, ".agents") : join(home, ".gemini", "config");
      const pluginDir = isProject ? join(baseDir, "plugins", "what-ai-do") : null;
      const mcpPath = isProject
        ? join(pluginDir as string, "mcp_config.json")
        : join(baseDir, "mcp_config.json");
      return {
        harness,
        scope,
        baseDir,
        mcpPath,
        pluginDir,
        pluginManifestPath: pluginDir ? join(pluginDir, "plugin.json") : null,
        hooksPath: join(baseDir, "hooks.json"),
        localHooksPath: null,
        skillsDir: isProject ? join(project, ".agents", "skills") : join(home, ".agents", "skills"),
        agentsDir: null,
        commandsDir: null,
        extensionPath: null,
        notes: [
          "Antigravity usa hooks en .agents/hooks.json y plugin MCP en .agents/plugins/what-ai-do (project) o ~/.gemini/config/mcp_config.json (user).",
        ],
      };
    }
    case "pi": {
      const baseDir = isProject ? join(project, ".pi") : join(home, ".pi", "agent");
      return {
        harness,
        scope,
        baseDir,
        mcpPath: join(baseDir, "mcp.json"),
        pluginDir: null,
        pluginManifestPath: null,
        hooksPath: join(baseDir, "extensions", "wad-hooks.ts"),
        localHooksPath: null,
        skillsDir: isProject ? join(project, ".agents", "skills") : join(home, ".agents", "skills"),
        agentsDir: join(baseDir, "agents"),
        commandsDir: null,
        extensionPath: join(baseDir, "extensions", "mcp-what-ai-do.ts"),
        notes: [
          "Pi usa una extensión para exponer /wad:improve, /wad:review y /wad:doctor.",
          "Los hooks de Pi se registran mediante una extensión en .pi/extensions/wad-hooks.ts.",
        ],
      };
    }
    case "opencode": {
      const baseDir = isProject ? join(project, ".opencode") : join(home, ".config", "opencode");
      const configBase = isProject ? project : baseDir;
      return {
        harness,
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
    case "codex": {
      const baseDir = isProject ? join(project, ".codex") : join(home, ".codex");
      return {
        harness,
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
    case "generic": {
      return {
        harness,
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
  }
}

export function resolveHarnessPaths(
  harness: HarnessId,
  scope: "project" | "user",
  projectDir: string,
  homeDir: string = homedir(),
): HarnessPaths {
  const registered = harnessAdapters.get(harness);
  if (registered) {
    return registered.resolvePaths(scope, projectDir, homeDir);
  }
  return resolveFallbackHarnessPaths(harness, scope, projectDir, homeDir);
}
