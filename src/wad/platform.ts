import { existsSync } from "node:fs";
import { join } from "node:path";

export type WadPlatform = "pi" | "claude" | "opencode" | "codex" | "antigravity" | "generic";

export interface WadDetection {
  platform: WadPlatform;
  evidence: string[];
}

const ENV_MARKERS: Array<{ platform: WadPlatform; vars: string[] }> = [
  { platform: "pi", vars: ["PI_SESSION_ID", "PI_CODING_AGENT", "PI_PROVIDER"] },
  { platform: "claude", vars: ["CLAUDECODE", "CLAUDE_CODE_ENTRYPOINT", "CLAUDE_CODE_SSE_PORT"] },
  { platform: "opencode", vars: ["OPENCODE", "OPENCODE_BIN", "OPENCODE_SESSION"] },
  { platform: "codex", vars: ["CODEX_HOME", "CODEX_SANDBOX", "CODEX_THREAD_ID"] },
  {
    platform: "antigravity",
    vars: [
      "ANTIGRAVITY_AGENT",
      "ANTIGRAVITY_CONVERSATION_ID",
      "ANTIGRAVITY_APP_DATA_DIR",
      "ANTIGRAVITY_PROJECT_ID",
      "ANTIGRAVITY_TRAJECTORY_ID",
      "ANTIGRAVITY_CLI",
      "AGY_HOME",
    ],
  },
];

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

const DIR_MARKERS: Array<{ platform: WadPlatform; dir: string }> = [
  { platform: "pi", dir: ".pi" },
  { platform: "claude", dir: ".claude" },
  { platform: "opencode", dir: ".opencode" },
  { platform: "codex", dir: ".codex" },
];

export function detectWadPlatform(opts?: {
  env?: Record<string, string | undefined>;
  cwd?: string;
  exists?: (p: string) => boolean;
}): WadDetection {
  const env = opts?.env ?? process.env;
  const cwd = opts?.cwd ?? process.cwd();
  const exists = opts?.exists ?? ((p: string) => existsSync(p));

  for (const marker of ENV_MARKERS) {
    for (const name of marker.vars) {
      const value = env[name];
      if (typeof value === "string" && value.length > 0) {
        return { platform: marker.platform, evidence: [`env:${name}`] };
      }
    }
  }

  for (const marker of DIR_MARKERS) {
    if (exists(join(cwd, marker.dir))) {
      return { platform: marker.platform, evidence: [`dir:${marker.dir}`] };
    }
  }

  if (exists(join(cwd, ".agents"))) {
    return { platform: "generic", evidence: ["dir:.agents"] };
  }

  return { platform: "generic", evidence: ["default:generic"] };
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
      hooksPath = join(projectDir, ".opencode", "plugin", "wad-hooks.ts");
      notes.push("OpenCode usa comandos en .opencode/commands/wad y un plugin en .opencode/plugin/wad-hooks.ts.");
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
