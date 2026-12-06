#!/usr/bin/env bun
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";

const sandboxRoot = resolve(import.meta.dir, "..", ".sandbox", "demo-repo");

rmSync(sandboxRoot, { recursive: true, force: true });
mkdirSync(join(sandboxRoot, "src"), { recursive: true });

writeFileSync(
  join(sandboxRoot, "package.json"),
  JSON.stringify(
    {
      name: "demo-repo",
      version: "0.1.0",
      type: "module",
      scripts: {
        test: "bun test",
      },
    },
    null,
    2,
  ) + "\n",
);

writeFileSync(
  join(sandboxRoot, "README.md"),
  [
    "# Demo Sandbox Repo",
    "",
    "Tiny disposable Bun project used to test `mcp-what-ai-do` safely with Pi.",
    "",
    "Run tests with `bun test`.",
    "",
  ].join("\n"),
);

writeFileSync(
  join(sandboxRoot, "src", "math.ts"),
  [
    "export function add(a: number, b: number): number {",
    "  return a + b;",
    "}",
    "",
    "export function multiply(a: number, b: number): number {",
    "  // Intentional tiny bug for sandbox testing: adds instead of multiplying",
    "  return a + b;",
    "}",
    "",
  ].join("\n"),
);

writeFileSync(
  join(sandboxRoot, "src", "math.test.ts"),
  [
    'import { describe, expect, test } from "bun:test";',
    'import { add, multiply } from "./math";',
    "",
    'describe("math", () => {',
    '  test("adds two numbers", () => {',
    "    expect(add(2, 3)).toBe(5);",
    "  });",
    "",
    '  test("multiplies two numbers", () => {',
    "    expect(multiply(3, 4)).toBe(12);",
    "  });",
    "});",
    "",
  ].join("\n"),
);

Bun.spawnSync(["git", "init", "-q"], { cwd: sandboxRoot });
Bun.spawnSync(["git", "add", "."], { cwd: sandboxRoot });
Bun.spawnSync(
  [
    "git",
    "-c",
    "user.name=Sandbox Bot",
    "-c",
    "user.email=sandbox@local",
    "commit",
    "-q",
    "-m",
    "chore: init sandbox repo",
  ],
  { cwd: sandboxRoot },
);

console.log(`[sandbox] Ready at ${sandboxRoot}`);
