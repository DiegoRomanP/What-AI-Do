import { structuredPatch } from "diff";
import type { DiffHunk, DiffLine } from "../graph/types";
import {
  MAX_CAPTURE_BYTES,
  isBinaryContent,
  isSensitivePath,
  redactSecrets,
} from "./redaction";

export interface StructuredDiffResult {
  changeType: "create" | "modify" | "delete";
  diffHunks: DiffHunk[];
  additions: number;
  deletions: number;
  redacted: boolean;
  skippedReason?: "sensitive" | "binary" | "too_large";
  contentHash: string;
}

function hashContent(filePath: string, before: string | undefined, after: string | undefined): string {
  const hasher = new Bun.CryptoHasher("sha256");
  hasher.update(filePath);
  hasher.update("\0");
  hasher.update(before ?? "<NONE>");
  hasher.update("\0");
  hasher.update(after ?? "<NONE>");
  return hasher.digest("hex").slice(0, 24);
}

export function computeStructuredDiff(
  before: string | undefined,
  after: string | undefined,
  filePath: string,
): StructuredDiffResult {
  const changeType: "create" | "modify" | "delete" =
    before === undefined ? "create" : after === undefined ? "delete" : "modify";
  const contentHash = hashContent(filePath, before, after);

  if (isSensitivePath(filePath)) {
    return {
      changeType,
      diffHunks: [],
      additions: 0,
      deletions: 0,
      redacted: true,
      skippedReason: "sensitive",
      contentHash,
    };
  }

  const beforeText = before ?? "";
  const afterText = after ?? "";

  if (isBinaryContent(beforeText) || isBinaryContent(afterText)) {
    return {
      changeType,
      diffHunks: [],
      additions: 0,
      deletions: 0,
      redacted: false,
      skippedReason: "binary",
      contentHash,
    };
  }

  const beforeBytes = Buffer.byteLength(beforeText, "utf8");
  const afterBytes = Buffer.byteLength(afterText, "utf8");
  if (beforeBytes > MAX_CAPTURE_BYTES || afterBytes > MAX_CAPTURE_BYTES) {
    return {
      changeType,
      diffHunks: [],
      additions: 0,
      deletions: 0,
      redacted: false,
      skippedReason: "too_large",
      contentHash,
    };
  }

  const safeBefore = redactSecrets(beforeText);
  const safeAfter = redactSecrets(afterText);
  const redacted = safeBefore !== beforeText || safeAfter !== afterText;

  const patch = structuredPatch(filePath, filePath, safeBefore, safeAfter, "", "", {
    context: 3,
  });

  let additions = 0;
  let deletions = 0;
  const diffHunks: DiffHunk[] = patch.hunks.map((hunk) => {
    let oldLine = hunk.oldStart;
    let newLine = hunk.newStart;
    const lines: DiffLine[] = [];

    for (const raw of hunk.lines) {
      if (raw.startsWith("\\")) {
        continue;
      }
      const prefix = raw[0];
      const text = raw.slice(1);
      if (prefix === "+") {
        additions++;
        lines.push({ kind: "add", oldLine: null, newLine: newLine++, text });
      } else if (prefix === "-") {
        deletions++;
        lines.push({ kind: "del", oldLine: oldLine++, newLine: null, text });
      } else {
        lines.push({ kind: "context", oldLine: oldLine++, newLine: newLine++, text });
      }
    }

    return {
      oldStart: hunk.oldStart,
      oldLines: hunk.oldLines,
      newStart: hunk.newStart,
      newLines: hunk.newLines,
      header: `@@ -${hunk.oldStart},${hunk.oldLines} +${hunk.newStart},${hunk.newLines} @@`,
      lines,
    };
  });

  return {
    changeType,
    diffHunks,
    additions,
    deletions,
    redacted,
    contentHash,
  };
}
