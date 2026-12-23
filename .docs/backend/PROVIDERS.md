# Providers & Harness Architecture

All agent integrations implement `HarnessAdapter` (`src/harness/types.ts`), register in `BUILT_IN_HARNESS_ADAPTERS` (`src/harness/adapters/index.ts`), and are queried through the single active `HarnessRegistry` (`src/harness/registry.ts`). Low-level config/FS primitives live in `src/infra/` with zero imports from `harness/` or `providers/`.

## Layers

- **`src/infra/`**: cycle-free base helpers (`fs.ts`, `codecs.ts` with `JsonConfigCodec` / `TomlConfigCodec` / `ShimCodec`, `hooks-json.ts`, `skills.ts`, `secrets.ts`).
- **`src/harness/adapters/`**: one self-contained module per harness (`claude.ts`, `codex.ts`, `antigravity.ts`, `pi.ts`, `opencode.ts`, `generic.ts`) implementing `resolvePaths`, `install`, `inspect`, `verify`, `normalizeHook?`, and `hookResponse?`.
- **`src/harness/registry.ts`**: single source of truth for `getHarness`, `listHarnesses`, `listConcreteHarnesses`, `resolveHarnessBySource`, and `resolveHarnessPaths`.
- **`src/verification/`**:
  - `types.ts`: `VerificationCheck`, `VerificationContext`, `SmokeTestOptions`, `SmokeTestResult`.
  - `pipeline.ts`: `runVerificationPipeline(ctx, coreChecks, adapters)` combining core checks with each adapter's `verify(ctx)`.
  - `smoke.ts`: `runSmokeTest()` and `verifySmokeSession()` for isolated `/tmp/wad-smoke-*` live capture verification.
- **`src/install.ts`**: thin orchestrator delegating to `HarnessRegistry` and re-exporting `src/infra/*`.
- **`src/server/doctor.ts`**: core HTTP/MCP/token checks + `runVerificationPipeline` (zero hardcoded provider checks).
- **`adapters/hook-cli.ts`**: dynamic dispatch via `resolveHarnessBySource` and `getHarness`.

## Adding a New Harness

1. Add its normalizer in `src/providers/<id>/normalize.ts` (if it uses lifecycle hooks).
2. Create `src/harness/adapters/<id>.ts` implementing `HarnessAdapter` using `src/infra/*`.
3. Register it in `src/harness/adapters/index.ts` and add its ID in the places listed in [CONTRIBUTING.md](../../CONTRIBUTING.md#adding-a-provider).
4. Run `bun test ./tests/harness-contract.tck.test.ts` to verify isolation, idempotency, clean removal, `inspect()`, and `verify()` contracts automatically.

## Supported Harnesses

| Harness | Adapter | Source tags | Project layout | User layout |
|---|---|---|---|---|
| Claude Code | `src/harness/adapters/claude.ts` | `claude-hook`, `claude-hook-child` | `.mcp.json`, `.claude/settings.json`, `.claude/skills/` | `~/.claude.json`, `~/.claude/settings.json`, `~/.claude/skills/` |
| Codex CLI | `src/harness/adapters/codex.ts` | `codex-hook` | `.codex/config.toml`, `.codex/hooks.json`, `.agents/skills/` | `~/.codex/config.toml`, `~/.codex/hooks.json`, `~/.agents/skills/` |
| Antigravity | `src/harness/adapters/antigravity.ts` | `antigravity-hook` | `.agents/plugins/what-ai-do/{plugin.json,mcp_config.json}`, `.agents/hooks.json`, `.agents/skills/` | `~/.gemini/config/mcp_config.json`, `~/.gemini/config/hooks.json`, `~/.agents/skills/` |
| Pi | `src/harness/adapters/pi.ts` | `pi-extension`, `pi-bridge`, `pi-bridge-child` | `.pi/mcp.json`, `.pi/extensions/mcp-what-ai-do.ts`, `.agents/skills/` | `~/.pi/agent/mcp.json`, `~/.pi/agent/extensions/mcp-what-ai-do.ts`, `~/.agents/skills/` |
| OpenCode | `src/harness/adapters/opencode.ts` | `opencode-plugin` | `opencode.json(c)`, `.opencode/plugins/mcp-what-ai-do.ts`, `.agents/skills/` | `~/.config/opencode/opencode.json(c)`, `~/.config/opencode/plugins/mcp-what-ai-do.ts`, `~/.agents/skills/` |
| Generic MCP | `src/harness/adapters/generic.ts` | — | `.agents/skills/` (manual MCP snippet) | `~/.agents/skills/` |

## Project-First Storage & Detection

- `src/paths.ts` resolves storage in order: `WHAT_AI_DO_HOME` env override → `<projectRoot>/.what-ai-do/` (when `scope: "project"` or `.what-ai-do/{config.json,traces.db}` exists) → `~/.what-ai-do/`.
- `setup --scope project` writes `<projectRoot>/.what-ai-do/config.json`, passes `--db <projectRoot>/.what-ai-do/traces.db` to every project MCP entry, installs `wad-improve`, `wad-review`, and `wad-doctor` skills, and writes zero files under `$HOME`. The generic harness gets a printed snippet without `--db`.
- `setup --scope project` also writes `serverUrl`: the `--url` value or a stable loopback port derived from the project root. Hooks, the Pi extension, and the OpenCode plugin post there unless `WHAT_AI_DO_URL` is set, and a project server rejects other projects (see "Capture path" in `ARCHITECTURE.md`).
- The Antigravity normalizer reads the project from `workspacePaths`, the model from `modelName`, the action sentence from `toolSummary`, and subagents from `Subagents[]` or the flat form.
- `detectHarness()` checks active harness env vars first, then project-local markers (`cwd`), and keeps user-home markers separate so `--scope project` never pulls in unrelated harnesses from `~/`.
- Antigravity project hooks use top-level named key `"what-ai-do"` (`PreToolUse`/`PostToolUse` matcher-wrapped, `Stop` flat array). OpenCode plugins use `.opencode/plugins/` (plural). Codex hooks live exclusively in `.codex/hooks.json`.

## Verification & `wad:doctor`

- `doctor` executes core probes (`/health`, HTTP/stdio MCP handshakes, hook token) plus each adapter's `verify(ctx)` checks through `runVerificationPipeline`.
- `doctor --smoke` (and `wad doctor --smoke`) runs an isolated probe inside `/tmp/wad-smoke-*`: it reads a file, writes another from a child process, records both events directly in `TraceStore`, and checks that they were stored. It does not exercise the harness's hooks or HTTP ingest, so a pass does not prove that live capture works. It cleans up the temp directory and leaves `$HOME` and project files untouched.
- `/wad:doctor` (`skills/wad-doctor/SKILL.md`) runs static diagnostics first and **asks explicit user confirmation** before executing the live `/tmp/wad-smoke-*` probe and checking capture via `wad doctor --verify-session <id>`. This is the check that covers the agent's own hooks.
