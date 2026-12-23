import {
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  writeFileSync,
} from "node:fs";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";

export const SERVER_NAME = "what-ai-do";
export const REPO_ROOT = resolve(import.meta.dir, "..", "..");

export interface PlanApplyContext {
  dryRun: boolean;
  remove?: boolean;
  packageRoot: string;
  bunPath: string;
}

export interface InfraAction<P extends string = string> {
  provider: P;
  target: string;
  kind: "mcp" | "hook" | "skill" | "extension" | "plugin";
  operation: "create" | "update" | "remove" | "skip" | "manual";
  summary: string;
  snippet?: string;
}

export type JsonReadResult =
  | { ok: true; existed: boolean; data: Record<string, unknown> }
  | { ok: false; reason: string };

export function shellQuote(value: string): string {
  return `"${value.replace(/(["\\$`])/g, "\\$1")}"`;
}

export function resolveBunPath(): string {
  if (process.execPath && isAbsolute(process.execPath) && existsSync(process.execPath)) {
    return process.execPath;
  }
  const found = Bun.which("bun");
  if (found && isAbsolute(found)) return found;
  return process.execPath || "bun";
}

export function isTemporaryBunxPath(pkgRoot: string): boolean {
  const normalized = pkgRoot.replace(/\\/g, "/");
  return (
    normalized.includes("/bunx-") ||
    normalized.includes("/.bun/install/cache/") ||
    normalized.includes("/_npx/")
  );
}

export function cliEntryPath(pkgRoot: string): string {
  return join(pkgRoot, "src", "cli.ts");
}

export function hookCliPath(pkgRoot: string): string {
  return join(pkgRoot, "adapters", "hook-cli.ts");
}

export function piBridgePath(pkgRoot: string): string {
  return join(pkgRoot, "adapters", "pi-bridge.ts");
}

export function opencodePluginPath(pkgRoot: string): string {
  return join(pkgRoot, "adapters", "opencode-plugin.ts");
}

export function buildHookCommand(ctx: Pick<PlanApplyContext, "bunPath" | "packageRoot">, source: string): string {
  return [shellQuote(ctx.bunPath), shellQuote(hookCliPath(ctx.packageRoot)), "--source", source].join(" ");
}

export function isOwnedHookCommand(command: unknown): boolean {
  if (typeof command !== "string") return false;
  return command.includes("hook-cli.ts") || command.includes("mcp-what-ai-do");
}

export function extractCommandPathTokens(command: string): string[] {
  const matches = command.match(/"([^"]+)"|'([^']+)'|\S+/g) ?? [];
  return matches.map((token) => token.replace(/^["']|["']$/g, ""));
}

export function isValidAbsoluteHookCommand(command: string): boolean {
  const tokens = extractCommandPathTokens(command);
  if (tokens.length < 2) return false;
  const [bin, script] = tokens;
  if (!bin || !script) return false;
  return isAbsolute(bin) && existsSync(bin) && isAbsolute(script) && existsSync(script);
}

export function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

export function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) {
    return `[${value.map((item) => canonicalJson(item)).join(",")}]`;
  }
  if (value && typeof value === "object") {
    const entries = Object.entries(value as Record<string, unknown>).sort(([a], [b]) =>
      a.localeCompare(b),
    );
    return `{${entries.map(([key, item]) => `${JSON.stringify(key)}:${canonicalJson(item)}`).join(",")}}`;
  }
  return JSON.stringify(value);
}

export function atomicWriteFile(targetPath: string, content: string, backup = true): void {
  mkdirSync(dirname(targetPath), { recursive: true });
  if (backup && existsSync(targetPath)) {
    copyFileSync(targetPath, `${targetPath}.bak`);
  }
  const tmpPath = `${targetPath}.tmp.${process.pid}.${Date.now()}.${Math.random().toString(16).slice(2)}`;
  writeFileSync(tmpPath, content, "utf8");
  renameSync(tmpPath, targetPath);
}

export function readJsonObject(filePath: string): JsonReadResult {
  if (!existsSync(filePath)) {
    return { ok: true, existed: false, data: {} };
  }
  let raw: string;
  try {
    raw = readFileSync(filePath, "utf8");
  } catch {
    return { ok: false, reason: "Existing file could not be read" };
  }
  if (raw.trim() === "") {
    return { ok: true, existed: true, data: {} };
  }
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!isPlainObject(parsed)) {
      return { ok: false, reason: "Existing file is not a JSON object" };
    }
    return { ok: true, existed: true, data: parsed };
  } catch {
    return {
      ok: false,
      reason: "Existing file is not strict JSON (possible JSONC comments or syntax error)",
    };
  }
}

export function assertPathInsideProject(projectDir: string, targetPath: string): void {
  const lexicalRoot = resolve(projectDir);
  const realRoot = realpathSync(lexicalRoot);
  const absTarget = resolve(targetPath);
  const rel = relative(lexicalRoot, absTarget);
  if (rel === "" || rel.startsWith("..") || isAbsolute(rel)) {
    throw new Error(`Refusing to write outside project: ${targetPath}`);
  }
  let current = lexicalRoot;
  for (const part of rel.split(sep)) {
    current = join(current, part);
    let stat;
    try {
      stat = lstatSync(current);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") break;
      throw err;
    }
    if (stat.isSymbolicLink()) {
      const realCurrent = realpathSync(current);
      const realRel = relative(realRoot, realCurrent);
      if (realRel.startsWith("..") || isAbsolute(realRel)) {
        throw new Error(`Refusing to follow symlink outside project: ${current}`);
      }
    }
  }
}
