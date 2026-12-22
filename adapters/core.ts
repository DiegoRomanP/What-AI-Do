import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import type { SubagentPayload } from "../src/graph/types";

function findRootForToken(cwd: string): string {
  let current = resolve(cwd);
  while (true) {
    if (existsSync(join(current, ".git"))) {
      return current;
    }
    const parent = dirname(current);
    if (parent === current) {
      return resolve(cwd);
    }
    current = parent;
  }
}

export function readAuthToken(explicit?: string, projectDir?: string): string | undefined {
  const fromArg = explicit?.trim();
  if (fromArg) return fromArg;
  const fromEnv = process.env.WHAT_AI_DO_TOKEN?.trim();
  if (fromEnv) return fromEnv;
  const configuredHome = process.env.WHAT_AI_DO_HOME?.trim();
  if (configuredHome) {
    const tokenPath = join(resolve(configuredHome), "token");
    try {
      if (existsSync(tokenPath)) {
        const token = readFileSync(tokenPath, "utf8").trim();
        if (token) return token;
      }
    } catch {
    }
  }
  const candidateRoot = findRootForToken(projectDir ?? process.cwd());
  const projectData = join(candidateRoot, ".what-ai-do");
  if (existsSync(join(projectData, "config.json")) || existsSync(join(projectData, "traces.db"))) {
    const projectTokenPath = join(projectData, "token");
    try {
      if (existsSync(projectTokenPath)) {
        const token = readFileSync(projectTokenPath, "utf8").trim();
        if (token) return token;
      }
    } catch {
    }
  }
  const tokenPath = join(homedir(), ".what-ai-do", "token");
  try {
    if (!existsSync(tokenPath)) return undefined;
    const token = readFileSync(tokenPath, "utf8").trim();
    return token || undefined;
  } catch {
    return undefined;
  }
}

/**
 * Shared, dependency-free helpers for passive capture adapters.
 * Uses only Node/Web standard APIs so adapters can be loaded directly by hosts.
 */

export interface PassivePostOptions {
  serverUrl: string;
  authToken?: string;
}

export interface PassiveQueueOptions extends PassivePostOptions {
  maxDepth?: number;
  timeoutMs?: number;
}

const DEFAULT_MAX_QUEUE_DEPTH = 200;
const DEFAULT_TIMEOUT_MS = 3000;

export class PassiveQueue {
  private readonly baseUrl: string;
  private readonly authToken: string;
  private readonly maxDepth: number;
  private readonly timeoutMs: number;
  private pendingCount = 0;
  private chain: Promise<void> = Promise.resolve();

  constructor(options: PassiveQueueOptions) {
    this.baseUrl = options.serverUrl.replace(/\/+$/, "");
    this.authToken = options.authToken ?? "";
    this.maxDepth = options.maxDepth ?? DEFAULT_MAX_QUEUE_DEPTH;
    this.timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  }

  post(path: string, body: unknown): void {
    if (this.pendingCount >= this.maxDepth) return;
    this.pendingCount++;
    this.chain = this.chain
      .then(async () => {
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), this.timeoutMs);
        try {
          await fetch(`${this.baseUrl}${path}`, {
            method: "POST",
            headers: this.headers(),
            body: JSON.stringify(body),
            signal: controller.signal,
          });
        } catch {
          // Passive observer never interrupts or fails the host application
        } finally {
          clearTimeout(timer);
          this.pendingCount = Math.max(0, this.pendingCount - 1);
        }
      })
      .catch(() => {
        this.pendingCount = Math.max(0, this.pendingCount - 1);
      });
  }

  async flush(timeoutMs = 1500): Promise<void> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([
        this.chain,
        new Promise<void>((r) => {
          timer = setTimeout(r, timeoutMs);
        }),
      ]);
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  private headers(): Record<string, string> {
    const h: Record<string, string> = { "content-type": "application/json" };
    if (this.authToken) h.authorization = `Bearer ${this.authToken}`;
    return h;
  }
}

export async function postJson(
  options: PassivePostOptions,
  path: string,
  body: unknown,
): Promise<void> {
  const headers: Record<string, string> = { "content-type": "application/json" };
  if (options.authToken) {
    headers.authorization = `Bearer ${options.authToken}`;
  }
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), DEFAULT_TIMEOUT_MS);
  try {
    await fetch(`${options.serverUrl.replace(/\/+$/, "")}${path}`, {
      method: "POST",
      headers,
      body: JSON.stringify(body),
      signal: controller.signal,
    });
  } catch {
    // Passive adapter must never fail the host application
  } finally {
    clearTimeout(timer);
  }
}

export async function postIngest(options: PassivePostOptions, body: unknown): Promise<void> {
  await postJson(options, "/api/ingest", body);
}

export function resolveToolPath(
  args: Record<string, unknown>,
  cwd: string,
): string | undefined {
  const raw =
    args.path ??
    args.file_path ??
    args.filePath ??
    args.Path ??
    args.TargetFile ??
    args.AbsolutePath;
  if (typeof raw !== "string" || !raw.trim()) return undefined;
  return isAbsolute(raw) ? raw : resolve(cwd, raw);
}

export function displayPath(fullPath: string, cwd: string): string {
  const rel = relative(cwd, fullPath);
  if (rel && !rel.startsWith("..") && !isAbsolute(rel)) return rel;
  return fullPath;
}

export function extractResultText(result: unknown): string {
  if (typeof result === "string") return result;
  if (!result || typeof result !== "object") return "";
  const obj = result as Record<string, unknown>;
  if (typeof obj.output === "string") return obj.output;
  if (Array.isArray(obj.content)) {
    return obj.content
      .map((part) => {
        if (part && typeof part === "object" && typeof (part as Record<string, unknown>).text === "string") {
          return (part as Record<string, unknown>).text as string;
        }
        return "";
      })
      .filter(Boolean)
      .join("\n");
  }
  return "";
}

export function extractEntries(text: string): string[] {
  return text
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean)
    .slice(0, 120);
}

export interface SubagentSpawnInfo {
  agentName: string;
  task: string;
  prompt?: string;
  status: "ok" | "error";
  runId?: string;
  childSessionId?: string;
  summary?: string;
}

function pickString(obj: Record<string, unknown>, keys: string[]): string | undefined {
  for (const key of keys) {
    const value = obj[key];
    if (typeof value === "string" && value.trim()) return value;
  }
  return undefined;
}

function parseTextJson(text: string): unknown {
  const trimmed = text.trim();
  if (!trimmed) return undefined;
  const candidates: string[] = [];
  const fence = trimmed.match(/```(?:json)?\s*([\s\S]*?)```/i);
  if (fence?.[1]) candidates.push(fence[1].trim());
  candidates.push(trimmed);
  const firstBrace = trimmed.indexOf("{");
  const lastBrace = trimmed.lastIndexOf("}");
  if (firstBrace !== -1 && lastBrace > firstBrace) {
    candidates.push(trimmed.slice(firstBrace, lastBrace + 1));
  }
  for (const candidate of candidates) {
    try {
      return JSON.parse(candidate);
    } catch {
      // try next candidate
    }
  }
  return undefined;
}

interface ParsedRunInfo {
  runId?: string;
  childSessionId?: string;
}

function extractRunInfoFromObject(root: unknown): ParsedRunInfo {
  if (!root || typeof root !== "object") return {};
  const obj = (Array.isArray(root) ? root[0] : root) as Record<string, unknown> | undefined;
  if (!obj || typeof obj !== "object") return {};
  const runObj =
    obj.run && typeof obj.run === "object" && !Array.isArray(obj.run)
      ? (obj.run as Record<string, unknown>)
      : undefined;
  const results = Array.isArray(obj.results) ? obj.results : undefined;
  const firstResult =
    results?.[0] && typeof results[0] === "object" && !Array.isArray(results[0])
      ? (results[0] as Record<string, unknown>)
      : undefined;

  const runId =
    pickString(obj, ["runId", "run_id", "agent_id", "agentId"])?.trim() ??
    (runObj ? pickString(runObj, ["id", "runId", "run_id"])?.trim() : undefined) ??
    (firstResult ? pickString(firstResult, ["runId", "run_id", "id"])?.trim() : undefined) ??
    pickString(obj, ["id"])?.trim();

  const childSessionId =
    pickString(obj, ["childSessionId", "child_session_id", "sessionId", "session_id"])?.trim() ??
    (firstResult
      ? pickString(firstResult, [
          "childSessionId",
          "child_session_id",
          "sessionId",
          "session_id",
        ])?.trim()
      : undefined);

  return { runId, childSessionId };
}

function extractRunInfoFromText(text: string): ParsedRunInfo {
  const trimmed = text.trim();
  if (!trimmed) return {};
  const parsed = parseTextJson(trimmed);
  if (parsed !== undefined) {
    const info = extractRunInfoFromObject(parsed);
    if (info.runId || info.childSessionId) return info;
  }

  const token = "([A-Za-z0-9][A-Za-z0-9._:-]*)";
  const runMatch =
    trimmed.match(
      new RegExp(
        `(?:run[._-]?id|runId|agent[_-]?id|agentId)\\s*["']?\\s*[:=]\\s*["']?${token}`,
        "i",
      ),
    ) ?? trimmed.match(new RegExp(`"id"\\s*:\\s*"${token}"`, "i"));
  const childMatch = trimmed.match(
    new RegExp(
      `(?:child[_-]?session[_-]?id|session[_-]?id|sessionId)\\s*["']?\\s*[:=]\\s*["']?${token}`,
      "i",
    ),
  );
  return {
    runId: runMatch?.[1],
    childSessionId: childMatch?.[1],
  };
}

export function extractSubagentSpawnInfo(
  args: Record<string, unknown>,
  resultText: string,
  isError: boolean,
): SubagentSpawnInfo {
  const agentName =
    pickString(args, ["agent", "name", "agentName", "subagent_type"])?.trim() ||
    pickString(args, ["agent_type"])?.trim() ||
    "subagent";
  const task = pickString(args, ["task", "prompt", "description"]) ?? "";
  const prompt =
    pickString(args, ["prompt"]) ??
    pickString(args, ["task"]) ??
    pickString(args, ["description"]) ??
    (task || undefined);

  const text = resultText ?? "";
  const runInfo = extractRunInfoFromText(text);
  const hasRunId = Boolean(runInfo.runId);
  const summary = !hasRunId && text.trim() ? text.trim().slice(0, 600) : undefined;

  const payload: SubagentPayload = {
    agentName,
    task,
    prompt: prompt || undefined,
    status: isError ? "error" : "ok",
    runId: runInfo.runId,
    childSessionId: runInfo.childSessionId,
    summary,
  };

  return {
    agentName: payload.agentName,
    task: payload.task,
    prompt: payload.prompt,
    status: payload.status === "error" ? "error" : "ok",
    runId: payload.runId,
    childSessionId: payload.childSessionId,
    summary: payload.summary,
  };
}
