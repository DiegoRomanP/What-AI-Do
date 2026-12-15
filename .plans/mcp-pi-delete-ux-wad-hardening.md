# Plan de Implementación: Estabilización MCP (Pi & Multi-Harness), Rediseño UX de Borrado y Endurecimiento del Sistema de Automejora WAD

## 1. Diagnóstico y Objetivo

Este plan resuelve tres frentes interdependientes en `mcp-what-ai-do`, validados directamente sobre el código fuente, las pruebas y `pi-mcp-adapter` v7.0.1 en ejecución real:

1. **Conexión MCP fallida en Pi Agent (y robustez cross-harness)**:
   - **Causa raíz confirmada** (no es un bug de `pi-mcp-adapter`, sino incompatibilidades en nuestro servidor HTTP + manejo de tokens/ciclo de vida):
     1. **Fallo OAuth DCR espurio (`HTTP 401`)**: cuando `bun run tunnel` está activo en `:4317`, genera un Bearer token aleatorio en cada arranque. Si `.pi/mcp.json` o `~/.pi/agent/mcp.json` omiten el token o tienen uno vencido, `src/server/http.ts` devuelve `401 {"error":"Unauthorized"}` sin cabecera `WWW-Authenticate` ni sobre JSON-RPC 2.0, y además responde `401` (en lugar de `404`) a `/.well-known/oauth-protected-resource`, `/.well-known/oauth-authorization-server` y `/register`. Esto dispara el flujo OAuth implícito de `pi-mcp-adapter` 7.0.1, falla con `Dynamic Client Registration rejected (HTTP 401)` y persiste `discoveryFailed: true` en `~/.pi/agent/mcp-cache.json`.
     2. **Fallo `fetch failed` (`ECONNREFUSED`)**: cuando el daemon HTTP no está corriendo en `:4317`, la configuración Streamable HTTP falla inmediatamente; mientras que el transporte `--stdio` funciona sin servidor previo y comparte `.what-ai-do/traces.db` vía SQLite WAL.
     3. **Fugas y bordes de protocolo en `/mcp`**: `handleMcpRequest()` crea `WebStandardStreamableHTTPServerTransport` + `McpServer` por POST sin `mcp-session-id` sin cerrarlos si falla el handshake; `GET /mcp` sin sesión devuelve `400` en lugar de `405 Method Not Allowed`; faltan cabeceras CORS/exposición `Mcp-Session-Id` y un comando de diagnóstico (`doctor`) para verificar conectividad y detectar caché envenenada en Pi.
     4. **Instalación incompleta para Pi**: `src/install.ts` (`install pi`) solo instala el shim pasivo `pi-bridge`, sin configurar `.pi/mcp.json` ni gestionar token persistente/env para `tunnel.ts` y `pi-bridge.ts`.

2. **Rediseño Frontend focalizado en controles rotos (borrado y feedback)**:
   - **Bug crítico CSS**: en `web/styles.css` (`L872-L880`), `.session-row:hover + .session-delete` pone `opacity: 1`, pero al mover el cursor sobre `.session-delete` deja de coincidir el hover de `.session-row` y el botón vuelve a `opacity: 0` (desaparece justo al intentar hacer clic). Además, `.session-delete` usa `position: absolute; right: 10px` superponiéndose sobre `.session-time` y es invisible en dispositivos táctiles.
   - **Layout y estado en `/sessions`**: `.sessions-head` reparte `h1`, `#session-count` y `#delete-all-btn` con `justify-content: space-between` dejando el contador flotando al centro; `#delete-all-btn` permanece habilitado incluso con `0` sesiones; `deleteEverything()` ignora `!res.ok` y errores de red.
   - **Confirmaciones y visor**: `window.confirm()` rompe la estética paper/sketch, puede bloquearse en webviews, carece de estado de carga/error, `inspector.ts` no invalida `eventCache` tras borrar un evento, borrar un evento dentro de un nodo colapsado (`eventIds.length > 1`) cierra todo el drawer en vez de permanecer en los eventos restantes, faltan iconos SVG consistentes (actualmente emoji `🗑`) y falta acción para borrar la sesión activa desde el visor.

3. **Endurecimiento del sistema de aprendizaje y automejora (WAD)**:
   - **Brecha actual**: `src/server/mcp.ts` solo expone `get_session_graph` con contadores agregados; el agente no puede listar sesiones previas, inspeccionar la secuencia real de eventos ni detectar patrones de fricción objetivos. `src/wad/evaluator.ts` valida únicamente que `docs/wad/process-report.md` tenga `>= 80` caracteres y solo revisa `wad-reviewer`, no los nuevos subagentes ni hooks generados.
   - **Objetivo**: dotar a cualquier harness de un motor determinista de análisis de trazas (`src/wad/analyzer.ts`), herramientas MCP read-only (`list_sessions`, `get_session_events`, `analyze_session_process`), un ledger estructurado de aprendizaje (`.what-ai-do/wad-learning.json`) con métricas antes/después, y validación estricta de propuestas tipadas (**nuevos agentes**, **nuevas skills**, **nuevos hooks**) con evidencia verificable de sesión/evento.

---

## 2. Arquitectura y Grafo de Fases (Bloqueantes vs Paralelas)

```mermaid
flowchart TD
    P0["Fase 0 (Bloqueante)<br/>Rama feat/, .plans/, .docs/ y contratos compartidos"]
    P1["Fase 1 (Paralela - Worktree A)<br/>MCP Server, Auth/Tunnel, Pi Config & Doctor"]
    P2["Fase 2 (Paralela - Worktree B)<br/>Rediseño UX de Borrado Frontend + Modal/Toasts"]
    P3["Fase 3 (Bloqueante tras P0 / Paralela en core)<br/>Motor WAD Analyzer, Ledger, Skills & Evaluator"]
    P4["Fase 4 (Bloqueante tras P1+P3)<br/>Integración MCP Tools WAD + Endpoints API + CLI"]
    P5["Fase 5 (Bloqueante final)<br/>Integración, Pruebas E2E, Playwright UI, Docs y Code Review"]

    P0 --> P1
    P0 --> P2
    P0 --> P3
    P1 --> P4
    P3 --> P4
    P2 --> P5
    P4 --> P5
```

### Matriz de Dependencias y Skills por Fase

| Fase | Tipo | Dependencias | Agente / Worktree | Skills a cargar (todas ya disponibles) |
| --- | --- | --- | --- | --- |
| **Fase 0** | Bloqueante | Ninguna | Coordinador (crea rama + `.plans/` + `.docs/`) | `git-workflow-and-versioning` |
| **Fase 1** | Paralela | Fase 0 | Agente A (`worktree`) — MCP & Pi | `debugging-and-error-recovery`, `api-and-interface-design`, `test-driven-development`, `security-audit` |
| **Fase 2** | Paralela | Fase 0 | Agente B (`worktree`) — Frontend Delete UX | `modern-web-guidance`, `frontend-ui-engineering`, `impeccable` |
| **Fase 3** | Paralela | Fase 0 | Agente C (`worktree`) — WAD Core Analyzer & Evaluator | `api-and-interface-design`, `test-driven-development`, `security-audit`, `writing-skills` |
| **Fase 4** | Bloqueante | Fase 1 + Fase 3 | Coordinador / Agente D (`worktree`) — Wiring MCP + HTTP + CLI | `api-and-interface-design`, `test-driven-development` |
| **Fase 5** | Bloqueante | Fase 2 + Fase 4 | Coordinador + Revisor independiente | `verification-before-completion`, `requesting-code-review`, `git-workflow-and-versioning` |

> [!NOTE]
> Todas las skills necesarias están ya instaladas en el entorno; no hace falta instalar skills externas con `find-skills`.

---

## 3. Decisiones Clave y Dudas Abiertas (Requiere Revisión del Usuario)

> [!IMPORTANT]
> Confirma por favor estas 3 decisiones antes de ejecutar el plan:
> 1. **Rama base**: actualmente el checkout está en `feat/sessions-home` (con los últimos 4 commits de subagentes, sesiones, WAD y borrado) y `.pi/mcp.json` tiene una modificación sin commitear. ¿Creamos la nueva rama `feat/mcp-pi-delete-ux-wad-hardening` a partir de `feat/sessions-home` (recomendado) o primero prefieres integrar `feat/sessions-home`?
> 2. **Transporte por defecto en `.pi/mcp.json` para Pi Agent**:
>    - **Opción A (Recomendada)**: Configurar `stdio` como transporte resiliente por defecto en `.pi/mcp.json` (`bun run src/cli.ts --stdio`) para que Pi **nunca** falle con `fetch failed` ni con tokens rotativos del túnel, y además corregir 100% Streamable HTTP (`/mcp`) con token persistente opcional (`.what-ai-do/token` o `WHAT_AI_DO_TOKEN` via `auth: "bearer"`, `bearerTokenEnv`) para quienes usen túnel o servidor HTTP remoto.
>    - **Opción B**: Mantener Streamable HTTP (`http://127.0.0.1:4317/mcp`) en `.pi/mcp.json` como default (requiriendo que `bun run dev` o `tunnel` esté levantado con token sincronizado).
> 3. **Alcance del Frontend**: mantenemos el rediseño estrictamente acotado a los controles de borrado, diálogo de confirmación, feedback/toasts, consistencia del header y bugs del inspector (sin añadir aún paneles nuevos de WAD en el navegador), ¿correcto?

---

## 4. Plan Detallado por Fases

### Fase 0 — Preparación del Workspace y Contratos (Bloqueante)
- Crear rama `feat/mcp-pi-delete-ux-wad-hardening` desde `feat/sessions-home` (descartando o saneando el cambio local de `.pi/mcp.json` sin exponer tokens).
- Crear carpetas `.plans/` (guardando copia del plan en `.plans/mcp-pi-delete-ux-wad-hardening.md`) y `.docs/` (`backend/` y `frontend/`) conforme al ciclo de proyecto.
- Congelar los contratos TypeScript nuevos en `src/wad/types.ts` (tipos de análisis, señales de fricción, propuestas tipadas `agent | skill | hook`, entrada del ledger `.what-ai-do/wad-learning.json`) para desbloquear en paralelo las Fases 1, 2 y 3.

---

### Fase 1 — Conexión MCP, Protocolo HTTP/Stdio, Auth/Tunnel y Diagnóstico Pi (Paralela)

#### [MODIFY] [http.ts](file:///home/diego/Documentos/portafolio/mcp-what-ai-do/src/server/http.ts)
- **Separar rutas OAuth discovery del gate de autenticación**: devolver `404` explícito con JSON `{ "error": "OAuth not supported; use Bearer token authentication" }` para `/.well-known/oauth-*`, `/.well-known/openid-configuration` y `/register` **antes** del check `isAuthorizedRequest()`, evitando que `pi-mcp-adapter` dispare Dynamic Client Registration cuando recibe 401.
- **Respuesta `401` conforme a MCP + Bearer**:
  - En `/mcp`, responder `401` con cabecera `WWW-Authenticate: Bearer realm="mcp-what-ai-do"` y cuerpo JSON-RPC 2.0 `{ jsonrpc: "2.0", error: { code: -32001, message: "Unauthorized: valid Bearer token required" }, id: null }`.
  - Esto garantiza que `mcp-probe.ts` clasifique correctamente el endpoint como MCP con Bearer auth y no como fallo de OAuth DCR.
- **Endurecer `handleMcpRequest()`**:
  - Responder `405 Method Not Allowed` con `Allow: POST, DELETE` cuando llegue `GET /mcp` sin `mcp-session-id` (según spec MCP Streamable HTTP).
  - Responder `204 No Content` en `OPTIONS /mcp` con cabeceras CORS locales controladas y `Access-Control-Expose-Headers: Mcp-Session-Id`.
  - Garantizar cleanup en `try/catch` o si `transport.sessionId` nunca se inicializa (`transport.close()` + `mcpServer.close()`) para evitar fugas de memoria/transporte ante peticiones malformadas o probes `server/discover`.
  - Detectar y cerrar limpiamente sesiones cerradas en `DELETE /mcp`.

#### [MODIFY] [tunnel.ts](file:///home/diego/Documentos/portafolio/mcp-what-ai-do/scripts/tunnel.ts)
- Soportar token persistente opt-in o reutilizable (`--token`, `WHAT_AI_DO_TOKEN`, o lectura/escritura segura con permisos `0600` en `.what-ai-do/token` cuando se pase `--persist-token` o exista `WHAT_AI_DO_TOKEN`), imprimiendo la configuración correcta para `pi-mcp-adapter` v7 (`auth: "bearer"`, `bearerTokenEnv: "WHAT_AI_DO_TOKEN"`) en lugar de incrustar secretos en `.pi/mcp.json`.

#### [MODIFY] [install.ts](file:///home/diego/Documentos/portafolio/mcp-what-ai-do/src/install.ts)
- Extender `install pi` con soporte opcional `--mcp` y `--transport <stdio|http>` para generar/fusionar `.pi/mcp.json` (project-scoped) o `~/.pi/agent/mcp.json` de forma idempotente y **sin tokens en texto plano** (`command: "bun"`, `args: ["run", "<abs>/src/cli.ts", "--stdio"]` o `url` + `auth: "bearer"`, `bearerTokenEnv: "WHAT_AI_DO_TOKEN"`).
- Verificar y advertir si `~/.pi/agent/mcp-cache.json` contiene `discoveryFailed: true` para `what-ai-do`, indicando cómo limpiar/reconectar.

#### [NEW] [doctor.ts](file:///home/diego/Documentos/portafolio/mcp-what-ai-do/src/server/doctor.ts)
- Nuevo diagnóstico ejecutable (`bun run src/cli.ts doctor [--url URL] [--token TOKEN] [--project DIR] [--json]`):
  1. Comprueba `/health` del servidor HTTP y si requiere auth.
  2. Ejecuta handshake MCP `initialize` + `tools/list` real sobre HTTP (si está arriba) y sobre `--stdio` (spawn aislado con DB temporal/solo lectura).
  3. Inspecciona `.pi/mcp.json` y `~/.pi/agent/mcp.json` buscando tokens hardcodeados, conflictos de URL o ausencia de `auth: "bearer"`.
  4. Inspecciona `~/.pi/agent/mcp-cache.json` (solo lectura) para detectar `discoveryFailed: true` y sugiere la acción exacta de recuperación.

#### [MODIFY] [.pi/mcp.json](file:///home/diego/Documentos/portafolio/mcp-what-ai-do/.pi/mcp.json)
- Reemplazar la configuración frágil por la configuración validada sin secretos (según decisión 2 del usuario: `stdio` por defecto o HTTP con `bearerTokenEnv`).

#### [MODIFY] [server.test.ts](file:///home/diego/Documentos/portafolio/mcp-what-ai-do/tests/server.test.ts) y [install.test.ts](file:///home/diego/Documentos/portafolio/mcp-what-ai-do/tests/install.test.ts)
- Pruebas unitarias e integración cubriendo:
  - `/.well-known/oauth-*` y `/register` devuelven `404` incluso con `authToken` activo.
  - `POST /mcp` sin token devuelve `401` + `WWW-Authenticate: Bearer` + JSON-RPC 2.0 error.
  - `GET /mcp` sin `mcp-session-id` devuelve `405`.
  - Handshake + `tools/list` + `callTool` validado en Streamable HTTP (con y sin auth) y en `--stdio`.
  - Cleanup de transporte ante POST inválido sin sesión.
  - `doctor` reportando estados `ok / warn / fail`.

---

### Fase 2 — Rediseño UX de Controles de Borrado en Frontend (Paralela)

Acotado estrictamente a los componentes defectuosos o ásperos del visor y `/sessions`, preservando intacta la estética paper/Excalidraw actual (`--paper`, `--ink`, `--font-sketch`, `--font-mono`):

#### [NEW] [confirmDialog.ts](file:///home/diego/Documentos/portafolio/mcp-what-ai-do/web/src/confirmDialog.ts)
- Componente compartido ligero usando `<dialog>` nativo HTML (accesible por teclado, `Esc` cierra, foco atrapado por el navegador, `::backdrop` suave):
  - API: `confirmDestructiveAction({ title, description, detail?, confirmLabel, busyLabel, onConfirm })`.
  - Muestra estado de carga (`Deleting…`, botones deshabilitados durante la petición) y captura errores HTTP/red mostrándolos inline dentro del diálogo o vía toast si falla.
- Sistema mínimo de notificaciones toast (`showToast(message, variant: "info" | "error")`) con `aria-live="polite"` para confirmar borrados o reportar errores (`401`, `404`, red caída).
- Helper de iconos SVG inline limpios (`trashIconSvg()`) con trazo `stroke-width: 1.8` coherente con `.brand-mark` (eliminando el emoji `🗑`).

#### [MODIFY] [sessions.html](file:///home/diego/Documentos/portafolio/mcp-what-ai-do/web/sessions.html) y [sessions.ts](file:///home/diego/Documentos/portafolio/mcp-what-ai-do/web/src/sessions.ts)
- Reestructurar `.sessions-head`: agrupar `<h1>Sessions</h1>` + badge `#session-count` a la izquierda (`.sessions-title-group`) y `#delete-all-btn` con icono SVG a la derecha.
- Deshabilitar/ocultar `#delete-all-btn` cuando `sessions.length === 0`.
- Reemplazar `window.confirm()` por `confirmDestructiveAction()` tanto para borrar una sesión (indicando si tiene subagentes hijos que se borrarán en cascada) como para `Delete all` (indicando cuántas sesiones se eliminarán).
- Manejar correctamente `!res.ok` y excepciones en `deleteSessionRequest()` y `deleteEverything()`, mostrando error claro vía toast en lugar de fallar silenciosamente.
- Usar el slot `.session-actions` dentro de cada `<li>` para que el botón de borrado nunca se superponga sobre `.session-time`.

#### [MODIFY] [index.html](file:///home/diego/Documentos/portafolio/mcp-what-ai-do/web/index.html), [main.ts](file:///home/diego/Documentos/portafolio/mcp-what-ai-do/web/src/main.ts) y [inspector.ts](file:///home/diego/Documentos/portafolio/mcp-what-ai-do/web/src/inspector.ts)
- Unificar `.brand-mark` en `index.html` con el mismo `<svg class="brand-mark">` de `sessions.html`.
- Añadir botón compacto de **borrar sesión activa** junto a `#session-select` (deshabilitado si no hay sesión activa, icono SVG, confirmación con `<dialog>`).
- Sustituir `🗑` en `#delete-event-btn` por SVG inline + `aria-label="Delete this interaction"`.
- Añadir `evictEvent(sessionId, eventId)` en `InspectorDrawer` y mejorar `deleteCurrentEvent()`:
  - Confirmación con `<dialog>` mostrando el tipo y paso del evento (`#N · file_edit` o `Event 2 of 3`).
  - Si el nodo contiene múltiples eventos (`eventIds.length > 1`), tras borrar el evento actual refresca el grafo y permanece en el nodo con el siguiente evento disponible en lugar de cerrar bruscamente el inspector; si era el último evento, cierra el inspector limpiamente.
  - Manejo de error HTTP/red con toast visible.

#### [MODIFY] [styles.css](file:///home/diego/Documentos/portafolio/mcp-what-ai-do/web/styles.css)
- **Corregir bug de desaparición en hover**: cambiar `.session-list > li` a `display: flex; align-items: stretch;` (con `.session-row { flex: 1; min-width: 0; }` y `.session-actions` en flujo normal a la derecha). Mostrar `.session-delete` en `.session-list > li:hover .session-delete`, `.session-list > li:focus-within .session-delete`, y siempre visible con opacidad suave en `@media (hover: none)` / móvil.
- Estilizar `<dialog class="confirm-dialog">`, `.confirm-dialog::backdrop`, `.toast-region`, `.toast`, `.sessions-title-group`, estados `:disabled` para `.danger-btn` e `.icon-btn-danger`.

#### [MODIFY] [web.test.ts](file:///home/diego/Documentos/portafolio/mcp-what-ai-do/tests/web.test.ts)
- Verificar en el bundle compilado (`dist/web/`) presencia de `<dialog>`, ausencia de `window.confirm`, clases `.session-actions`, `.confirm-dialog`, `.toast-region`, y reglas CSS corregidas para `.session-delete`.

---

### Fase 3 — Endurecimiento del Motor de Aprendizaje y Automejora WAD (Paralela en core)

#### [NEW] [types.ts](file:///home/diego/Documentos/portafolio/mcp-what-ai-do/src/wad/types.ts)
- Definir contratos estrictos para el ciclo de automejora:
  - `ProcessMetrics`: `totalEvents`, `errorCount`, `errorRate`, `retryLoops`, `editThrashFiles`, `redundantReads`, `slowSteps`, `verificationCoverage`, `subagentCount`, `subagentFailureCount`, `totalDurationMs`.
  - `FrictionFinding`: `id`, `category` (`command_retry | edit_thrash | redundant_read | slow_step | tool_error | subagent_friction | missing_verification | sensitive_touch`), `severity` (`high | medium | low`), `title`, `evidence` (`sessionId`, `eventIds`, `seqs`, `paths`, `commands`, `metrics`), `rootCause`.
  - `ImprovementProposal`: `fingerprint`, `kind` (`agent | skill | hook`), `targetPlatform`, `title`, `rationale`, `evidenceIds`, `suggestedArtifactPath`, `suggestedSpec` (frontmatter/tools para agente, query o plantilla `SKILL.md` para skill, evento + acción pasiva/guardrail para hook), `expectedMetricDelta`, `verificationCheck`.
  - `ProcessAnalysisReport`: `analyzedSessions`, `metrics`, `baselineComparison`, `findings`, `proposals`, `generatedAt`.
  - `WadLearningLedger`: estructura de `.what-ai-do/wad-learning.json` (`version: 1`, historial de ciclos `proposed | applied | verified | rejected`, fingerprints para evitar duplicados/oscilaciones, snapshots de métricas antes/después).

#### [NEW] [analyzer.ts](file:///home/diego/Documentos/portafolio/mcp-what-ai-do/src/wad/analyzer.ts)
- Motor determinista de análisis sobre `TraceStore` (+ sesiones hijas + lectura acotada opcional de `.what-ai-do/wad-hooks.log`):
  - Detecta automáticamente:
    1. **Bucles de reintento de comandos** (≥2 ejecuciones del mismo comando normalizado fallando o 3+ ejecuciones fallidas consecutivas).
    2. **Edit thrashing** (mismo archivo editado ≥3 veces en una sesión sin verificación intermedia o con fallos posteriores).
    3. **Lecturas/exploración redundante** (mismo archivo leído ≥3 veces o ráfagas de `explore` sin avance).
    4. **Errores de herramientas y cuellos de botella de latencia** (eventos con `status: "error"` o `durationMs >= 10_000`).
    5. **Fricción de subagentes** (subagentes fallidos/sin enlace, o sesiones extensas `>= 25` pasos con múltiples áreas modificadas sin delegación).
    6. **Déficit de verificación** (`file_edit` realizados sin ningún comando posterior de test/typecheck/build).
  - Genera **propuestas concretas y deduped** en las 3 categorías solicitadas:
    - **Nuevos agentes** (p. ej., `wad-test-verifier`, `wad-explorer`, `wad-diff-auditor`) adaptados al formato de la plataforma (`md` o `toml`).
    - **Nuevas skills** (plantilla project-local `.agents/skills/<slug>/SKILL.md` o búsqueda focalizada con `find-skills`).
    - **Nuevos hooks** (p. ej., telemetría de bucles/reintentos, recordatorio post-edit de verificación, guardrails de rutas sensibles — siempre project-scoped, nunca globales).
  - Calcula comparativa `baselineComparison` cuando hay sesiones previas o entradas previas en `.what-ai-do/wad-learning.json`.
  - Redacta todos los textos con `redactSecrets()` para garantizar cero fuga de secretos en reportes o propuestas.

#### [NEW] [ledger.ts](file:///home/diego/Documentos/portafolio/mcp-what-ai-do/src/wad/ledger.ts)
- Lectura/escritura segura e idempotente de `.what-ai-do/wad-learning.json` dentro de `projectDir` (contención estricta de ruta, validación de esquema, deduplicación por `fingerprint`, actualización de estado `proposed -> applied -> verified` y registro de delta de métricas).

#### [MODIFY] [evaluator.ts](file:///home/diego/Documentos/portafolio/mcp-what-ai-do/src/wad/evaluator.ts) y [install.ts](file:///home/diego/Documentos/portafolio/mcp-what-ai-do/src/wad/install.ts)
- Endurecer `evaluator.ts` manteniendo compatibilidad y subiendo el listón de calidad:
  - **`agents`**: validar no solo `wad-reviewer`, sino **todos** los archivos en `agentsDir` (frontmatter YAML con `name`, `description` y cuerpo no vacío en `.md`; `name` + `developer_instructions` en `.toml`; sin referencias a rutas globales `~/` ni `/home/`).
  - **`hooks`**: validar que todos los hooks generados en el directorio de plataforma transpilen sin error y no escriban fuera del proyecto.
  - **`report`**: exigir en `docs/wad/process-report.md` estructura mínima verificable (referencia real a sesión/evidencia, al menos 1 hallazgo concreto con ubicación/herramienta, y propuesta clasificada como `agent`, `skill` o `hook`, no solo `length >= 80`).
  - **`learning` (nuevo 9.º check o sub-validación documentada)**: si existe `.what-ai-do/wad-learning.json`, validar esquema, contención y ausencia de secretos; si falta en un flujo `wad:improve` completo, reportar guía clara.
- Mejorar `src/wad/install.ts` para enriquecer `wad-hooks.ts` (capturando `durationMs` y `sessionId` sin romper pasividad ni compatibilidad) y sincronizar las plantillas actualizadas de `wad-reviewer`.

#### [MODIFY] [skills/wad-improve/SKILL.md](file:///home/diego/Documentos/portafolio/mcp-what-ai-do/skills/wad-improve/SKILL.md), [skills/wad-review/SKILL.md](file:///home/diego/Documentos/portafolio/mcp-what-ai-do/skills/wad-review/SKILL.md), [.agents/skills/wad-improve/SKILL.md](file:///home/diego/Documentos/portafolio/mcp-what-ai-do/.agents/skills/wad-improve/SKILL.md), [.agents/skills/wad-review/SKILL.md](file:///home/diego/Documentos/portafolio/mcp-what-ai-do/.agents/skills/wad-review/SKILL.md)
- Actualizar el protocolo de automejora para:
  1. Invocar `list_sessions` + `analyze_session_process` vía MCP `what-ai-do` (con fallback determinista a `bun run src/cli.ts wad analyze --project . --json`).
  2. Exigir que cada propuesta de **nuevo agente**, **nueva skill** y **nuevo hook** cite evidencia real (`sessionId`, `seq`, `path`/`command`) del análisis.
  3. Registrar cada ciclo en `.what-ai-do/wad-learning.json` (evitando repetir propuestas ya aplicadas/rechazadas) y comparar métricas contra la línea base.
  4. En `wad-review`: mantenerse 100% read-only proponiendo la mejora de mayor impacto (indicando si corresponde a `agent`, `skill` o `hook`) basada en `analyze_session_process`.

#### [NEW] [wad-analyzer.test.ts](file:///home/diego/Documentos/portafolio/mcp-what-ai-do/tests/wad-analyzer.test.ts) y [MODIFY] [wad.test.ts](file:///home/diego/Documentos/portafolio/mcp-what-ai-do/tests/wad.test.ts)
- Pruebas unitarias cubriendo todos los detectores de fricción, generación de propuestas `agent`/`skill`/`hook`, redacción de secretos, deduplicación del ledger, delta antes/después y los checks endurecidos del evaluador.

---

### Fase 4 — Integración MCP Tools, REST API y CLI para Automejora (Bloqueante tras Fases 1 y 3)

#### [MODIFY] [mcp.ts](file:///home/diego/Documentos/portafolio/mcp-what-ai-do/src/server/mcp.ts)
- Registrar 3 nuevas herramientas MCP estrictamente read-only:
  - `list_sessions`: parámetros `{ limit?, status?, workspaceRoot?, includeChildren? }` -> devuelve sesiones recientes con contadores y estado.
  - `get_session_events`: parámetros `{ sessionId?, offset?, limit?, types?, includeChildren? }` -> devuelve eventos estructurados y acotados (con redacción garantizada) para inspección directa del proceso.
  - `analyze_session_process`: parámetros `{ sessionId?, lastN?, workspaceRoot?, projectDir?, includeHooksLog? }` -> ejecuta `analyzeSessionProcess()` y devuelve `ProcessAnalysisReport` (métricas, fricciones con evidencia y propuestas tipadas de nuevos `agents`, `skills` y `hooks`).
- Mantener la garantía de seguridad: cero herramientas MCP que escriban en el repositorio del usuario (las modificaciones de artefactos las hace el propio harness en el proyecto bajo el flujo `/wad:improve` y aprobación/políticas del usuario).

#### [MODIFY] [http.ts](file:///home/diego/Documentos/portafolio/mcp-what-ai-do/src/server/http.ts)
- Añadir endpoints read-only autenticados:
  - `GET /api/sessions/:id/analysis` -> devuelve el análisis de proceso de esa sesión (incluyendo sus subagentes hijos).
  - `GET /api/wad/insights?last=5` -> devuelve análisis agregado de las últimas N sesiones.

#### [MODIFY] [cli.ts](file:///home/diego/Documentos/portafolio/mcp-what-ai-do/src/cli.ts)
- Añadir comandos CLI:
  - `bun run src/cli.ts doctor [--url URL] [--token TOKEN] [--project DIR] [--json]`
  - `bun run src/cli.ts wad analyze [--session ID] [--last N] [--db PATH] [--project DIR] [--record-ledger] [--json]`

---

### Fase 5 — Integración, Verificación Real (E2E + Playwright), Documentación y Code Review Final (Bloqueante)

1. **Integración de worktrees** en la rama `feat/mcp-pi-delete-ux-wad-hardening` respetando commits atómicos Conventional Commits en inglés tras cada unidad relevante.
2. **Build y pruebas automatizadas**:
   - `bun run typecheck`
   - `bun run build:web`
   - `bun test`
3. **Verificación real en ejecución (servidor + Pi MCP + logs)**:
   - Levantar servidor local (`bun run dev`) y servidor autenticado (simulando `tunnel.ts`) en puertos de prueba.
   - Ejecutar `pi-mcp-adapter` 7.0.1 real desde Node.js contra:
     - HTTP sin auth (`initialize` -> `tools/list` -> `callTool("list_sessions")` -> `callTool("analyze_session_process")`).
     - HTTP con auth Bearer válido y HTTP sin auth (verificando que devuelve `401` + `WWW-Authenticate` sin error OAuth DCR).
     - Transporte `stdio` (`bun run src/cli.ts --stdio --no-http`).
   - Ejecutar `bun run src/cli.ts doctor --json` y `bun run src/cli.ts wad analyze --json`.
   - Ejecutar `bun run src/cli.ts wad evaluate --project . --platform pi --json`.
4. **Verificación visual y funcional Frontend con Playwright**:
   - Abrir `/` y `/sessions` contra un servidor de prueba sembrado con sesiones padre + subagente + nodo multi-evento.
   - Comprobar que hover sobre `.session-delete` **no** desaparece el botón ni solapa `.session-time`.
   - Ejercitar flujo completo: clic en borrar sesión -> diálogo `<dialog>` visible -> cancelar -> reabrir -> confirmar -> sesión eliminada + toast visible.
   - Ejercitar `Delete all` (incluyendo estado deshabilitado cuando no hay sesiones).
   - Ejercitar borrado de evento dentro de nodo multi-evento en el inspector y borrado de sesión activa desde el visor.
   - Comprobar consola del navegador sin errores y viewport móvil (`390x844`).
5. **Documentación**:
   - Actualizar `README.md` (número real de herramientas MCP, guía de conexión Pi sin fallos, `doctor`, `wad analyze`) y crear documentación organizada en `.docs/backend/` y `.docs/frontend/`.
6. **Code Review Final (evaluado contra métricas de aceptación)** y registro en **Engram** (`mem_save` + `mem_session_summary`).

---

## 5. Métricas de Éxito (Criterios de Aceptación para el Code Review Final)

| # | Área | Métrica objetiva | Umbral de aceptación |
| --- | --- | --- | --- |
| M1 | **MCP & Pi** | Conexión real con `pi-mcp-adapter` v7.0.1 en Node.js (`stdio`, HTTP local, HTTP con Bearer) | 100% éxito en `initialize`, `tools/list` (15 tools) y `callTool`; 0 errores `RegistrationRejectedError` en 401; `/.well-known/oauth-*` devuelve `404` |
| M2 | **MCP Seguridad & Estabilidad** | `doctor` + limpieza de transportes + cero secretos en `.pi/mcp.json` | `doctor` en verde; 0 secretos hardcodeados en `.pi/mcp.json`; `GET /mcp` sin sesión devuelve `405` |
| M3 | **Frontend Borrado UX** | Pruebas interactivas Playwright en desktop y móvil (`390x844`) | `.session-delete` permanece visible (`opacity: 1`) al hacer hover directo, cero solapamiento con `.session-time`, cero llamadas a `window.confirm`, `<dialog>` accesible, estados de carga/error verificados, 0 errores en consola |
| M4 | **WAD Automejora** | Precisión del analizador y calidad de propuestas | Detecta las 6 categorías de fricción con evidencia real (`sessionId`/`seq`), emite propuestas tipadas `agent`/`skill`/`hook` con 0 secretos fugados, deduplica en `.what-ai-do/wad-learning.json` y calcula delta de métricas |
| M5 | **WAD Evaluator** | Validación estricta de artefactos project-scoped | `wad evaluate` valida todos los agentes, hooks y estructura del reporte; 100% PASS en proyecto válido y FAIL determinista ante reportes vacíos/stub, agentes inválidos o fugas de scope/secretos |
| M6 | **Calidad Global** | Suite de tests, tipado y build | `bun run typecheck` exit 0, `bun run build:web` exit 0, `bun test` 100% pass (0 fallos), 0 comentarios innecesarios en código nuevo, commits Conventional Commits en rama `feat/` sin `git push` |
