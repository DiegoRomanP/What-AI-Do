import { Database } from "bun:sqlite";
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { detectHarness } from "../harness/detect";
import { TraceStore } from "../store/sqlite";
import type { SmokeTestOptions, SmokeTestResult, VerificationCheck } from "./types";

export interface VerifySmokeSessionOptions {
  dbPath: string;
  sessionId?: string;
  tempPrefix?: string;
}

export interface VerifySmokeSessionResult {
  ok: boolean;
  sessionId?: string;
  read: boolean;
  delegated: boolean;
  matchedEvents: number;
  detail: string;
}

const DELEGATED_EVENT_TYPES = new Set(["command", "file_edit", "subagent"]);

function escapeLike(value: string): string {
  return value.replaceAll("\\", "\\\\").replaceAll("%", "\\%").replaceAll("_", "\\_");
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export function verifySmokeSession(opts: VerifySmokeSessionOptions): VerifySmokeSessionResult {
  const prefix = opts.tempPrefix ?? "wad-smoke-";
  if (!existsSync(opts.dbPath)) {
    return {
      ok: false,
      sessionId: opts.sessionId,
      read: false,
      delegated: false,
      matchedEvents: 0,
      detail: `Trace database not found: ${opts.dbPath}`,
    };
  }

  let db: Database | null = null;
  try {
    db = new Database(opts.dbPath, { readonly: true });
    let targetSessionId = opts.sessionId;

    if (!targetSessionId) {
      const pattern = `%${escapeLike(prefix)}%`;
      const row = db
        .query<{ session_id: string }, [string]>(
          "SELECT session_id FROM events WHERE payload_json LIKE ? ESCAPE '\\' ORDER BY timestamp DESC, seq DESC LIMIT 1",
        )
        .get(pattern);
      targetSessionId = row?.session_id;
    }

    if (!targetSessionId) {
      return {
        ok: false,
        read: false,
        delegated: false,
        matchedEvents: 0,
        detail: `No session found referencing "${prefix}"`,
      };
    }

    const events = db
      .query<{ type: string; payload_json: string }, [string]>(
        "SELECT type, payload_json FROM events WHERE session_id = ? ORDER BY seq ASC",
      )
      .all(targetSessionId);

    if (events.length === 0) {
      return {
        ok: false,
        sessionId: targetSessionId,
        read: false,
        delegated: false,
        matchedEvents: 0,
        detail: `No events found for session ${targetSessionId}`,
      };
    }

    let read = false;
    let delegated = false;
    let matchedEvents = 0;

    for (const event of events) {
      if (!event.payload_json.includes(prefix)) continue;
      if (event.type === "file_read") {
        read = true;
        matchedEvents += 1;
      } else if (DELEGATED_EVENT_TYPES.has(event.type)) {
        delegated = true;
        matchedEvents += 1;
      }
    }

    const ok = read && delegated;
    const missing: string[] = [];
    if (!read) missing.push("file_read");
    if (!delegated) missing.push("delegated(command|file_edit|subagent)");

    return {
      ok,
      sessionId: targetSessionId,
      read,
      delegated,
      matchedEvents,
      detail: ok
        ? `Session ${targetSessionId} captured read and delegated events (${matchedEvents} matched)`
        : `Session ${targetSessionId} missing event(s): ${missing.join(", ")}`,
    };
  } catch (error) {
    return {
      ok: false,
      sessionId: opts.sessionId,
      read: false,
      delegated: false,
      matchedEvents: 0,
      detail: `Failed to verify trace database: ${errorMessage(error)}`,
    };
  } finally {
    try {
      db?.close();
    } catch {
      void 0;
    }
  }
}

export async function runSmokeTest(opts: SmokeTestOptions = {}): Promise<SmokeTestResult> {
  const startedAt = Date.now();
  const projectDir = resolve(opts.projectDir ?? process.cwd());
  const homeDir = opts.homeDir ?? homedir();
  const harness = opts.harness ?? detectHarness({ cwd: projectDir, homeDir }).harness;
  const tempDir = mkdtempSync(join(tmpdir(), "wad-smoke-"));
  const nonce = randomBytes(8).toString("hex");
  const sessionId = `wad-smoke-${Date.now()}-${randomBytes(4).toString("hex")}`;
  const probePath = join(tempDir, "probe.txt");
  const outDir = join(tempDir, "out");
  const resultPath = join(outDir, "result.txt");
  const usesExternalDb = Boolean(opts.dbPath);
  const dbPath = opts.dbPath ? resolve(opts.dbPath) : join(tempDir, "smoke-traces.db");
  const checks: VerificationCheck[] = [];

  let store: TraceStore | null = null;
  let sessionCreated = false;
  let readOk = false;
  let delegatedOk = false;
  let verification: VerifySmokeSessionResult = {
    ok: false,
    sessionId,
    read: false,
    delegated: false,
    matchedEvents: 0,
    detail: "Smoke test did not complete",
  };

  try {
    mkdirSync(outDir, { recursive: true });
    writeFileSync(probePath, `wad-smoke-nonce:${nonce}\n`, "utf8");

    store = new TraceStore(dbPath);
    store.createSession({
      id: sessionId,
      title: "WAD smoke test",
      agentName: harness,
      workspaceRoot: tempDir,
      source: "mcp",
    });
    sessionCreated = true;

    const probeContent = readFileSync(probePath, "utf8");
    readOk = probeContent.includes(nonce);
    store.appendEvent(sessionId, {
      type: "file_read",
      source: "mcp",
      payload: {
        path: probePath,
        preview: probeContent.trim(),
        byteSize: Buffer.byteLength(probeContent, "utf8"),
      },
    });

    const child = Bun.spawnSync(
      [
        process.execPath,
        "-e",
        'import { writeFileSync } from "node:fs"; writeFileSync(process.argv[1], process.argv[2], "utf8");',
        resultPath,
        `wad-smoke-result:${nonce}\n`,
      ],
      {
        cwd: tempDir,
        stdout: "pipe",
        stderr: "pipe",
      },
    );
    delegatedOk =
      child.exitCode === 0 &&
      existsSync(resultPath) &&
      readFileSync(resultPath, "utf8").includes(nonce);

    store.appendEvent(sessionId, {
      type: "command",
      source: "mcp",
      payload: {
        command: `bun -e write ${resultPath}`,
        cwd: tempDir,
        exitCode: child.exitCode,
        stdout: child.stdout.toString().trim(),
        stderr: child.stderr.toString().trim(),
        status: delegatedOk ? "ok" : "error",
      },
    });

    store.close();
    store = null;

    verification = verifySmokeSession({
      dbPath,
      sessionId,
      tempPrefix: tempDir,
    });
  } catch (error) {
    verification = {
      ok: false,
      sessionId,
      read: false,
      delegated: false,
      matchedEvents: 0,
      detail: `Smoke test error: ${errorMessage(error)}`,
    };
  } finally {
    if (store) {
      try {
        store.close();
      } catch {
        void 0;
      }
      store = null;
    }

    if (!opts.keep && usesExternalDb && sessionCreated) {
      let cleanupStore: TraceStore | null = null;
      try {
        cleanupStore = new TraceStore(dbPath);
        cleanupStore.deleteSession(sessionId);
      } catch {
        void 0;
      } finally {
        try {
          cleanupStore?.close();
        } catch {
          void 0;
        }
      }
    }

    if (!opts.keep) {
      rmSync(tempDir, { recursive: true, force: true });
    }
  }

  const tempDirCleaned = !existsSync(tempDir);
  const readCaptured = readOk && verification.read;
  const delegatedCaptured = delegatedOk && verification.delegated;

  checks.push({
    id: "smoke-read",
    status: readCaptured ? "ok" : "fail",
    message: readCaptured
      ? "Probe file read succeeded and was captured in TraceStore"
      : "Probe file read or TraceStore capture failed",
    harness,
  });
  checks.push({
    id: "smoke-delegated",
    status: delegatedCaptured ? "ok" : "fail",
    message: delegatedCaptured
      ? "Delegated task succeeded and was captured in TraceStore"
      : "Delegated task or TraceStore capture failed",
    harness,
  });
  checks.push({
    id: "smoke-verify",
    status: verification.ok ? "ok" : "fail",
    message: verification.detail,
    harness,
  });
  checks.push({
    id: "smoke-cleanup",
    status: opts.keep || tempDirCleaned ? "ok" : "fail",
    message: opts.keep
      ? `Temporary directory retained at ${tempDir}`
      : tempDirCleaned
        ? `Temporary directory cleaned up: ${tempDir}`
        : `Failed to clean up temporary directory: ${tempDir}`,
    harness,
  });

  return {
    ok: readCaptured && delegatedCaptured && verification.ok && (opts.keep === true || tempDirCleaned),
    harness,
    sessionId,
    tempDir,
    tempDirCleaned,
    capturedEvents: {
      read: readCaptured,
      delegated: delegatedCaptured,
    },
    durationMs: Date.now() - startedAt,
    checks,
  };
}
