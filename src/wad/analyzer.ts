import { createHash } from "node:crypto";
import { closeSync, existsSync, fstatSync, lstatSync, openSync, readSync, realpathSync } from "node:fs";
import { join, relative, resolve, sep } from "node:path";
import { isSensitivePath, redactSecrets } from "../capture/redaction";
import type { TraceEvent, TraceSession } from "../graph/types";
import type { TraceStore } from "../store/sqlite";
import { computeMetricDelta, createProposalFingerprint, loadLearningLedger } from "./ledger";
import { detectWadPlatform, platformFromSession, wadPaths, type WadPlatform } from "./platform";
import type {
  BaselineComparison,
  FrictionCategory,
  FrictionEvidence,
  FrictionFinding,
  FrictionSeverity,
  ImprovementProposal,
  ProcessAnalysisReport,
  ProcessMetrics,
  ProposalKind,
} from "./types";

export const SLOW_STEP_THRESHOLD_MS = 10_000;
export const MISSING_VERIFICATION_STEP_THRESHOLD = 25;
const MAX_HOOK_LOG_BYTES = 64 * 1024;
const MAX_HOOK_LOG_LINES = 200;
const MAX_PROPOSAL_EVENT_IDS = 20;
const MAX_BASELINE_SESSIONS = 20;

export interface AnalyzeProcessOptions {
  store: TraceStore;
  projectDir?: string;
  platform?: WadPlatform;
  sessionId?: string;
  lastN?: number;
  workspaceRoot?: string;
  includeChildren?: boolean;
  includeHooksLog?: boolean;
  now?: string;
}

interface MetricsAccumulator {
  totalEvents: number;
  errorCount: number;
  retryLoops: number;
  editThrashFiles: Set<string>;
  redundantReads: number;
  slowSteps: number;
  editsTotal: number;
  editsVerified: number;
  subagentCount: number;
  subagentFailureCount: number;
  totalDurationMs: number;
}

interface DetectionResult {
  metrics: ProcessMetrics;
  findings: FrictionFinding[];
}

interface HookSignal {
  eventId: string;
  seq?: number;
  sessionId?: string;
  tool?: string;
  durationMs?: number;
  isError: boolean;
  isSlow: boolean;
}

function round(value: number): number {
  return Math.round(value * 1_000_000) / 1_000_000;
}

function uniqueStrings(values: string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const value of values) {
    if (!seen.has(value)) {
      seen.add(value);
      out.push(value);
    }
  }
  return out;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

function payloadRecord(event: TraceEvent): Record<string, unknown> {
  return isRecord(event.payload) ? (event.payload as Record<string, unknown>) : {};
}

function stringField(record: Record<string, unknown>, key: string): string | undefined {
  const value = record[key];
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

function numberField(record: Record<string, unknown>, key: string): number | undefined {
  const value = record[key];
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function eventPath(event: TraceEvent): string | undefined {
  if (event.type !== "file_read" && event.type !== "file_edit" && event.type !== "explore") {
    return undefined;
  }
  return stringField(payloadRecord(event), "path");
}

function eventCommand(event: TraceEvent): string | undefined {
  if (event.type !== "command") return undefined;
  return stringField(payloadRecord(event), "command");
}

function eventIsError(event: TraceEvent): boolean {
  const payload = payloadRecord(event);
  if (event.type === "tool_call" || event.type === "command") {
    return payload.status === "error" || payload.ok === false;
  }
  if (event.type === "subagent") return payload.status === "error";
  return payload.ok === false;
}

function normalizeCommand(command: string): string {
  return command.trim().replace(/\s+/g, " ");
}

function isVerificationCommand(command: string | undefined): boolean {
  if (!command) return false;
  return /\b(?:test|tests|typecheck|type-check|tsc|build|lint|vitest|jest|pytest|eslint|check)\b/i.test(
    command,
  );
}

function areaOfPath(path: string): string {
  const normalized = path.replace(/\\/g, "/").replace(/^\.?\//, "");
  const parts = normalized.split("/").filter(Boolean);
  return parts.length > 1 ? parts[0] : "(root)";
}

function sha256Hex(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

function buildFinding(args: {
  category: FrictionCategory;
  severity: FrictionSeverity;
  title: string;
  evidence: FrictionEvidence;
  rootCause: string;
}): FrictionFinding {
  const evidence: FrictionEvidence = {
    sessionId: args.evidence.sessionId,
    eventIds: uniqueStrings(args.evidence.eventIds.map((id) => redactSecrets(id))),
    seqs: [...new Set(args.evidence.seqs)].sort((a, b) => a - b),
    paths: uniqueStrings(args.evidence.paths.map((path) => redactSecrets(path))),
    commands: uniqueStrings(args.evidence.commands.map((command) => redactSecrets(command))),
    metrics: { ...args.evidence.metrics },
  };
  const id = `finding-${args.category}-${sha256Hex(
    `${args.category}|${evidence.sessionId}|${evidence.eventIds.join(",")}`,
  ).slice(0, 12)}`;
  return {
    id,
    category: args.category,
    severity: args.severity,
    title: redactSecrets(args.title),
    evidence,
    rootCause: redactSecrets(args.rootCause),
  };
}

function createFinding(args: {
  category: FrictionCategory;
  severity: FrictionSeverity;
  title: string;
  sessionId: string;
  events: TraceEvent[];
  paths?: string[];
  commands?: string[];
  metrics: Record<string, number>;
  rootCause: string;
}): FrictionFinding {
  return buildFinding({
    category: args.category,
    severity: args.severity,
    title: args.title,
    rootCause: args.rootCause,
    evidence: {
      sessionId: args.sessionId,
      eventIds: args.events.map((event) => event.id),
      seqs: args.events.map((event) => event.seq),
      paths: args.paths ?? [],
      commands: args.commands ?? [],
      metrics: args.metrics,
    },
  });
}

function emptyAccumulator(): MetricsAccumulator {
  return {
    totalEvents: 0,
    errorCount: 0,
    retryLoops: 0,
    editThrashFiles: new Set<string>(),
    redundantReads: 0,
    slowSteps: 0,
    editsTotal: 0,
    editsVerified: 0,
    subagentCount: 0,
    subagentFailureCount: 0,
    totalDurationMs: 0,
  };
}

function finalizeMetrics(acc: MetricsAccumulator): ProcessMetrics {
  return {
    totalEvents: acc.totalEvents,
    errorCount: acc.errorCount,
    errorRate: acc.totalEvents > 0 ? round(acc.errorCount / acc.totalEvents) : 0,
    retryLoops: acc.retryLoops,
    editThrashFiles: acc.editThrashFiles.size,
    redundantReads: acc.redundantReads,
    slowSteps: acc.slowSteps,
    verificationCoverage:
      acc.editsTotal === 0 ? 1 : round(acc.editsVerified / acc.editsTotal),
    subagentCount: acc.subagentCount,
    subagentFailureCount: acc.subagentFailureCount,
    totalDurationMs: round(acc.totalDurationMs),
  };
}

function analyzeSessionsCore(
  sessions: TraceSession[],
  allSessions: TraceSession[],
  getEvents: (sessionId: string) => TraceEvent[],
): DetectionResult {
  const findings: FrictionFinding[] = [];
  const acc = emptyAccumulator();

  for (const session of sessions) {
    const events = [...getEvents(session.id)]
      .filter((event) => !event.state)
      .sort((a, b) => a.seq - b.seq);
    const commandEvents = events.filter((event) => event.type === "command");
    const editEvents = events.filter((event) => event.type === "file_edit");
    const readEvents = events.filter((event) => event.type === "file_read");
    const subagentEvents = events.filter((event) => event.type === "subagent");
    const errorEvents = events.filter(eventIsError);
    const slowEvents = events.filter((event) => {
      const duration = event.durationMs;
      return (
        typeof duration === "number" &&
        Number.isFinite(duration) &&
        duration >= SLOW_STEP_THRESHOLD_MS
      );
    });

    acc.totalEvents += events.length;
    acc.errorCount += errorEvents.length;
    acc.slowSteps += slowEvents.length;
    acc.subagentCount += subagentEvents.length;
    for (const event of events) {
      if (typeof event.durationMs === "number" && Number.isFinite(event.durationMs)) {
        acc.totalDurationMs += event.durationMs;
      }
    }

    // 1. Command retry loops: same normalized command failing >= 2 times.
    const commandGroups = new Map<string, TraceEvent[]>();
    for (const event of commandEvents) {
      const command = eventCommand(event);
      if (!command) continue;
      const normalized = normalizeCommand(command);
      const group = commandGroups.get(normalized) ?? [];
      group.push(event);
      commandGroups.set(normalized, group);
    }
    for (const [normalized, group] of commandGroups) {
      const failures = group.filter(eventIsError);
      if (failures.length < 2) continue;
      acc.retryLoops += 1;
      const redactedCommand = redactSecrets(normalized);
      findings.push(
        createFinding({
          category: "command_retry",
          severity: failures.length >= 3 ? "high" : "medium",
          title: `Reintento repetido del mismo comando fallido (${failures.length} fallos)`,
          sessionId: session.id,
          events: failures,
          commands: [redactedCommand],
          metrics: { occurrences: group.length, failures: failures.length },
          rootCause:
            "El mismo comando se ejecutó y falló repetidamente sin cambiar el diagnóstico ni la estrategia.",
        }),
      );
    }

    // Consecutive failing command runs (>= 3) that are not a single repeated command.
    let failingRun: TraceEvent[] = [];
    const flushFailingRun = () => {
      if (failingRun.length >= 3) {
        const distinctCommands = uniqueStrings(
          failingRun
            .map((event) => eventCommand(event))
            .filter((command): command is string => !!command)
            .map((command) => redactSecrets(normalizeCommand(command))),
        );
        if (distinctCommands.length >= 2) {
          acc.retryLoops += 1;
          findings.push(
            createFinding({
              category: "command_retry",
              severity: failingRun.length >= 4 ? "high" : "medium",
              title: `Racha de ${failingRun.length} comandos fallidos consecutivos`,
              sessionId: session.id,
              events: failingRun,
              commands: distinctCommands,
              metrics: {
                consecutiveFailures: failingRun.length,
                distinctCommands: distinctCommands.length,
              },
              rootCause:
                "Se encadenaron varios comandos fallidos sin una pausa de diagnóstico ni verificación intermedia.",
            }),
          );
        }
      }
      failingRun = [];
    };
    for (const event of commandEvents) {
      if (eventIsError(event)) {
        failingRun.push(event);
      } else {
        flushFailingRun();
      }
    }
    flushFailingRun();

    // 2. Edit thrashing: same file edited >= 3 times without verification between edits or with later failures.
    const editsByPath = new Map<string, TraceEvent[]>();
    for (const event of editEvents) {
      const path = eventPath(event);
      if (!path) continue;
      const group = editsByPath.get(path) ?? [];
      group.push(event);
      editsByPath.set(path, group);
    }
    for (const [path, edits] of editsByPath) {
      if (edits.length < 3) continue;
      const verifiedIntervals = edits.slice(0, -1).filter((edit, index) => {
        const next = edits[index + 1];
        return commandEvents.some(
          (event) =>
            event.seq > edit.seq &&
            event.seq < next.seq &&
            isVerificationCommand(eventCommand(event)),
        );
      }).length;
      const allIntervalsVerified = verifiedIntervals === edits.length - 1;
      const failuresAfter = errorEvents.filter((event) => event.seq > edits[0].seq);
      if (allIntervalsVerified && failuresAfter.length === 0) continue;
      acc.editThrashFiles.add(path);
      findings.push(
        createFinding({
          category: "edit_thrash",
          severity:
            edits.length >= 4 || failuresAfter.length > 0 ? "high" : "medium",
          title: `Edición repetida sin verificación en ${path} (${edits.length} ediciones)`,
          sessionId: session.id,
          events: edits,
          paths: [path],
          metrics: {
            edits: edits.length,
            verifiedIntervals,
            intervals: edits.length - 1,
            failuresAfter: failuresAfter.length,
          },
          rootCause:
            "El mismo archivo se editó varias veces sin ejecutar test/typecheck/build entre ediciones o con errores posteriores.",
        }),
      );
    }

    const readsByPath = new Map<string, TraceEvent[]>();
    for (const event of readEvents) {
      const trimmed = eventPath(event)?.trim();
      if (!trimmed || trimmed.toLowerCase() === "unknown") continue;
      const group = readsByPath.get(trimmed) ?? [];
      group.push(event);
      readsByPath.set(trimmed, group);
    }
    for (const [path, reads] of readsByPath) {
      if (reads.length < 3) continue;
      const redundant = reads.length - 2;
      acc.redundantReads += redundant;
      findings.push(
        createFinding({
          category: "redundant_read",
          severity: reads.length >= 5 ? "medium" : "low",
          title: `Lecturas redundantes de ${path} (${reads.length} lecturas)`,
          sessionId: session.id,
          events: reads,
          paths: [path],
          metrics: { reads: reads.length, redundant },
          rootCause:
            "Se releyó el mismo archivo repetidamente sin reutilizar el contexto ya capturado.",
        }),
      );
    }

    // Explore bursts: 3+ explore events in a row without work progress.
    let exploreBurst: TraceEvent[] = [];
    const flushExploreBurst = () => {
      if (exploreBurst.length >= 3) {
        const burst = exploreBurst;
        const redundant = burst.length - 1;
        acc.redundantReads += redundant;
        const paths = uniqueStrings(
          burst.map((event) => eventPath(event)).filter((path): path is string => !!path),
        );
        findings.push(
          createFinding({
            category: "redundant_read",
            severity: burst.length >= 6 ? "medium" : "low",
            title: `Ráfaga de exploración sin avance (${burst.length} exploraciones)`,
            sessionId: session.id,
            events: burst,
            paths,
            metrics: { exploreBurst: burst.length, redundant },
            rootCause:
              "Se encadenaron exploraciones (list/find/grep) sin editar archivos ni ejecutar comandos de avance.",
          }),
        );
      }
      exploreBurst = [];
    };
    for (const event of events) {
      if (event.type === "explore") {
        exploreBurst.push(event);
        continue;
      }
      if (event.type === "session_start" || event.type === "thought") continue;
      flushExploreBurst();
    }
    flushExploreBurst();

    // 4. Tool errors for the session.
    if (errorEvents.length > 0) {
      const commands = uniqueStrings(
        errorEvents
          .map((event) => eventCommand(event))
          .filter((command): command is string => !!command)
          .map((command) => redactSecrets(command)),
      );
      const errorRate = events.length > 0 ? round(errorEvents.length / events.length) : 0;
      findings.push(
        createFinding({
          category: "tool_error",
          severity: errorEvents.length >= 3 ? "high" : "medium",
          title: `Errores de herramienta en la sesión (${errorEvents.length})`,
          sessionId: session.id,
          events: errorEvents,
          commands,
          metrics: {
            errorCount: errorEvents.length,
            totalEvents: events.length,
            errorRate,
          },
          rootCause:
            "Herramientas o comandos terminaron con estado error; conviene inspeccionar stderr y corregir antes de continuar.",
        }),
      );
    }

    // 5. Slow steps (durationMs >= 10s).
    if (slowEvents.length > 0) {
      const maxDurationMs = Math.max(
        ...slowEvents.map((event) => event.durationMs ?? 0),
      );
      const paths = uniqueStrings(
        slowEvents.map((event) => eventPath(event)).filter((path): path is string => !!path),
      );
      const commands = uniqueStrings(
        slowEvents
          .map((event) => eventCommand(event))
          .filter((command): command is string => !!command)
          .map((command) => redactSecrets(command)),
      );
      findings.push(
        createFinding({
          category: "slow_step",
          severity: maxDurationMs >= 30_000 || slowEvents.length >= 3 ? "high" : "medium",
          title: `Pasos lentos detectados (${slowEvents.length}, máx ${Math.round(maxDurationMs)} ms)`,
          sessionId: session.id,
          events: slowEvents,
          paths,
          commands,
          metrics: {
            slowSteps: slowEvents.length,
            thresholdMs: SLOW_STEP_THRESHOLD_MS,
            maxDurationMs,
          },
          rootCause:
            "Herramientas o comandos superaron el umbral de 10s; revisar alcance de búsquedas, tests o comandos bloqueantes.",
        }),
      );
    }

    // 6. Subagent friction.
    const childSessions = allSessions.filter(
      (candidate) => candidate.parentSessionId === session.id && candidate.id !== session.id,
    );
    const childById = new Map(childSessions.map((child) => [child.id, child]));
    const failedSubagentEvents = subagentEvents.filter(
      (event) => payloadRecord(event).status === "error",
    );
    const linkedSubagentEvent = (event: TraceEvent): boolean => {
      const payload = payloadRecord(event);
      const childSessionId = stringField(payload, "childSessionId");
      if (childSessionId) {
        const child = childById.get(childSessionId);
        if (child) return true;
        if (allSessions.some((candidate) => candidate.id === childSessionId)) return true;
        return false;
      }
      const runId = stringField(payload, "runId");
      if (runId) return childSessions.some((child) => child.runId === runId);
      return false;
    };
    const unlinkedSubagentEvents = subagentEvents.filter(
      (event) => !linkedSubagentEvent(event),
    );
    const failedChildSessions = childSessions.filter((child) => child.status === "failed");

    const referencedChildIds = new Set<string>();
    const referencedRunIds = new Set<string>();
    for (const event of subagentEvents) {
      const payload = payloadRecord(event);
      const childSessionId = stringField(payload, "childSessionId");
      if (childSessionId) referencedChildIds.add(childSessionId);
      const runId = stringField(payload, "runId");
      if (runId) referencedRunIds.add(runId);
    }
    const orphanChildSessions = childSessions.filter((child) => {
      if (child.status === "failed") return false;
      if (child.originToolCallId) return false;
      if (referencedChildIds.has(child.id)) return false;
      if (child.runId && referencedRunIds.has(child.runId)) return false;
      return true;
    });

    acc.subagentFailureCount += failedSubagentEvents.length + failedChildSessions.length;

    if (failedSubagentEvents.length > 0 || unlinkedSubagentEvents.length > 0) {
      const involved = [...failedSubagentEvents, ...unlinkedSubagentEvents].sort(
        (a, b) => a.seq - b.seq,
      );
      findings.push(
        createFinding({
          category: "subagent_friction",
          severity:
            failedSubagentEvents.length > 0 ? "high" : "medium",
          title: `Fricción de subagentes (${failedSubagentEvents.length} fallidos, ${unlinkedSubagentEvents.length} sin enlace)`,
          sessionId: session.id,
          events: involved,
          metrics: {
            subagentCount: subagentEvents.length,
            failedSubagents: failedSubagentEvents.length,
            unlinkedSubagents: unlinkedSubagentEvents.length,
          },
          rootCause:
            "Eventos de subagente fallidos o sin sesión hija enlazada (runId/childSessionId) impiden auditar su trabajo.",
        }),
      );
    }

    const childEvidenceEvents = (child: TraceSession): TraceEvent[] => {
      const childEvents = [...getEvents(child.id)].sort((a, b) => a.seq - b.seq);
      const endEvent = childEvents.find((event) => event.type === "session_end");
      if (endEvent) return [endEvent];
      const last = childEvents[childEvents.length - 1];
      return last ? [last] : [];
    };

    for (const child of failedChildSessions) {
      const evidenceEvents = childEvidenceEvents(child);
      findings.push(
        createFinding({
          category: "subagent_friction",
          severity: "high",
          title: `Sesión hija de subagente fallida: ${child.id}`,
          sessionId: child.id,
          events: evidenceEvents,
          paths: [],
          commands: [],
          metrics: {
            childFailed: 1,
            childStatusFailed: 1,
            relatedParentEvents: subagentEvents.length,
          },
          rootCause: `El subagente ${child.agentName} en la sesión hija ${child.id} (hija de ${session.id}) terminó con estado failed.`,
        }),
      );
    }

    for (const child of orphanChildSessions) {
      const evidenceEvents = childEvidenceEvents(child);
      findings.push(
        createFinding({
          category: "subagent_friction",
          severity: "medium",
          title: `Subagente sin enlace en sesión hija ${child.id}`,
          sessionId: child.id,
          events: evidenceEvents,
          paths: [],
          commands: [],
          metrics: {
            orphanChild: 1,
            parentSubagentEvents: subagentEvents.length,
          },
          rootCause: `La sesión hija ${child.id} de ${session.id} no tiene originToolCallId ni evento subagent que la enlace.`,
        }),
      );
    }

    // Long session without delegation across multiple modified areas.
    const stepEvents = events.filter(
      (event) => event.type !== "session_start" && event.type !== "session_end",
    );
    if (stepEvents.length >= MISSING_VERIFICATION_STEP_THRESHOLD && subagentEvents.length === 0) {
      const editedPaths = uniqueStrings(
        editEvents.map((event) => eventPath(event)).filter((path): path is string => !!path),
      );
      const areas = uniqueStrings(editedPaths.map(areaOfPath));
      if (areas.length >= 2) {
        findings.push(
          createFinding({
            category: "subagent_friction",
            severity: "medium",
            title: `Sesión extensa sin delegación (${stepEvents.length} pasos, ${areas.length} áreas)`,
            sessionId: session.id,
            events: editEvents,
            paths: editedPaths,
            metrics: {
              steps: stepEvents.length,
              areasModified: areas.length,
              subagentCount: 0,
            },
            rootCause:
              "Una sesión larga modificó múltiples áreas sin delegar en subagentes, concentrando contexto y riesgo de arrastre.",
          }),
        );
      }
    }

    // 7. Missing verification: file_edit without a subsequent test/typecheck/build command.
    const verificationCommands = commandEvents.filter((event) =>
      isVerificationCommand(eventCommand(event)),
    );
    const unverifiedEdits: TraceEvent[] = [];
    let verifiedEdits = 0;
    for (const edit of editEvents) {
      const verified = verificationCommands.some((command) => command.seq > edit.seq);
      if (verified) {
        verifiedEdits += 1;
      } else {
        unverifiedEdits.push(edit);
      }
    }
    acc.editsTotal += editEvents.length;
    acc.editsVerified += verifiedEdits;
    if (unverifiedEdits.length > 0) {
      const coverage = editEvents.length > 0 ? round(verifiedEdits / editEvents.length) : 0;
      const paths = uniqueStrings(
        unverifiedEdits
          .map((event) => eventPath(event))
          .filter((path): path is string => !!path),
      );
      findings.push(
        createFinding({
          category: "missing_verification",
          severity: unverifiedEdits.length >= 2 ? "high" : "medium",
          title: `Ediciones sin verificación posterior (${unverifiedEdits.length}/${editEvents.length})`,
          sessionId: session.id,
          events: unverifiedEdits,
          paths,
          metrics: {
            edits: editEvents.length,
            unverified: unverifiedEdits.length,
            verificationCoverage: coverage,
          },
          rootCause:
            "Hubo file_edit sin ejecutar después un comando de test, typecheck o build en la misma sesión.",
        }),
      );
    }

    // 8. Sensitive path access.
    const sensitiveEvents = events.filter((event) => {
      if (event.type !== "file_read" && event.type !== "file_edit") return false;
      const path = eventPath(event);
      return path ? isSensitivePath(path) : false;
    });
    if (sensitiveEvents.length > 0) {
      const paths = uniqueStrings(
        sensitiveEvents
          .map((event) => eventPath(event))
          .filter((path): path is string => !!path),
      );
      findings.push(
        createFinding({
          category: "sensitive_touch",
          severity: "high",
          title: `Acceso a rutas sensibles (${sensitiveEvents.length} eventos)`,
          sessionId: session.id,
          events: sensitiveEvents,
          paths,
          metrics: { sensitiveEvents: sensitiveEvents.length },
          rootCause:
            "La sesión leyó o editó archivos sensibles (.env, claves, credenciales); conviene una guarda project-scoped y redacción estricta.",
        }),
      );
    }
  }

  return { metrics: finalizeMetrics(acc), findings };
}

function lstatSafe(path: string) {
  try {
    return lstatSync(path);
  } catch {
    return null;
  }
}

function readTailBounded(filePath: string, maxBytes: number): string {
  const fd = openSync(filePath, "r");
  try {
    const size = fstatSync(fd).size;
    const start = Math.max(0, size - maxBytes);
    const length = size - start;
    const buffer = Buffer.alloc(length);
    if (length > 0) readSync(fd, buffer, 0, length, start);
    let text = buffer.toString("utf8");
    if (start > 0) {
      const newline = text.indexOf("\n");
      if (newline >= 0) text = text.slice(newline + 1);
    }
    return text;
  } finally {
    closeSync(fd);
  }
}

function readHooksLogEntries(projectDir: string): Array<Record<string, unknown>> {
  const root = resolve(projectDir);
  let realRoot: string;
  try {
    realRoot = realpathSync(root);
  } catch {
    return [];
  }
  const hooksPath = join(root, ".what-ai-do", "wad-hooks.log");
  if (!existsSync(hooksPath)) return [];
  const stat = lstatSafe(hooksPath);
  if (!stat || stat.isSymbolicLink() || !stat.isFile()) return [];
  try {
    const realHooks = realpathSync(hooksPath);
    if (!(realHooks === realRoot || realHooks.startsWith(realRoot + sep))) return [];
    const text = readTailBounded(hooksPath, MAX_HOOK_LOG_BYTES);
    const entries: Array<Record<string, unknown>> = [];
    for (const line of text.split(/\r?\n/).slice(-MAX_HOOK_LOG_LINES)) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      try {
        const parsed: unknown = JSON.parse(trimmed);
        if (isRecord(parsed)) entries.push(parsed);
      } catch {
        // Ignore malformed log lines; hooks are passive and must not break analysis.
      }
    }
    return entries;
  } catch {
    return [];
  }
}

function analyzeHooksLog(
  projectDir: string,
  selectedSessionIds: Set<string>,
): {
  findings: FrictionFinding[];
  errorCount: number;
  slowSteps: number;
  totalDurationMs: number;
} {
  const entries = readHooksLogEntries(projectDir);
  const signals: HookSignal[] = [];
  entries.forEach((entry, index) => {
    const data = isRecord(entry.data) ? entry.data : {};
    const summary = isRecord(entry.summary) ? entry.summary : {};
    const sessionId = stringField(entry, "sessionId") ?? stringField(data, "sessionId");
    if (
      selectedSessionIds.size > 0 &&
      sessionId &&
      !selectedSessionIds.has(sessionId)
    ) {
      return;
    }
    const tool =
      stringField(data, "tool") ??
      stringField(data, "toolName") ??
      stringField(summary, "tool");
    const durationMs =
      numberField(entry, "durationMs") ??
      numberField(data, "durationMs") ??
      numberField(entry, "duration_ms");
    const isError =
      data.ok === false ||
      data.isError === true ||
      data.is_error === true ||
      entry.ok === false;
    const isSlow =
      typeof durationMs === "number" && durationMs >= SLOW_STEP_THRESHOLD_MS;
    if (!isError && !isSlow) return;
    signals.push({
      eventId: `hook-log:${index + 1}`,
      sessionId,
      tool: tool ? redactSecrets(tool) : undefined,
      durationMs,
      isError,
      isSlow,
    });
  });

  if (signals.length === 0) {
    return { findings: [], errorCount: 0, slowSteps: 0, totalDurationMs: 0 };
  }

  const findings: FrictionFinding[] = [];
  const groups = new Map<string, HookSignal[]>();
  for (const signal of signals) {
    const key = signal.sessionId ?? [...selectedSessionIds][0] ?? "wad-hooks-log";
    const group = groups.get(key) ?? [];
    group.push(signal);
    groups.set(key, group);
  }

  let errorCount = 0;
  let slowSteps = 0;
  let totalDurationMs = 0;
  for (const [sessionId, group] of groups) {
    const errorSignals = group.filter((signal) => signal.isError);
    const slowSignals = group.filter((signal) => signal.isSlow);
    if (errorSignals.length > 0) {
      errorCount += errorSignals.length;
      findings.push(
        buildFinding({
          category: "tool_error",
          severity: errorSignals.length >= 3 ? "high" : "medium",
          title: `Hook log: errores de herramienta (${errorSignals.length})`,
          evidence: {
            sessionId,
            eventIds: errorSignals.map((signal) => signal.eventId),
            seqs: errorSignals
              .map((signal) => signal.seq)
              .filter((seq): seq is number => typeof seq === "number"),
            paths: [],
            commands: uniqueStrings(
              errorSignals
                .map((signal) => signal.tool)
                .filter((tool): tool is string => !!tool),
            ),
            metrics: {
              hookErrors: errorSignals.length,
              hookEntries: group.length,
            },
          },
          rootCause:
            "El log acotado de hooks registró ejecuciones con ok=false; revisar el tool y su comando asociado.",
        }),
      );
    }
    if (slowSignals.length > 0) {
      slowSteps += slowSignals.length;
      const durations = slowSignals
        .map((signal) => signal.durationMs)
        .filter((value): value is number => typeof value === "number");
      totalDurationMs += durations.reduce((sum, value) => sum + value, 0);
      findings.push(
        buildFinding({
          category: "slow_step",
          severity:
            Math.max(...durations, 0) >= 30_000 || slowSignals.length >= 3
              ? "high"
              : "medium",
          title: `Hook log: pasos lentos (${slowSignals.length})`,
          evidence: {
            sessionId,
            eventIds: slowSignals.map((signal) => signal.eventId),
            seqs: slowSignals
              .map((signal) => signal.seq)
              .filter((seq): seq is number => typeof seq === "number"),
            paths: [],
            commands: uniqueStrings(
              slowSignals
                .map((signal) => signal.tool)
                .filter((tool): tool is string => !!tool),
            ),
            metrics: {
              hookSlowSteps: slowSignals.length,
              maxDurationMs: Math.max(...durations, 0),
              thresholdMs: SLOW_STEP_THRESHOLD_MS,
            },
          },
          rootCause:
            "El log de hooks registró duraciones >= 10s; conviene telemetría de latencia y revisar comandos lentos.",
        }),
      );
    }
  }

  return { findings, errorCount, slowSteps, totalDurationMs };
}

interface ProposalTemplate {
  slug: string;
  kind: ProposalKind;
  title: string;
  description: string;
  categories: FrictionCategory[];
  expectedMetricDelta: Record<string, number>;
  buildSpec: (platform: WadPlatform, description: string) => Record<string, unknown>;
  verificationCheck: (platform: WadPlatform) => string;
}

function agentSpec(
  platform: WadPlatform,
  slug: string,
  description: string,
  body: string,
): Record<string, unknown> {
  if (platform === "codex") {
    return {
      scope: "project",
      format: "toml",
      name: slug,
      description,
      developer_instructions: body,
    };
  }
  return {
    scope: "project",
    format: "md",
    name: slug,
    description,
    frontmatter: {
      name: slug,
      description,
      tools: "read, grep, glob, bash",
    },
    body,
  };
}

function skillSpec(slug: string, description: string, body: string): Record<string, unknown> {
  return {
    scope: "project",
    name: slug,
    description,
    template: `---\nname: ${slug}\ndescription: ${description}\n---\n\n${body}\n`,
  };
}

function hookSpec(
  platform: WadPlatform,
  action: string,
  extra?: Record<string, unknown>,
): Record<string, unknown> {
  return {
    scope: "project",
    passive: true,
    targetPlatform: platform,
    event: "tool_execution_end",
    telemetryPath: ".what-ai-do/wad-hooks.log",
    action,
    ...(extra ?? {}),
  };
}

function verificationCheckFor(platform: WadPlatform, metricKeys: string[]): string {
  return `mcp-what-ai-do wad evaluate --project . --platform ${platform} --json debe quedar en PASS y prepare_improvement debe mostrar mejora en: ${metricKeys.join(", ")}.`;
}

const PROPOSAL_TEMPLATES: ProposalTemplate[] = [
  {
    slug: "wad-test-verifier",
    kind: "agent",
    title: "Agente wad-test-verifier para verificar tras cada edición",
    description:
      "Subagente project-scoped que ejecuta test/typecheck/build después de editar y reporta fallos citando sesión y seq.",
    categories: ["missing_verification"],
    expectedMetricDelta: { verificationCoverage: 0.25, errorCount: -1 },
    buildSpec: (platform, description) =>
      agentSpec(
        platform,
        "wad-test-verifier",
        description,
        "# wad-test-verifier\n\nEjecuta el comando de verificación más acotado (test, typecheck o build) después de cada cambio relevante.\nNo edites archivos: informa archivos, comandos, salida y evidencia (sessionId, seq).\n",
      ),
    verificationCheck: (platform) =>
      verificationCheckFor(platform, ["verificationCoverage", "errorCount"]),
  },
  {
    slug: "wad-post-edit-verify",
    kind: "hook",
    title: "Hook pasivo de recordatorio de verificación post-edición",
    description:
      "Hook project-scoped que registra cada edición y recuerda ejecutar test/typecheck/build antes de acumular cambios.",
    categories: ["missing_verification", "edit_thrash"],
    expectedMetricDelta: { verificationCoverage: 0.2, editThrashFiles: -1 },
    buildSpec: (platform) =>
      hookSpec(platform, "Recordar verificación tras file_edit y registrar evidencia pasiva en .what-ai-do/wad-hooks.log", {
        trigger: "file_edit",
        reminder: "Ejecuta test/typecheck/build antes de volver a editar el mismo archivo.",
      }),
    verificationCheck: (platform) =>
      verificationCheckFor(platform, ["verificationCoverage", "editThrashFiles"]),
  },
  {
    slug: "wad-diff-auditor",
    kind: "agent",
    title: "Agente wad-diff-auditor para auditar ediciones repetidas",
    description:
      "Subagente project-scoped que revisa el diff acumulado antes de repetir ediciones y exige verificación intermedia.",
    categories: ["edit_thrash"],
    expectedMetricDelta: { editThrashFiles: -1, errorCount: -1 },
    buildSpec: (platform, description) =>
      agentSpec(
        platform,
        "wad-diff-auditor",
        description,
        "# wad-diff-auditor\n\nAntes de editar por tercera vez el mismo archivo, resume el diff y los fallos previos, propone la corrección mínima y exige verificación intermedia.\n",
      ),
    verificationCheck: (platform) =>
      verificationCheckFor(platform, ["editThrashFiles", "errorCount"]),
  },
  {
    slug: "wad-loop-telemetry",
    kind: "hook",
    title: "Hook pasivo de telemetría de bucles, errores y latencia",
    description:
      "Hook project-scoped que registra tool, ok, durationMs y sessionId en .what-ai-do/wad-hooks.log para detectar reintentos y lentitud.",
    categories: ["command_retry", "tool_error", "slow_step"],
    expectedMetricDelta: { retryLoops: -1, errorCount: -1, slowSteps: -1 },
    buildSpec: (platform) =>
      hookSpec(platform, "Registrar tool, ok, durationMs y sessionId en .what-ai-do/wad-hooks.log sin bloquear la ejecución", {
        fields: ["tool", "ok", "durationMs", "sessionId"],
      }),
    verificationCheck: (platform) =>
      verificationCheckFor(platform, ["retryLoops", "errorCount", "slowSteps"]),
  },
  {
    slug: "wad-retry-diagnosis",
    kind: "skill",
    title: "Skill wad-retry-diagnosis para cortar bucles de comandos fallidos",
    description:
      "Skill project-scoped que prohíbe reintentar el mismo comando fallido y exige diagnóstico de causa raíz antes de continuar.",
    categories: ["command_retry"],
    expectedMetricDelta: { retryLoops: -1, errorCount: -1 },
    buildSpec: (_platform, description) =>
      skillSpec(
        "wad-retry-diagnosis",
        description,
        "# wad-retry-diagnosis\n\n1. Si un comando falla dos veces con la misma normalización, detente.\n2. Cita la evidencia (sessionId, seq, comando).\n3. Cambia la hipótesis o reduce el alcance antes de reintentar.\n",
      ),
    verificationCheck: (platform) =>
      verificationCheckFor(platform, ["retryLoops", "errorCount"]),
  },
  {
    slug: "wad-explorer",
    kind: "agent",
    title: "Agente wad-explorer para evitar lecturas y exploraciones redundantes",
    description:
      "Subagente project-scoped que mapea archivos una vez y devuelve rutas y hallazgos reutilizables sin releerlos.",
    categories: ["redundant_read"],
    expectedMetricDelta: { redundantReads: -2 },
    buildSpec: (platform, description) =>
      agentSpec(
        platform,
        "wad-explorer",
        description,
        "# wad-explorer\n\nExplora el repositorio una sola vez, resume archivos y hallazgos con rutas concretas y evita releer los mismos archivos.\n",
      ),
    verificationCheck: (platform) => verificationCheckFor(platform, ["redundantReads"]),
  },
  {
    slug: "wad-exploration-budget",
    kind: "skill",
    title: "Skill wad-exploration-budget para acotar exploración",
    description:
      "Skill project-scoped que limita lecturas repetidas y ráfagas de explore sin avance.",
    categories: ["redundant_read"],
    expectedMetricDelta: { redundantReads: -2 },
    buildSpec: (_platform, description) =>
      skillSpec(
        "wad-exploration-budget",
        description,
        "# wad-exploration-budget\n\n1. Antes de leer un archivo por tercera vez, reutiliza notas previas o delega en wad-explorer.\n2. Tras tres explore seguidos sin edición, cambia a una hipótesis concreta.\n",
      ),
    verificationCheck: (platform) => verificationCheckFor(platform, ["redundantReads"]),
  },
  {
    slug: "wad-failure-triage",
    kind: "skill",
    title: "Skill wad-failure-triage para errores y pasos lentos",
    description:
      "Skill project-scoped que clasifica errores de herramientas y pasos lentos antes de continuar el flujo.",
    categories: ["tool_error", "slow_step"],
    expectedMetricDelta: { errorCount: -1, slowSteps: -1 },
    buildSpec: (_platform, description) =>
      skillSpec(
        "wad-failure-triage",
        description,
        "# wad-failure-triage\n\n1. Cita sessionId, seq y tool/comando de cada error o paso >= 10s.\n2. Reduce el alcance o divide el comando antes de reintentar.\n3. Verifica con test/typecheck/build cuando aplique.\n",
      ),
    verificationCheck: (platform) =>
      verificationCheckFor(platform, ["errorCount", "slowSteps"]),
  },
  {
    slug: "wad-subagent-delegation",
    kind: "skill",
    title: "Skill wad-subagent-delegation para delegar y enlazar subagentes",
    description:
      "Skill project-scoped que exige delegar sesiones largas multi-área y enlazar cada subagente con runId/childSessionId.",
    categories: ["subagent_friction"],
    expectedMetricDelta: { subagentFailureCount: -1 },
    buildSpec: (_platform, description) =>
      skillSpec(
        "wad-subagent-delegation",
        description,
        "# wad-subagent-delegation\n\n1. Si una sesión supera 25 pasos y toca varias áreas, delega en un subagente acotado.\n2. Registra runId y childSessionId para que el subagente quede enlazado.\n3. Si un subagente falla, resume el error y evita relanzarlo sin cambios.\n",
      ),
    verificationCheck: (platform) =>
      verificationCheckFor(platform, ["subagentFailureCount"]),
  },
  {
    slug: "wad-sensitive-guardrail",
    kind: "hook",
    title: "Hook pasivo de guarda para rutas sensibles",
    description:
      "Hook project-scoped que vigila lecturas/ediciones de .env, claves y credenciales y registra evidencia redactada.",
    categories: ["sensitive_touch"],
    expectedMetricDelta: { errorCount: -1 },
    buildSpec: (platform) =>
      hookSpec(platform, "Avisar y registrar accesos a rutas sensibles (.env, *.pem, *.key, credenciales) con redacción", {
        guardrail: true,
        sensitivePatterns: [".env*", "*.pem", "*.key", "*secret*", "*credential*"],
      }),
    verificationCheck: (platform) => verificationCheckFor(platform, ["errorCount"]),
  },
];

function artifactPathFor(
  platform: WadPlatform,
  kind: ProposalKind,
  slug: string,
  projectDir: string | undefined,
): string {
  const root = resolve(projectDir ?? ".");
  const paths = wadPaths(root, platform);
  let target: string;
  if (kind === "agent") {
    const base = paths.agentsDir ?? join(root, ".agents", "agents");
    const ext = platform === "codex" ? "toml" : "md";
    target = join(base, `${slug}.${ext}`);
  } else if (kind === "skill") {
    target = join(paths.skillsDir, slug, "SKILL.md");
  } else if (platform === "pi") {
    target = join(root, ".pi", "extensions", `${slug}.ts`);
  } else if (platform === "claude") {
    target = join(root, ".claude", "hooks", `${slug}.ts`);
  } else if (platform === "opencode") {
    target = join(root, ".opencode", "plugins", `${slug}.ts`);
  } else if (platform === "codex") {
    target = join(root, ".codex", "hooks", `${slug}.ts`);
  } else {
    target = join(root, ".agents", "hooks", `${slug}.ts`);
  }
  return relative(root, target).split(sep).join("/");
}

const KIND_ORDER: Record<ProposalKind, number> = { agent: 0, skill: 1, hook: 2 };

function generateProposals(
  findings: FrictionFinding[],
  platform: WadPlatform,
  projectDir: string | undefined,
): ImprovementProposal[] {
  const proposals: ImprovementProposal[] = [];
  const seenFingerprints = new Set<string>();

  for (const template of PROPOSAL_TEMPLATES) {
    const matching = findings.filter((finding) =>
      template.categories.includes(finding.category),
    );
    if (matching.length === 0) continue;

    const findingIds = matching.map((finding) => finding.id);
    const eventIds = uniqueStrings(
      matching.flatMap((finding) => finding.evidence.eventIds),
    ).slice(0, MAX_PROPOSAL_EVENT_IDS);
    const evidenceIds = uniqueStrings([...findingIds, ...eventIds]);
    const counts = new Map<FrictionCategory, number>();
    for (const finding of matching) {
      counts.set(finding.category, (counts.get(finding.category) ?? 0) + 1);
    }
    const summary = [...counts.entries()]
      .map(([category, count]) => `${category} x${count}`)
      .join(", ");
    const rationale = redactSecrets(
      `${template.description} Motivo: ${summary}. Evidencia (${evidenceIds.length}): ${evidenceIds.join(", ")}.`,
    );
    const artifactPath = artifactPathFor(
      platform,
      template.kind,
      template.slug,
      projectDir,
    );
    const fingerprint = createProposalFingerprint({
      kind: template.kind,
      targetPlatform: platform,
      suggestedArtifactPath: artifactPath,
      title: template.title,
    });
    if (seenFingerprints.has(fingerprint)) continue;
    seenFingerprints.add(fingerprint);

    const description = redactSecrets(template.description);
    proposals.push({
      fingerprint,
      kind: template.kind,
      targetPlatform: platform,
      title: redactSecrets(template.title),
      rationale,
      evidenceIds,
      suggestedArtifactPath: artifactPath,
      suggestedSpec: template.buildSpec(platform, description),
      expectedMetricDelta: { ...template.expectedMetricDelta },
      verificationCheck: template.verificationCheck(platform),
    });
  }

  return proposals.sort((a, b) => {
    const kindDiff = KIND_ORDER[a.kind] - KIND_ORDER[b.kind];
    if (kindDiff !== 0) return kindDiff;
    return a.suggestedArtifactPath.localeCompare(b.suggestedArtifactPath);
  });
}

const LOWER_IS_BETTER: Array<keyof ProcessMetrics> = [
  "errorCount",
  "errorRate",
  "retryLoops",
  "editThrashFiles",
  "redundantReads",
  "slowSteps",
  "subagentFailureCount",
  "totalDurationMs",
];

function isImproved(deltas: Partial<Record<keyof ProcessMetrics, number>>): boolean {
  let positive = 0;
  let negative = 0;
  const coverage = deltas.verificationCoverage ?? 0;
  if (coverage > 0) positive += 1;
  else if (coverage < 0) negative += 1;
  for (const key of LOWER_IS_BETTER) {
    const delta = deltas[key] ?? 0;
    if (delta < 0) positive += 1;
    else if (delta > 0) negative += 1;
  }
  return positive > negative;
}

function buildBaselineComparison(
  baselineMetrics: ProcessMetrics,
  baselineSessions: number,
  currentMetrics: ProcessMetrics,
  currentSessions: number,
): BaselineComparison {
  const deltas = computeMetricDelta(baselineMetrics, currentMetrics);
  return {
    baselineSessions,
    currentSessions,
    deltas,
    improved: isImproved(deltas),
  };
}

function redactDeep(value: unknown): unknown {
  if (typeof value === "string") return redactSecrets(value);
  if (Array.isArray(value)) return value.map(redactDeep);
  if (isRecord(value)) {
    const out: Record<string, unknown> = {};
    for (const [key, nested] of Object.entries(value)) {
      out[redactSecrets(key)] = redactDeep(nested);
    }
    return out;
  }
  return value;
}

function sortSessions(sessions: TraceSession[]): TraceSession[] {
  return [...sessions].sort(
    (a, b) =>
      a.createdAt - b.createdAt || a.id.localeCompare(b.id),
  );
}

function inferPlatformFromSessions(
  sessions: TraceSession[],
  getEvents: (sessionId: string) => TraceEvent[],
): WadPlatform | undefined {
  const inferred = new Set<WadPlatform>();
  for (const session of sessions) {
    const detected = platformFromSession(session, getEvents(session.id));
    if (detected) inferred.add(detected);
  }
  return inferred.size === 1 ? inferred.values().next().value : undefined;
}

export function analyzeProcesses(options: AnalyzeProcessOptions): ProcessAnalysisReport {
  const { store } = options;
  const projectDir = options.projectDir;
  const includeChildren = options.includeChildren ?? true;
  const includeHooksLog = options.includeHooksLog ?? true;

  const allRaw = store.listSessions(10000);
  let filtered = allRaw;
  if (options.workspaceRoot) {
    const targetRoot = resolve(options.workspaceRoot);
    filtered = filtered.filter((session) => {
      if (!session.workspaceRoot) return false;
      try {
        return resolve(session.workspaceRoot) === targetRoot;
      } catch {
        return session.workspaceRoot === options.workspaceRoot;
      }
    });
  }

  let selectedRoots: TraceSession[];
  if (options.sessionId) {
    const found =
      allRaw.find((session) => session.id === options.sessionId) ??
      store.getSession(options.sessionId);
    if (!found) {
      throw new Error(`Sesión no encontrada: ${options.sessionId}`);
    }
    selectedRoots = [found];
  } else {
    const sortedByRecent = [...filtered].sort(
      (a, b) =>
        b.updatedAt - a.updatedAt ||
        b.createdAt - a.createdAt ||
        a.id.localeCompare(b.id),
    );
    const limit = Math.max(1, options.lastN ?? 10);
    selectedRoots = sortedByRecent.slice(0, limit);
  }

  const selectedIds = new Set<string>();
  const queue: TraceSession[] = [...selectedRoots];
  while (queue.length > 0) {
    const current = queue.shift()!;
    if (selectedIds.has(current.id)) continue;
    selectedIds.add(current.id);
    if (!includeChildren) continue;
    const children = allRaw.filter(
      (candidate) =>
        candidate.parentSessionId === current.id && candidate.id !== current.id,
    );
    for (const child of children) {
      if (!selectedIds.has(child.id)) queue.push(child);
    }
  }

  const selectedSessions = sortSessions(
    [...selectedIds]
      .map((id) => allRaw.find((session) => session.id === id))
      .filter((session): session is TraceSession => !!session),
  );

  const eventCache = new Map<string, TraceEvent[]>();
  const getEvents = (sessionId: string): TraceEvent[] => {
    const cached = eventCache.get(sessionId);
    if (cached) return cached;
    const events = store.getSessionEvents(sessionId);
    eventCache.set(sessionId, events);
    return events;
  };
  for (const session of selectedSessions) getEvents(session.id);

  const platform =
    options.platform ??
    inferPlatformFromSessions(selectedSessions, getEvents) ??
    (projectDir ? detectWadPlatform({ cwd: projectDir }).platform : "generic");

  const core = analyzeSessionsCore(selectedSessions, allRaw, getEvents);
  const metrics: ProcessMetrics = { ...core.metrics };
  const findings: FrictionFinding[] = [...core.findings];

  if (includeHooksLog && projectDir) {
    const hookResult = analyzeHooksLog(projectDir, selectedIds);
    if (hookResult.findings.length > 0) {
      findings.push(...hookResult.findings);
      metrics.errorCount += hookResult.errorCount;
      const hookDenominator = metrics.totalEvents + hookResult.errorCount;
      metrics.errorRate =
        hookDenominator > 0 ? round(metrics.errorCount / hookDenominator) : 0;
      metrics.slowSteps += hookResult.slowSteps;
      metrics.totalDurationMs = round(
        metrics.totalDurationMs + hookResult.totalDurationMs,
      );
    }
  }

  let baselineComparison: BaselineComparison | null = null;
  const earlier = filtered
    .filter((session) => !selectedIds.has(session.id))
    .sort(
      (a, b) =>
        a.createdAt - b.createdAt || a.id.localeCompare(b.id),
    );
  if (earlier.length > 0) {
    const baselineSessions = earlier.slice(-MAX_BASELINE_SESSIONS);
    const baselineResult = analyzeSessionsCore(baselineSessions, allRaw, getEvents);
    baselineComparison = buildBaselineComparison(
      baselineResult.metrics,
      baselineSessions.length,
      metrics,
      selectedSessions.length,
    );
  } else if (projectDir) {
    const loaded = loadLearningLedger(projectDir);
    if (loaded.exists && loaded.valid) {
      const candidates = loaded.ledger.entries
        .filter((entry) => entry.metricsAfter || entry.metricsBefore)
        .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
      const latest = candidates[0];
      const baselineMetrics = latest?.metricsAfter ?? latest?.metricsBefore;
      if (baselineMetrics) {
        baselineComparison = buildBaselineComparison(
          baselineMetrics,
          0,
          metrics,
          selectedSessions.length,
        );
      }
    }
  }

  const proposals = generateProposals(findings, platform, projectDir);
  const report: ProcessAnalysisReport = {
    analyzedSessions: selectedSessions.map((session) => session.id),
    metrics,
    baselineComparison,
    findings,
    proposals,
    generatedAt: options.now ?? new Date().toISOString(),
  };

  return redactDeep(report) as ProcessAnalysisReport;
}
