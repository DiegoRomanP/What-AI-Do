import { createHash } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, realpathSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";

export const PROJECT_CONFIG_FILENAME = "config.json";
export const DEFAULT_SERVER_URL = "http://127.0.0.1:4317";

const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "[::1]"]);

export interface ProjectConfig {
  version: 1;
  scope: "project";
  harness?: string;
  dbPath: string;
  serverUrl?: string;
}

export type DbScope = { kind: "project"; root: string } | { kind: "user" } | { kind: "custom" };

export interface DataDirOptions {
  create?: boolean;
  projectDir?: string;
  homeDir?: string;
  scope?: "project" | "user";
}

export function projectDataDir(projectDir: string): string {
  return join(resolve(projectDir), ".what-ai-do");
}

export function projectConfigPath(projectDir: string): string {
  return join(projectDataDir(projectDir), PROJECT_CONFIG_FILENAME);
}

export function canonicalPath(path: string): string {
  try {
    return realpathSync(path);
  } catch {
    return resolve(path);
  }
}

export function isLoopbackUrl(value: string): boolean {
  try {
    const url = new URL(value);
    return (
      (url.protocol === "http:" || url.protocol === "https:") &&
      !url.username &&
      !url.password &&
      LOOPBACK_HOSTS.has(url.hostname)
    );
  } catch {
    return false;
  }
}

function isHomeDir(path: string, homeDir: string = homedir()): boolean {
  return canonicalPath(path) === canonicalPath(homeDir);
}

function isOwnFile(path: string): boolean {
  try {
    const { uid } = statSync(path);
    return process.getuid === undefined || uid === process.getuid();
  } catch {
    return false;
  }
}

export function hasProjectScope(projectDir: string, homeDir?: string): boolean {
  const root = findProjectRoot(projectDir);
  if (isHomeDir(root, homeDir)) return false;
  const dir = projectDataDir(root);
  return isOwnFile(join(dir, PROJECT_CONFIG_FILENAME)) || isOwnFile(join(dir, "traces.db"));
}

export function readProjectConfig(projectDir: string): ProjectConfig | undefined {
  const root = findProjectRoot(projectDir);
  const cfgPath = projectConfigPath(root);
  if (!isOwnFile(cfgPath)) return undefined;
  try {
    const parsed: unknown = JSON.parse(readFileSync(cfgPath, "utf8"));
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return undefined;
    const rec = parsed as Record<string, unknown>;
    if (rec.scope !== "project" || typeof rec.dbPath !== "string" || !rec.dbPath.trim()) {
      return undefined;
    }
    return {
      version: 1,
      scope: "project",
      ...(typeof rec.harness === "string" && rec.harness.trim() ? { harness: rec.harness } : {}),
      dbPath: rec.dbPath,
      ...(typeof rec.serverUrl === "string" && isLoopbackUrl(rec.serverUrl)
        ? { serverUrl: rec.serverUrl.replace(/\/+$/, "") }
        : {}),
    };
  } catch {
    return undefined;
  }
}

export function writeProjectConfig(
  projectDir: string,
  config: Partial<Omit<ProjectConfig, "version" | "scope">> & { harness?: string },
): string {
  const root = findProjectRoot(projectDir);
  const dir = projectDataDir(root);
  if (!existsSync(dir)) {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
  }
  try {
    chmodSync(dir, 0o700);
  } catch {
  }
  const existing = readProjectConfig(root);
  const payload: ProjectConfig = {
    version: 1,
    scope: "project",
    ...(config.harness ?? existing?.harness ? { harness: config.harness ?? existing?.harness } : {}),
    dbPath: config.dbPath ?? existing?.dbPath ?? ".what-ai-do/traces.db",
    ...(config.serverUrl ?? existing?.serverUrl
      ? { serverUrl: config.serverUrl ?? existing?.serverUrl }
      : {}),
  };
  const cfgPath = projectConfigPath(root);
  mkdirSync(dirname(cfgPath), { recursive: true });
  writeFileSync(cfgPath, `${JSON.stringify(payload, null, 2)}\n`, "utf8");
  return cfgPath;
}

export function dataDir(opts?: DataDirOptions): string {
  const configured = process.env.WHAT_AI_DO_HOME?.trim();
  const userHome = opts?.homeDir ?? homedir();
  let dir: string;
  if (configured) {
    dir = resolve(configured);
  } else if (opts?.scope === "project") {
    dir = projectDataDir(findProjectRoot(opts.projectDir ?? process.cwd()));
  } else if (opts?.scope !== "user") {
    const candidate = opts?.projectDir ?? process.cwd();
    const root = findProjectRoot(candidate);
    dir = hasProjectScope(root) ? projectDataDir(root) : join(userHome, ".what-ai-do");
  } else {
    dir = join(userHome, ".what-ai-do");
  }

  if (opts?.create !== false) {
    if (!existsSync(dir)) {
      mkdirSync(dir, { recursive: true, mode: 0o700 });
    }
    try {
      chmodSync(dir, 0o700);
    } catch {
    }
  }
  return dir;
}

export function defaultDbPath(opts?: DataDirOptions): string {
  return join(dataDir(opts), "traces.db");
}

export function tokenFilePath(opts?: DataDirOptions): string {
  return join(dataDir(opts), "token");
}

export function packageRoot(): string {
  return resolve(import.meta.dir, "..");
}

function mainRepoRoot(root: string): string {
  try {
    const dotGit = join(root, ".git");
    const gitDir = resolve(root, readFileSync(dotGit, "utf8").replace(/^gitdir:/, "").trim());
    const backRef = resolve(gitDir, readFileSync(join(gitDir, "gitdir"), "utf8").trim());
    if (canonicalPath(backRef) !== canonicalPath(dotGit)) return root;
    const commonDir = resolve(gitDir, readFileSync(join(gitDir, "commondir"), "utf8").trim());
    return basename(commonDir) === ".git" ? dirname(commonDir) : root;
  } catch {
    return root;
  }
}

export function findProjectRoot(cwd: string): string {
  let current = resolve(cwd);
  while (true) {
    if (existsSync(join(current, ".git"))) {
      return mainRepoRoot(current);
    }
    if (isOwnFile(projectConfigPath(current)) && !isHomeDir(current)) {
      return current;
    }
    const parent = dirname(current);
    if (parent === current) {
      return resolve(cwd);
    }
    current = parent;
  }
}

export function projectId(root: string): string {
  return createHash("sha256").update(canonicalPath(root)).digest("hex").slice(0, 16);
}

export function defaultProjectServerUrl(projectDir: string): string {
  const hash = createHash("sha256").update(canonicalPath(findProjectRoot(projectDir))).digest();
  return `http://127.0.0.1:${20000 + (hash.readUInt32BE(0) % 10000)}`;
}

export function resolveServerUrl(projectDir: string = process.cwd()): string {
  const url =
    process.env.WHAT_AI_DO_URL?.trim() ||
    readProjectConfig(projectDir)?.serverUrl ||
    DEFAULT_SERVER_URL;
  return url.replace(/\/+$/, "");
}

export function dbScope(dbPath: string, homeDir: string = homedir()): DbScope {
  if (dbPath === ":memory:") return { kind: "custom" };
  const dir = canonicalPath(dirname(resolve(dbPath)));
  const userDirs = [process.env.WHAT_AI_DO_HOME?.trim(), join(homeDir, ".what-ai-do")];
  if (userDirs.some((userDir) => userDir && canonicalPath(userDir) === dir)) return { kind: "user" };
  if (basename(dir) !== ".what-ai-do") return { kind: "custom" };
  return { kind: "project", root: canonicalPath(findProjectRoot(dirname(dir))) };
}

export function acceptsWorkspace(scope: DbScope, workspaceRoot: string | undefined): boolean {
  if (scope.kind === "custom" || !workspaceRoot) return true;
  if (scope.kind === "user") return !hasProjectScope(workspaceRoot);
  return canonicalPath(findProjectRoot(workspaceRoot)) === scope.root;
}

export function projectServerPort(dbPath: string): number | undefined {
  const scope = dbScope(dbPath);
  if (scope.kind !== "project") return undefined;
  const url = readProjectConfig(scope.root)?.serverUrl;
  return url ? Number(new URL(url).port) || undefined : undefined;
}
