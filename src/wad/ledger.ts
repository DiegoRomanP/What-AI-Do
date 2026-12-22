import {
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { redactSecrets } from "../capture/redaction";
import type {
  ImprovementProposal,
  LedgerStatus,
  ProcessMetrics,
  ProposalKind,
  WadLearningEntry,
  WadLearningLedger,
} from "./types";
import type { WadPlatform } from "./platform";

export const WAD_LEARNING_RELATIVE = ".what-ai-do/wad-learning.json";
export const WAD_LEARNING_VERSION = 1;

export const PROCESS_METRIC_KEYS: Array<keyof ProcessMetrics> = [
  "totalEvents",
  "errorCount",
  "errorRate",
  "retryLoops",
  "editThrashFiles",
  "redundantReads",
  "slowSteps",
  "verificationCoverage",
  "subagentCount",
  "subagentFailureCount",
  "totalDurationMs",
];

const VALID_KINDS: ProposalKind[] = ["agent", "skill", "hook"];
const VALID_STATUSES: LedgerStatus[] = ["proposed", "applied", "verified", "rejected"];
const VALID_PLATFORMS: WadPlatform[] = ["pi", "claude", "opencode", "codex", "antigravity", "generic"];
const ALLOWED_TRANSITIONS: Record<LedgerStatus, LedgerStatus[]> = {
  proposed: ["applied", "rejected"],
  applied: ["verified", "rejected"],
  verified: [],
  rejected: [],
};

export class LearningLedgerError extends Error {
  readonly code: string;

  constructor(code: string, message: string) {
    super(message);
    this.name = "LearningLedgerError";
    this.code = code;
  }
}

export interface LedgerValidationResult {
  ok: boolean;
  errors: string[];
  ledger: WadLearningLedger;
}

export interface LoadedLearningLedger {
  exists: boolean;
  valid: boolean;
  errors: string[];
  ledger: WadLearningLedger;
  path: string | null;
}

export interface ApplyProposalOptions {
  metricsBefore?: ProcessMetrics;
  status?: LedgerStatus;
  note?: string;
  now?: string;
}

export interface ApplyProposalResult {
  ledger: WadLearningLedger;
  entry: WadLearningEntry;
  created: boolean;
  changed: boolean;
}

export interface TransitionEntryOptions {
  metricsAfter?: ProcessMetrics;
  note?: string;
  now?: string;
}

export interface TransitionEntryResult {
  ledger: WadLearningLedger;
  entry: WadLearningEntry;
  changed: boolean;
}

function isInsideDir(root: string, target: string): boolean {
  return target === root || target.startsWith(root + sep);
}

function lstatSafe(path: string) {
  try {
    return lstatSync(path);
  } catch {
    return null;
  }
}

function emptyLedger(): WadLearningLedger {
  return { version: WAD_LEARNING_VERSION, entries: [] };
}

export function canTransitionLedgerStatus(from: LedgerStatus, to: LedgerStatus): boolean {
  return from === to || ALLOWED_TRANSITIONS[from].includes(to);
}

/**
 * Resolve `.what-ai-do/wad-learning.json` with strict containment checks.
 * Rejects symlinked directories/files and writes outside the project root.
 */
export function resolveLedgerPath(projectDir: string): string {
  const root = resolve(projectDir);
  if (!existsSync(root)) {
    throw new LearningLedgerError("PROJECT_MISSING", `El proyecto no existe: ${projectDir}`);
  }
  const rootStat = statSync(root);
  if (!rootStat.isDirectory()) {
    throw new LearningLedgerError("PROJECT_NOT_DIRECTORY", `La ruta del proyecto no es un directorio: ${projectDir}`);
  }
  const realRoot = realpathSync(root);

  const metaDir = join(root, ".what-ai-do");
  const metaStat = lstatSafe(metaDir);
  if (metaStat) {
    if (metaStat.isSymbolicLink()) {
      throw new LearningLedgerError("LEDGER_PATH_UNSAFE", "El directorio .what-ai-do no puede ser un enlace simbólico.");
    }
    if (!metaStat.isDirectory()) {
      throw new LearningLedgerError("LEDGER_PATH_UNSAFE", ".what-ai-do existe pero no es un directorio.");
    }
    const realMeta = realpathSync(metaDir);
    if (!isInsideDir(realRoot, realMeta)) {
      throw new LearningLedgerError("LEDGER_PATH_UNSAFE", "El directorio .what-ai-do apunta fuera del proyecto.");
    }
  }

  const ledgerPath = join(metaDir, "wad-learning.json");
  const ledgerStat = lstatSafe(ledgerPath);
  if (ledgerStat) {
    if (ledgerStat.isSymbolicLink() || !ledgerStat.isFile()) {
      throw new LearningLedgerError("LEDGER_PATH_UNSAFE", "wad-learning.json debe ser un archivo regular dentro del proyecto.");
    }
    const realLedger = realpathSync(ledgerPath);
    if (!isInsideDir(realRoot, realLedger)) {
      throw new LearningLedgerError("LEDGER_PATH_UNSAFE", "wad-learning.json apunta fuera del proyecto.");
    }
  }

  return ledgerPath;
}

function validateArtifactPath(value: unknown, projectDir: string | undefined): string | null {
  if (typeof value !== "string" || value.trim().length === 0) {
    return "suggestedArtifactPath debe ser una cadena no vacía";
  }
  if (value.includes("\0")) return "suggestedArtifactPath contiene caracteres inválidos";
  if (isAbsolute(value) || /^[A-Za-z]:[\\/]/.test(value) || value.startsWith("~")) {
    return `suggestedArtifactPath fuera del proyecto: ${value}`;
  }
  const segments = value.split(/[\\/]/);
  if (segments.includes("..") || segments.includes("~")) {
    return `suggestedArtifactPath contiene segmentos no permitidos: ${value}`;
  }
  if (value.includes("/home/") || value.includes("~/")) {
    return `suggestedArtifactPath referencia rutas globales: ${value}`;
  }
  if (projectDir) {
    const root = resolve(projectDir);
    const resolved = resolve(root, value);
    if (!isInsideDir(root, resolved)) {
      return `suggestedArtifactPath fuera del proyecto: ${value}`;
    }
  }
  return null;
}

function validateMetricsSnapshot(value: unknown, field: string, errors: string[]): void {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    errors.push(`${field} debe ser un objeto de métricas`);
    return;
  }
  const record = value as Record<string, unknown>;
  for (const key of PROCESS_METRIC_KEYS) {
    const metric = record[key];
    if (typeof metric !== "number" || !Number.isFinite(metric)) {
      errors.push(`${field}.${key} debe ser un número finito`);
    }
  }
}

function validateMetricDelta(value: unknown, field: string, errors: string[]): void {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    errors.push(`${field} debe ser un objeto de deltas`);
    return;
  }
  const record = value as Record<string, unknown>;
  for (const [key, metric] of Object.entries(record)) {
    if (!PROCESS_METRIC_KEYS.includes(key as keyof ProcessMetrics)) {
      errors.push(`${field} contiene una métrica desconocida: ${key}`);
      continue;
    }
    if (typeof metric !== "number" || !Number.isFinite(metric)) {
      errors.push(`${field}.${key} debe ser un número finito`);
    }
  }
}

export function validateLearningLedger(
  value: unknown,
  opts?: { projectDir?: string },
): LedgerValidationResult {
  const errors: string[] = [];
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return { ok: false, errors: ["El ledger debe ser un objeto JSON"], ledger: emptyLedger() };
  }

  const record = value as Record<string, unknown>;
  if (record.version !== WAD_LEARNING_VERSION) {
    errors.push(`El ledger debe tener version ${WAD_LEARNING_VERSION}`);
  }
  if (!Array.isArray(record.entries)) {
    errors.push("El ledger debe declarar entries como array");
    return { ok: false, errors, ledger: emptyLedger() };
  }

  const seenFingerprints = new Set<string>();
  record.entries.forEach((rawEntry, index) => {
    const prefix = `entries[${index}]`;
    if (!rawEntry || typeof rawEntry !== "object" || Array.isArray(rawEntry)) {
      errors.push(`${prefix} debe ser un objeto`);
      return;
    }
    const entry = rawEntry as Record<string, unknown>;
    if (typeof entry.fingerprint !== "string" || entry.fingerprint.trim().length === 0) {
      errors.push(`${prefix}.fingerprint debe ser una cadena no vacía`);
    } else if (seenFingerprints.has(entry.fingerprint)) {
      errors.push(`${prefix}.fingerprint duplicado: ${entry.fingerprint}`);
    } else {
      seenFingerprints.add(entry.fingerprint);
    }
    if (!VALID_KINDS.includes(entry.kind as ProposalKind)) {
      errors.push(`${prefix}.kind debe ser agent, skill o hook`);
    }
    if (typeof entry.title !== "string" || entry.title.trim().length === 0) {
      errors.push(`${prefix}.title debe ser una cadena no vacía`);
    }
    if (!VALID_STATUSES.includes(entry.status as LedgerStatus)) {
      errors.push(`${prefix}.status debe ser proposed, applied, verified o rejected`);
    }
    for (const key of ["createdAt", "updatedAt"] as const) {
      const timestamp = entry[key];
      if (typeof timestamp !== "string" || Number.isNaN(Date.parse(timestamp))) {
        errors.push(`${prefix}.${key} debe ser una fecha ISO válida`);
      }
    }
    if (
      !Array.isArray(entry.evidenceIds) ||
      entry.evidenceIds.some((id) => typeof id !== "string" || id.trim().length === 0)
    ) {
      errors.push(`${prefix}.evidenceIds debe ser un array de cadenas no vacías`);
    }
    if (!VALID_PLATFORMS.includes(entry.targetPlatform as WadPlatform)) {
      errors.push(`${prefix}.targetPlatform no es una plataforma WAD válida`);
    }
    const artifactError = validateArtifactPath(entry.suggestedArtifactPath, opts?.projectDir);
    if (artifactError) errors.push(`${prefix}.${artifactError}`);

    if (entry.metricsBefore !== undefined) {
      validateMetricsSnapshot(entry.metricsBefore, `${prefix}.metricsBefore`, errors);
    }
    if (entry.metricsAfter !== undefined) {
      validateMetricsSnapshot(entry.metricsAfter, `${prefix}.metricsAfter`, errors);
    }
    if (entry.metricDelta !== undefined) {
      validateMetricDelta(entry.metricDelta, `${prefix}.metricDelta`, errors);
    }
    if (entry.note !== undefined && typeof entry.note !== "string") {
      errors.push(`${prefix}.note debe ser una cadena`);
    }
  });

  if (errors.length === 0) {
    const serialized = JSON.stringify(value);
    if (redactSecrets(serialized) !== serialized) {
      errors.push("El ledger contiene secretos o tokens potenciales; redáctalos antes de escribirlo.");
    }
  }

  if (errors.length > 0) {
    return { ok: false, errors, ledger: emptyLedger() };
  }
  return { ok: true, errors: [], ledger: value as WadLearningLedger };
}

export function loadLearningLedger(projectDir: string): LoadedLearningLedger {
  const root = resolve(projectDir);
  if (!existsSync(root)) {
    return { exists: false, valid: true, errors: [], ledger: emptyLedger(), path: null };
  }

  let ledgerPath: string;
  try {
    ledgerPath = resolveLedgerPath(projectDir);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    const rawCandidate = join(root, ".what-ai-do", "wad-learning.json");
    return {
      exists: lstatSafe(rawCandidate) !== null,
      valid: false,
      errors: [message],
      ledger: emptyLedger(),
      path: null,
    };
  }

  if (!existsSync(ledgerPath)) {
    return { exists: false, valid: true, errors: [], ledger: emptyLedger(), path: ledgerPath };
  }

  let raw: string;
  try {
    raw = readFileSync(ledgerPath, "utf8");
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return {
      exists: true,
      valid: false,
      errors: [`No se pudo leer el ledger: ${message}`],
      ledger: emptyLedger(),
      path: ledgerPath,
    };
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return {
      exists: true,
      valid: false,
      errors: [`El ledger no es JSON válido: ${message}`],
      ledger: emptyLedger(),
      path: ledgerPath,
    };
  }

  const validation = validateLearningLedger(parsed, { projectDir: root });
  return {
    exists: true,
    valid: validation.ok,
    errors: validation.errors,
    ledger: validation.ledger,
    path: ledgerPath,
  };
}

export function saveLearningLedger(projectDir: string, ledger: WadLearningLedger): string {
  const validation = validateLearningLedger(ledger, { projectDir });
  if (!validation.ok) {
    throw new LearningLedgerError("LEDGER_INVALID", validation.errors.join("; "));
  }

  const ledgerPath = resolveLedgerPath(projectDir);
  const content = `${JSON.stringify(ledger, null, 2)}\n`;
  if (existsSync(ledgerPath)) {
    try {
      if (readFileSync(ledgerPath, "utf8") === content) {
        return ledgerPath;
      }
    } catch {
      // Fall through to overwrite after containment checks.
    }
  }

  const dir = dirname(ledgerPath);
  mkdirSync(dir, { recursive: true });
  // Re-check after creating the directory in case of a race or pre-existing symlink.
  resolveLedgerPath(projectDir);

  const tempPath = join(dir, `.wad-learning.${process.pid}.${Date.now()}.tmp`);
  try {
    writeFileSync(tempPath, content, { encoding: "utf8", flag: "wx" });
    renameSync(tempPath, ledgerPath);
  } catch (err) {
    try {
      unlinkSync(tempPath);
    } catch {
      // ignore cleanup failure
    }
    const message = err instanceof Error ? err.message : String(err);
    throw new LearningLedgerError("LEDGER_WRITE_FAILED", `No se pudo escribir el ledger: ${message}`);
  }
  return ledgerPath;
}

export function roundMetric(value: number): number {
  return Math.round(value * 1_000_000) / 1_000_000;
}

export function computeMetricDelta(
  before: ProcessMetrics,
  after: ProcessMetrics,
): Partial<Record<keyof ProcessMetrics, number>> {
  const delta: Partial<Record<keyof ProcessMetrics, number>> = {};
  for (const key of PROCESS_METRIC_KEYS) {
    delta[key] = roundMetric(after[key] - before[key]);
  }
  return delta;
}

function sanitizeString(value: string): string {
  return redactSecrets(value);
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

export function createProposalFingerprint(input: {
  kind: ProposalKind;
  targetPlatform: WadPlatform;
  suggestedArtifactPath: string;
  title?: string;
}): string {
  const stable = [
    "wad-proposal-v1",
    input.kind,
    input.targetPlatform,
    input.suggestedArtifactPath,
  ].join("|");
  let hash = 2166136261;
  for (let i = 0; i < stable.length; i++) {
    hash ^= stable.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  return `fp-${(hash >>> 0).toString(16).padStart(8, "0")}`;
}

export function applyProposalToLedger(
  ledger: WadLearningLedger,
  proposal: ImprovementProposal,
  opts?: ApplyProposalOptions,
): ApplyProposalResult {
  const now = opts?.now ?? new Date().toISOString();
  const sanitizedEvidence = uniqueStrings(proposal.evidenceIds.map((id) => sanitizeString(id)));
  const existingIndex = ledger.entries.findIndex((entry) => entry.fingerprint === proposal.fingerprint);

  if (existingIndex >= 0) {
    const existing = ledger.entries[existingIndex];
    const mergedEvidence = uniqueStrings([...existing.evidenceIds, ...sanitizedEvidence]);
    const note = opts?.note !== undefined ? sanitizeString(opts.note) : existing.note;
    const evidenceChanged = mergedEvidence.length !== existing.evidenceIds.length;
    const noteChanged = opts?.note !== undefined && note !== existing.note;
    if (!evidenceChanged && !noteChanged) {
      return { ledger, entry: existing, created: false, changed: false };
    }
    const updated: WadLearningEntry = {
      ...existing,
      evidenceIds: mergedEvidence,
      note,
      updatedAt: now,
    };
    const entries = ledger.entries.map((entry, index) => (index === existingIndex ? updated : entry));
    return { ledger: { ...ledger, entries }, entry: updated, created: false, changed: true };
  }

  const entry: WadLearningEntry = {
    fingerprint: proposal.fingerprint,
    kind: proposal.kind,
    title: sanitizeString(proposal.title),
    status: opts?.status ?? "proposed",
    createdAt: now,
    updatedAt: now,
    evidenceIds: sanitizedEvidence,
    targetPlatform: proposal.targetPlatform,
    suggestedArtifactPath: proposal.suggestedArtifactPath,
    ...(opts?.metricsBefore ? { metricsBefore: opts.metricsBefore } : {}),
    ...(opts?.note !== undefined ? { note: sanitizeString(opts.note) } : {}),
  };
  return {
    ledger: { ...ledger, entries: [...ledger.entries, entry] },
    entry,
    created: true,
    changed: true,
  };
}

export function transitionLearningEntry(
  ledger: WadLearningLedger,
  fingerprint: string,
  nextStatus: LedgerStatus,
  opts?: TransitionEntryOptions,
): TransitionEntryResult {
  const index = ledger.entries.findIndex((entry) => entry.fingerprint === fingerprint);
  if (index < 0) {
    throw new LearningLedgerError("ENTRY_NOT_FOUND", `No existe una entrada con fingerprint ${fingerprint}`);
  }
  const existing = ledger.entries[index];
  if (!VALID_STATUSES.includes(nextStatus)) {
    throw new LearningLedgerError("INVALID_STATUS", `Estado inválido: ${String(nextStatus)}`);
  }
  if (!canTransitionLedgerStatus(existing.status, nextStatus)) {
    throw new LearningLedgerError(
      "INVALID_TRANSITION",
      `Transición no permitida: ${existing.status} -> ${nextStatus}`,
    );
  }

  const now = opts?.now ?? new Date().toISOString();
  const note = opts?.note !== undefined ? sanitizeString(opts.note) : existing.note;
  const metricsAfter = opts?.metricsAfter ?? existing.metricsAfter;
  const metricDelta =
    metricsAfter && existing.metricsBefore
      ? computeMetricDelta(existing.metricsBefore, metricsAfter)
      : existing.metricDelta;

  const nextEntry: WadLearningEntry = {
    ...existing,
    status: nextStatus,
    updatedAt: now,
    ...(note !== undefined ? { note } : {}),
    ...(metricsAfter !== undefined ? { metricsAfter } : {}),
    ...(metricDelta !== undefined ? { metricDelta } : {}),
  };

  const hasChange =
    existing.status !== nextStatus ||
    JSON.stringify(existing.metricsAfter ?? null) !== JSON.stringify(nextEntry.metricsAfter ?? null) ||
    JSON.stringify(existing.metricDelta ?? null) !== JSON.stringify(nextEntry.metricDelta ?? null) ||
    existing.note !== nextEntry.note;

  if (!hasChange) {
    return { ledger, entry: existing, changed: false };
  }

  const entries = ledger.entries.map((entry, entryIndex) =>
    entryIndex === index ? nextEntry : entry,
  );
  return { ledger: { ...ledger, entries }, entry: nextEntry, changed: true };
}

export function recordProposalInLedger(
  projectDir: string,
  proposal: ImprovementProposal,
  opts?: ApplyProposalOptions,
): ApplyProposalResult & { path: string } {
  const loaded = loadLearningLedger(projectDir);
  if (loaded.exists && !loaded.valid) {
    throw new LearningLedgerError("LEDGER_INVALID", loaded.errors.join("; "));
  }
  const applied = applyProposalToLedger(loaded.ledger, proposal, opts);
  const path = applied.changed
    ? saveLearningLedger(projectDir, applied.ledger)
    : (loaded.path ?? resolveLedgerPath(projectDir));
  return { ...applied, path };
}

export function transitionLedgerEntry(
  projectDir: string,
  fingerprint: string,
  nextStatus: LedgerStatus,
  opts?: TransitionEntryOptions,
): TransitionEntryResult & { path: string } {
  const loaded = loadLearningLedger(projectDir);
  if (!loaded.exists) {
    throw new LearningLedgerError("LEDGER_MISSING", "No existe .what-ai-do/wad-learning.json en el proyecto.");
  }
  if (!loaded.valid) {
    throw new LearningLedgerError("LEDGER_INVALID", loaded.errors.join("; "));
  }
  const transitioned = transitionLearningEntry(loaded.ledger, fingerprint, nextStatus, opts);
  const path = transitioned.changed
    ? saveLearningLedger(projectDir, transitioned.ledger)
    : (loaded.path ?? resolveLedgerPath(projectDir));
  return { ...transitioned, path };
}
