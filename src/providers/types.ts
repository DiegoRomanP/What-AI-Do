import type { EventSource } from "../graph/types";
import type { HarnessId } from "../harness/types";

export type ProviderId = "claude" | "codex" | "antigravity" | "pi" | "opencode";

export type HookPhase =
  | "prompt"
  | "pre"
  | "post"
  | "turn_stop"
  | "session_start"
  | "session_end"
  | "subagent_start"
  | "subagent_stop";

export type NormalizedToolKind = "read" | "edit" | "explore" | "command" | "subagent" | "other";

export interface NormalizedHook {
  phase: HookPhase;
  sessionId: string;
  parentSessionId?: string;
  cwd: string;
  projectDir?: string;
  callId?: string;
  requestId?: string;
  transcriptPath?: string;
  tool?: {
    kind: NormalizedToolKind;
    name: string;
    args: Record<string, unknown>;
    subagents?: Array<Record<string, unknown>>;
  };
  outcome?: {
    status: "ok" | "error";
    exitCode?: number;
    durationMs?: number;
    text?: string;
    runIds?: string[];
  };
  prompt?: string;
  model?: string;
}

export interface InstallContext {
  scope: "user" | "project";
  projectDir: string;
  homeDir: string;
  packageRoot: string;
  bunPath: string;
  dryRun: boolean;
  remove?: boolean;
  serverUrl?: string;
  env?: Record<string, string | undefined>;
}

export interface InstallAction {
  provider: HarnessId;
  target: string;
  kind: "mcp" | "hook" | "skill" | "extension" | "plugin";
  operation: "create" | "update" | "remove" | "skip" | "manual";
  summary: string;
  snippet?: string;
}

export interface ProviderStatus {
  provider: HarnessId;
  detected: boolean;
  mcpRegistered: boolean;
  hookInstalled: boolean;
  validPaths: boolean;
  duplicateHooks: boolean;
  lastEventAt?: number;
  notes: string[];
}

export interface Provider {
  id: ProviderId;
  source: EventSource;
  normalize?(raw: unknown): NormalizedHook | null;
  hookResponse?(raw: unknown): string;
  install(ctx: InstallContext): InstallAction[];
  inspect(ctx: InstallContext): ProviderStatus;
}
