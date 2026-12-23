import { join } from "node:path";
import { detectHarness } from "../harness/detect";
import { resolveHarnessBySource, resolveHarnessPaths } from "../harness/registry";

export type WadPlatform = "pi" | "claude" | "opencode" | "codex" | "antigravity" | "generic";

export interface WadDetection {
  platform: WadPlatform;
  evidence: string[];
}

export function platformFromSession(
  session: { agentName?: string },
  events?: Array<{ source?: string }>,
): WadPlatform | undefined {
  if (events) {
    const inferred = new Set<WadPlatform>();
    for (const event of events) {
      const mapped = event.source ? resolveHarnessBySource(event.source) : undefined;
      if (mapped && mapped !== "generic") inferred.add(mapped);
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
  const resolved = resolveHarnessPaths(platform, "project", projectDir);
  const skillsDir = join(projectDir, ".agents", "skills");
  const hooksPath =
    platform === "codex" && resolved.baseDir
      ? join(resolved.baseDir, "hooks", "wad-hook.ts")
      : resolved.hooksPath;
  const piExtensionPath =
    platform === "pi" && resolved.baseDir
      ? join(resolved.baseDir, "extensions", "wad-commands.ts")
      : null;

  const notes =
    platform === "codex"
      ? ["Codex usa prompts en .codex/prompts/wad; el cableado de hooks es experimental."]
      : [...resolved.notes];

  return {
    platform,
    skillsDir,
    agentsDir: resolved.agentsDir,
    commandsDir: resolved.commandsDir,
    hooksPath,
    piExtensionPath,
    supportsAgents: resolved.agentsDir !== null,
    supportsCommands: resolved.commandsDir !== null,
    supportsHooks: hooksPath !== null,
    notes,
  };
}
