import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";

export const PROJECT_CONFIG_FILENAME = "config.json";

export interface ProjectConfig {
  version: 1;
  scope: "project";
  harness?: string;
  dbPath: string;
}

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

export function hasProjectScope(projectDir: string): boolean {
  const root = findProjectRoot(projectDir);
  const dir = projectDataDir(root);
  return existsSync(join(dir, PROJECT_CONFIG_FILENAME)) || existsSync(join(dir, "traces.db"));
}

export function readProjectConfig(projectDir: string): ProjectConfig | undefined {
  const root = findProjectRoot(projectDir);
  const cfgPath = projectConfigPath(root);
  if (!existsSync(cfgPath)) return undefined;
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

export function findProjectRoot(cwd: string): string {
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
