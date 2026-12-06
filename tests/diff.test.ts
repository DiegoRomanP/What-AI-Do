import { describe, expect, test } from "bun:test";
import { computeStructuredDiff } from "../src/capture/diff";
import { MAX_CAPTURE_BYTES } from "../src/capture/redaction";

describe("computeStructuredDiff", () => {
  test("computes accurate line numbers and add/del counts on modified file", () => {
    const before = ["const a = 1;", "const b = 2;", "const c = 3;", "export { a, b, c };"].join("\n");
    const after = ["const a = 1;", "const b = 20;", "const c = 3;", "const d = 4;", "export { a, b, c, d };"].join(
      "\n",
    );

    const result = computeStructuredDiff(before, after, "src/math.ts");
    expect(result.changeType).toBe("modify");
    expect(result.redacted).toBe(false);
    expect(result.skippedReason).toBeUndefined();
    expect(result.additions).toBe(3);
    expect(result.deletions).toBe(2);
    expect(result.diffHunks.length).toBe(1);
    expect(result.contentHash.length).toBeGreaterThan(10);

    const lines = result.diffHunks[0].lines;
    const removedB = lines.find((l) => l.kind === "del" && l.text === "const b = 2;");
    const addedB = lines.find((l) => l.kind === "add" && l.text === "const b = 20;");
    expect(removedB?.oldLine).toBe(2);
    expect(removedB?.newLine).toBeNull();
    expect(addedB?.oldLine).toBeNull();
    expect(addedB?.newLine).toBe(2);
  });

  test("handles file creation and deletion cleanly", () => {
    const created = computeStructuredDiff(undefined, "export const x = 1;\nexport const y = 2;\n", "src/new.ts");
    expect(created.changeType).toBe("create");
    expect(created.additions).toBe(2);
    expect(created.deletions).toBe(0);

    const deleted = computeStructuredDiff("line 1\nline 2\n", undefined, "src/old.ts");
    expect(deleted.changeType).toBe("delete");
    expect(deleted.additions).toBe(0);
    expect(deleted.deletions).toBe(2);
  });

  test("skips content capture for sensitive filenames", () => {
    const res = computeStructuredDiff("SECRET=old", "SECRET=new", ".env.local");
    expect(res.redacted).toBe(true);
    expect(res.skippedReason).toBe("sensitive");
    expect(res.diffHunks).toEqual([]);
    expect(res.additions).toBe(0);
    expect(res.deletions).toBe(0);
  });

  test("redacts secret tokens inside normal file diffs", () => {
    const res = computeStructuredDiff(
      "const k = 'old';\n",
      "const k = 'sk-live-secret123456789012345';\n",
      "src/config.ts",
    );
    expect(res.redacted).toBe(true);
    const addedLine = res.diffHunks[0].lines.find((l) => l.kind === "add");
    expect(addedLine?.text).toContain("[REDACTED]");
    expect(addedLine?.text).not.toContain("sk-live-secret123456789012345");
  });

  test("skips binary NUL-byte content and files larger than 512 KB", () => {
    const bin = computeStructuredDiff("ok", "bin\u0000payload", "assets/icon.png");
    expect(bin.skippedReason).toBe("binary");
    expect(bin.diffHunks).toEqual([]);

    const huge = "x".repeat(MAX_CAPTURE_BYTES + 10);
    const oversized = computeStructuredDiff("small", huge, "data/big.json");
    expect(oversized.skippedReason).toBe("too_large");
    expect(oversized.diffHunks).toEqual([]);
  });
});
