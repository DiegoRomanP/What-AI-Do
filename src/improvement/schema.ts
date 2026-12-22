import { z } from "zod";

export const ProposalStatusSchema = z.enum([
  "proposed",
  "approved",
  "applied",
  "verified",
  "rejected",
]);

export type ProposalStatus = z.infer<typeof ProposalStatusSchema>;

export const ProposalEvidenceSchema = z.object({
  sessionId: z.string().min(1),
  eventIds: z.array(z.string().min(1)).min(1),
  note: z.string().min(1).max(1000),
});

export type ProposalEvidence = z.infer<typeof ProposalEvidenceSchema>;

export const ProposalChangeSchema = z.object({
  file: z.string().min(1),
  action: z.enum(["create", "modify", "delete"]),
  description: z.string().min(1).max(1000),
});

export type ProposalChange = z.infer<typeof ProposalChangeSchema>;

export const ProposalEffortSchema = z.enum(["S", "M", "L"]);

export type ProposalEffort = z.infer<typeof ProposalEffortSchema>;

export const ProposalInputSchema = z.object({
  title: z.string().min(3).max(200),
  problem: z.string().min(3).max(2000),
  rootCause: z.string().min(3).max(2000),
  evidence: z.array(ProposalEvidenceSchema).min(1),
  changes: z.array(ProposalChangeSchema).min(1),
  acceptance: z.array(z.string().min(1).max(500)).min(1),
  risks: z.array(z.string().min(1).max(500)),
  effort: ProposalEffortSchema,
  agentProcess: z.array(z.string().min(1).max(500)).optional(),
});

export type ProposalInput = z.infer<typeof ProposalInputSchema>;

export interface ProposalRecord extends ProposalInput {
  id: string;
  workspaceRoot: string;
  status: ProposalStatus;
  createdAt: number;
  updatedAt: number;
  approvedAt?: number;
  appliedAt?: number;
  verifiedAt?: number;
  rejectedAt?: number;
  baselineMetrics?: Record<string, number>;
  verifiedMetrics?: Record<string, number>;
  metricDelta?: Record<string, number>;
  verificationNote?: string;
}

export const HUMAN_TRANSITIONS: Record<ProposalStatus, ProposalStatus[]> = {
  proposed: ["approved", "rejected"],
  approved: ["rejected"],
  applied: ["rejected"],
  verified: [],
  rejected: [],
};

export const AGENT_TRANSITIONS: Record<ProposalStatus, ProposalStatus[]> = {
  proposed: [],
  approved: ["applied"],
  applied: ["verified"],
  verified: [],
  rejected: [],
};
