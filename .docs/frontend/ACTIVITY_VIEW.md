# Activity View

The viewer (`web/index.html`) opens on **Actividad**, a numbered timeline of what the agent did. **Grafo** is the second tab. The UI is in Spanish; technical names stay in English.

## Data

`GET /api/sessions/:id/activity` returns an `ActivityTree`, built by `compileActivity` (`src/graph/activity.ts`) from the session and all its descendants (`TraceStore.getSessionTree`). `/graph` and the Excalidraw export read the same tree, so numbers and sentences match across views.

`src/graph/describe.ts` turns each event into `{ category, sentence, outcome }`, in this order:

1. The agent's own text (`description` in Claude, `toolSummary` in Antigravity), passed through `redactSecrets`.
2. A rule by command type: tests, build, git, install, search. Prefixes such as `cd … &&` are skipped.
3. The trimmed command.

Intent is never invented. MCP calls read as `Usó <server>: <tool>`.

## Timeline (`web/src/activity.ts`)

- Actions are grouped by user request (`Petición: «…»`). Each row has number, sentence, result, and duration.
- Three or more consecutive successful exploration actions collapse into one row (`2–6 Exploró 5 archivos de src/`) and keep their numbers.
- A subagent row expands into its **Encargo**, nested actions (`8.1`, `8.2.1`), and **Resultado**. Actions whose time ranges overlap show `en paralelo con 8`.
- Filters: Todo, Explorar, Editar, Ejecutar, Verificar, Delegar. They apply to both tabs.
- Selecting a row opens the inspector: what it did, the result, and a collapsed **Detalle técnico**.
- An `active` session with no events for 5 minutes shows as **Inactiva**. Only the presentation changes.

## Graph (`web/src/canvas.ts`)

A folded subagent frame hides its actions and nested frames, and the frames below move up. Fit and arrow-key navigation use only what is visible.

## Harness logos (`web/src/harnessLogo.ts`)

The logo comes from the event source, not the model, so a subagent can differ from its parent. Unknown sources get a neutral icon. The SVGs in `web/assets/harness/` come from `@lobehub/icons-static-svg` (see `NOTICE.md`).

## Accessibility

- Rows and toggles are buttons; toggles carry `aria-expanded`.
- The view tabs follow the APG tabs pattern (arrow keys, `Home`, `End`).
- Focus, scroll position, and open requests are kept across live refreshes.
- At 720 px or less, the inspector and the **Mejorar** panel cover the screen.

## Limits

- Sessions stored before this view have no agent sentences and no subagent links; command rules still apply to them.
- Identical consecutive requests are stored once.
