# Providers Architecture

All agent integrations implement Contract A (`src/providers/types.ts`) and register via `src/providers/registry.ts`.

## Supported Providers

| Provider | Normalizer | Installer | Source tag |
|---|---|---|---|
| Claude Code | `src/providers/claude/normalize.ts` | `src/providers/claude/install.ts` | `claude-hook` / `claude-hook-child` |
| Codex CLI | `src/providers/codex/normalize.ts` | `src/providers/codex/install.ts` | `codex-hook` |
| Antigravity | `src/providers/antigravity/normalize.ts` | `src/providers/antigravity/install.ts` | `antigravity-hook` |
| Pi | `src/providers/pi/normalize.ts` | `src/providers/pi/install.ts` | `pi-bridge` / `pi-bridge-child` |
| OpenCode | `src/providers/opencode/normalize.ts` | `src/providers/opencode/install.ts` | `opencode-plugin` |

## Hook Capture Pipeline

1. CLI hook reads JSON payload from `stdin`.
2. Provider normalizer maps payload to `NormalizedHook` (`phase`, `sessionId`, `cwd`, `callId`, `tool`, `outcome`, `prompt`, `model`).
3. Pre-tool snapshots store `startedAt` to compute fallback `durationMs` when native `duration_ms` is absent.
4. `Stop` never emits `session_end`; only `SessionEnd` closes a session.
5. Events are sent to `/api/ingest` using `readAuthToken()` (`WHAT_AI_DO_TOKEN` or `~/.what-ai-do/token`).
6. Deduplication in `TraceStore.appendEvent` keys on `(session_id, tool_call_id, type, path)` so multi-file `apply_patch` edits persist cleanly while duplicate hook registrations are ignored.
