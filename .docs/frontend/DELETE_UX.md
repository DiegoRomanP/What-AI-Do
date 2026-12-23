# Frontend Delete UX

Scope: delete controls, confirmation feedback, header consistency, and inspector delete
bugs. The paper/Excalidraw visual language (`--paper`, `--ink`, `--font-sketch`,
`--font-mono`) is preserved.

## Shared components (`web/src/confirmDialog.ts`)

- `confirmDestructiveAction({ title, description, detail?, confirmLabel, busyLabel, onConfirm })`
  builds a native `<dialog class="confirm-dialog">`:
  - keyboard accessible (focus trapped by the browser, `Esc` closes);
  - `confirmLabel`/`busyLabel` with disabled buttons while the request is in flight;
  - HTTP/network errors are surfaced inline in the dialog and/or via toast.
- `showToast(message, variant: "info" | "error")` renders into an `aria-live="polite"`
  `.toast-region` with enter/exit animations.
- `httpErrorMessage(res, action)` produces consistent HTTP error text for delete requests.
- `trashIconSvg()` renders an inline SVG trash icon (`stroke-width: 1.8`) matching the
  brand mark; emoji `🗑` placeholders were removed.

## Sessions page (`web/sessions.html`, `web/src/sessions.ts`)

- Header is split into `.sessions-title-group` (`<h1>Sesiones</h1>` + `#session-count`
  badge) on the left and `#delete-all-btn` (SVG icon) on the right.
- `#delete-all-btn` is disabled when there are no sessions.
- Each `<li>` contains an `<a class="session-row">` plus a `.session-actions` slot
  holding the delete button, so the button never overlays `.session-time`.
- Both single-session delete and **Eliminar todo** use `confirmDestructiveAction()` instead
  of `window.confirm()`. The single-session dialog notes cascading child subagents when
  applicable; **Eliminar todo** states the number of sessions removed.
- `deleteSessionRequest()` and `deleteEverything()` check `res.ok` and catch network
  errors, reporting failures via toast.
- Rows refetch on SSE `session_created`, `session_updated`, `session_deleted`,
  `event_deleted`, and `event` events.

## Viewer & inspector (`web/index.html`, `web/src/main.ts`, `web/src/inspector.ts`)

- `index.html` uses the same inline `<svg class="brand-mark">` as `sessions.html`.
- A compact delete-active-session button sits next to `#session-select` (disabled when no
  session is active); confirmation uses the `<dialog>` flow, and `main.ts` resets the
  active session if it vanishes.
- `#delete-event-btn` uses the inline SVG icon and `aria-label="Eliminar esta interacción"`.
- `InspectorDrawer.evictEvent(sessionId, eventId)` removes a deleted event from
  `eventCache`. After deleting an event inside a multi-event node
  (`eventIds.length > 1`), the graph refreshes and the inspector moves to the next
  available event instead of closing; if the node has no events left, the inspector
  closes cleanly. Errors are shown via toast.

## CSS fixes (`web/styles.css`)

- **Hover-disappear bug fixed**: `.session-list > li` is a flex row (`align-items: stretch`),
  `.session-row` takes `flex: 1; min-width: 0`, and `.session-actions` sits in normal flow.
  `.session-delete` is revealed via `.session-list > li:hover .session-delete` and
  `:focus-within`, so moving the cursor from the row onto the button no longer hides it.
- On touch devices (`@media (hover: none)`) the delete action stays visible with soft
  opacity.
- Added styles for `dialog.confirm-dialog`, `::backdrop`, `.confirm-dialog-*`,
  `.toast-region`, `.toast`, `.toast-error`, `.sessions-title-group`, and `:disabled`
  states for `.danger-btn` and `.icon-btn-danger`.

## Tests

`tests/web.test.ts` asserts on the built `dist/web/` bundle: `<dialog>` is present,
`window.confirm` is absent, `.session-actions`, `.confirm-dialog`, and `.toast-region`
exist, and the corrected `.session-delete` CSS rules are emitted. Rebuild the bundle with
`bun run build:web` before running tests.
