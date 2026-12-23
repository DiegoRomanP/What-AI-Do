# Plan: corregir los dos fallos de la vista de actividad

- **Estado:** terminado · 2026-12-23
- **Avance:** F0–F5 y paso 4 de «Verificación» hechos; M1–M7 cumplidas.
- **Origen:** Engram #2713 y #2703. Completa `.plans/specs/viewer-clarity-and-isolation.md`, que queda `terminado` junto con este.

## Contexto

Al comprobar el visor en vivo tras reiniciar el servidor aparecieron dos fallos. He confirmado ambos en el código y en `~/.what-ai-do/traces.db` (solo lectura).

| # | Fallo | Causa | Evidencia |
|---|---|---|---|
| 1 | Más de 400 acciones aparecen bajo una petición posterior a ellas | `compileGroups` (`src/graph/activity.ts`) encabeza el primer grupo con `session.prompt` y descarta después el evento de petición idéntico. Pero `setSessionPromptIfEmpty` pudo rellenar `session.prompt` a mitad de sesión | Sesión `320efffe`: `session_start` sin `prompt`; primera petición en `seq` 423 |
| 2 | Filas «subagente» sin encargo | Claude Code lanza `SubagentStop` también para sus agentes internos, con `agent_type: ""`. `normalizeClaudeHook` lo acepta porque le basta `agent_id` | Dos sesiones hijas con solo inicio y fin; sin fichero en `subagents/`, a diferencia de los tres subagentes reales. Lo confirma la documentación oficial de hooks |

**Resultado buscado:** cada acción queda bajo la petición que la originó y solo se ven subagentes reales.

## Diseño

### Fallo 1 · `src/graph/activity.ts`

`session.prompt` encabeza el primer grupo solo si se cumple una condición:

- el payload de `session_start` ya traía `prompt` (la sesión nació con esa petición); o
- la sesión no tiene ningún evento de petición (Pi, sesiones antiguas).

En otro caso, las acciones previas van en un grupo **sin encabezado** y la petición abre el suyo. La numeración no cambia. Se mantiene la deduplicación actual cuando la sesión sí nació con la petición.

- `web/src/activity.ts` ya muestra grupos sin `prompt`: no se toca.
- El grafo ordena por `seq` y solo toma los números de las acciones: no se toca, se comprueba.
- Se corrige al leer, así que también arregla las sesiones guardadas, sin modificar la BD.

### Fallo 2 · `src/providers/claude/normalize.ts`

`normalizeClaudeHook` devuelve `null` si la fase es `subagent_stop` y no hay `agent_type`. El evento no sale del hook y su texto (resumen de `/compact`, sugerencias) deja de guardarse.

### Fallo 3 · `src/providers/claude/normalize.ts`

Apareció en la comprobación en vivo. Claude Code entrega el informe de un subagente por `UserPromptSubmit` con un texto `<agent-message from="…">` y se guardaba como petición (sesión `469ad7d9`, `seq` 74). `normalizeClaudeHook` lo descarta igual que `<task-notification>`. La fila ya guardada no se borra.

## Fases

| Fase | Contenido | Orden |
|---|---|---|
| F0 | Worktree con rama `fix/activity-view-defects` desde `main`. Incluir este plan y enlazarlo desde `viewer-clarity-and-isolation.md` | Bloqueante |
| F1 | Fallo 1: test que falla, corrección, commit | Tras F0 |
| F2 | Fallo 2: test que falla, corrección, commit | Tras F0; independiente de F1 |
| F3 | Documentación: `.docs/frontend/ACTIVITY_VIEW.md` y `.docs/backend/ARCHITECTURE.md` | Tras F1 y F2 |
| F4 | Verificación y code review con las métricas; fusión local en `main` | Final |
| F5 | Fallo 3: test que falla, corrección, documentación, code review, M5 y M7, fusión local en `main` | Tras F4 |

F1 y F2 podrían ir en paralelo, pero son pocas líneas: las hago en secuencia, sin agentes. Skills: `test-driven-development`, `code-review`, `verification-before-completion`.

## Archivos

- `src/graph/activity.ts`, `src/providers/claude/normalize.ts`
- `tests/activity.test.ts`, `tests/subagent-capture.test.ts`
- `.docs/frontend/ACTIVITY_VIEW.md`, `.docs/backend/ARCHITECTURE.md`
- `.plans/fixes/activity-view-defects.md`, `.plans/specs/viewer-clarity-and-isolation.md`

**Tests existentes que cambian:** «groups actions by user request…» y «does not repeat the group when the session prompt is captured after the first actions» esperan hoy el comportamiento erróneo, porque sus datos no indican que la sesión naciera con la petición. Añadiré `prompt` a su `session_start`; así siguen cubriendo la deduplicación legítima.

## Métricas de aceptación

| # | Métrica | Objetivo |
|---|---|---|
| M1 | Acciones de `320efffe` anteriores a `seq` 423 bajo una petición | 0 |
| M2 | Sesiones nacidas con petición o sin eventos de petición | Conservan su encabezado, sin duplicarlo |
| M3 | `SubagentStop` con `agent_type` vacío o ausente | 0 sesiones y 0 eventos creados |
| M4 | `SubagentStop` de un subagente real | Guarda su resultado igual que ahora |
| M5 | `bun run typecheck`, `bun run build:web` y `bun test` | 0 fallos (partida: 367 correctos) |
| M6 | Filas de la BD real modificadas por la corrección | 0 |
| M7 | Peticiones creadas por un `UserPromptSubmit` que empieza por `<agent-message` | 0 |

## Verificación

1. Los tests nuevos fallan antes de cada corrección y pasan después. Luego, la batería completa.
2. Servidor del worktree en otro puerto, con una **copia** de `traces.db`. Playwright abre `320efffe` en Actividad y Grafo: grupo inicial sin encabezado, peticiones en su sitio, misma numeración, consola y logs sin errores.
3. Enviar por `hook-cli` a esa instancia un `SubagentStop` interno y uno real, y contar filas.
4. Tras la fusión, con tu servidor reiniciado, comprobar en vivo lo que quedó pendiente: un subagente lanzado con los hooks nuevos y un `SessionEnd`.

## Qué autorizas al pasar el plan a `aprobado`

- Fusionar la rama en `main` si se cumplen M1–M6. **Sin `push`.** No tocaré tus cambios sin confirmar en `main`.
- El fallo 2 se corrige al fusionar, porque los hooks se ejecutan desde el código fuente. El fallo 1 necesita que **reinicies el servidor del puerto 4317**.
- Este plan y el original pasarán a `terminado` solo después del paso 4. Entonces actualizaré #2713 y #2703 en Engram.

## Límites

- Las dos filas internas ya guardadas seguirán visibles: no se borran datos. Tampoco cambian los tres subagentes antiguos que figuran activos.
- En sesiones con `--agent` o el ajuste `agent`, los agentes internos llegan con el nombre de ese agente y no se distinguen por este campo. Tu `settings.json` global no define `agent`. Quedará documentado.
- Fuera de este plan: un `PostToolUse` que llega después del `SubagentStop` se descarta y la llamada queda `interrupted` (observado con `SubagentHandback`).
