# Plan: Fix WAD CLI Sandbox EROFS, Antigravity `unknown` Redundant Reads, and Platform Detection

## Root Causes

1. `src/cli.ts` calls `defaultDbPath()` eagerly before dispatching subcommands, and `src/paths.ts` runs `mkdirSync` unconditionally inside `dataDir()`, failing with `EROFS` on read-only `$HOME`.
2. `src/providers/antigravity/normalize.ts` does not normalize Antigravity PascalCase tool args (`Path`, `TargetFile`, `AbsolutePath`, `CommandLine`, `StartLine`), `adapters/core.ts` omits PascalCase path keys in `resolveToolPath`, and `src/wad/analyzer.ts` counts `path === "unknown"` toward `redundantReads`.
3. `src/wad/platform.ts` lacks live Antigravity env markers (`ANTIGRAVITY_AGENT`, `ANTIGRAVITY_CONVERSATION_ID`, `ANTIGRAVITY_APP_DATA_DIR`, `ANTIGRAVITY_PROJECT_ID`, `ANTIGRAVITY_TRAJECTORY_ID`); `analyzer.ts`, `mcp.ts`, `http.ts`, and `cli.ts` ignore session source/agent when resolving platform; `cli.ts`, `wad/install.ts`, and `wad/evaluator.ts` lack full `antigravity` handling.

## Phases

1. **Phase 1 (Blocking):** Create branch `fix/wad-antigravity-sandbox` in an isolated worktree and save this plan.
2. **Phase 2 (3 slices):**
   - **2A:** Lazy DB path resolution with `{ create?: boolean }` in `src/paths.ts` and `src/cli.ts`, with project-local DB fallback for `wad analyze`.
   - **2B:** Antigravity PascalCase arg normalization in `src/providers/antigravity/normalize.ts`, PascalCase path fallback in `adapters/core.ts`, and skipping `unknown` paths in `redundantReads` in `src/wad/analyzer.ts`.
   - **2C:** Antigravity env markers and `platformFromSession` in `src/wad/platform.ts`, session-first platform resolution in `src/wad/analyzer.ts` / `src/server/mcp.ts` / `src/server/http.ts` / `src/cli.ts`, and `antigravity` support in `src/wad/install.ts` and `src/wad/evaluator.ts`.
3. **Phase 3 (Blocking):** Run `catenary diagnostics`, `bun run typecheck`, `bun test`, real CLI verification in read-only `HOME`, code review, and Engram persistence.

## Success Metrics

1. `HOME=/nonexistent-ro bun run src/cli.ts wad detect --project . --json` and `wad analyze --project . --json` exit `0` with no `EROFS`/`EACCES`.
2. `redundantReads` ignores `"unknown"` paths (`0` false positives) and new Antigravity `Path`/`CommandLine` events capture real path and command.
3. `wad detect` returns `platform: "antigravity"` inside Antigravity, and `analyzeProcesses` over `antigravity-hook` sessions emits `targetPlatform: "antigravity"` with `.agents/` paths.
4. `bun run typecheck` and `bun test` pass with zero regressions.
