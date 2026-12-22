import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { ConcreteHarnessId, HarnessDetection, HarnessId } from "./types";

const ENV_MARKERS: Array<{ harness: ConcreteHarnessId; vars: string[] }> = [
  {
    harness: "pi",
    vars: ["PI_SESSION_ID", "PI_CODING_AGENT", "PI_PROVIDER"],
  },
  {
    harness: "claude",
    vars: ["CLAUDECODE", "CLAUDE_CODE_ENTRYPOINT", "CLAUDE_CODE_SSE_PORT"],
  },
  {
    harness: "opencode",
    vars: ["OPENCODE", "OPENCODE_BIN", "OPENCODE_SESSION"],
  },
  {
    harness: "codex",
    vars: ["CODEX_HOME", "CODEX_SANDBOX", "CODEX_THREAD_ID"],
  },
  {
    harness: "antigravity",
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

const PROJECT_MARKERS: Array<{ harness: ConcreteHarnessId; paths: string[] }> = [
  { harness: "pi", paths: [".pi"] },
  { harness: "claude", paths: [".claude", ".mcp.json"] },
  { harness: "opencode", paths: [".opencode", "opencode.json", "opencode.jsonc"] },
  { harness: "codex", paths: [".codex"] },
  { harness: "antigravity", paths: [join(".agents", "hooks.json"), join(".agents", "plugins")] },
];

const USER_MARKERS: Array<{ harness: ConcreteHarnessId; paths: string[] }> = [
  { harness: "antigravity", paths: [join(".gemini", "config")] },
  { harness: "claude", paths: [".claude", ".claude.json"] },
  { harness: "pi", paths: [".pi"] },
  { harness: "opencode", paths: [join(".config", "opencode")] },
  { harness: "codex", paths: [".codex"] },
];

export interface DetectHarnessOptions {
  env?: Record<string, string | undefined>;
  cwd?: string;
  homeDir?: string;
  exists?: (path: string) => boolean;
}

export function detectProjectHarnesses(
  cwd: string,
  exists: (path: string) => boolean = (p) => existsSync(p),
): ConcreteHarnessId[] {
  const found: ConcreteHarnessId[] = [];
  for (const marker of PROJECT_MARKERS) {
    if (marker.paths.some((rel) => exists(join(cwd, rel)))) {
      found.push(marker.harness);
    }
  }
  return found;
}

export function detectUserHarnesses(
  homeDir: string,
  exists: (path: string) => boolean = (p) => existsSync(p),
): ConcreteHarnessId[] {
  const found: ConcreteHarnessId[] = [];
  for (const marker of USER_MARKERS) {
    if (marker.paths.some((rel) => exists(join(homeDir, rel)))) {
      found.push(marker.harness);
    }
  }
  return found;
}

export function detectHarness(opts?: DetectHarnessOptions): HarnessDetection {
  const env = opts?.env ?? process.env;
  const cwd = opts?.cwd ?? process.cwd();
  const home = opts?.homeDir ?? homedir();
  const exists = opts?.exists ?? ((p: string) => existsSync(p));

  const projectMatches = detectProjectHarnesses(cwd, exists);
  const userMatches = detectUserHarnesses(home, exists);

  for (const marker of ENV_MARKERS) {
    for (const name of marker.vars) {
      const value = env[name];
      if (typeof value === "string" && value.length > 0) {
        return {
          harness: marker.harness,
          scope: "env",
          evidence: [`env:${name}`],
          detectedProjectHarnesses: projectMatches,
          detectedUserHarnesses: userMatches,
        };
      }
    }
  }

  for (const marker of PROJECT_MARKERS) {
    const matchedRel = marker.paths.find((rel) => exists(join(cwd, rel)));
    if (matchedRel) {
      const harness: HarnessId = marker.harness;
      return {
        harness,
        scope: "project",
        evidence: [`project:${matchedRel}`],
        detectedProjectHarnesses: projectMatches,
        detectedUserHarnesses: userMatches,
      };
    }
  }

  if (exists(join(cwd, ".agents"))) {
    return {
      harness: "generic",
      scope: "project",
      evidence: ["project:.agents"],
      detectedProjectHarnesses: projectMatches,
      detectedUserHarnesses: userMatches,
    };
  }

  return {
    harness: "generic",
    scope: "default",
    evidence: ["default:generic"],
    detectedProjectHarnesses: projectMatches,
    detectedUserHarnesses: userMatches,
  };
}
