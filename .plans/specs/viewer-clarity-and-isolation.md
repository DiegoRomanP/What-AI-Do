# Plan: visor claro, subagentes trazables y corrección de aislamiento

- **Estado:** terminado · 2026-12-23
- **Correcciones:** `.plans/fixes/activity-view-defects.md` (terminado)

## Contexto

El visor muestra el orden de las acciones, pero no explica qué hizo el agente ni permite seguir a los subagentes. Además quedan tres problemas de código: mezcla de trazas entre proyectos con token en texto plano, TCK fuera de `bun test` y un test de F3 que depende del entorno.

**Resultado buscado:** abrir una sesión y leer 1, 2, 3, 4 con una frase por acción; abrir la 4 (subagente) y ver 4.1, 4.2…, con el logo de cada harness.

### Causas comprobadas

| # | Problema | Causa | Dónde |
|---|---|---|---|
| C1 | Acciones ilegibles: 350 cajas al 35 % de zoom, casi todas `$ cd /tmp/…` | Se muestra el comando recortado. Se descarta la explicación que ya envía el agente (`description` en Claude, `toolSummary` en Antigravity) | `adapters/hook-cli.ts`, `src/graph/compiler.ts` |
| C2 | Todo comando aparece como «VERIFY» | `phaseKindForType` clasifica por tipo de evento, no por lo que hace | `src/graph/compiler.ts` |
| C3 | Subagentes de Antigravity sin nombre ni tarea (13 de 13) | Solo se leen claves en minúscula; llegan `Role`, `TypeName`, `Prompt` o `Subagents[]` | `src/providers/antigravity/normalize.ts` |
| C4 | Sus sesiones hijas quedan sueltas | `error ?? result`: `error` llega como `""` y tapa `result`, que contiene el `conversationId` del hijo. Tampoco se lee `rootConversationId` | Igual |
| C5 | Falta el modelo de Antigravity | Se lee `model`; el campo es `modelName` | Igual |
| C6 | Solo se ve un nivel de subagentes | `/graph` consulta hijos directos | `src/server/http.ts` |
| C7 | 20 de 20 sesiones figuran como «Live» | Sin `SessionEnd` o `SubagentStop`, la sesión sigue `active` para siempre | `web/src/sessions.ts` |
| C8 | No hay logos | El harness solo aparece como texto | `web/src/*` |

### Decisiones tuyas

- La vista principal es una **línea de actividad**; el grafo pasa a segunda pestaña.
- **Un servidor por proyecto**, que rechaza eventos ajenos.
- **No se modifican** las sesiones ya guardadas.
- Interfaz en **español**.

## Diseño

### Vista

```
[Claude] Claude Code · claude-opus-5-6 · mcp-what-ai-do        Inactiva
[ Actividad ] [ Grafo ]     Todo · Explorar · Editar · Ejecutar · Verificar · Delegar

Petición: «Puedes actualizar la documentación en general»
  1    Leyó README.md                                             10 ms
  2–6  Exploró 5 archivos de src/                                      ▸
  7    Editó src/cli.ts                               +12 −3      40 ms
  8    [Antigravity] Delegó en «Revisor»: revisar la interfaz  2 min  ▾
       │ Encargo: …
       │ 8.1  Leyó web/index.html
       │ 8.2  Ejecutó los tests                       falló · código 1
       │ Resultado: …
  9    [Claude] Delegó en «general-purpose»…     en paralelo con 8     ▸
```

- Cada fila tiene número, frase, resultado y duración. Al seleccionarla se abre el inspector: qué hizo, resultado y detalle técnico plegado.
- Tres o más acciones seguidas de lectura o exploración se agrupan sin perder su numeración.
- «En paralelo» se calcula por solapamiento de intervalos. Los niveles anidados siguen el patrón 8.2.1.
- El logo sale del origen del evento, no del modelo. Un subagente puede tener un harness distinto al de su padre. Sin harness conocido, icono neutro.
- Una sesión `active` sin eventos en 5 minutos se muestra como «Inactiva». Solo cambia la presentación.
- El grafo usa las mismas frases, números y logos, con los subagentes plegados al inicio.

### Descripción de acciones: `src/graph/describe.ts` (nuevo)

Función pura: evento → `{ category, sentence, outcome }`. Orden de preferencia:

1. Texto del agente (`description`, `toolSummary`), pasado por `redactSecrets`.
2. Regla por tipo de comando: tests, build, git, instalación, búsqueda. Se omiten prefijos como `cd … &&`.
3. Comando recortado.

Nunca se inventa la intención: sin dato ni regla, se muestra el comando. Las herramientas MCP se muestran como «Usó engram: mem_save».

### Árbol de actividad: `src/graph/activity.ts` (nuevo)

`compileActivity(tree)` devuelve grupos por petición con acciones numeradas y subagentes anidados. Se sirve en `GET /api/sessions/:id/activity`. Un método del store, `getSessionTree`, recorre descendientes con protección contra ciclos y lo comparten `/graph`, la exportación y `/activity`.

### Enlace de subagentes

- **Antigravity:** el `conversationId` de `result` es el `runId` del hijo y da el enlace exacto. `rootConversationId` sirve de padre provisional si el hijo llega antes.
- **Claude:** ya enlaza un nivel. Si un subagente lanza otro, el `runId` que devuelve reasigna el padre correcto.
- **Resultado:** `last_assistant_message` (Claude) y `send_message` o `Stop` con `fullyIdle` (Antigravity). Si llegan más eventos, la sesión vuelve a estar activa.
- **Codex, OpenCode y Pi:** se mantiene su enlace actual y se cubre con tests del árbol.
- **Petición del usuario:** `UserPromptSubmit` en Claude y `lastUserInput` en Antigravity. Se guarda cada petición, aunque repita el texto.

Los datos nuevos van en `payload_json` y en columnas existentes: **no hay migración**.

### Aislamiento

- `.what-ai-do/config.json` gana `serverUrl`. `setup --scope project` guarda el valor de `--url` o un puerto estable derivado de la ruta. `serve` usa ese puerto.
- Destino de los hooks: `WHAT_AI_DO_URL` → `serverUrl` del proyecto → `http://127.0.0.1:4317`. Lo comparten hooks, Pi y OpenCode.
- **Seguridad:** `serverUrl` solo se acepta si es loopback. Un repo clonado no puede desviar trazas ni token a un servidor externo.
- Un servidor con BD de proyecto responde `409` a sesiones y eventos de otra raíz. Los worktrees se resuelven a su repo principal. Un servidor con BD de usuario acepta los proyectos sin alcance propio.
- `doctor` avisa si la URL configurada pertenece a otro proyecto.

### Token

`install claude` deja de escribir el token en `settings.json`. Si recibe uno, lo guarda en `~/.what-ai-do/token` con permisos `0600`, donde los hooks ya lo leen. Al reinstalar elimina el token antiguo y avisa de que conviene rotarlo.

## Fases

| Fase | Contenido | Archivos principales | Orden |
|---|---|---|---|
| F0 | Worktree con rama `fix/project-isolation`, que incluye este plan | `.plans/specs/` | Bloqueante |
| F1 | Tests: TCK renombrado a `harness-contract.tck.test.ts`; `setupProviders` acepta `env` y el test de F3 lo inyecta | `tests/`, `src/install.ts` | Bloqueante |
| F2 | Aislamiento y token | `src/paths.ts`, `adapters/{core,hook-cli,pi-bridge,opencode-plugin}.ts`, `src/{cli,install}.ts`, `src/server/{http,doctor}.ts` | Bloqueante, tras F1 |
| F3 | Rama `feat/activity-view` desde la anterior. Contratos: tipos de actividad y campo `description` | `src/graph/types.ts` | Bloqueante |
| F4a | Captura y enlace de subagentes | `src/providers/*/normalize.ts`, `adapters/`, `src/store/sqlite.ts` | Paralela con F4b |
| F4b | Descripción y árbol de actividad | `src/graph/{describe,activity,compiler}.ts` | Paralela con F4a |
| F5 | Endpoint y árbol completo | `src/server/http.ts`, `src/store/sqlite.ts` | Tras F4 |
| F6 | Vista de actividad, pestañas, logos, español, inspector, lista de sesiones y grafo | `web/index.html`, `web/sessions.html`, `web/src/activity.ts` (nuevo), `web/src/harnessLogo.ts` (nuevo), `web/src/{main,inspector,sessions,canvas,improve}.ts`, `web/styles.css`, `web/assets/harness/`, `scripts/build-web.ts` | Tras F5 |
| F7 | Documentación, verificación y code review con las métricas | `README.md`, `.docs/` | Final |

- F4a y F4b no comparten archivos: dos agentes, cada uno en su worktree. El resto lo hago yo en secuencia.
- Cada fase escribe antes sus tests y termina en un commit. Sin comentarios en el código, sin dependencias nuevas y sin `push`.
- Skills, todas instaladas: `test-driven-development`, `security-and-hardening` (F2), `modern-web-guidance` y `frontend-ui-engineering` (F6), `code-review` (F7).
- Se reutilizan `resolveHarnessBySource`, `redactSecrets`, `extractSubagentSpawnInfo`, `linkChildSessions`, `findProjectRoot`, `escapeHtml` y el estilo actual.
- Logos: SVG locales de `@lobehub/icons-static-svg` (MIT; existen los cinco), con su atribución. Las marcas son de sus dueños y solo identifican el harness.

## Métricas de aceptación

| # | Métrica | Objetivo |
|---|---|---|
| M1 | Eventos del proyecto B en la BD de A | 0; los de un worktree de A sí se guardan |
| M2 | `serverUrl` no loopback | Rechazada |
| M3 | Token en archivos de configuración generados | 0 apariciones |
| M4 | `bun test`, dentro y fuera de Claude Code | 0 fallos, con el TCK incluido |
| M5 | Subagentes de Antigravity con nombre, tarea y padre, en payloads con el formato documentado | 100 % |
| M6 | Dos subagentes simultáneos y uno anidado | Numeración 4.1, 5.1 y 4.2.1, y marca «en paralelo» correctas |
| M7 | Acciones con `description` o `toolSummary` | 100 % muestran esa frase |
| M8 | Sesión de 350 eventos | Texto legible al 100 %, sin zoom, y actividad en menos de 1 s |
| M9 | Logo correcto por harness | 5 de 5, más el icono neutro |
| M10 | Accesibilidad | Manejo completo con teclado, `aria-expanded`, contraste AA, uso a 375 px |
| M11 | Textos propios de la interfaz en inglés | 0, salvo nombres técnicos |
| M12 | BD existente | Se abre sin cambios de esquema ni de filas |

## Verificación

1. `bun run typecheck`, `bun run build:web` y `bun test`, con y sin `CLAUDECODE`.
2. Dos proyectos temporales con sus servidores: enviar eventos cruzados por `hook-cli` y contar filas.
3. Playwright sobre una **copia** de `~/.what-ai-do/traces.db` en otro puerto: abrir un subagente, inspeccionar, filtrar, cambiar de pestaña, usar teclado y ver a 1440 y 375 px. Revisar consola y logs.
4. Sesiones reales de Claude y Antigravity con dos subagentes en paralelo, contra una instancia aislada.

## Límites y riesgos

- Las sesiones antiguas siguen sueltas y sin frases del agente, porque ese dato no se guardó. Sí mejoran con las reglas por comando.
- La pérdida de eventos sin servidor activo **no** entra en este plan. Con un servidor por proyecto importa más: si el de un proyecto no está arrancado, sus eventos se pierden.
- Si reinicias `serve` en este repo sin `--db`, abrirá `.what-ai-do/traces.db`. Para ver el historial actual: `--db ~/.what-ai-do/traces.db`.
- `fix/wad-general-eval-analyzer` toca otros archivos; no se esperan conflictos.

## Ajustes aprobados tras la revisión · 2026-12-23

1. El inspector muestra el encargo y el resultado del subagente también desde el grafo.
2. `install claude` registra los mismos eventos de interacción que `setup`.
3. `send_message` de Antigravity se describe según su destinatario.
4. Se registra cada petición, aunque repita el texto.
5. La integración se decide después de estos ajustes.

## Autorización aparte

Aprobar el plan **no** incluye estas acciones; las pediré al final, con el diff:

1. Añadir a `~/.claude/settings.json` los hooks que faltan (`UserPromptSubmit`, `SubagentStart`, `SubagentStop`, `SessionEnd`, `PostToolUseFailure`). Sin ellos no se ven en Claude tus peticiones ni el resultado final de los subagentes.
2. Reiniciar tu servidor del puerto 4317.
3. Fusionar las ramas en `main`.
