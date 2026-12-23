# Modular Harness Architecture, Verification Pipeline & Fast Live Self-Test (`wad:doctor`)

**Estado:** `terminado` · **Fecha:** `2026-12-22`

## Fases

- **F0 (Bloqueante):** Merge `feat/project-scoped-harness-adapter` -> `main`, crear worktree y rama `refactor/modular-harness-verification`.
- **F1 (Bloqueante):** Extraer capa base sin ciclos `src/infra/{fs,codecs,hooks-json,skills,secrets}.ts` con `ConfigCodec` (`Json`, `Toml`, `Shim`) y modelo Plan/Apply.
- **F2 (Bloqueante):** Unificar contrato `HarnessAdapter` y `HarnessRegistry` real (`src/harness/{types,registry,detect}.ts`), `src/verification/types.ts`, alinear `src/wad/platform.ts`, eliminar `src/providers/registry.ts`.
- **F3A / F3B (Paralelo):** Migrar los 6 adapters (`claude`, `antigravity`, `generic` y `pi`, `opencode`, `codex`) a `src/harness/adapters/` usando `src/infra/*` y trasladando checks de Pi a `PiAdapter.verify()`.
- **F4A / F4B (Paralelo):**
  - 4A: Pipeline `src/verification/pipeline.ts`, adelgazar `src/server/doctor.ts`, `src/install.ts`, `adapters/hook-cli.ts`, unificar secretos en `src/wad/evaluator.ts`.
  - 4B: Motor de prueba rápida `src/verification/smoke.ts`, `skills/wad-doctor/SKILL.md`, comando `/wad:doctor`, `doctor --smoke` / `wad doctor --verify-session`, integración en `wad-improve`, y TCK contractual `tests/harness-contract.tck.ts`.
- **F5 (Bloqueante):** Actualizar `.docs/backend/PROVIDERS.md` y `README.md`, verificar `build:web`, `typecheck`, `bun test`, E2E `doctor --smoke`, auditar métricas M1–M6 y cerrar el plan.

## Métricas

- **M1:** `src/infra/` con 0 imports de `harness/` o `providers/`; `src/install.ts` delgado; `src/providers/registry.ts` eliminado.
- **M2:** Fuente única de verdad en `HarnessRegistry` (Open/Closed); 0 deriva de rutas en Codex/Claude.
- **M3:** `src/server/doctor.ts` con 0 lógica específica de Pi hardcodeada; secretos compartidos desde `src/infra/secrets.ts`.
- **M4:** `wad:doctor` pregunta confirmación al usuario antes de ejecutar la prueba rápida (lectura + delegación en `/tmp/wad-smoke-*`), verifica captura real y limpia la carpeta temporal.
- **M5:** `tests/harness-contract.tck.ts` valida automáticamente los 6 adapters.
- **M6:** `typecheck`, `bun test` y `doctor --smoke` E2E en verde; 0 comentarios añadidos en código; sin `git push` ni `--force`.
