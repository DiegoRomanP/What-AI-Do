import { existsSync, realpathSync } from "node:fs";
import { dirname, isAbsolute, resolve, sep } from "node:path";
import { redactSecrets } from "../capture/redaction";
import type { TraceStore } from "../store/sqlite";
import { analyzeProcesses } from "../wad/analyzer";
import { computeMetricDelta } from "../wad/ledger";
import type { ProcessMetrics } from "../wad/types";
import {
  AGENT_TRANSITIONS,
  HUMAN_TRANSITIONS,
  ProposalInputSchema,
  type ProposalInput,
  type ProposalRecord,
  type ProposalStatus,
} from "./schema";

export type ProposalActor = "human" | "agent";

export class ProposalServiceError extends Error {
  readonly code: string;

  constructor(code: string, message: string) {
    super(message);
    this.name = "ProposalServiceError";
    this.code = code;
  }
}

function isInsideRoot(root: string, target: string): boolean {
  return target === root || target.startsWith(root + sep);
}

function nearestExistingDir(targetPath: string): string | null {
  let current = targetPath;
  while (true) {
    if (existsSync(current)) return current;
    const parent = dirname(current);
    if (parent === current) return null;
    current = parent;
  }
}

function assertRelativePathInsideWorkspace(workspaceRoot: string, file: string): void {
  if (!file || file.trim().length === 0 || file.includes("\0")) {
    throw new ProposalServiceError("INVALID_PATH", `Invalid change file path: ${file}`);
  }
  if (isAbsolute(file) || /^[A-Za-z]:[\\/]/.test(file) || file.startsWith("~")) {
    throw new ProposalServiceError("PATH_ESCAPE", `Change file must be relative: ${file}`);
  }
  const segments = file.split(/[\\/]/);
  if (segments.includes("..") || segments.includes("~")) {
    throw new ProposalServiceError("PATH_ESCAPE", `Change file escapes workspace: ${file}`);
  }

  const root = resolve(workspaceRoot);
  const resolvedTarget = resolve(root, file);
  if (!isInsideRoot(root, resolvedTarget)) {
    throw new ProposalServiceError("PATH_ESCAPE", `Change file escapes workspace: ${file}`);
  }

  if (existsSync(root)) {
    const realRoot = realpathSync(root);
    const existing = nearestExistingDir(resolvedTarget);
    if (existing) {
      const realExisting = realpathSync(existing);
      if (!isInsideRoot(realRoot, realExisting)) {
        throw new ProposalServiceError("PATH_ESCAPE", `Change file symlink escapes workspace: ${file}`);
      }
    }
  }
}

function toMetricsRecord(metrics: ProcessMetrics): Record<string, number> {
  const out: Record<string, number> = {};
  for (const [key, value] of Object.entries(metrics)) {
    if (typeof value === "number" && Number.isFinite(value)) {
      out[key] = value;
    }
  }
  return out;
}

function matchesWorkspace(sessionWorkspace: string | undefined, targetRoot: string): boolean {
  if (!sessionWorkspace) return false;
  try {
    return resolve(sessionWorkspace) === targetRoot;
  } catch {
    return sessionWorkspace === targetRoot;
  }
}

export function saveProposal(
  store: TraceStore,
  workspaceRoot: string,
  input: ProposalInput | unknown,
): ProposalRecord {
  const parsed = ProposalInputSchema.safeParse(input);
  if (!parsed.success) {
    throw new ProposalServiceError(
      "INVALID_PROPOSAL",
      parsed.error.issues.map((issue) => `${issue.path.join(".")}: ${issue.message}`).join("; "),
    );
  }

  const root = resolve(workspaceRoot);
  const proposal = parsed.data;

  for (const ev of proposal.evidence) {
    const session = store.getSession(ev.sessionId);
    if (!session) {
      throw new ProposalServiceError("SESSION_NOT_FOUND", `Evidence session not found: ${ev.sessionId}`);
    }
    if (!matchesWorkspace(session.workspaceRoot, root)) {
      throw new ProposalServiceError(
        "WORKSPACE_MISMATCH",
        `Evidence session ${ev.sessionId} does not belong to workspace ${root}`,
      );
    }
    for (const eventId of ev.eventIds) {
      const event = store.getEvent(ev.sessionId, eventId);
      if (!event) {
        throw new ProposalServiceError(
          "EVENT_NOT_FOUND",
          `Evidence event ${eventId} not found in session ${ev.sessionId}`,
        );
      }
    }
  }

  for (const change of proposal.changes) {
    assertRelativePathInsideWorkspace(root, change.file);
  }

  const analysis = analyzeProcesses({
    store,
    workspaceRoot: root,
    lastN: 10,
    includeChildren: true,
    includeHooksLog: false,
  });

  const sanitized: ProposalInput = {
    ...proposal,
    title: redactSecrets(proposal.title),
    problem: redactSecrets(proposal.problem),
    rootCause: redactSecrets(proposal.rootCause),
    evidence: proposal.evidence.map((ev) => ({
      ...ev,
      note: redactSecrets(ev.note),
    })),
    changes: proposal.changes.map((change) => ({
      ...change,
      description: redactSecrets(change.description),
    })),
    acceptance: proposal.acceptance.map((item) => redactSecrets(item)),
    risks: proposal.risks.map((item) => redactSecrets(item)),
    agentProcess: proposal.agentProcess?.map((item) => redactSecrets(item)),
  };

  return store.createProposal(root, sanitized, {
    baselineMetrics: toMetricsRecord(analysis.metrics),
  });
}

export function listProposals(
  store: TraceStore,
  workspaceRoot?: string,
  status?: ProposalStatus,
): ProposalRecord[] {
  const normalized = workspaceRoot ? resolve(workspaceRoot) : undefined;
  return store.listProposals(normalized, status);
}

export function transitionProposal(
  store: TraceStore,
  id: string,
  nextStatus: ProposalStatus,
  actor: ProposalActor,
  note?: string,
): ProposalRecord {
  const existing = store.getProposal(id);
  if (!existing) {
    throw new ProposalServiceError("NOT_FOUND", `Proposal not found: ${id}`);
  }

  const allowed = actor === "human" ? HUMAN_TRANSITIONS[existing.status] : AGENT_TRANSITIONS[existing.status];
  if (!allowed.includes(nextStatus)) {
    throw new ProposalServiceError(
      "INVALID_TRANSITION",
      `Actor "${actor}" cannot transition proposal from "${existing.status}" to "${nextStatus}"`,
    );
  }

  const sanitizedNote = note ? redactSecrets(note) : undefined;

  if (nextStatus === "verified") {
    if (existing.appliedAt === undefined) {
      throw new ProposalServiceError(
        "NOT_APPLIED",
        `Proposal ${id} has no appliedAt timestamp and cannot be verified`,
      );
    }
    const postSessions = store
      .listSessionsByWorkspace(existing.workspaceRoot, 200)
      .filter((session) => session.createdAt > existing.appliedAt! || session.updatedAt > existing.appliedAt!);
    if (postSessions.length === 0) {
      throw new ProposalServiceError(
        "NO_POST_APPLY_SESSIONS",
        `No sessions found in ${existing.workspaceRoot} after appliedAt (${existing.appliedAt})`,
      );
    }

    const verifiedReport = analyzeProcesses({
      store,
      workspaceRoot: existing.workspaceRoot,
      lastN: Math.min(20, postSessions.length),
      includeChildren: true,
      includeHooksLog: false,
    });
    const verifiedMetrics = toMetricsRecord(verifiedReport.metrics);
    let metricDelta: Record<string, number> | undefined;
    if (existing.baselineMetrics) {
      const rawDelta = computeMetricDelta(
        existing.baselineMetrics as unknown as ProcessMetrics,
        verifiedReport.metrics,
      );
      metricDelta = {};
      for (const [key, value] of Object.entries(rawDelta)) {
        if (typeof value === "number" && Number.isFinite(value)) {
          metricDelta[key] = value;
        }
      }
    }

    const updated = store.updateProposal(id, {
      status: "verified",
      verifiedMetrics,
      metricDelta,
      verificationNote: sanitizedNote,
    });
    if (!updated) {
      throw new ProposalServiceError("NOT_FOUND", `Proposal not found: ${id}`);
    }
    return updated;
  }

  const updated = store.updateProposal(id, {
    status: nextStatus,
    verificationNote: sanitizedNote,
  });
  if (!updated) {
    throw new ProposalServiceError("NOT_FOUND", `Proposal not found: ${id}`);
  }
  return updated;
}
