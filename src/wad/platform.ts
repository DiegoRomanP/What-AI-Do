import { existsSync } from "node:fs";
import { join } from "node:path";
import { detectHarness } from "../harness/detect";

export type WadPlatform = "pi" | "claude" | "opencode" | "codex" | "antigravity" | "generic";

export interface WadDetection {
  platform: WadPlatform;
  evidence: string[];
}

const SOURCE_TO_PLATFORM: Partial<Record<string, WadPlatform>> = {
  "antigravity-hook": "antigravity",
  "claude-hook": "claude",
  "claude-hook-child": "claude",
  "codex-hook": "codex",
  "opencode-plugin": "opencode",
  "pi-bridge": "pi",
  "pi-bridge-child": "pi",
};

export function platformFromSession(
  session: { agentName?: string },
  events?: Array<{ source?: string }>,
): WadPlatform | undefined {
  if (events) {
    const inferred = new Set<WadPlatform>();
    for (const event of events) {
      const mapped = event.source ? SOURCE_TO_PLATFORM[event.source] : undefined;
      if (mapped) inferred.add(mapped);
    }
    if (inferred.size === 1) return inferred.values().next().value;
  }
  const agent = session.agentName?.trim().toLowerCase() ?? "";
  if (agent.startsWith("antigravity")) return "antigravity";
  if (agent.startsWith("claude")) return "claude";
  if (agent.startsWith("codex")) return "codex";
  if (agent.startsWith("opencode")) return "opencode";
  if (agent === "pi" || agent.startsWith("pi-")) return "pi";
  return undefined;
}

export function detectWadPlatform(opts?: {
  env?: Record<string, string | undefined>;
  cwd?: string;
  exists?: (p: string) => boolean;
}): WadDetection {
  const detection = detectHarness(opts);
  const evidence = detection.evidence.map((entry) =>
    entry.startsWith("project:") ? `dir:${entry.slice("project:".length)}` : entry,
  );
  return { platform: detection.harness, evidence };
}

export interface WadPaths {
  platform: WadPlatform;
  skillsDir: string;
  agentsDir: string | null;
  commandsDir: string | null;
  hooksPath: string | null;
  piExtensionPath: string | null;
  supportsAgents: boolean;
  supportsCommands: boolean;
  supportsHooks: boolean;
  notes: string[];
}

export function wadPaths(projectDir: string, platform: WadPlatform): WadPaths {
  const skillsDir = join(projectDir, ".agents", "skills");
  const notes: string[] = [];

  let agentsDir: string | null = null;
  let commandsDir: string | null = null;
  let hooksPath: string | null = null;
  let piExtensionPath: string | null = null;

  switch (platform) {
    case "pi":
      agentsDir = join(projectDir, ".pi", "agents");
      commandsDir = null;
      piExtensionPath = join(projectDir, ".pi", "extensions", "wad-commands.ts");
      hooksPath = join(projectDir, ".pi", "extensions", "wad-hooks.ts");
      notes.push("Pi usa una extensión para exponer /wad:improve y /wad:review.");
      notes.push("Los hooks de Pi se registran mediante una extensión en .pi/extensions/wad-hooks.ts.");
      break;
    case "claude":
      agentsDir = join(projectDir, ".claude", "agents");
      commandsDir = join(projectDir, ".claude", "commands", "wad");
      hooksPath = join(projectDir, ".claude", "settings.json");
      notes.push("Claude usa comandos slash en .claude/commands/wad y hooks en .claude/settings.json.");
      break;
    case "opencode":
      agentsDir = join(projectDir, ".opencode", "agents");
      commandsDir = join(projectDir, ".opencode", "commands", "wad");
      hooksPath = join(projectDir, ".opencode", "plugins", "wad-hooks.ts");
      notes.push("OpenCode usa comandos en .opencode/commands/wad y un plugin en .opencode/plugins/wad-hooks.ts.");
      break;
    case "codex":
      agentsDir = join(projectDir, ".codex", "agents");
      commandsDir = join(projectDir, ".codex", "prompts", "wad");
      hooksPath = join(projectDir, ".codex", "hooks", "wad-hook.ts");
      notes.push("Codex usa prompts en .codex/prompts/wad; el cableado de hooks es experimental.");
      break;
    case "antigravity":
      agentsDir = null;
      commandsDir = null;
      hooksPath = join(projectDir, ".agents", "hooks.json");
      notes.push("Antigravity usa hooks en .agents/hooks.json y skills en .agents/skills.");
      break;
    case "generic":
      notes.push("Plataforma genérica: solo se instalan skills en .agents/skills (sin agentes, comandos ni hooks nativos).");
      break;
    default: {
      const unsupported: never = platform;
      throw new Error(`Plataforma WAD no soportada: ${String(unsupported)}`);
    }
  }

  return {
    platform,
    skillsDir,
    agentsDir,
    commandsDir,
    hooksPath,
    piExtensionPath,
    supportsAgents: agentsDir !== null,
    supportsCommands: commandsDir !== null,
    supportsHooks: hooksPath !== null,
    notes,
  };
}
