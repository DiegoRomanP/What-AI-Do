# Contributing

Thanks for contributing to `mcp-what-ai-do`.

## Local Development

```bash
bun install
bun run build:web
bun test
bun run typecheck
```

`bun test` includes the harness contract suite (`tests/harness-contract.tck.test.ts`). To run only that suite:

```bash
bun test ./tests/harness-contract.tck.test.ts
```

## Adding a Provider

Each integration is a `HarnessAdapter` (`src/harness/types.ts`). [Providers & Harness Architecture](.docs/backend/PROVIDERS.md) describes the layers.

1. **Normalizer (`src/providers/<id>/normalize.ts`):** only if the harness has lifecycle hooks. Map its payload to `NormalizedHook` (`src/providers/types.ts`). Never throw on unknown payloads.
2. **Adapter (`src/harness/adapters/<id>.ts`):** implement `resolvePaths`, `install`, `inspect`, and `verify`, plus `normalizeHook` and `hookResponse` if it uses hooks. Use the helpers in `src/infra/` for backups, atomic writes, idempotency, `--dry-run`, and `--remove`. Return a `manual` action when a config file cannot be parsed.
3. **Registration:** add the adapter to `src/harness/adapters/index.ts` and its id to `CONCRETE_HARNESS_IDS` (`src/harness/registry.ts`), `HarnessId`, `ProviderId`, and `WadPlatform` (`src/wad/platform.ts`). Add its source tags to `EventSource` (`src/graph/types.ts`) and its markers to `src/harness/detect.ts`.
4. **Fixtures:** add redacted payloads in `tests/fixtures/<id>/` (`prompt.json`, `tool-success.json`, `tool-failure.json`, `file-edit.json`) and assert the normalized output.
5. **Contract:** run the harness contract suite shown above. `doctor` needs no changes: it calls each adapter's `verify()`.

## Guidelines

- Keep all capture strictly passive and non-blocking.
- Never write auth tokens into third-party agent config files; adapters read `WHAT_AI_DO_TOKEN` or a `token` file (`0600`).
- Keep changes minimal and backed by tests.
