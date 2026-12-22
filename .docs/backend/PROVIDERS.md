# Providers Architecture

All agent integrations implement Contract A (`src/providers/types.ts`), register via `src/providers/registry.ts`, and resolve paths and detection through `src/harness/{types,detect,registry}.ts`.

## Supported Harnesses

| Harness | Normalizer | Installer | Source tag | Project layout | User layout |
|---|---|---|---|---|---|
| Claude Code | `src/providers/claude/normalize.ts` | `src/providers/claude/install.ts` | `claude-hook` / `claude-hook-child` | `.mcp.json`, `.claude/settings.json`, `.claude/skills/` | `~/.claude.json`, `~/.claude/settings.json`, `~/.claude/skills/` |
| Codex CLI | `src/providers/codex/normalize.ts` | `src/providers/codex/install.ts` | `codex-hook` | `.codex/config.toml`, `.codex/hooks.json`, `.agents/skills/` | `~/.codex/config.toml`, `~/.codex/hooks.json`, `~/.agents/skills/` |
| Antigravity | `src/providers/antigravity/normalize.ts` | `src/providers/antigravity/install.ts` | `antigravity-hook` | `.agents/plugins/what-ai-do/{plugin.json,mcp_config.json}`, `.agents/hooks.json`, `.agents/skills/` | `~/.gemini/config/mcp_config.json`, `~/.gemini/config/hooks.json`, `~/.agents/skills/` |
| Pi | `src/providers/pi/normalize.ts` | `src/providers/pi/install.ts` | `pi-bridge` / `pi-bridge-child` | `.pi/mcp.json`, `.pi/extensions/mcp-what-ai-do.ts`, `.agents/skills/` | `~/.pi/agent/mcp.json`, `~/.pi/agent/extensions/mcp-what-ai-do.ts`, `~/.agents/skills/` |
| OpenCode | `src/providers/opencode/normalize.ts` | `src/providers/opencode/install.ts` | `opencode-plugin` | `opencode.json(c)`, `.opencode/plugins/mcp-what-ai-do.ts`, `.agents/skills/` | `~/.config/opencode/opencode.json(c)`, `~/.config/opencode/plugins/mcp-what-ai-do.ts`, `~/.agents/skills/` |

## Project-First Storage & Detection

- `src/paths.ts` resolves storage in order: `WHAT_AI_DO_HOME` env override → `<projectRoot>/.what-ai-do/` (when `scope: "project"` or `.what-ai-do/{config.json,traces.db}` exists) → `~/.what-ai-do/`.
- `setup --scope project` writes `<projectRoot>/.what-ai-do/config.json` (`{ version: 1, scope: "project", harness, dbPath: ".what-ai-do/traces.db" }`), passes `--db <projectRoot>/.what-ai-do/traces.db` to every project MCP entry, installs both `wad-improve` and `wad-review` skills, and writes zero files under `$HOME`.
- `detectHarness()` checks active harness env vars first, then project-local markers (`cwd`), and keeps user-home markers strictly separate so `--scope project` never pulls in unrelated harnesses from `~/`.
- Antigravity project hooks use the native top-level named key `"what-ai-do"` (`PreToolUse`/`PostToolUse` matcher-wrapped, `Stop` flat array). OpenCode plugins always use `.opencode/plugins/` (plural). Codex hooks live exclusively in `.codex/hooks.json`.

## Hook Capture Pipeline

1. CLI hook reads JSON payload from `stdin`.
2. Provider normalizer maps payload to `NormalizedHook` (`phase`, `sessionId`, `cwd`, `callId`, `tool`, `outcome`, `prompt`, `model`).
3. Pre-tool snapshots store `startedAt` to compute fallback `durationMs` when native `duration_ms` is absent.
4. `Stop` never emits `session_end`; only `SessionEnd` closes a session.
5. Events are sent to `/api/ingest` using `readAuthToken(explicit, projectDir)` (`explicit` → `WHAT_AI_DO_TOKEN` → `WHAT_AI_DO_HOME/token` → `<projectRoot>/.what-ai-do/token` → `~/.what-ai-do/token`).
6. Deduplication in `TraceStore.appendEvent` keys on `(session_id, tool_call_id, type, path)` so multi-file `apply_patch` edits persist cleanly while duplicate hook registrations are ignored.
