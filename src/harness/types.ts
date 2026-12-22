import type { ProviderId } from "../providers/types";

export type HarnessId = "claude" | "antigravity" | "pi" | "opencode" | "codex" | "generic";

export type ConcreteHarnessId = Exclude<HarnessId, "generic"> & ProviderId;

export type HarnessDetectionScope = "env" | "project" | "user" | "default";

export interface HarnessDetection {
  harness: HarnessId;
  scope: HarnessDetectionScope;
  evidence: string[];
  detectedProjectHarnesses: ConcreteHarnessId[];
  detectedUserHarnesses: ConcreteHarnessId[];
}

export interface HarnessPaths {
  harness: HarnessId;
  scope: "project" | "user";
  baseDir: string | null;
  mcpPath: string | null;
  pluginDir: string | null;
  pluginManifestPath: string | null;
  hooksPath: string | null;
  localHooksPath: string | null;
  skillsDir: string;
  agentsDir: string | null;
  commandsDir: string | null;
  extensionPath: string | null;
  notes: string[];
}
