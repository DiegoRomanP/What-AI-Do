# Plan: ciclo de mejora multiproveedor para mcp-what-ai-do

## Estado

Plan guardado para revisión. No se crean ramas, commits ni código. La implementación (F0–F7) empieza solo cuando lo indiques expresamente.

## Context

El objetivo es que cualquier persona, con cualquier agente compatible con MCP, pueda: **ver el grafo de lo que hizo su agente → analizarlo → obtener una propuesta para mejorar el sistema en el que trabaja → aprobarla → implementarla → comprobar si mejoró**.

Hoy el ciclo se rompe en cinco puntos (verificados en el código y en ejecución):

1. **Captura incompleta.** `adapters/hook-cli.ts` fija `status: "ok"` y no guarda duración: de 208 comandos de Claude, 0 con error y 0 con duración. Los detectores `tool_error`, `command_retry` y `slow_step` casi no tienen datos.
2. **Cobertura desigual.** Codex se captura a medias (`apply_patch` queda como `tool_call`), Antigravity no existe y el plugin de OpenCode usa la API V1 (hay instalada una v2).
3. **Datos separados y mezclados.** La base depende del `cwd`, pero los hooks publican en el puerto 4317; el MCP puede no ver sus propias trazas. Sin `workspaceRoot`, el análisis mezcla proyectos.
4. **Propuestas genéricas.** Son 10 plantillas sobre el proceso del agente, no sobre el proyecto. Las skills ordenan `bun run src/cli.ts`, que falla fuera de este repositorio.
5. **Difícil de adoptar.** Registro MCP automático solo para Pi, sin licencia, sin paquete y con `dist/web` resuelto desde el `cwd`.

**Fuera de alcance:** plugin o marketplace de Claude, LLM en el servidor, API keys, publicar en npm y `git push`.

## Supuestos adoptados (cámbialos al revisar)

| Tema | Decisión |
|---|---|
| Foco de la propuesta | Proyecto del usuario (código, arquitectura, tests); proceso del agente como sección secundaria |
| Base de datos | Central: `~/.what-ai-do/traces.db`, siempre filtrada por proyecto. Las bases actuales **no se migran ni se borran**; se abren con `--db` |
| Distribución | Paquete npm con Bun como requisito, preparado pero sin publicar |
| Licencia | MIT |

## Diseño

**Principio:** el servidor aporta hechos; el agente del usuario, que puede leer el código, redacta la propuesta. El núcleo son **tools MCP**, el único mecanismo común a todos los clientes. El prompt MCP y la skill solo invocan esas tools.

```
Claude ─┐
Codex ──┼─ hook --provider X ─┐
Antigr.─┘                     ├─ /api/ingest ─ SQLite central ─┬─ viewer: hallazgos y propuestas
Pi ───── extensión ───────────┤                                └─ MCP: prepare_improvement
OpenCode plugin ──────────────┘                                        save_proposal …
Otro cliente ─ tools log_* ───┘
```

### Contrato A: proveedor

`src/providers/types.ts` y `src/providers/registry.ts`. Un proveedor nuevo es un archivo y una entrada en el registro:

```ts
interface Provider {
  id: "claude" | "codex" | "antigravity" | "pi" | "opencode";
  source: EventSource;
  normalize?(raw: unknown): NormalizedHook | null;
  hookResponse?(raw: unknown): string;
  install(ctx: InstallContext): InstallAction[];
  inspect(ctx: InstallContext): ProviderStatus;
}
interface NormalizedHook {
  phase: "prompt" | "pre" | "post" | "session_start" | "session_end" | "subagent_start" | "subagent_stop";
  sessionId: string; parentSessionId?: string; cwd: string; callId?: string;
  tool?: { kind: "read" | "edit" | "explore" | "command" | "subagent" | "other"; name: string; args: Record<string, unknown> };
  outcome?: { status: "ok" | "error"; exitCode?: number; durationMs?: number; text?: string };
  prompt?: string; model?: string;
}
```

### Contrato B: propuesta

`src/improvement/schema.ts` (zod, de ahí se infieren los tipos):

```ts
{ title, problem, rootCause,
  evidence: [{ sessionId, eventIds: [..], note }],            // mínimo 1
  changes: [{ file, action: "create"|"modify"|"delete", description }],
  acceptance: [string], risks: [string], effort: "S"|"M"|"L",
  agentProcess?: [string] }
```

Estados: `proposed → approved → applied → verified`, o `rejected`. Se guarda en una tabla nueva `proposals` (aditiva, `CREATE TABLE IF NOT EXISTS`). El servidor no escribe archivos en el proyecto del usuario.

### Contrato C: tools MCP y REST

| Interfaz | Comportamiento |
|---|---|
| `prepare_improvement({workspaceRoot?, sessionId?, lastN?, focus?})` | Solo lectura. Devuelve sesiones, prompt original, métricas, hallazgos con `eventIds`, archivos más implicados, propuestas anteriores, instrucciones y esquema. Máx. **10 KB**: el SDK de Antigravity vuelca a disco lo que pasa de 10 240 bytes |
| `save_proposal({workspaceRoot?, proposal})` | Valida el esquema, que los eventos existan y sean de ese proyecto, y que los archivos queden dentro de él. Devuelve id y URL del visor |
| `list_proposals`, `update_proposal` | El agente solo puede pasar `approved → applied → verified`. **Aprobar y rechazar es humano**: visor o CLI |
| Prompt `improve` e `instructions` | Explican el flujo; el prompt llama a `prepare_improvement` |
| `GET /api/proposals?workspaceRoot=`, `PATCH /api/proposals/:id` | Los usa el visor; mismas protecciones de token y origen que el resto de la API |

**Resolución de proyecto:** `workspaceRoot` explícito → `roots` del cliente si las soporta → `cwd` en stdio. Por HTTP, sin ninguno de los dos primeros, error con la lista de proyectos conocidos; nunca mezcla.

**Seguridad:** las trazas contienen texto no confiable (salidas, archivos). El brief las entrega acotadas, redactadas y marcadas como datos, no como instrucciones.

## Métricas de aceptación

| # | Métrica | Objetivo |
|---|---|---|
| M1 | Fallo, duración y prompt capturados en Claude, Codex, Antigravity, Pi y OpenCode v2 | 5 de 5; error y prompt al 100 %, duración ≥ 95 % de comandos |
| M2 | Ediciones con ruta y diff, incluido `apply_patch` multiarchivo | 100 % de los fixtures |
| M3 | Eventos de otros proyectos en un brief | 0 |
| M4 | Instalación en proyecto ajeno | 1 comando `setup`; segunda ejecución sin cambios; configuración previa intacta |
| M5 | Propuesta de extremo a extremo | ≥ 1 por proveedor, con eventos y archivos reales |
| M6 | Brief | ≤ 10 KB y < 1 s con 10 sesiones |
| M7 | Coste del hook por llamada | p95 < 150 ms; nunca bloquea al agente, ni con el servidor caído |
| M8 | Regresión | 120 tests actuales y los nuevos en verde; typecheck sin errores |
| M9 | Visor | Flujo completo en Playwright, usable con teclado, 0 errores de consola |

## Fases

```
F0 (bloqueante) → F1 ∥ F2 ∥ F3 ∥ F4 → F5 (bloqueante) → F6 (bloqueante) → F7 (final)
```

Rama `feat/multi-provider-improvement-loop`, creada desde la actual `feat/mcp-pi-delete-ux-wad-hardening`, porque `main` no tiene el análisis WAD. F1–F4 pueden ir con un agente cada una, en su propio worktree. Cada archivo compartido tiene un solo dueño por fase. TDD y un commit por utilidad.

### F0 · Base y contratos — bloqueante
*Skills: `api-and-interface-design`, `test-driven-development`*

1. Crear la rama e incluir en ella el plan ya guardado en `.plans/specs/multi-provider-improvement-loop.md`.
2. `src/paths.ts`: `dataDir()` (`WHAT_AI_DO_HOME` o `~/.what-ai-do`, permisos 0700), `defaultDbPath()`, `packageRoot()` y `findProjectRoot(cwd)` (sube hasta `.git`). Sustituir los valores basados en `process.cwd()` en `src/cli.ts:37` y `:287`, `src/server/http.ts:413` y `scripts/tunnel.ts:194`.
3. Contratos A y B. Añadir `antigravity-hook` a `EventSource` (`src/graph/types.ts`) y `antigravity` a `WadPlatform` y a `VALID_PLATFORMS`.
4. `src/store/sqlite.ts`: tabla `proposals` con sus métodos, `listSessionsByWorkspace` y `setSessionPromptIfEmpty`.
5. `src/server/http.ts`:
   - Guardar el prompt aunque llegue después del primer evento.
   - Ingesta idempotente por sesión, `toolCallId`, tipo y ruta: hoy hay hooks duplicados en `settings.json` y `settings.local.json`.
   - Montar `src/server/proposalRoutes.ts` como módulo vacío, para que F2 no toque este archivo.

### F1 · Captura fiable — paralela
*Skills: `test-driven-development`, `security-and-hardening`. Dueña de `adapters/` y `src/providers/*/normalize.ts`*

1. **Fixtures reales primero:** registrar los payloads de cada CLI en un proyecto desechable con configuración local, redactarlos y guardarlos en `tests/fixtures/<proveedor>/`. La forma de `tool_response` en Codex se fija con ellos, no por suposición.
2. `adapters/hook-cli.ts` queda como: leer stdin → `normalize` → `emit` común. Reutiliza `adapters/core.ts` (`resolveToolPath`, `displayPath`, `extractResultText`, `extractEntries`, `extractSubagentSpawnInfo`) y elimina sus copias.
3. Por proveedor:
   - **Claude:** `PostToolUseFailure`, `UserPromptSubmit`, `duration_ms`.
   - **Codex:** error deducido de `tool_response`, `UserPromptSubmit` y parser de `apply_patch` que emite un `file_edit` por archivo.
   - **Antigravity:** payload camelCase, `toolCall.{id,name,args}`, `error`, `lastUserInput`; respuesta `{}` en stdout.
   - **OpenCode:** un export con `setup()` (V2: `ctx.tool.hook`, `ctx.event.subscribe`, limpieza) y `server()` (V1 ≥ 1.18.29), sobre los manejadores actuales.
   - **Pi:** sin cambios funcionales; pasa los mismos tests de contrato.
4. Duración sin dato nativo: marca de tiempo Pre→Post por `callId`, junto a los snapshots existentes.
5. `Stop` deja de emitir `session_end`: ocurre en cada turno. Solo cierra `SessionEnd`.
6. Los adaptadores leen el token de `WHAT_AI_DO_TOKEN` o de `~/.what-ai-do/token` (0600); no se escribe en configuraciones de terceros.

### F2 · Motor de mejora y MCP — paralela
*Skills: `api-and-interface-design`, `security-and-hardening`. Dueña de `src/improvement/`, `src/server/mcp.ts`, `src/server/proposalRoutes.ts` y `src/wad/analyzer.ts`*

1. `src/improvement/brief.ts`: compone el brief con `analyzeProcesses`; ordena por severidad y recorta hasta 10 KB indicando lo omitido. El detalle se pide con `get_session_events`, que ya existe.
2. Instrucciones del brief: abrir los archivos citados; buscar la causa en el proyecto (test ausente, API confusa, script lento, módulo acoplado); separar hechos de hipótesis; responder «sin mejora justificada» si la evidencia no alcanza; llamar a `save_proposal` y esperar aprobación.
3. `src/improvement/service.ts`: guardar, listar, transiciones y verificación. `verified` exige sesiones posteriores a `applied` y registra el cambio con `computeMetricDelta` (`src/wad/ledger.ts`).
4. `src/server/mcp.ts`: las cuatro tools, prompt `improve`, `instructions` y anotaciones `readOnlyHint`/`destructiveHint`. Las lecturas dejan de crear sesiones (`resolveSessionId`). `analyze_session_process` deja de asumir `pi` y queda filtrado por proyecto.
5. `src/wad/analyzer.ts`: los hallazgos del hook log dejan de usar el número de línea como `seq`.

### F3 · Instalador y doctor — paralela
*Skills: `security-and-hardening`, `test-driven-development`. Dueña de `src/providers/*/install.ts`, `src/install.ts`, `src/cli.ts` y `src/server/doctor.ts`*

1. `mcp-what-ai-do setup [--provider …] [--scope user|project] [--dry-run]`: detecta agentes, muestra los cambios e instala captura, MCP y skill. `install` se conserva como alias.

| Proveedor | MCP | Captura | Skill |
|---|---|---|---|
| Claude Code | `claude mcp add` / `.mcp.json` | `settings.json` | `.claude/skills` |
| Codex | `codex mcp add` / `.codex/config.toml` | `hooks.json` + aviso de aprobar en `/hooks` | `.agents/skills` |
| Antigravity | `mcp_config.json` (`~/.gemini/config` o `.agents`) | `hooks.json` en las mismas carpetas | `.agents/skills` |
| Pi | `mergePiMcpConfig` actual | extensión actual | la ruta actual de `wadPaths` |
| OpenCode | `opencode.json(c)`, forma V1 o V2 | `plugins/` | `.agents/skills` |
| Genérico | imprime el JSON | tools `log_*` | — |

2. Fusionar sin sobrescribir: copia de seguridad, escritura atómica, idempotencia y `--dry-run`. Si un archivo no se puede interpretar (por ejemplo, JSONC con comentarios), no se toca: se imprime el fragmento para pegarlo.
3. Los hooks usan rutas absolutas a `bun` y al paquete, porque las apps gráficas no heredan el `PATH`. Si se ejecuta desde la caché temporal de `bunx`, `setup` pide instalar con `bun add -g`.
4. `setup --remove` quita solo las entradas propias. `proposals list|approve|reject` en CLI.
5. `doctor` por proveedor: MCP registrado, hook presente, ruta válida, último evento recibido, servidor activo, hooks duplicados y bases antiguas por proyecto.

### F4 · Visor — paralela
*Skills: `modern-web-guidance`, `frontend-ui-engineering`, `impeccable`. Dueña de `web/`. Usa mocks del contrato C hasta F6*

1. `web/src/improve.ts`: panel «Improve» con pestañas **Findings** y **Proposals**, con la estética de papel actual y la interfaz en inglés.
2. Seleccionar un hallazgo resalta sus nodos en el grafo, cruzando `evidence.eventIds` con `GraphNode.eventIds`, y encuadra la vista (`GraphCanvas`).
3. «Propose improvement» copia un texto **neutral** válido en cualquier agente: `Use the mcp-what-ai-do tool prepare_improvement with sessionId … then save_proposal`.
4. Propuestas: evidencia enlazada al grafo, cambios, criterios, aprobar/rechazar con `confirmDialog.ts` y «Copy implementation prompt» al aprobar.
5. Estados vacíos que indiquen el siguiente paso. Refresco al abrir el panel y al recuperar el foco, porque stdio puede correr en otro proceso y no compartir SSE.

### F5 · Proyecto abierto — bloqueante, tras F1–F4
*Skills: `documentation-and-adrs`, `ci-cd-and-automation`*

1. Reescribir `skills/wad-improve` y `commands/wad/improve.md` como envoltorios de las tools; corregir en `wad-review` y en `verificationCheckFor` las referencias a `src/cli.ts`. Sin subagentes obligatorios ni instalación de skills de terceros.
2. `package.json`: `files`, `license`, `engines.bun`, `repository`, `keywords`, `mcpName` y `prepack` que compile `dist/web`. `LICENSE` MIT y `server.json` para el registro oficial de MCP, que es neutral.
3. README: qué resuelve, captura del grafo, instalación por proveedor, matriz de compatibilidad con límites reales y datos que se guardan localmente. `CONTRIBUTING.md` con «Añadir un proveedor».
4. `.docs/backend/{PROVIDERS,IMPROVEMENT_LOOP}.md` y `.docs/frontend/IMPROVE_PANEL.md`; actualizar `ARCHITECTURE.md`.
5. `.github/workflows/ci.yml`: tests, typecheck, build y `bun pm pack` en Linux y macOS.

### F6 · Integración y prueba real — bloqueante
*Skills: `superpowers:verification-before-completion`, `run`*

Unir las ramas y ejecutar la sección «Verificación».

### F7 · Code review final
*Skills: `code-review-and-quality`, `security-review`, `code-simplification`*

Revisar el diff completo contra M1–M9, corregir y repetir las comprobaciones. Foco: escritura en configuraciones ajenas, contención de rutas, inyección desde trazas, aprobación solo humana, secretos y código sobrante. Registrar resultado y decisiones en Engram.

## Verificación

1. **Automática, en paralelo:** `bun test`, `bun run typecheck`, `bun run build:web`.
2. **Contrato por proveedor:** cada fixture produce los mismos eventos normalizados (éxito, fallo, edición, prompt).
3. **Instalador:** `HOME` temporal con configuraciones previas; ejecutar dos veces, `--dry-run` y `--remove`.
4. **Paquete:** `bun pm pack`, instalar el tarball en una carpeta ajena y ejecutar `setup`, `doctor` y el servidor.
5. **Ciclo real por proveedor**, en proyecto desechable, con base y puerto propios:
   - Pedir una tarea con un test que falla → ver el error y su duración en el grafo.
   - Pedir la mejora → recibir propuesta con evidencia real → aprobar en el visor → implementar → `applied` → nueva sesión → `verified`.
   - Repetir con dos proyectos a la vez para comprobar M3.
6. **Visor:** Playwright con teclado, consola limpia y logs del servidor revisados.
7. **Rendimiento:** script de menos de 1 minuto para M6 y M7, con el servidor activo y caído.

**Necesito de ti en F1 y F6:** aprobar los hooks de Codex con `/hooks` y confiar en la carpeta de prueba de Antigravity. Las pruebas consumen algo de cuota de cada agente. Tus configuraciones globales y tu base actual no se modifican; aplicar `setup` a tu equipo será un paso aparte, con tu permiso. Si un proveedor no puede probarse de verdad, figurará como «no verificado» en la matriz y M1/M5 no se darán por cumplidas.

## Riesgos

| Riesgo | Mitigación |
|---|---|
| Un proveedor cambia su formato de hooks | Normalizador aislado y fixtures; un payload desconocido se degrada a `tool_call` |
| El cambio a base central deja el visor vacío al principio | `doctor` y README indican cómo abrir la base anterior con `--db` |
| El agente redacta propuestas débiles | Evidencia obligatoria validada y salida «sin mejora justificada» |
| Conflictos entre ramas paralelas | Dueño único por archivo y contratos cerrados en F0 |

## Resumen

- **Qué:** captura equivalente en cinco proveedores, propuestas basadas en evidencia mediante tools MCP neutrales, panel de aprobación, instalador único y repositorio listo para abrirse.
- **Archivos nuevos:** `src/paths.ts`, `src/providers/**`, `src/improvement/**`, `src/server/proposalRoutes.ts`, `web/src/improve.ts`, `tests/fixtures/**`, `LICENSE`, `CONTRIBUTING.md`, `server.json`, CI y documentación.
- **Archivos modificados:** `adapters/{hook-cli,core,opencode-plugin}.ts`, `src/{cli,install}.ts`, `src/server/{mcp,http,doctor}.ts`, `src/store/sqlite.ts`, `src/graph/types.ts`, `src/wad/{analyzer,platform,ledger,install}.ts`, `scripts/tunnel.ts`, `web/{index.html,styles.css,src/main.ts,src/canvas.ts}`, `skills/**`, `commands/wad/**`, `package.json` y `README.md`.
- **Medición:** M1–M9.
