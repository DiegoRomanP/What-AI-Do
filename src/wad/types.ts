import type { WadPlatform } from "./platform";

export interface ProcessMetrics {
  totalEvents: number;
  errorCount: number;
  errorRate: number;
  retryLoops: number;
  editThrashFiles: number;
  redundantReads: number;
  slowSteps: number;
  verificationCoverage: number;
  subagentCount: number;
  subagentFailureCount: number;
  totalDurationMs: number;
}

export type FrictionCategory =
  | "command_retry"
  | "edit_thrash"
  | "redundant_read"
  | "slow_step"
  | "tool_error"
  | "subagent_friction"
  | "missing_verification"
  | "sensitive_touch";

export type FrictionSeverity = "high" | "medium" | "low";

export interface FrictionEvidence {
  sessionId: string;
  eventIds: string[];
  seqs: number[];
  paths: string[];
  commands: string[];
  metrics: Record<string, number>;
}

export interface FrictionFinding {
  id: string;
  category: FrictionCategory;
  severity: FrictionSeverity;
  title: string;
  evidence: FrictionEvidence;
  rootCause: string;
}

export type ProposalKind = "agent" | "skill" | "hook";

export interface ImprovementProposal {
  fingerprint: string;
  kind: ProposalKind;
  targetPlatform: WadPlatform;
  title: string;
  rationale: string;
  evidenceIds: string[];
  suggestedArtifactPath: string;
  suggestedSpec: Record<string, unknown>;
  expectedMetricDelta: Record<string, number>;
  verificationCheck: string;
}

export interface BaselineComparison {
  baselineSessions: number;
  currentSessions: number;
  deltas: Partial<Record<keyof ProcessMetrics, number>>;
  improved: boolean;
}

export interface ProcessAnalysisReport {
  analyzedSessions: string[];
  metrics: ProcessMetrics;
  baselineComparison: BaselineComparison | null;
  findings: FrictionFinding[];
  proposals: ImprovementProposal[];
  generatedAt: string;
}

export type LedgerStatus = "proposed" | "applied" | "verified" | "rejected";

export interface WadLearningEntry {
  fingerprint: string;
  kind: ProposalKind;
  title: string;
  status: LedgerStatus;
  createdAt: string;
  updatedAt: string;
  evidenceIds: string[];
  targetPlatform: WadPlatform;
  suggestedArtifactPath: string;
  metricsBefore?: ProcessMetrics;
  metricsAfter?: ProcessMetrics;
  metricDelta?: Partial<Record<keyof ProcessMetrics, number>>;
  note?: string;
}

export interface WadLearningLedger {
  version: 1;
  entries: WadLearningEntry[];
}
