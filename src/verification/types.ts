import type { HarnessId } from "../harness/types";

export type VerificationStatus = "ok" | "warn" | "fail";

export interface VerificationCheck {
  id: string;
  status: VerificationStatus;
  message: string;
  guidance?: string;
  details?: Record<string, unknown>;
  harness?: HarnessId;
}

export interface VerificationContext {
  scope: "project" | "user";
  projectDir: string;
  homeDir: string;
  dbPath?: string;
  url?: string;
  token?: string;
}

export interface SmokeTestOptions {
  projectDir?: string;
  homeDir?: string;
  harness?: HarnessId;
  dbPath?: string;
  serverUrl?: string;
  token?: string;
  keep?: boolean;
}

export interface SmokeTestResult {
  ok: boolean;
  harness: HarnessId;
  sessionId: string;
  tempDir: string;
  tempDirCleaned: boolean;
  capturedEvents: {
    read: boolean;
    delegated: boolean;
  };
  durationMs: number;
  checks: VerificationCheck[];
}
