# Contributing

Thanks for contributing to `mcp-what-ai-do`.

## Local Development

```bash
bun install
bun run build:web
bun test
bun run typecheck
```

## Adding a Provider

Every provider implements Contract A (`src/providers/types.ts`) in its own folder under `src/providers/<id>/`:

1. **Normalizer (`src/providers/<id>/normalize.ts`):** map the CLI's hook payload to `NormalizedHook` (`phase`, `sessionId`, `cwd`, `callId`, `tool`, `outcome`, `prompt`, `model`). Never throw on unknown payloads.
2. **Installer (`src/providers/<id>/install.ts`):** implement `install(ctx)` and `inspect(ctx)` using the shared helpers in `src/install.ts` (backups, atomic writes, idempotency, `--dry-run`, `--remove`, and `manual` fallback for unparseable config files).
3. **Register the provider:** add its id to `ProviderId` (`src/providers/types.ts`), `isProviderId` (`src/providers/registry.ts`), `EventSource` (`src/graph/types.ts`), and `WadPlatform` (`src/wad/platform.ts`).
4. **Fixtures and contract tests:** add redacted payloads in `tests/fixtures/<id>/` (`prompt.json`, `tool-success.json`, `tool-failure.json`, `file-edit.json`) and assert normalized output in `tests/`.
5. **Doctor:** verify `src/server/doctor.ts` inspects the new provider's MCP entry, hook presence, path validity, and duplicate hooks.

## Guidelines

- Keep all capture strictly passive and non-blocking.
- Never write auth tokens into third-party agent config files; read `WHAT_AI_DO_TOKEN` or `~/.what-ai-do/token` (`0600`).
- Keep changes minimal and backed by tests.
