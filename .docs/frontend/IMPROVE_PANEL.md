# Improve Panel

Shown in the UI as **Mejorar**, with the tabs **Hallazgos** and **Propuestas**. The copied agent prompts stay in English.

Implemented in `web/src/improve.ts`, wired into `web/src/main.ts` and `web/src/canvas.ts`.

## Tabs

- **Findings:** fetches `/api/sessions/:id/analysis`, displays metrics and severity-ordered findings. Clicking a finding highlights and frames matching `GraphNode` items by `eventIds`. Includes **Proponer mejora**, which copies a neutral MCP prompt valid in any client.
- **Proposals:** fetches `GET /api/proposals?workspaceRoot=...`, renders status badge, effort, problem, root cause, linked evidence, changes, acceptance criteria, risks, and metric deltas. Supports human **Aprobar**/**Rechazar** actions via `confirmDialog.ts` calling `PATCH /api/proposals/:id`, plus **Copiar prompt de implementación** when approved.

## Accessibility & Sync

- Full keyboard navigation: `Escape` closes and restores focus, `ArrowLeft`/`ArrowRight`/`Home`/`End` move between tabs, `aria-*` roles on tablist/tabpanel.
- Safe DOM rendering via `createElement` and `textContent` (no raw `innerHTML`).
- Refreshes automatically when opened and when the browser window regains focus (supports separate stdio MCP processes).
