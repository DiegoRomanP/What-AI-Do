import { chmodSync, existsSync, mkdirSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";

export function dataDir(opts?: { create?: boolean }): string {
  const configured = process.env.WHAT_AI_DO_HOME?.trim();
  const dir = configured ? resolve(configured) : join(homedir(), ".what-ai-do");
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

export function defaultDbPath(opts?: { create?: boolean }): string {
  return join(dataDir(opts), "traces.db");
}

export function tokenFilePath(): string {
  return join(dataDir(), "token");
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
