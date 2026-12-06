import { existsSync, readdirSync, readFileSync, statSync, watch, type FSWatcher } from "node:fs";
import { join, relative, resolve } from "node:path";
import type { FileEditPayload } from "../graph/types";
import { computeStructuredDiff } from "./diff";
import { MAX_CAPTURE_BYTES, isBinaryContent, isSensitivePath } from "./redaction";

const IGNORED_DIRS = new Set([
  ".git",
  "node_modules",
  "dist",
  ".what-ai-do",
  ".superpowers",
  ".sandbox",
  ".next",
  "build",
  "coverage",
]);

function isIgnoredRelativePath(relPath: string): boolean {
  const normalized = relPath.replace(/\\/g, "/");
  const segments = normalized.split("/").filter(Boolean);
  return segments.some((seg) => IGNORED_DIRS.has(seg));
}

export class WorkspaceWatcher {
  private root: string;
  private onEdit: (payload: FileEditPayload) => void;
  private watcher: FSWatcher | null = null;
  private snapshots = new Map<string, string>();
  private timers = new Map<string, ReturnType<typeof setTimeout>>();

  constructor(rootDir: string, onEdit: (payload: FileEditPayload) => void) {
    this.root = resolve(rootDir);
    this.onEdit = onEdit;
  }

  private seedDir(dir: string, depth = 0): void {
    if (depth > 6) return;
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (IGNORED_DIRS.has(entry.name)) continue;
      const fullPath = join(dir, entry.name);
      const rel = relative(this.root, fullPath);
      if (entry.isDirectory()) {
        this.seedDir(fullPath, depth + 1);
      } else if (entry.isFile()) {
        if (isSensitivePath(rel)) continue;
        try {
          const st = statSync(fullPath);
          if (st.size > MAX_CAPTURE_BYTES) continue;
          const text = readFileSync(fullPath, "utf8");
          if (!isBinaryContent(text)) {
            this.snapshots.set(rel, text);
          }
        } catch {
          // ignore unreadable files
        }
      }
    }
  }

  private handleFileChange(relPath: string): void {
    const cleanRel = relPath.replace(/\\/g, "/");
    if (!cleanRel || isIgnoredRelativePath(cleanRel)) return;
    const fullPath = join(this.root, cleanRel);

    const before = this.snapshots.get(cleanRel);
    let after: string | undefined;

    if (existsSync(fullPath)) {
      try {
        const st = statSync(fullPath);
        if (!st.isFile()) return;
        if (isSensitivePath(cleanRel)) {
          const sensitiveDiff = computeStructuredDiff("x", "y", cleanRel);
          this.onEdit({
            path: cleanRel,
            changeType: before === undefined ? "create" : "modify",
            diffHunks: [],
            additions: 0,
            deletions: 0,
            redacted: true,
            skippedReason: sensitiveDiff.skippedReason ?? "sensitive",
            contentHash: sensitiveDiff.contentHash,
          });
          return;
        }
        if (st.size > MAX_CAPTURE_BYTES) {
          const bigDiff = computeStructuredDiff(before, "x".repeat(MAX_CAPTURE_BYTES + 1), cleanRel);
          this.onEdit({
            path: cleanRel,
            changeType: before === undefined ? "create" : "modify",
            diffHunks: [],
            additions: 0,
            deletions: 0,
            redacted: false,
            skippedReason: "too_large",
            contentHash: bigDiff.contentHash,
          });
          return;
        }
        after = readFileSync(fullPath, "utf8");
      } catch {
        return;
      }
    }

    if (before === after) return;

    const diff = computeStructuredDiff(before, after, cleanRel);
    if (after === undefined) {
      this.snapshots.delete(cleanRel);
    } else if (!diff.skippedReason) {
      this.snapshots.set(cleanRel, after);
    }

    if (!diff.skippedReason && diff.additions === 0 && diff.deletions === 0) {
      return;
    }

    this.onEdit({
      path: cleanRel,
      changeType: diff.changeType,
      diffHunks: diff.diffHunks,
      additions: diff.additions,
      deletions: diff.deletions,
      redacted: diff.redacted,
      skippedReason: diff.skippedReason,
      contentHash: diff.contentHash,
    });
  }

  start(): void {
    if (this.watcher) return;
    this.seedDir(this.root);
    this.watcher = watch(this.root, { recursive: true }, (_eventType, filename) => {
      if (!filename) return;
      const rel = String(filename);
      if (isIgnoredRelativePath(rel)) return;
      const prev = this.timers.get(rel);
      if (prev) clearTimeout(prev);
      const timer = setTimeout(() => {
        this.timers.delete(rel);
        this.handleFileChange(rel);
      }, 120);
      this.timers.set(rel, timer);
    });
  }

  stop(): void {
    for (const timer of this.timers.values()) {
      clearTimeout(timer);
    }
    this.timers.clear();
    if (this.watcher) {
      this.watcher.close();
      this.watcher = null;
    }
  }
}
