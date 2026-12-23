import type { EventSource } from "../graph/types";
import type {
  InstallAction,
  InstallContext,
  NormalizedHook,
  ProviderId,
  ProviderStatus,
} from "../providers/types";
import type { VerificationCheck, VerificationContext } from "../verification/types";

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

export type HarnessVerifyContext = VerificationContext;

export interface HarnessAdapter {
  id: HarnessId;
  concrete: boolean;
  eventSources: readonly EventSource[];
  envMarkers: readonly string[];
  projectMarkers: readonly string[];
  userMarkers: readonly string[];
  resolvePaths(scope: "project" | "user", projectDir: string, homeDir?: string): HarnessPaths;
  install(ctx: InstallContext): InstallAction[];
  inspect(ctx: InstallContext): ProviderStatus;
  verify(ctx: HarnessVerifyContext): VerificationCheck[];
  normalizeHook?(raw: unknown): NormalizedHook | null;
  hookResponse?(raw: unknown): string;
}
