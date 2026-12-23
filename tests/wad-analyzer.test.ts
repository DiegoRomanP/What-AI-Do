import { afterAll, describe, expect, test } from "bun:test";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { TraceStore } from "../src/store/sqlite";
import {
  analyzeProcesses,
  MISSING_VERIFICATION_STEP_THRESHOLD,
  SLOW_STEP_THRESHOLD_MS,
} from "../src/wad/analyzer";
import {
  applyProposalToLedger,
  canTransitionLedgerStatus,
  computeMetricDelta,
  createProposalFingerprint,
  LearningLedgerError,
  loadLearningLedger,
  recordProposalInLedger,
  resolveLedgerPath,
  saveLearningLedger,
  transitionLedgerEntry,
  transitionLearningEntry,
  validateLearningLedger,
  WAD_LEARNING_RELATIVE,
} from "../src/wad/ledger";
import type { WadPlatform } from "../src/wad/platform";
import type {
  FrictionCategory,
  FrictionFinding,
  ImprovementProposal,
  ProcessAnalysisReport,
  ProcessMetrics,
  WadLearningEntry,
  WadLearningLedger,
} from "../src/wad/types";

const tempDirs: string[] = [];
const stores: TraceStore[] = [];
let tick = 1_700_000_000_000;

function nextTs(): number {
  tick += 10;
  return tick;
}

function makeTempDir(prefix = "wad-analyzer-"): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function makeFixture(): { projectDir: string; store: TraceStore } {
  const projectDir = makeTempDir("wad-project-");
  const store = new TraceStore(join(projectDir, "trace.sqlite"));
  stores.push(store);
  return { projectDir, store };
}

afterAll(() => {
  for (const store of stores) {
    try {
      store.close();
    } catch {
      // ignore cleanup failures
    }
  }
  for (const dir of tempDirs) {
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {
      // ignore cleanup failures
    }
  }
});

function createSession(
  store: TraceStore,
  projectDir: string,
  opts: {
    id?: string;
    title?: string;
    timestamp?: number;
    workspaceRoot?: string;
    parentSessionId?: string;
    runId?: string;
    originToolCallId?: string;
    agentType?: string;
  } = {},
) {
  return store.createSession({
    id: opts.id,
    title: opts.title ?? "WAD test session",
    agentName: "pi",
    workspaceRoot: opts.workspaceRoot ?? projectDir,
    timestamp: opts.timestamp ?? nextTs(),
    parentSessionId: opts.parentSessionId,
    runId: opts.runId,
    originToolCallId: opts.originToolCallId,
    agentType: opts.agentType,
    source: opts.parentSessionId ? "pi-bridge-child" : "pi-bridge",
  });
}

function addThought(store: TraceStore, sessionId: string, summary = "thinking") {
  return store.appendEvent(sessionId, {
    type: "thought",
    source: "pi-bridge",
    timestamp: nextTs(),
    payload: { summary, detail: `${summary} detail` },
  });
}

function addCommand(
  store: TraceStore,
  sessionId: string,
  command: string,
  opts: {
    status?: "ok" | "error";
    durationMs?: number;
    exitCode?: number | null;
    stderr?: string;
    stdout?: string;
    source?: "pi-bridge" | "claude-hook";
  } = {},
) {
  return store.appendEvent(sessionId, {
    type: "command",
    source: opts.source ?? "pi-bridge",
    timestamp: nextTs(),
    durationMs: opts.durationMs,
    payload: {
      command,
      cwd: ".",
      exitCode: opts.exitCode ?? (opts.status === "error" ? 1 : 0),
      stdout: opts.stdout ?? "",
      stderr: opts.stderr ?? "",
      status: opts.status ?? "ok",
    },
  });
}

function addEdit(
  store: TraceStore,
  sessionId: string,
  path: string,
  summary = "edit",
) {
  return store.appendEvent(sessionId, {
    type: "file_edit",
    source: "pi-bridge",
    timestamp: nextTs(),
    payload: {
      path,
      changeType: "modify",
      summary,
      diffHunks: [],
      additions: 1,
      deletions: 0,
    },
  });
}

function addRead(
  store: TraceStore,
  sessionId: string,
  path: string,
  preview = "preview",
) {
  return store.appendEvent(sessionId, {
    type: "file_read",
    source: "pi-bridge",
    timestamp: nextTs(),
    payload: { path, lineStart: 1, lineEnd: 20, preview },
  });
}

function addExplore(
  store: TraceStore,
  sessionId: string,
  path: string,
  pattern = "needle",
) {
  return store.appendEvent(sessionId, {
    type: "explore",
    source: "pi-bridge",
    timestamp: nextTs(),
    payload: { path, action: "grep", pattern, entries: ["a.ts"], totalCount: 1 },
  });
}

function addToolCall(
  store: TraceStore,
  sessionId: string,
  toolName: string,
  status: "ok" | "error",
  durationMs?: number,
  resultPreview = "result",
) {
  return store.appendEvent(sessionId, {
    type: "tool_call",
    source: "pi-bridge",
    timestamp: nextTs(),
    durationMs,
    payload: { toolName, args: {}, resultPreview, status },
  });
}

function addSubagent(
  store: TraceStore,
  sessionId: string,
  opts: {
    agentName?: string;
    status?: "running" | "ok" | "error";
    runId?: string;
    childSessionId?: string;
    task?: string;
  } = {},
) {
  return store.appendEvent(sessionId, {
    type: "subagent",
    source: "pi-bridge",
    timestamp: nextTs(),
    payload: {
      agentName: opts.agentName ?? "explorer",
      task: opts.task ?? "explore repository",
      status: opts.status ?? "running",
      runId: opts.runId,
      childSessionId: opts.childSessionId,
    },
  });
}

function findingsByCategory(
  report: ProcessAnalysisReport,
  category: FrictionCategory,
  sessionId?: string,
): FrictionFinding[] {
  return report.findings.filter(
    (finding) =>
      finding.category === category &&
      (sessionId === undefined || finding.evidence.sessionId === sessionId),
  );
}

function metrics(overrides: Partial<ProcessMetrics> = {}): ProcessMetrics {
  return {
    totalEvents: 10,
    errorCount: 0,
    errorRate: 0,
    retryLoops: 0,
    editThrashFiles: 0,
    redundantReads: 0,
    slowSteps: 0,
    verificationCoverage: 1,
    subagentCount: 0,
    subagentFailureCount: 0,
    totalDurationMs: 0,
    ...overrides,
  };
}

function ledgerEntry(overrides: Partial<WadLearningEntry> = {}): WadLearningEntry {
  return {
    fingerprint: "fp-12345678",
    kind: "agent",
    title: "Crear agente de verificación",
    status: "proposed",
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
    evidenceIds: ["finding-1"],
    targetPlatform: "claude",
    suggestedArtifactPath: ".claude/agents/wad-test-verifier.md",
    ...overrides,
  };
}

function proposal(overrides: Partial<ImprovementProposal> = {}): ImprovementProposal {
  return {
    fingerprint: createProposalFingerprint({
      kind: "agent",
      targetPlatform: "claude",
      suggestedArtifactPath: ".claude/agents/wad-test-verifier.md",
    }),
    kind: "agent",
    targetPlatform: "claude",
    title: "Agente wad-test-verifier",
    rationale: "Evidencia: finding-1",
    evidenceIds: ["finding-1"],
    suggestedArtifactPath: ".claude/agents/wad-test-verifier.md",
    suggestedSpec: { scope: "project", name: "wad-test-verifier" },
    expectedMetricDelta: { verificationCoverage: 0.25 },
    verificationCheck: "bun run src/cli.ts wad evaluate --project . --platform claude --json",
    ...overrides,
  };
}

describe("wad analyzer friction detectors", () => {
  test("detects repeated normalized command failures and consecutive failing runs with evidence", () => {
    const { projectDir, store } = makeFixture();
    const retrySession = createSession(store, projectDir, { id: "sess-retry" });
    const firstFail = addCommand(store, retrySession.id, "bun test --path src/a.ts", {
      status: "error",
      stderr: "fail",
    });
    addCommand(store, retrySession.id, "bun   test --path src/a.ts", {
      status: "error",
      stderr: "fail again",
    });
    addCommand(store, retrySession.id, "bun test --path src/a.ts", { status: "ok" });

    const consecutiveSession = createSession(store, projectDir, { id: "sess-consecutive" });
    const c1 = addCommand(store, consecutiveSession.id, "bun test", { status: "error" });
    const c2 = addCommand(store, consecutiveSession.id, "bun run lint", { status: "error" });
    const c3 = addCommand(store, consecutiveSession.id, "bun run build", { status: "error" });
    addCommand(store, consecutiveSession.id, "bun run typecheck", { status: "ok" });

    const report = analyzeProcesses({
      store,
      projectDir,
      platform: "claude",
      includeHooksLog: false,
      now: "2026-01-03T00:00:00.000Z",
    });

    const retryFindings = findingsByCategory(report, "command_retry", retrySession.id);
    expect(retryFindings.length).toBe(1);
    const retry = retryFindings[0];
    expect(retry.severity).toBe("medium");
    expect(retry.evidence.commands).toEqual(["bun test --path src/a.ts"]);
    expect(retry.evidence.eventIds).toContain(firstFail.id);
    expect(retry.evidence.seqs).toEqual([firstFail.seq, firstFail.seq + 1]);
    expect(retry.evidence.metrics.failures).toBe(2);
    expect(retry.evidence.metrics.occurrences).toBe(3);

    const consecutiveFindings = findingsByCategory(
      report,
      "command_retry",
      consecutiveSession.id,
    );
    expect(consecutiveFindings.length).toBe(1);
    const consecutive = consecutiveFindings[0];
    expect(consecutive.evidence.eventIds).toEqual([c1.id, c2.id, c3.id]);
    expect(consecutive.evidence.commands).toEqual(["bun test", "bun run lint", "bun run build"]);
    expect(consecutive.evidence.metrics.consecutiveFailures).toBe(3);

    expect(report.metrics.retryLoops).toBe(2);
    expect(report.analyzedSessions).toEqual(expect.arrayContaining(["sess-retry", "sess-consecutive"]));

    const again = analyzeProcesses({
      store,
      projectDir,
      platform: "claude",
      includeHooksLog: false,
      now: "2026-01-03T00:00:00.000Z",
    });
    expect(JSON.stringify(again)).toBe(JSON.stringify(report));
  });

  test("detects edit thrashing, redundant reads/explore bursts, missing verification and sensitive touches", () => {
    const { projectDir, store } = makeFixture();
    const session = createSession(store, projectDir, { id: "sess-edit" });
    const r1 = addRead(store, session.id, "src/app.ts");
    addRead(store, session.id, "src/app.ts");
    addRead(store, session.id, "src/app.ts");
    addExplore(store, session.id, "src");
    addExplore(store, session.id, "src");
    addExplore(store, session.id, "lib");
    const e1 = addEdit(store, session.id, "src/app.ts");
    addEdit(store, session.id, "src/app.ts");
    addEdit(store, session.id, "src/app.ts");
    const envRead = addRead(store, session.id, ".env");

    const report = analyzeProcesses({
      store,
      projectDir,
      platform: "claude",
      includeHooksLog: false,
      now: "2026-01-03T00:00:00.000Z",
    });

    const thrash = findingsByCategory(report, "edit_thrash", session.id);
    expect(thrash.length).toBe(1);
    expect(thrash[0].evidence.paths).toEqual(["src/app.ts"]);
    expect(thrash[0].evidence.eventIds.length).toBe(3);
    expect(thrash[0].evidence.metrics.edits).toBe(3);
    expect(thrash[0].evidence.metrics.failuresAfter).toBe(0);
    expect(report.metrics.editThrashFiles).toBe(1);

    const redundant = findingsByCategory(report, "redundant_read", session.id);
    expect(redundant.length).toBe(2);
    const repeatedRead = redundant.find((finding) => finding.evidence.paths.includes("src/app.ts"));
    expect(repeatedRead?.evidence.eventIds).toContain(r1.id);
    expect(repeatedRead?.evidence.metrics.reads).toBe(3);
    const burst = redundant.find((finding) => finding.evidence.metrics.exploreBurst === 3);
    expect(burst?.evidence.eventIds.length).toBe(3);
    expect(report.metrics.redundantReads).toBe(3);

    const missing = findingsByCategory(report, "missing_verification", session.id);
    expect(missing.length).toBe(1);
    expect(missing[0].evidence.paths).toEqual(["src/app.ts"]);
    expect(missing[0].evidence.metrics.unverified).toBe(3);
    expect(missing[0].evidence.metrics.verificationCoverage).toBe(0);
    expect(report.metrics.verificationCoverage).toBe(0);

    const sensitive = findingsByCategory(report, "sensitive_touch", session.id);
    expect(sensitive.length).toBe(1);
    expect(sensitive[0].evidence.paths).toEqual([".env"]);
    expect(sensitive[0].evidence.eventIds).toContain(envRead.id);
    expect(sensitive[0].severity).toBe("high");

    // A verified edit in a separate session avoids missing-verification and edit-thrash findings.
    const verified = createSession(store, projectDir, { id: "sess-verified" });
    const verifiedEdit = addEdit(store, verified.id, "src/clean.ts");
    const verifyCommand = addCommand(store, verified.id, "bun test tests/clean.test.ts", {
      status: "ok",
    });
    const cleanReport = analyzeProcesses({
      store,
      projectDir,
      platform: "claude",
      sessionId: verified.id,
      includeHooksLog: false,
      now: "2026-01-03T00:00:00.000Z",
    });
    expect(findingsByCategory(cleanReport, "missing_verification", verified.id)).toEqual([]);
    expect(cleanReport.metrics.verificationCoverage).toBe(1);
    expect(verifiedEdit.seq).toBeLessThan(verifyCommand.seq);
    expect(e1.seq).toBeLessThan(envRead.seq);
  });

  test("ignores unknown paths when counting redundant reads", () => {
    const { projectDir, store } = makeFixture();
    const session = createSession(store, projectDir, { id: "sess-unknown-reads" });
    for (let i = 0; i < 5; i += 1) {
      addRead(store, session.id, "unknown");
    }
    for (let i = 0; i < 3; i += 1) {
      addRead(store, session.id, "src/real.ts");
    }

    const report = analyzeProcesses({
      store,
      projectDir,
      platform: "antigravity",
      sessionId: session.id,
      includeHooksLog: false,
      now: "2026-01-03T00:00:00.000Z",
    });

    expect(report.metrics.redundantReads).toBe(1);
    const redundant = findingsByCategory(report, "redundant_read", session.id);
    expect(redundant.length).toBe(1);
    expect(redundant[0].evidence.paths).toEqual(["src/real.ts"]);
  });

  test("detects tool errors and slow steps with duration threshold", () => {
    const { projectDir, store } = makeFixture();
    const session = createSession(store, projectDir, { id: "sess-tools" });
    const toolError = addToolCall(store, session.id, "bash", "error", 250, "stderr boom");
    const slowCommand = addCommand(store, session.id, "bun test --all", {
      status: "ok",
      durationMs: SLOW_STEP_THRESHOLD_MS,
    });
    const commandError = addCommand(store, session.id, "bun run build", {
      status: "error",
      durationMs: 500,
    });

    const report = analyzeProcesses({
      store,
      projectDir,
      platform: "claude",
      sessionId: session.id,
      includeHooksLog: false,
      now: "2026-01-03T00:00:00.000Z",
    });

    const errors = findingsByCategory(report, "tool_error", session.id);
    expect(errors.length).toBe(1);
    expect(errors[0].evidence.eventIds).toEqual([toolError.id, commandError.id]);
    expect(errors[0].evidence.seqs).toEqual([toolError.seq, commandError.seq]);
    expect(errors[0].evidence.commands).toEqual(["bun run build"]);
    expect(errors[0].evidence.metrics.errorCount).toBe(2);
    expect(report.metrics.errorCount).toBe(2);

    const slow = findingsByCategory(report, "slow_step", session.id);
    expect(slow.length).toBe(1);
    expect(slow[0].evidence.eventIds).toEqual([slowCommand.id]);
    expect(slow[0].evidence.commands).toEqual(["bun test --all"]);
    expect(slow[0].evidence.metrics.thresholdMs).toBe(10_000);
    expect(slow[0].evidence.metrics.maxDurationMs).toBe(SLOW_STEP_THRESHOLD_MS);
    expect(report.metrics.slowSteps).toBe(1);
    expect(report.metrics.totalDurationMs).toBe(10_750);
  });

  test("redacts secrets from findings, rationale, proposals and serialized reports", () => {
    const { projectDir, store } = makeFixture();
    const secret = "sk-abcdefghijklmnopqrstuvwxyz123456";
    const session = createSession(store, projectDir, { id: "sess-secret" });
    addCommand(store, session.id, `curl -H "Authorization: Bearer ${secret}" https://api.test`, {
      status: "error",
      durationMs: 12_000,
    });
    addEdit(store, session.id, "src/secret.ts");

    const report = analyzeProcesses({
      store,
      projectDir,
      platform: "claude",
      sessionId: session.id,
      includeHooksLog: false,
      now: "2026-01-03T00:00:00.000Z",
    });
    const serialized = JSON.stringify(report);
    expect(serialized).not.toContain(secret);
    expect(serialized).not.toContain("abcdefghijklmnopqrstuvwxyz123456");
    const errorFinding = findingsByCategory(report, "tool_error", session.id)[0];
    expect(errorFinding.evidence.commands.join(" ")).not.toContain(secret);
    expect(report.proposals.length).toBeGreaterThan(0);
    for (const item of report.proposals) {
      expect(JSON.stringify(item)).not.toContain(secret);
      expect(item.rationale).toContain("Evidencia");
    }
  });

  test("detects failed, unlinked and orphan subagents plus long multi-area sessions without delegation", () => {
    const { projectDir, store } = makeFixture();
    const parent = createSession(store, projectDir, { id: "parent-1" });
    const failedEvent = addSubagent(store, parent.id, {
      status: "error",
      runId: "run-failed",
      agentName: "worker",
      task: "fix bug",
    });
    const unlinkedEvent = addSubagent(store, parent.id, {
      status: "running",
      runId: "run-missing",
      agentName: "explorer",
      task: "explore repository",
    });
    const orphanChild = createSession(store, projectDir, {
      id: "child-orphan",
      parentSessionId: parent.id,
      runId: "run-orphan",
    });
    addEdit(store, orphanChild.id, "src/orphan.ts");
    const failedChild = createSession(store, projectDir, {
      id: "child-failed",
      parentSessionId: parent.id,
      runId: "run-failed",
      originToolCallId: "call-failed",
      timestamp: nextTs(),
    });
    addEdit(store, failedChild.id, "src/failed.ts");
    store.endSession(
      failedChild.id,
      { status: "failed", summary: "subagent failed" },
      "pi-bridge-child",
      nextTs(),
    );
    const failedEnd = store
      .getSessionEvents(failedChild.id)
      .find((event) => event.type === "session_end");

    const report = analyzeProcesses({
      store,
      projectDir,
      platform: "claude",
      sessionId: parent.id,
      includeHooksLog: false,
      now: "2026-01-03T00:00:00.000Z",
    });

    expect(report.analyzedSessions).toEqual(
      expect.arrayContaining(["parent-1", "child-failed", "child-orphan"]),
    );
    const parentFriction = findingsByCategory(report, "subagent_friction", parent.id);
    expect(parentFriction.length).toBe(1);
    expect(parentFriction[0].evidence.eventIds).toContain(failedEvent.id);
    expect(parentFriction[0].evidence.eventIds).toContain(unlinkedEvent.id);
    expect(parentFriction[0].evidence.metrics.failedSubagents).toBe(1);
    expect(parentFriction[0].evidence.metrics.unlinkedSubagents).toBe(1);

    const failedChildFinding = report.findings.find(
      (finding) =>
        finding.category === "subagent_friction" &&
        finding.evidence.sessionId === "child-failed",
    );
    expect(failedChildFinding).toBeDefined();
    expect(failedEnd).toBeDefined();
    expect(failedChildFinding?.evidence.eventIds).toContain(failedEnd!.id);
    expect(failedChildFinding?.evidence.metrics.childFailed).toBe(1);

    const orphanFinding = report.findings.find(
      (finding) =>
        finding.category === "subagent_friction" &&
        finding.evidence.sessionId === "child-orphan",
    );
    expect(orphanFinding).toBeDefined();
    expect(orphanFinding?.evidence.metrics.orphanChild).toBe(1);
    expect(report.metrics.subagentFailureCount).toBeGreaterThanOrEqual(2);
    expect(report.proposals.some((item) => item.kind === "skill" && item.suggestedArtifactPath.includes("wad-subagent-delegation"))).toBe(true);

    const longSession = createSession(store, projectDir, { id: "sess-long" });
    for (let i = 0; i < 22; i += 1) addThought(store, longSession.id, `step-${i}`);
    addEdit(store, longSession.id, "src/feature/a.ts");
    addEdit(store, longSession.id, "docs/guide.md");
    addEdit(store, longSession.id, "tests/feature.test.ts");
    addCommand(store, longSession.id, "bun test tests/feature.test.ts", { status: "ok" });

    const longReport = analyzeProcesses({
      store,
      projectDir,
      platform: "claude",
      sessionId: longSession.id,
      includeHooksLog: false,
      now: "2026-01-03T00:00:00.000Z",
    });
    const longFinding = findingsByCategory(longReport, "subagent_friction", longSession.id)[0];
    expect(longFinding).toBeDefined();
    expect(longFinding.evidence.metrics.steps).toBeGreaterThanOrEqual(
      MISSING_VERIFICATION_STEP_THRESHOLD,
    );
    expect(longFinding.evidence.metrics.areasModified).toBeGreaterThanOrEqual(2);
    expect(longFinding.evidence.paths).toEqual(
      expect.arrayContaining(["src/feature/a.ts", "docs/guide.md", "tests/feature.test.ts"]),
    );
  });
});

describe("wad analyzer proposals", () => {
  test("generates deduped agent, skill and hook proposals with evidence, paths and verification checks", () => {
    const { projectDir, store } = makeFixture();
    const session = createSession(store, projectDir, { id: "sess-all" });
    for (let i = 0; i < 20; i += 1) addThought(store, session.id, `step-${i}`);
    addExplore(store, session.id, "src");
    addExplore(store, session.id, "src");
    addExplore(store, session.id, "lib");
    addRead(store, session.id, "src/app.ts");
    addRead(store, session.id, "src/app.ts");
    addRead(store, session.id, "src/app.ts");
    addRead(store, session.id, ".env");
    addEdit(store, session.id, "src/app.ts");
    addEdit(store, session.id, "src/app.ts");
    addEdit(store, session.id, "src/app.ts");
    addEdit(store, session.id, "docs/guide.md");
    addCommand(store, session.id, "bun test", { status: "error", durationMs: 15_000 });
    addCommand(store, session.id, "bun   test", { status: "error", durationMs: 500 });
    addEdit(store, session.id, "docs/guide.md", "final edit without verification");

    const report = analyzeProcesses({
      store,
      projectDir,
      platform: "claude",
      sessionId: session.id,
      includeHooksLog: false,
      now: "2026-01-03T00:00:00.000Z",
    });

    expect(report.findings.map((finding) => finding.category)).toEqual(
      expect.arrayContaining([
        "command_retry",
        "edit_thrash",
        "redundant_read",
        "slow_step",
        "tool_error",
        "subagent_friction",
        "missing_verification",
        "sensitive_touch",
      ]),
    );

    const proposals = report.proposals;
    expect(proposals.length).toBe(10);
    expect(new Set(proposals.map((item) => item.kind))).toEqual(new Set(["agent", "skill", "hook"]));
    expect(new Set(proposals.map((item) => item.fingerprint)).size).toBe(proposals.length);
    const paths = proposals.map((item) => item.suggestedArtifactPath);
    expect(paths).toEqual(
      expect.arrayContaining([
        ".claude/agents/wad-test-verifier.md",
        ".claude/agents/wad-explorer.md",
        ".claude/agents/wad-diff-auditor.md",
        ".agents/skills/wad-retry-diagnosis/SKILL.md",
        ".agents/skills/wad-subagent-delegation/SKILL.md",
        ".claude/hooks/wad-loop-telemetry.ts",
        ".claude/hooks/wad-post-edit-verify.ts",
        ".claude/hooks/wad-sensitive-guardrail.ts",
      ]),
    );

    const findingIds = new Set(report.findings.map((finding) => finding.id));
    for (const item of proposals) {
      expect(item.fingerprint).toMatch(/^fp-[0-9a-f]{8}$/);
      expect(item.targetPlatform).toBe("claude");
      expect(item.suggestedArtifactPath.startsWith("/")).toBe(false);
      expect(item.suggestedArtifactPath.startsWith("~")).toBe(false);
      expect(item.suggestedArtifactPath).not.toContain("..");
      expect(item.suggestedArtifactPath).not.toContain("/home/");
      expect(item.evidenceIds.length).toBeGreaterThan(0);
      expect(item.evidenceIds.some((id) => findingIds.has(id))).toBe(true);
      for (const id of item.evidenceIds) {
        expect(item.rationale).toContain(id);
      }
      expect(item.rationale).toMatch(/Evidencia/);
      expect(Object.keys(item.expectedMetricDelta).length).toBeGreaterThan(0);
      for (const delta of Object.values(item.expectedMetricDelta)) {
        expect(Number.isFinite(delta)).toBe(true);
        expect(delta).not.toBe(0);
      }
      expect(item.verificationCheck).toContain("wad evaluate");
      expect(item.verificationCheck).toContain("--project .");
      expect(item.verificationCheck).toContain("--platform claude");
      expect(item.suggestedSpec.scope).toBe("project");
      expect(Object.keys(item.suggestedSpec).length).toBeGreaterThan(2);
    }

    const agentSpec = proposals.find((item) => item.suggestedArtifactPath.includes("wad-test-verifier"));
    expect(agentSpec?.suggestedSpec.name).toBe("wad-test-verifier");
    expect(agentSpec?.suggestedSpec.frontmatter).toBeDefined();
    const skillSpec = proposals.find((item) => item.kind === "skill");
    expect(String(skillSpec?.suggestedSpec.template)).toContain("---\nname:");
    const hookSpec = proposals.find((item) => item.kind === "hook");
    expect(hookSpec?.suggestedSpec.scope).toBe("project");
    expect(hookSpec?.suggestedSpec.passive).toBe(true);
    expect(hookSpec?.suggestedSpec.telemetryPath).toBe(".what-ai-do/wad-hooks.log");

    const fingerprint = createProposalFingerprint({
      kind: "agent",
      targetPlatform: "claude",
      suggestedArtifactPath: ".claude/agents/wad-test-verifier.md",
    });
    expect(agentSpec?.fingerprint).toBe(fingerprint);
  });

  test("infers antigravity platform from session events even when .pi directory exists", () => {
    const { projectDir, store } = makeFixture();
    mkdirSync(join(projectDir, ".pi"), { recursive: true });
    const session = store.createSession({
      id: "sess-ag-platform",
      title: "Antigravity session",
      agentName: "antigravity",
      workspaceRoot: projectDir,
      timestamp: nextTs(),
      source: "antigravity-hook",
    });
    store.appendEvent(session.id, {
      type: "command",
      source: "antigravity-hook",
      timestamp: nextTs(),
      durationMs: SLOW_STEP_THRESHOLD_MS + 1000,
      payload: {
        command: "bun test",
        cwd: ".",
        exitCode: 0,
        stdout: "ok",
        stderr: "",
        status: "ok",
      },
    });

    const report = analyzeProcesses({
      store,
      projectDir,
      sessionId: session.id,
      includeHooksLog: false,
      now: "2026-01-03T00:00:00.000Z",
    });

    expect(report.proposals.length).toBeGreaterThan(0);
    for (const proposal of report.proposals) {
      expect(proposal.targetPlatform).toBe("antigravity");
      expect(proposal.suggestedArtifactPath.startsWith(".agents/")).toBe(true);
      expect(proposal.suggestedArtifactPath.startsWith(".pi/")).toBe(false);
    }
  });

  test("scopes proposal artifact paths to each platform and codex agent format", () => {
    const { projectDir, store } = makeFixture();
    const session = createSession(store, projectDir, { id: "sess-platform" });
    addEdit(store, session.id, "src/app.ts");
    addEdit(store, session.id, "src/app.ts");
    addEdit(store, session.id, "src/app.ts");

    const run = (platform: WadPlatform) =>
      analyzeProcesses({
        store,
        projectDir,
        platform,
        sessionId: session.id,
        includeHooksLog: false,
        now: "2026-01-03T00:00:00.000Z",
      });

    const claude = run("claude");
    const claudeAgent = claude.proposals.find((item) => item.suggestedArtifactPath.includes("wad-diff-auditor"));
    expect(claudeAgent?.suggestedArtifactPath).toBe(".claude/agents/wad-diff-auditor.md");

    const pi = run("pi");
    expect(pi.proposals.some((item) => item.suggestedArtifactPath.startsWith(".pi/agents/"))).toBe(true);
    expect(pi.proposals.some((item) => item.suggestedArtifactPath.startsWith(".pi/extensions/"))).toBe(true);

    const opencode = run("opencode");
    expect(opencode.proposals.some((item) => item.suggestedArtifactPath.startsWith(".opencode/agents/"))).toBe(true);
    expect(opencode.proposals.some((item) => item.suggestedArtifactPath.startsWith(".opencode/plugins/"))).toBe(true);

    const codex = run("codex");
    const codexAgent = codex.proposals.find((item) => item.suggestedArtifactPath.startsWith(".codex/agents/"));
    expect(codexAgent?.suggestedArtifactPath.endsWith(".toml")).toBe(true);
    expect(codexAgent?.suggestedSpec.developer_instructions).toBeDefined();
    expect(codex.proposals.some((item) => item.suggestedArtifactPath.startsWith(".codex/hooks/"))).toBe(true);
  });
});

describe("wad analyzer baselines and hooks log", () => {
  test("compares current sessions against earlier workspace sessions", () => {
    const { projectDir, store } = makeFixture();
    const baseline = createSession(store, projectDir, { id: "baseline-1", timestamp: nextTs() });
    addCommand(store, baseline.id, "bun test", { status: "error" });
    addCommand(store, baseline.id, "bun   test", { status: "error" });

    const current = createSession(store, projectDir, { id: "current-1", timestamp: nextTs() });
    addEdit(store, current.id, "src/app.ts");
    addCommand(store, current.id, "bun test tests/app.test.ts", { status: "ok" });

    const report = analyzeProcesses({
      store,
      projectDir,
      platform: "claude",
      workspaceRoot: projectDir,
      lastN: 1,
      includeHooksLog: false,
      now: "2026-01-03T00:00:00.000Z",
    });

    expect(report.analyzedSessions).toEqual(["current-1"]);
    expect(report.baselineComparison).not.toBeNull();
    expect(report.baselineComparison?.baselineSessions).toBe(1);
    expect(report.baselineComparison?.currentSessions).toBe(1);
    expect(report.baselineComparison?.deltas.errorCount).toBe(-2);
    expect(report.baselineComparison?.deltas.retryLoops).toBe(-1);
    expect(report.baselineComparison?.improved).toBe(true);
  });

  test("falls back to the latest ledger metrics baseline and reports regressions", () => {
    const { projectDir, store } = makeFixture();
    const baseline = metrics({
      errorCount: 4,
      errorRate: 0.4,
      retryLoops: 2,
      redundantReads: 3,
      verificationCoverage: 0,
    });
    saveLearningLedger(projectDir, {
      version: 1,
      entries: [
        ledgerEntry({
          fingerprint: "fp-baseline",
          metricsAfter: baseline,
          status: "applied",
          updatedAt: "2026-01-02T00:00:00.000Z",
          createdAt: "2026-01-01T00:00:00.000Z",
        }),
      ],
    });

    const clean = createSession(store, projectDir, { id: "current-clean" });
    addEdit(store, clean.id, "src/app.ts");
    addCommand(store, clean.id, "bun run typecheck", { status: "ok" });

    const improved = analyzeProcesses({
      store,
      projectDir,
      platform: "claude",
      workspaceRoot: projectDir,
      lastN: 1,
      includeHooksLog: false,
      now: "2026-01-03T00:00:00.000Z",
    });
    expect(improved.baselineComparison?.baselineSessions).toBe(0);
    expect(improved.baselineComparison?.currentSessions).toBe(1);
    expect(improved.baselineComparison?.deltas.errorCount).toBe(-4);
    expect(improved.baselineComparison?.deltas.retryLoops).toBe(-2);
    expect(improved.baselineComparison?.deltas.redundantReads).toBe(-3);
    expect(improved.baselineComparison?.deltas.verificationCoverage).toBe(1);
    expect(improved.baselineComparison?.improved).toBe(true);

    const regressedProjectDir = makeTempDir("wad-project-regressed-");
    const regressedStore = new TraceStore(join(regressedProjectDir, "trace.sqlite"));
    stores.push(regressedStore);
    saveLearningLedger(regressedProjectDir, {
      version: 1,
      entries: [
        ledgerEntry({
          fingerprint: "fp-clean-baseline",
          metricsAfter: metrics(),
          status: "verified",
          updatedAt: "2026-01-02T00:00:00.000Z",
          createdAt: "2026-01-01T00:00:00.000Z",
        }),
      ],
    });
    const regressedSession = createSession(regressedStore, regressedProjectDir, {
      id: "current-regressed",
    });
    addCommand(regressedStore, regressedSession.id, "bun test", { status: "error" });
    addCommand(regressedStore, regressedSession.id, "bun test", { status: "error" });
    const regressed = analyzeProcesses({
      store: regressedStore,
      projectDir: regressedProjectDir,
      platform: "claude",
      workspaceRoot: regressedProjectDir,
      lastN: 1,
      includeHooksLog: false,
      now: "2026-01-03T00:00:00.000Z",
    });
    expect(regressed.baselineComparison?.baselineSessions).toBe(0);
    expect(regressed.baselineComparison?.deltas.errorCount).toBeGreaterThan(0);
    expect(regressed.baselineComparison?.improved).toBe(false);
  });

  test("reads hook telemetry with bounded containment, filters sessions and redacts secrets", () => {
    const { projectDir, store } = makeFixture();
    const session = createSession(store, projectDir, { id: "hook-session" });
    addEdit(store, session.id, "src/app.ts");
    addCommand(store, session.id, "bun run typecheck", { status: "ok" });
    mkdirSync(join(projectDir, ".what-ai-do"), { recursive: true });
    const secret = "sk-abcdefghijklmnopqrstuvwxyz123456";
    const hookLog = [
      JSON.stringify({
        event: "tool_execution_end",
        at: "2026-01-03T00:00:01.000Z",
        sessionId: "hook-session",
        data: { tool: `bun test --token ${secret}`, ok: false, durationMs: 15_000 },
      }),
      JSON.stringify({
        event: "tool_execution_end",
        at: "2026-01-03T00:00:02.000Z",
        sessionId: "other-session",
        data: { tool: "bun run build", ok: false, durationMs: 20_000 },
      }),
      "not-json",
    ].join("\n");
    writeFileSync(join(projectDir, ".what-ai-do", "wad-hooks.log"), `${hookLog}\n`, "utf8");

    const withHooks = analyzeProcesses({
      store,
      projectDir,
      platform: "claude",
      sessionId: session.id,
      now: "2026-01-03T00:00:00.000Z",
    });
    expect(withHooks.metrics.errorCount).toBe(1);
    expect(withHooks.metrics.errorRate).toBeLessThanOrEqual(1);
    expect(withHooks.metrics.slowSteps).toBe(1);
    expect(withHooks.metrics.totalDurationMs).toBe(15_000);
    const hookErrors = findingsByCategory(withHooks, "tool_error", "hook-session");
    expect(hookErrors[0].evidence.eventIds).toEqual(["hook-log:1"]);
    expect(hookErrors[0].evidence.seqs).toEqual([]);
    expect(hookErrors[0].evidence.commands[0]).not.toContain(secret);
    expect(JSON.stringify(withHooks)).not.toContain(secret);
    const hookSlow = findingsByCategory(withHooks, "slow_step", "hook-session");
    expect(hookSlow[0].evidence.metrics.maxDurationMs).toBe(15_000);
    expect(hookSlow[0].evidence.sessionId).toBe("hook-session");

    const withoutHooks = analyzeProcesses({
      store,
      projectDir,
      platform: "claude",
      sessionId: session.id,
      includeHooksLog: false,
      now: "2026-01-03T00:00:00.000Z",
    });
    expect(withoutHooks.findings.filter((finding) => finding.evidence.eventIds.some((id) => id.startsWith("hook-log:")))).toEqual([]);

    const symlinkProject = makeTempDir("wad-hooks-symlink-");
    const outside = join(makeTempDir("wad-outside-"), "hooks.log");
    writeFileSync(outside, `${hookLog}\n`, "utf8");
    mkdirSync(join(symlinkProject, ".what-ai-do"), { recursive: true });
    symlinkSync(outside, join(symlinkProject, ".what-ai-do", "wad-hooks.log"));
    const symlinkStore = new TraceStore(join(symlinkProject, "trace.sqlite"));
    stores.push(symlinkStore);
    const symlinkSession = createSession(symlinkStore, symlinkProject, { id: "symlink-session" });
    addThought(symlinkStore, symlinkSession.id);
    const symlinkReport = analyzeProcesses({
      store: symlinkStore,
      projectDir: symlinkProject,
      platform: "claude",
      sessionId: symlinkSession.id,
      now: "2026-01-03T00:00:00.000Z",
    });
    expect(symlinkReport.findings.filter((finding) => finding.category === "tool_error")).toEqual([]);
    expect(symlinkReport.findings.filter((finding) => finding.category === "slow_step")).toEqual([]);
  });
});

describe("wad learning ledger", () => {
  test("records proposals idempotently, dedups fingerprints, transitions statuses and records metric deltas", () => {
    const projectDir = makeTempDir("wad-ledger-project-");
    const proposalOne = proposal();
    const before = metrics({ errorCount: 3, retryLoops: 2, verificationCoverage: 0.25 });

    const first = recordProposalInLedger(projectDir, proposalOne, {
      metricsBefore: before,
      now: "2026-01-01T00:00:00.000Z",
    });
    expect(first.created).toBe(true);
    expect(first.changed).toBe(true);
    expect(first.entry.status).toBe("proposed");
    expect(first.entry.metricsBefore).toEqual(before);
    expect(first.entry.evidenceIds).toEqual(["finding-1"]);
    expect(first.path).toBe(join(projectDir, WAD_LEARNING_RELATIVE));

    const reloaded = loadLearningLedger(projectDir);
    expect(reloaded.exists).toBe(true);
    expect(reloaded.valid).toBe(true);
    expect(reloaded.errors).toEqual([]);
    expect(reloaded.ledger.entries.length).toBe(1);

    const second = recordProposalInLedger(projectDir, proposalOne, {
      metricsBefore: before,
      now: "2026-01-02T00:00:00.000Z",
    });
    expect(second.created).toBe(false);
    expect(second.changed).toBe(false);
    expect(second.ledger.entries.length).toBe(1);

    const duplicateWithEvidence = recordProposalInLedger(
      projectDir,
      { ...proposalOne, evidenceIds: ["finding-1", "finding-2"] },
      { now: "2026-01-03T00:00:00.000Z" },
    );
    expect(duplicateWithEvidence.created).toBe(false);
    expect(duplicateWithEvidence.changed).toBe(true);
    expect(duplicateWithEvidence.entry.evidenceIds).toEqual(["finding-1", "finding-2"]);
    expect(duplicateWithEvidence.ledger.entries.length).toBe(1);

    const applied = transitionLedgerEntry(projectDir, proposalOne.fingerprint, "applied", {
      now: "2026-01-04T00:00:00.000Z",
      note: "Artefacto instalado",
    });
    expect(applied.changed).toBe(true);
    expect(applied.entry.status).toBe("applied");

    const repeatedApplied = transitionLedgerEntry(projectDir, proposalOne.fingerprint, "applied", {
      now: "2026-01-04T01:00:00.000Z",
    });
    expect(repeatedApplied.changed).toBe(false);

    const after = metrics({ errorCount: 1, retryLoops: 0, verificationCoverage: 1 });
    const verified = transitionLedgerEntry(projectDir, proposalOne.fingerprint, "verified", {
      metricsAfter: after,
      now: "2026-01-05T00:00:00.000Z",
    });
    expect(verified.entry.status).toBe("verified");
    expect(verified.entry.metricsAfter).toEqual(after);
    expect(verified.entry.metricDelta).toEqual(computeMetricDelta(before, after));
    expect(verified.entry.metricDelta?.errorCount).toBe(-2);
    expect(verified.entry.metricDelta?.retryLoops).toBe(-2);
    expect(verified.entry.metricDelta?.verificationCoverage).toBe(0.75);

    expect(canTransitionLedgerStatus("proposed", "applied")).toBe(true);
    expect(canTransitionLedgerStatus("applied", "verified")).toBe(true);
    expect(canTransitionLedgerStatus("verified", "rejected")).toBe(false);
    expect(() =>
      transitionLearningEntry(verified.ledger, proposalOne.fingerprint, "rejected"),
    ).toThrow(LearningLedgerError);
    expect(() =>
      transitionLearningEntry(verified.ledger, proposalOne.fingerprint, "rejected"),
    ).toThrow(/Transición no permitida/);
    expect(() =>
      transitionLearningEntry(verified.ledger, "fp-missing", "applied"),
    ).toThrow(LearningLedgerError);

    const rejected = applyProposalToLedger(
      verified.ledger,
      proposal({
        fingerprint: "fp-reject-me",
        suggestedArtifactPath: ".claude/agents/wad-explorer.md",
        title: "Agente wad-explorer",
      }),
      { now: "2026-01-06T00:00:00.000Z" },
    );
    const rejectedTransition = transitionLearningEntry(rejected.ledger, "fp-reject-me", "rejected", {
      now: "2026-01-07T00:00:00.000Z",
    });
    expect(rejectedTransition.entry.status).toBe("rejected");
    expect(canTransitionLedgerStatus("rejected", "applied")).toBe(false);
  });

  test("is idempotent on save and validates schema, containment and secrets", () => {
    const projectDir = makeTempDir("wad-ledger-safe-");
    const ledger: WadLearningLedger = { version: 1, entries: [ledgerEntry()] };
    const path = saveLearningLedger(projectDir, ledger);
    expect(path).toBe(join(projectDir, WAD_LEARNING_RELATIVE));
    expect(readFileSync(path, "utf8")).toBe(`${JSON.stringify(ledger, null, 2)}\n`);

    const firstStat = lstatSync(path);
    const secondPath = saveLearningLedger(projectDir, ledger);
    const secondStat = lstatSync(secondPath);
    expect(secondStat.mtimeMs).toBe(firstStat.mtimeMs);

    expect(validateLearningLedger(ledger, { projectDir }).ok).toBe(true);

    const invalidLedgers: Array<{ value: unknown; pattern: RegExp }> = [
      { value: { version: 2, entries: [] }, pattern: /version/ },
      {
        value: { version: 1, entries: [ledgerEntry(), ledgerEntry()] },
        pattern: /duplicado/,
      },
      {
        value: { version: 1, entries: [ledgerEntry({ kind: "command" as never })] },
        pattern: /kind/,
      },
      {
        value: { version: 1, entries: [ledgerEntry({ status: "done" as never })] },
        pattern: /status/,
      },
      {
        value: { version: 1, entries: [ledgerEntry({ suggestedArtifactPath: "../escape.md" })] },
        pattern: /segmentos|fuera del proyecto/,
      },
      {
        value: { version: 1, entries: [ledgerEntry({ suggestedArtifactPath: "~/global.md" })] },
        pattern: /fuera del proyecto|global/,
      },
      {
        value: { version: 1, entries: [ledgerEntry({ suggestedArtifactPath: "/home/user/global.md" })] },
        pattern: /fuera del proyecto|absoluta|global/,
      },
      {
        value: {
          version: 1,
          entries: [ledgerEntry({ metricsBefore: { errorCount: 1 } as unknown as ProcessMetrics })],
        },
        pattern: /métricas|metricsBefore/,
      },
      {
        value: {
          version: 1,
          entries: [
            ledgerEntry({
              metricDelta: { unknownMetric: 1 } as unknown as Partial<Record<keyof ProcessMetrics, number>>,
            }),
          ],
        },
        pattern: /metricDelta|métrica/,
      },
      {
        value: { version: 1, entries: [ledgerEntry({ note: "token sk-abcdefghijklmnopqrstuvwxyz123456" })] },
        pattern: /secretos/,
      },
    ];
    for (const invalid of invalidLedgers) {
      const validation = validateLearningLedger(invalid.value, { projectDir });
      expect(validation.ok).toBe(false);
      expect(validation.errors.join(" ")).toMatch(invalid.pattern);
    }
    expect(validateLearningLedger(invalidLedgers.at(-1)!.value).errors.join(" ")).not.toContain(
      "sk-abcdefghijklmnopqrstuvwxyz123456",
    );

    expect(() => saveLearningLedger(projectDir, { version: 1, entries: [ledgerEntry({ title: "" })] })).toThrow(
      LearningLedgerError,
    );

    // Corrupt JSON and symlinked paths are rejected without following outside the project.
    const corruptDir = makeTempDir("wad-ledger-corrupt-");
    mkdirSync(join(corruptDir, ".what-ai-do"), { recursive: true });
    writeFileSync(join(corruptDir, WAD_LEARNING_RELATIVE), "{not-json", "utf8");
    const corrupt = loadLearningLedger(corruptDir);
    expect(corrupt.exists).toBe(true);
    expect(corrupt.valid).toBe(false);
    expect(corrupt.errors.join(" ")).toContain("JSON");

    const symlinkDir = makeTempDir("wad-ledger-symlink-");
    const outsideDir = makeTempDir("wad-ledger-outside-");
    symlinkSync(outsideDir, join(symlinkDir, ".what-ai-do"));
    expect(() => resolveLedgerPath(symlinkDir)).toThrow(LearningLedgerError);
    expect(() => resolveLedgerPath(symlinkDir)).toThrow(/enlace simbólico|fuera del proyecto/);
    expect(() => saveLearningLedger(symlinkDir, ledger)).toThrow(LearningLedgerError);
    expect(existsSync(join(outsideDir, "wad-learning.json"))).toBe(false);
    const symlinkLoaded = loadLearningLedger(symlinkDir);
    expect(symlinkLoaded.valid).toBe(false);
    expect(symlinkLoaded.path).toBeNull();

    const symlinkFileDir = makeTempDir("wad-ledger-file-symlink-");
    const outsideFile = join(outsideDir, "outside.json");
    writeFileSync(outsideFile, JSON.stringify(ledger), "utf8");
    mkdirSync(join(symlinkFileDir, ".what-ai-do"), { recursive: true });
    symlinkSync(outsideFile, join(symlinkFileDir, WAD_LEARNING_RELATIVE));
    expect(() => saveLearningLedger(symlinkFileDir, ledger)).toThrow(/archivo regular|fuera del proyecto|enlace/);
    const symlinkFileLoaded = loadLearningLedger(symlinkFileDir);
    expect(symlinkFileLoaded.valid).toBe(false);
    expect(symlinkFileLoaded.path).toBeNull();

    // A real project root through a symlink still remains contained within its real path.
    const realProject = makeTempDir("wad-ledger-real-");
    const aliasDir = makeTempDir("wad-ledger-alias-");
    const aliasProject = join(aliasDir, "project-link");
    symlinkSync(realProject, aliasProject);
    expect(resolveLedgerPath(aliasProject)).toBe(join(aliasProject, WAD_LEARNING_RELATIVE));
    expect(realpathSync(aliasProject)).toBe(realpathSync(realProject));
  });
});
