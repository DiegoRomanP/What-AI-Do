import { Database } from "bun:sqlite";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import type {
  EventPayloadMap,
  EventSource,
  EventType,
  FileEditPayload,
  SessionEndPayload,
  SessionStartPayload,
  SessionStatus,
  TraceEvent,
  TraceEventInput,
  TraceSession,
} from "../graph/types";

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
  content_hash: string | null;
  payload_json: string;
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
}

const HASH_DEDUPE_WINDOW_MS = 2_000;

export class TraceStore {
  private db: Database;

  constructor(dbPath: string) {
    if (dbPath !== ":memory:") {
      mkdirSync(dirname(dbPath), { recursive: true });
    }
    this.db = new Database(dbPath, { create: true });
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
        total_deletions INTEGER NOT NULL DEFAULT 0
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

    const tx = this.db.transaction(() => {
      this.db
        .query(
          `INSERT INTO sessions (
            id, title, agent_name, model, workspace_root, prompt,
            status, created_at, updated_at, event_count, files_edited, total_additions, total_deletions
          ) VALUES (?, ?, ?, ?, ?, ?, 'active', ?, ?, 0, 0, 0, 0)`,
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

  listSessions(limit = 50): TraceSession[] {
    const rows = this.db
      .query<SessionRow, [number]>("SELECT * FROM sessions ORDER BY updated_at DESC LIMIT ?")
      .all(limit);
    return rows.map((row) => this.mapSession(row));
  }

  appendEvent<T extends EventType>(sessionId: string, input: TraceEventInput<T>): TraceEvent<T> {
    const session = this.getSession(sessionId);
    if (!session) {
      throw new Error(`Session not found: ${sessionId}`);
    }

    const timestamp = input.timestamp ?? Date.now();

    // 1) Deduplicate by (sessionId, toolCallId) when toolCallId is provided
    if (input.toolCallId) {
      const existingByCall = this.db
        .query<EventRow, [string, string]>(
          "SELECT * FROM events WHERE session_id = ? AND tool_call_id = ? LIMIT 1",
        )
        .get(sessionId, input.toolCallId);
      if (existingByCall) {
        return this.mapEvent(existingByCall) as TraceEvent<T>;
      }
    }

    // 2) Deduplicate file_edit events by contentHash within 2 seconds
    let contentHash: string | null = null;
    if (input.type === "file_edit") {
      const payload = input.payload as FileEditPayload;
      contentHash = payload.contentHash ?? null;
      if (contentHash) {
        const recent = this.db
          .query<EventRow, [string, string, number, number]>(
            `SELECT * FROM events
             WHERE session_id = ? AND type = 'file_edit' AND content_hash = ?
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
            tool_call_id, parent_tool_call_id, timestamp, duration_ms, content_hash, payload_json
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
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
          contentHash,
          payloadJson,
        );

      let addDelta = 0;
      let delDelta = 0;
      let filesEditedDelta = 0;
      if (input.type === "file_edit") {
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
      payload: input.payload,
    };
  }

  endSession(
    sessionId: string,
    payload: SessionEndPayload,
    source: EventSource = "mcp",
    timestamp = Date.now(),
  ): TraceSession | null {
    const existing = this.getSession(sessionId);
    if (!existing) return null;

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

  getEvent(sessionId: string, eventId: string): TraceEvent | null {
    const row = this.db
      .query<EventRow, [string, string]>(
        "SELECT * FROM events WHERE session_id = ? AND id = ? LIMIT 1",
      )
      .get(sessionId, eventId);
    return row ? this.mapEvent(row) : null;
  }

  close(): void {
    this.db.close();
  }
}
