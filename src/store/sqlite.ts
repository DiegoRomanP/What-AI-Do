import { Database } from "bun:sqlite";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import type {
  EventPayloadMap,
  EventSource,
  EventState,
  EventType,
  FileEditPayload,
  SessionEndPayload,
  SessionStartPayload,
  SessionStatus,
  SubagentPayload,
  ThoughtPayload,
  TraceEvent,
  TraceEventInput,
  TraceSession,
  SessionTree,
} from "../graph/types";
import type {
  ProposalChange,
  ProposalEffort,
  ProposalEvidence,
  ProposalInput,
  ProposalRecord,
  ProposalStatus,
} from "../improvement/schema";

interface SessionRow {
  id: string;
  title: string;
  agent_name: string;
  model: string | null;
  workspace_root: string | null;
  prompt: string | null;
  status: SessionStatus;
  created_at: number;
  updated_at: number;
  ended_at: number | null;
  summary: string | null;
  event_count: number;
  files_edited: number;
  total_additions: number;
  total_deletions: number;
  parent_session_id: string | null;
  run_id: string | null;
  agent_type: string | null;
  origin_tool_call_id: string | null;
}

interface EventRow {
  id: string;
  session_id: string;
  seq: number;
  type: EventType;
  source: EventSource;
  turn_index: number | null;
  tool_call_id: string | null;
  parent_tool_call_id: string | null;
  timestamp: number;
  duration_ms: number | null;
  state: EventState | null;
  content_hash: string | null;
  payload_json: string;
}

interface ProposalRow {
  id: string;
  workspace_root: string;
  status: ProposalStatus;
  title: string;
  problem: string;
  root_cause: string;
  evidence_json: string;
  changes_json: string;
  acceptance_json: string;
  risks_json: string;
  effort: ProposalEffort;
  agent_process_json: string | null;
  created_at: number;
  updated_at: number;
  approved_at: number | null;
  applied_at: number | null;
  verified_at: number | null;
  rejected_at: number | null;
  baseline_metrics_json: string | null;
  verified_metrics_json: string | null;
  metric_delta_json: string | null;
  verification_note: string | null;
}

export interface CreateSessionInput {
  id?: string;
  title: string;
  agentName: string;
  model?: string;
  workspaceRoot?: string;
  prompt?: string;
  source?: EventSource;
  timestamp?: number;
  parentSessionId?: string;
  runId?: string;
  agentType?: string;
  originToolCallId?: string;
}

interface ChildRef {
  id: string;
  runId?: string;
  parentSessionId?: string;
}

interface SpawnRef {
  sessionId: string;
  toolCallId?: string;
}

const HASH_DEDUPE_WINDOW_MS = 2_000;
const SESSION_EXTRA_COLUMNS: Array<[string, string]> = [
  ["parent_session_id", "TEXT"],
  ["run_id", "TEXT"],
  ["agent_type", "TEXT"],
  ["origin_tool_call_id", "TEXT"],
];

export class TraceStore {
  private db: Database;

  constructor(readonly path: string) {
    if (path !== ":memory:") {
      mkdirSync(dirname(path), { recursive: true });
    }
    this.db = new Database(path, { create: true });
    this.db.run("PRAGMA journal_mode = WAL;");
    this.db.run("PRAGMA foreign_keys = ON;");
    this.migrate();
  }

  private migrate(): void {
    this.db.run(`
      CREATE TABLE IF NOT EXISTS sessions (
        id TEXT PRIMARY KEY,
        title TEXT NOT NULL,
        agent_name TEXT NOT NULL,
        model TEXT,
        workspace_root TEXT,
        prompt TEXT,
        status TEXT NOT NULL DEFAULT 'active',
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        ended_at INTEGER,
        summary TEXT,
        event_count INTEGER NOT NULL DEFAULT 0,
        files_edited INTEGER NOT NULL DEFAULT 0,
        total_additions INTEGER NOT NULL DEFAULT 0,
        total_deletions INTEGER NOT NULL DEFAULT 0,
        parent_session_id TEXT,
        run_id TEXT,
        agent_type TEXT,
        origin_tool_call_id TEXT
      );

      CREATE TABLE IF NOT EXISTS events (
        id TEXT PRIMARY KEY,
        session_id TEXT NOT NULL,
        seq INTEGER NOT NULL,
        type TEXT NOT NULL,
        source TEXT NOT NULL,
        turn_index INTEGER,
        tool_call_id TEXT,
        parent_tool_call_id TEXT,
        timestamp INTEGER NOT NULL,
        duration_ms INTEGER,
        state TEXT,
        content_hash TEXT,
        payload_json TEXT NOT NULL,
        FOREIGN KEY (session_id) REFERENCES sessions(id) ON DELETE CASCADE
      );

      CREATE INDEX IF NOT EXISTS idx_events_session_seq
        ON events(session_id, seq);
      CREATE INDEX IF NOT EXISTS idx_events_session_tool_call
        ON events(session_id, tool_call_id);
      CREATE INDEX IF NOT EXISTS idx_events_session_hash
        ON events(session_id, content_hash, timestamp);
    `);

    // Forward-compatible migration for databases created before subagent linking.
    const existingColumns = new Set(
      this.db
        .query<{ name: string }, []>("PRAGMA table_info(sessions)")
        .all()
        .map((col) => col.name),
    );
    for (const [name, type] of SESSION_EXTRA_COLUMNS) {
      if (!existingColumns.has(name)) {
        this.db.run(`ALTER TABLE sessions ADD COLUMN ${name} ${type}`);
      }
    }
    this.db.run("CREATE INDEX IF NOT EXISTS idx_sessions_parent ON sessions(parent_session_id)");
    this.db.run("CREATE INDEX IF NOT EXISTS idx_sessions_run ON sessions(parent_session_id, run_id)");

    const eventColumns = new Set(
      this.db
        .query<{ name: string }, []>("PRAGMA table_info(events)")
        .all()
        .map((col) => col.name),
    );
    if (!eventColumns.has("state")) {
      this.db.run("ALTER TABLE events ADD COLUMN state TEXT");
    }
    this.db.run(`
      CREATE TABLE IF NOT EXISTS proposals (
        id TEXT PRIMARY KEY,
        workspace_root TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'proposed',
        title TEXT NOT NULL,
        problem TEXT NOT NULL,
        root_cause TEXT NOT NULL,
        evidence_json TEXT NOT NULL,
        changes_json TEXT NOT NULL,
        acceptance_json TEXT NOT NULL,
        risks_json TEXT NOT NULL,
        effort TEXT NOT NULL,
        agent_process_json TEXT,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        approved_at INTEGER,
        applied_at INTEGER,
        verified_at INTEGER,
        rejected_at INTEGER,
        baseline_metrics_json TEXT,
        verified_metrics_json TEXT,
        metric_delta_json TEXT,
        verification_note TEXT
      );
      CREATE INDEX IF NOT EXISTS idx_proposals_workspace ON proposals(workspace_root, updated_at);
    `);
  }

  private mapSession(row: SessionRow): TraceSession {
    return {
      id: row.id,
      title: row.title,
      agentName: row.agent_name,
      model: row.model ?? undefined,
      workspaceRoot: row.workspace_root ?? undefined,
      prompt: row.prompt ?? undefined,
      status: row.status,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
      endedAt: row.ended_at ?? undefined,
      summary: row.summary ?? undefined,
      eventCount: row.event_count,
      filesEdited: row.files_edited,
      totalAdditions: row.total_additions,
      totalDeletions: row.total_deletions,
      parentSessionId: row.parent_session_id ?? undefined,
      runId: row.run_id ?? undefined,
      agentType: row.agent_type ?? undefined,
      originToolCallId: row.origin_tool_call_id ?? undefined,
    };
  }

  private mapEvent(row: EventRow): TraceEvent {
    return {
      id: row.id,
      sessionId: row.session_id,
      seq: row.seq,
      type: row.type,
      source: row.source,
      turnIndex: row.turn_index ?? undefined,
      toolCallId: row.tool_call_id ?? undefined,
      parentToolCallId: row.parent_tool_call_id ?? undefined,
      timestamp: row.timestamp,
      durationMs: row.duration_ms ?? undefined,
      state: row.state ?? undefined,
      payload: JSON.parse(row.payload_json) as EventPayloadMap[EventType],
    };
  }

  createSession(input: CreateSessionInput): TraceSession {
    const id = input.id ?? crypto.randomUUID();
    const now = input.timestamp ?? Date.now();
    const existing = this.getSession(id);
    if (existing) {
      return existing;
    }

    const startPayload: SessionStartPayload = {
      title: input.title,
      agentName: input.agentName,
      model: input.model,
      workspaceRoot: input.workspaceRoot,
      prompt: input.prompt,
    };

    const spawn = this.findSpawn({
      id,
      runId: input.runId,
      parentSessionId: input.parentSessionId,
    });
    const originToolCallId = input.originToolCallId ?? spawn?.toolCallId ?? null;

    const tx = this.db.transaction(() => {
      this.db
        .query(
          `INSERT INTO sessions (
            id, title, agent_name, model, workspace_root, prompt,
            status, created_at, updated_at, event_count, files_edited, total_additions, total_deletions,
            parent_session_id, run_id, agent_type, origin_tool_call_id
          ) VALUES (?, ?, ?, ?, ?, ?, 'active', ?, ?, 0, 0, 0, 0, ?, ?, ?, ?)`,
        )
        .run(
          id,
          input.title,
          input.agentName,
          input.model ?? null,
          input.workspaceRoot ?? null,
          input.prompt ?? null,
          now,
          now,
          spawn?.sessionId ?? input.parentSessionId ?? null,
          input.runId ?? null,
          input.agentType ?? null,
          originToolCallId,
        );
    });
    tx();

    this.appendEvent(id, {
      type: "session_start",
      source: input.source ?? "mcp",
      timestamp: now,
      payload: startPayload,
    });

    return this.getSession(id)!;
  }

  getSession(sessionId: string): TraceSession | null {
    const row = this.db
      .query<SessionRow, [string]>("SELECT * FROM sessions WHERE id = ?")
      .get(sessionId);
    return row ? this.mapSession(row) : null;
  }

  getLatestActiveSession(): TraceSession | null {
    const row = this.db
      .query<SessionRow, []>(
        "SELECT * FROM sessions WHERE status = 'active' ORDER BY updated_at DESC LIMIT 1",
      )
      .get();
    return row ? this.mapSession(row) : null;
  }

  private mapProposal(row: ProposalRow): ProposalRecord {
    return {
      id: row.id,
      workspaceRoot: row.workspace_root,
      status: row.status,
      title: row.title,
      problem: row.problem,
      rootCause: row.root_cause,
      evidence: JSON.parse(row.evidence_json) as ProposalEvidence[],
      changes: JSON.parse(row.changes_json) as ProposalChange[],
      acceptance: JSON.parse(row.acceptance_json) as string[],
      risks: JSON.parse(row.risks_json) as string[],
      effort: row.effort,
      agentProcess: row.agent_process_json
        ? (JSON.parse(row.agent_process_json) as string[])
        : undefined,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
      approvedAt: row.approved_at ?? undefined,
      appliedAt: row.applied_at ?? undefined,
      verifiedAt: row.verified_at ?? undefined,
      rejectedAt: row.rejected_at ?? undefined,
      baselineMetrics: row.baseline_metrics_json
        ? (JSON.parse(row.baseline_metrics_json) as Record<string, number>)
        : undefined,
      verifiedMetrics: row.verified_metrics_json
        ? (JSON.parse(row.verified_metrics_json) as Record<string, number>)
        : undefined,
      metricDelta: row.metric_delta_json
        ? (JSON.parse(row.metric_delta_json) as Record<string, number>)
        : undefined,
      verificationNote: row.verification_note ?? undefined,
    };
  }

  listSessions(limit = 50): TraceSession[] {
    const rows = this.db
      .query<SessionRow, [number]>("SELECT * FROM sessions ORDER BY updated_at DESC LIMIT ?")
      .all(limit);
    return rows.map((row) => this.mapSession(row));
  }

  listSessionsByWorkspace(workspaceRoot: string, limit = 50): TraceSession[] {
    const rows = this.db
      .query<SessionRow, [string, number]>(
        "SELECT * FROM sessions WHERE workspace_root = ? ORDER BY updated_at DESC LIMIT ?",
      )
      .all(workspaceRoot, limit);
    return rows.map((row) => this.mapSession(row));
  }

  listWorkspaces(): string[] {
    const rows = this.db
      .query<{ workspace_root: string }, []>(
        "SELECT DISTINCT workspace_root FROM sessions WHERE workspace_root IS NOT NULL AND workspace_root != '' ORDER BY workspace_root ASC",
      )
      .all();
    return rows.map((row) => row.workspace_root);
  }

  setSessionPromptIfEmpty(sessionId: string, prompt: string): boolean {
    const trimmed = prompt.trim();
    if (!trimmed) return false;
    const result = this.db
      .query(
        "UPDATE sessions SET prompt = ?, updated_at = ? WHERE id = ? AND (prompt IS NULL OR TRIM(prompt) = '')",
      )
      .run(trimmed, Date.now(), sessionId);
    return Number(result.changes ?? 0) > 0;
  }

  getSessionTree(sessionId: string, seen = new Set<string>()): SessionTree | null {
    const session = this.getSession(sessionId);
    if (!session) return null;
    seen.add(sessionId);
    const children = this.listChildSessions(sessionId)
      .filter((child) => !seen.has(child.id))
      .flatMap((child) => this.getSessionTree(child.id, seen) ?? []);
    return { session, events: this.getSessionEvents(sessionId), children };
  }

  listSessionSources(sessionId: string): EventSource[] {
    return this.db
      .query<{ source: EventSource }, [string]>(
        "SELECT source FROM events WHERE session_id = ? GROUP BY source ORDER BY MIN(seq)",
      )
      .all(sessionId)
      .map((row) => row.source);
  }

  listChildSessions(parentSessionId: string): TraceSession[] {
    const rows = this.db
      .query<SessionRow, [string]>(
        "SELECT * FROM sessions WHERE parent_session_id = ? ORDER BY created_at ASC, id ASC",
      )
      .all(parentSessionId);
    return rows.map((row) => this.mapSession(row));
  }

  private lineage(sessionId: string): string[] {
    const chain: string[] = [];
    let current: string | undefined = sessionId;
    while (current && !chain.includes(current)) {
      chain.push(current);
      current = this.getSession(current)?.parentSessionId;
    }
    return chain;
  }

  private spawns(spawnerId: string, runId: string, child: ChildRef): boolean {
    const chain = this.lineage(spawnerId);
    if (chain.includes(child.id)) return false;
    if (child.id === runId || child.id === `${chain[chain.length - 1]}::${runId}`) return true;
    return (
      child.runId === runId &&
      child.parentSessionId !== undefined &&
      chain.includes(child.parentSessionId)
    );
  }

  private findSpawn(child: ChildRef): SpawnRef | undefined {
    const scopedId = child.id.includes("::") ? child.id.slice(child.id.lastIndexOf("::") + 2) : null;
    const rows = this.db
      .query<EventRow & { run_id: string }, [string, string | null, string | null]>(
        `SELECT *, json_extract(payload_json, '$.runId') AS run_id FROM events
         WHERE type = 'subagent' AND json_valid(payload_json)
           AND json_extract(payload_json, '$.runId') IN (?, ?, ?)
         ORDER BY rowid DESC`,
      )
      .all(child.id, scopedId, child.runId ?? null);
    const row = rows.find((candidate) => this.spawns(candidate.session_id, candidate.run_id, child));
    return row
      ? { sessionId: row.session_id, toolCallId: row.tool_call_id ?? undefined }
      : undefined;
  }

  private adoptChildren(spawnerId: string, runId: string, toolCallId: string | undefined): void {
    const rows = this.db
      .query<SessionRow, [string, string, string]>(
        "SELECT * FROM sessions WHERE id = ? OR run_id = ? OR id LIKE '%::' || ?",
      )
      .all(runId, runId, runId);
    for (const row of rows) {
      if (!this.spawns(spawnerId, runId, this.mapSession(row))) continue;
      this.db
        .query(
          `UPDATE sessions SET
             origin_tool_call_id = CASE WHEN parent_session_id IS ?1
               THEN COALESCE(origin_tool_call_id, ?2) ELSE ?2 END,
             parent_session_id = ?1
           WHERE id = ?3`,
        )
        .run(spawnerId, toolCallId ?? null, row.id);
    }
  }

  private reactivate(sessionId: string, timestamp: number): void {
    this.db
      .query(
        `UPDATE sessions SET status = 'active', ended_at = NULL
         WHERE id = ? AND ended_at IS NOT NULL AND ended_at <= ?`,
      )
      .run(sessionId, timestamp);
  }

  private findLastPrompt(sessionId: string): TraceEvent | undefined {
    const row = this.db
      .query<EventRow, [string]>(
        `SELECT * FROM events
         WHERE session_id = ? AND type = 'thought' AND json_valid(payload_json)
           AND json_extract(payload_json, '$.kind') = 'prompt'
         ORDER BY seq DESC LIMIT 1`,
      )
      .get(sessionId);
    return row ? this.mapEvent(row) : undefined;
  }

  /** Attach a child session to its spawning tool call once the parent result is known. */
  linkChildSessions(parentSessionId: string, runId: string, toolCallId: string): number {
    if (!parentSessionId || !runId || !toolCallId) return 0;
    const result = this.db
      .query(
        `UPDATE sessions SET origin_tool_call_id = ?
         WHERE parent_session_id = ? AND run_id = ? AND origin_tool_call_id IS NULL`,
      )
      .run(toolCallId, parentSessionId, runId);
    return Number(result.changes ?? 0);
  }

  appendEvent<T extends EventType>(sessionId: string, input: TraceEventInput<T>): TraceEvent<T> {
    const session = this.getSession(sessionId);
    if (!session) {
      throw new Error(`Session not found: ${sessionId}`);
    }

    const timestamp = input.timestamp ?? Date.now();
    const isRunning = input.state === "running";

    if (input.type === "thought") {
      const { kind, detail, requestId } = input.payload as ThoughtPayload;
      const last = kind === "prompt" ? this.findLastPrompt(sessionId) : undefined;
      const previous = last?.payload as ThoughtPayload | undefined;
      if (previous && previous.detail === detail && (!requestId || previous.requestId === requestId)) {
        return last as TraceEvent<T>;
      }
    }

    let contentHash: string | null = null;
    if (input.type === "file_edit" && !isRunning) {
      contentHash = (input.payload as FileEditPayload).contentHash ?? null;
    }

    if (input.toolCallId) {
      if (isRunning) {
        const existingFinished = this.db
          .query<EventRow, [string, string]>(
            "SELECT * FROM events WHERE session_id = ? AND tool_call_id = ? AND (state IS NULL OR state != 'running') ORDER BY seq ASC LIMIT 1",
          )
          .get(sessionId, input.toolCallId);
        if (existingFinished) {
          return this.mapEvent(existingFinished) as TraceEvent<T>;
        }
        const existingRunning = this.db
          .query<EventRow, [string, string]>(
            "SELECT * FROM events WHERE session_id = ? AND tool_call_id = ? AND state = 'running' ORDER BY seq ASC LIMIT 1",
          )
          .get(sessionId, input.toolCallId);
        if (existingRunning) {
          return this.mapEvent(existingRunning) as TraceEvent<T>;
        }
      } else {
        const openRow = this.db
          .query<EventRow, [string, string]>(
            "SELECT * FROM events WHERE session_id = ? AND tool_call_id = ? AND state IN ('running', 'interrupted') ORDER BY seq ASC LIMIT 1",
          )
          .get(sessionId, input.toolCallId);

        if (openRow) {
          if (contentHash) {
            const recent = this.db
              .query<EventRow, [string, string, string, number, number]>(
                `SELECT * FROM events
                 WHERE session_id = ? AND id != ? AND type = 'file_edit' AND content_hash = ?
                   AND (state IS NULL OR state != 'running')
                   AND timestamp BETWEEN ? AND ?
                 ORDER BY seq DESC LIMIT 1`,
              )
              .get(
                sessionId,
                openRow.id,
                contentHash,
                timestamp - HASH_DEDUPE_WINDOW_MS,
                timestamp + HASH_DEDUPE_WINDOW_MS,
              );
            if (recent) {
              const delTx = this.db.transaction(() => {
                this.db.query("DELETE FROM events WHERE id = ?").run(openRow.id);
                this.db
                  .query("UPDATE sessions SET event_count = MAX(event_count - 1, 0) WHERE id = ?")
                  .run(sessionId);
              });
              delTx();
              return this.mapEvent(recent) as TraceEvent<T>;
            }
          }

          const durationMs =
            input.durationMs ?? Math.max(0, timestamp - openRow.timestamp);
          const payloadJson = JSON.stringify(input.payload);
          const updTx = this.db.transaction(() => {
            this.db
              .query(
                `UPDATE events
                 SET type = ?,
                     source = ?,
                     turn_index = COALESCE(?, turn_index),
                     parent_tool_call_id = COALESCE(?, parent_tool_call_id),
                     duration_ms = ?,
                     state = ?,
                     content_hash = ?,
                     payload_json = ?
                 WHERE id = ?`,
              )
              .run(
                input.type,
                input.source,
                input.turnIndex ?? null,
                input.parentToolCallId ?? null,
                durationMs,
                input.state ?? null,
                contentHash,
                payloadJson,
                openRow.id,
              );

            let addDelta = 0;
            let delDelta = 0;
            let filesEditedDelta = 0;
            if (input.type === "file_edit" && input.state !== "interrupted") {
              const payload = input.payload as FileEditPayload;
              addDelta = payload.additions ?? 0;
              delDelta = payload.deletions ?? 0;
              filesEditedDelta = 1;
            }

            this.db
              .query(
                `UPDATE sessions
                 SET updated_at = ?,
                     files_edited = files_edited + ?,
                     total_additions = total_additions + ?,
                     total_deletions = total_deletions + ?
                 WHERE id = ?`,
              )
              .run(timestamp, filesEditedDelta, addDelta, delDelta, sessionId);

            if (input.type !== "session_end" && openRow.state !== "interrupted") {
              this.reactivate(sessionId, timestamp);
            }

            if (input.type === "subagent") {
              const { runId } = input.payload as SubagentPayload;
              if (runId) this.adoptChildren(sessionId, runId, input.toolCallId);
            }
          });
          updTx();

          return {
            id: openRow.id,
            sessionId,
            seq: openRow.seq,
            type: input.type,
            source: input.source,
            turnIndex: input.turnIndex ?? openRow.turn_index ?? undefined,
            toolCallId: input.toolCallId,
            parentToolCallId: input.parentToolCallId ?? openRow.parent_tool_call_id ?? undefined,
            timestamp: openRow.timestamp,
            durationMs,
            state: input.state,
            payload: input.payload,
          };
        }

        const candidates = this.db
          .query<EventRow, [string, string, EventType]>(
            "SELECT * FROM events WHERE session_id = ? AND tool_call_id = ? AND type = ? AND (state IS NULL OR state != 'running')",
          )
          .all(sessionId, input.toolCallId, input.type);
        const inputPath =
          input.payload && typeof input.payload === "object" && "path" in input.payload
            ? String((input.payload as { path?: unknown }).path ?? "")
            : "";
        for (const candidate of candidates) {
          const parsed = JSON.parse(candidate.payload_json) as { path?: unknown };
          const candidatePath = typeof parsed.path === "string" ? parsed.path : "";
          if (candidatePath === inputPath) {
            return this.mapEvent(candidate) as TraceEvent<T>;
          }
        }
      }
    }

    if (input.type === "file_edit" && contentHash && !isRunning) {
      const recent = this.db
        .query<EventRow, [string, string, number, number]>(
          `SELECT * FROM events
           WHERE session_id = ? AND type = 'file_edit' AND content_hash = ?
             AND (state IS NULL OR state != 'running')
             AND timestamp BETWEEN ? AND ?
           ORDER BY seq DESC LIMIT 1`,
        )
        .get(
          sessionId,
          contentHash,
          timestamp - HASH_DEDUPE_WINDOW_MS,
          timestamp + HASH_DEDUPE_WINDOW_MS,
        );
      if (recent) {
        return this.mapEvent(recent) as TraceEvent<T>;
      }
    }

    const id = input.id ?? crypto.randomUUID();
    const payloadJson = JSON.stringify(input.payload);

    let insertedSeq = 1;
    const tx = this.db.transaction(() => {
      const seqRow = this.db
        .query<{ max_seq: number | null }, [string]>(
          "SELECT MAX(seq) AS max_seq FROM events WHERE session_id = ?",
        )
        .get(sessionId);
      insertedSeq = (seqRow?.max_seq ?? 0) + 1;

      this.db
        .query(
          `INSERT INTO events (
            id, session_id, seq, type, source, turn_index,
            tool_call_id, parent_tool_call_id, timestamp, duration_ms, state, content_hash, payload_json
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          id,
          sessionId,
          insertedSeq,
          input.type,
          input.source,
          input.turnIndex ?? null,
          input.toolCallId ?? null,
          input.parentToolCallId ?? null,
          timestamp,
          input.durationMs ?? null,
          input.state ?? null,
          contentHash,
          payloadJson,
        );

      let addDelta = 0;
      let delDelta = 0;
      let filesEditedDelta = 0;
      if (input.type === "file_edit" && !isRunning) {
        const payload = input.payload as FileEditPayload;
        addDelta = payload.additions ?? 0;
        delDelta = payload.deletions ?? 0;
        filesEditedDelta = 1;
      }

      this.db
        .query(
          `UPDATE sessions
           SET updated_at = ?,
               event_count = event_count + 1,
               files_edited = files_edited + ?,
               total_additions = total_additions + ?,
               total_deletions = total_deletions + ?
           WHERE id = ?`,
        )
        .run(timestamp, filesEditedDelta, addDelta, delDelta, sessionId);

      if (input.type !== "session_end") this.reactivate(sessionId, timestamp);

      if (input.type === "subagent") {
        const { runId } = input.payload as SubagentPayload;
        if (runId) this.adoptChildren(sessionId, runId, input.toolCallId);
      }
    });
    tx();

    return {
      id,
      sessionId,
      seq: insertedSeq,
      type: input.type,
      source: input.source,
      turnIndex: input.turnIndex,
      toolCallId: input.toolCallId,
      parentToolCallId: input.parentToolCallId,
      timestamp,
      durationMs: input.durationMs,
      state: input.state,
      payload: input.payload,
    };
  }

  interruptRunningEvents(sessionId: string): number {
    const result = this.db
      .query(
        "UPDATE events SET state = 'interrupted' WHERE session_id = ? AND state = 'running'",
      )
      .run(sessionId);
    return Number(result.changes ?? 0);
  }

  getDataVersion(): number {
    const row = this.db.query<{ data_version: number }, []>("PRAGMA data_version").get();
    return Number(row?.data_version ?? 0);
  }

  endSession(
    sessionId: string,
    payload: SessionEndPayload,
    source: EventSource = "mcp",
    timestamp = Date.now(),
  ): TraceSession | null {
    const existing = this.getSession(sessionId);
    if (!existing) return null;

    this.interruptRunningEvents(sessionId);

    this.appendEvent(sessionId, {
      type: "session_end",
      source,
      timestamp,
      payload,
    });

    this.db
      .query(
        `UPDATE sessions
         SET status = ?, ended_at = ?, updated_at = ?, summary = COALESCE(?, summary)
         WHERE id = ?`,
      )
      .run(payload.status, timestamp, timestamp, payload.summary ?? null, sessionId);

    return this.getSession(sessionId);
  }

  getSessionEvents(sessionId: string): TraceEvent[] {
    const rows = this.db
      .query<EventRow, [string]>("SELECT * FROM events WHERE session_id = ? ORDER BY seq ASC")
      .all(sessionId);
    return rows.map((row) => this.mapEvent(row));
  }

  /**
   * Delete a single event from a session, keeping the session counters consistent.
   * Returns the deleted event, or null when it does not exist.
   */
  deleteEvent(sessionId: string, eventId: string): TraceEvent | null {
    const event = this.getEvent(sessionId, eventId);
    if (!event) return null;

    const tx = this.db.transaction(() => {
      this.db
        .query("DELETE FROM events WHERE session_id = ? AND id = ?")
        .run(sessionId, eventId);

      const payload = event.payload as FileEditPayload | undefined;
      this.db
        .query(
          `UPDATE sessions
           SET event_count = MAX(event_count - 1, 0),
               files_edited = MAX(files_edited - ?, 0),
               total_additions = MAX(total_additions - ?, 0),
               total_deletions = MAX(total_deletions - ?, 0)
           WHERE id = ?`,
        )
        .run(
          event.type === "file_edit" ? 1 : 0,
          event.type === "file_edit" ? (payload?.additions ?? 0) : 0,
          event.type === "file_edit" ? (payload?.deletions ?? 0) : 0,
          sessionId,
        );
    });
    tx();

    return event;
  }

  /**
   * Delete a trace session and all its events. Child (subagent) sessions that
   * still point at it are deleted too, so no orphan rows remain.
   * Returns the number of sessions removed (0 when the id is unknown).
   */
  deleteSession(sessionId: string): number {
    if (!this.getSession(sessionId)) return 0;
    return this.deleteSessionCascade(sessionId);
  }

  private deleteSessionCascade(sessionId: string): number {
    const children = this.listChildSessions(sessionId);
    let deleted = 0;
    for (const child of children) {
      deleted += this.deleteSessionCascade(child.id);
    }
    const tx = this.db.transaction(() => {
      this.db.query("DELETE FROM events WHERE session_id = ?").run(sessionId);
      this.db.query("DELETE FROM sessions WHERE id = ?").run(sessionId);
    });
    tx();
    return deleted + 1;
  }

  /**
   * Purge every stored session and event. Returns how many sessions were removed.
   */
  deleteAllSessions(): number {
    const countRow = this.db
      .query<{ count: number }, []>("SELECT COUNT(*) AS count FROM sessions")
      .get();
    const count = countRow?.count ?? 0;
    if (count === 0) return 0;

    const tx = this.db.transaction(() => {
      this.db.run("DELETE FROM events;");
      this.db.run("DELETE FROM sessions;");
    });
    tx();
    // Reclaim WAL space so the on-disk database actually shrinks.
    this.db.run("PRAGMA wal_checkpoint(TRUNCATE);");
    return count;
  }

  getEvent(sessionId: string, eventId: string): TraceEvent | null {
    const row = this.db
      .query<EventRow, [string, string]>(
        "SELECT * FROM events WHERE session_id = ? AND id = ? LIMIT 1",
      )
      .get(sessionId, eventId);
    return row ? this.mapEvent(row) : null;
  }

  createProposal(
    workspaceRoot: string,
    input: ProposalInput,
    opts?: { id?: string; baselineMetrics?: Record<string, number>; now?: number },
  ): ProposalRecord {
    const id = opts?.id ?? crypto.randomUUID();
    const now = opts?.now ?? Date.now();
    this.db
      .query(
        `INSERT INTO proposals (
          id, workspace_root, status, title, problem, root_cause,
          evidence_json, changes_json, acceptance_json, risks_json,
          effort, agent_process_json, created_at, updated_at, baseline_metrics_json
        ) VALUES (?, ?, 'proposed', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        id,
        workspaceRoot,
        input.title,
        input.problem,
        input.rootCause,
        JSON.stringify(input.evidence),
        JSON.stringify(input.changes),
        JSON.stringify(input.acceptance),
        JSON.stringify(input.risks),
        input.effort,
        input.agentProcess ? JSON.stringify(input.agentProcess) : null,
        now,
        now,
        opts?.baselineMetrics ? JSON.stringify(opts.baselineMetrics) : null,
      );
    return this.getProposal(id)!;
  }

  getProposal(id: string): ProposalRecord | null {
    const row = this.db
      .query<ProposalRow, [string]>("SELECT * FROM proposals WHERE id = ? LIMIT 1")
      .get(id);
    return row ? this.mapProposal(row) : null;
  }

  listProposals(workspaceRoot?: string, status?: ProposalStatus): ProposalRecord[] {
    const clauses: string[] = [];
    const params: string[] = [];
    if (workspaceRoot) {
      clauses.push("workspace_root = ?");
      params.push(workspaceRoot);
    }
    if (status) {
      clauses.push("status = ?");
      params.push(status);
    }
    const where = clauses.length > 0 ? `WHERE ${clauses.join(" AND ")}` : "";
    const rows = this.db
      .query<ProposalRow, string[]>(`SELECT * FROM proposals ${where} ORDER BY updated_at DESC`)
      .all(...params);
    return rows.map((row) => this.mapProposal(row));
  }

  updateProposal(
    id: string,
    patch: {
      status: ProposalStatus;
      now?: number;
      verifiedMetrics?: Record<string, number>;
      metricDelta?: Record<string, number>;
      verificationNote?: string;
    },
  ): ProposalRecord | null {
    const existing = this.getProposal(id);
    if (!existing) return null;
    const now = patch.now ?? Date.now();
    const approvedAt = patch.status === "approved" ? now : (existing.approvedAt ?? null);
    const appliedAt = patch.status === "applied" ? now : (existing.appliedAt ?? null);
    const verifiedAt = patch.status === "verified" ? now : (existing.verifiedAt ?? null);
    const rejectedAt = patch.status === "rejected" ? now : (existing.rejectedAt ?? null);
    this.db
      .query(
        `UPDATE proposals
         SET status = ?, updated_at = ?,
             approved_at = ?, applied_at = ?, verified_at = ?, rejected_at = ?,
             verified_metrics_json = COALESCE(?, verified_metrics_json),
             metric_delta_json = COALESCE(?, metric_delta_json),
             verification_note = COALESCE(?, verification_note)
         WHERE id = ?`,
      )
      .run(
        patch.status,
        now,
        approvedAt,
        appliedAt,
        verifiedAt,
        rejectedAt,
        patch.verifiedMetrics ? JSON.stringify(patch.verifiedMetrics) : null,
        patch.metricDelta ? JSON.stringify(patch.metricDelta) : null,
        patch.verificationNote ?? null,
        id,
      );
    return this.getProposal(id);
  }

  close(): void {
    this.db.close();
  }
}
