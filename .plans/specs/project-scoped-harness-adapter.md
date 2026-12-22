# Project-Scoped & Harness-Adaptive Architecture

Branch: `feat/project-scoped-harness-adapter`

## Goal

Shift `mcp-what-ai-do` from global `~/` defaults to a project-scoped-first architecture that deterministically detects and adapts to the active harness (`claude`, `antigravity`, `pi`, `opencode`, `codex`, `generic`).

## Success Metrics

- **M1 (Project isolation)**: Running `setup --scope project`, `--stdio`, and hooks against a temp repo creates/modifies zero files under `$HOME`, storing config and DB under `<project>/.what-ai-do/`.
- **M2 (Native harness adaptation)**: All 5 harnesses (`claude`, `antigravity`, `pi`, `opencode`, `codex`) + `generic` pass native schema validation, idempotency (second run = all `skip`), and clean `--remove`.
- **M3 (Deterministic auto-detection)**: In `--scope project`, detection prioritizes active harness env vars -> project-local markers -> explicit `--provider`, never pulling in unrelated global `$HOME` harnesses.
- **M4 (Zero regressions)**: `bun run typecheck` and `bun test` pass 100%, `doctor --project <dir>` passes, and live `serve` + `doctor` verification succeeds.

## Phases

1. **F0 — Project-First Paths & Unified Harness Registry** (blocking)
   - `src/paths.ts` & `adapters/core.ts`: project-first storage resolution preserving `WHAT_AI_DO_HOME` / `WHAT_AI_DO_DB` precedence.
   - `src/harness/{types,detect,registry}.ts`: single source of truth for harness detection and paths.
2. **F1 — Antigravity + Claude Code Installers** (parallel with F2)
   - Antigravity project plugin bundle (`.agents/plugins/what-ai-do/{plugin.json,mcp_config.json}`) and native named `hooks.json` schema (`PreToolUse`, `PostToolUse`, flat `Stop`).
   - Claude Code project-scoped `--db`, both `wad-improve` and `wad-review` skills, scope-aware inspect.
3. **F2 — Pi + OpenCode + Codex Installers** (parallel with F1)
   - Pi project `.pi/extensions/mcp-what-ai-do.ts` and `.pi/mcp.json` with `--db`.
   - OpenCode `.opencode/plugins/` (plural) and `opencode.json(c)` with `--db`.
   - Codex `.codex/config.toml` with `--db` and `.codex/hooks.json` without duplicate inline `[hooks]`.
4. **F3 — Unify `install.ts`, `wad/*`, `cli.ts`, `doctor.ts`** (blocking after F1 & F2)
   - Wire `setup`, `wad detect|install|analyze`, `serve`, `--stdio`, `proposals`, and `doctor` to the unified registry and project-first resolution.
5. **F4 — Documentation & Verification** (blocking after F3)
   - Update `.docs/backend/PROVIDERS.md` and `README.md`.
   - Run `bun run typecheck`, `bun test`, isolated `$HOME` E2E tests, and live `serve` + `doctor`.
6. **F5 — Code Review & Engram** (blocking after F4)
   - Verify M1–M4, comment-free code, security invariants, and persist summary in Engram.
