# Live Activity

The viewer shows a tool call when it starts and updates the same row and graph node when it finishes (see `ACTIVITY_VIEW.md`). Storage rules are in "Event lifecycle" in `../backend/ARCHITECTURE.md`.

## Node states

- **Running:** amber border, the label `en curso`, and an elapsed-time counter. `main.ts` updates the counter in place while the graph has running nodes, without recompiling it. The pulse animation is disabled with `prefers-reduced-motion`.
- **Interrupted:** the label `interrumpida`. The turn or session ended before the result arrived.
- **Finished:** the normal node, with its status and duration.

The inspector shows the same states as badges. If an agent dies without sending its stop or session-end event, its nodes stay running until the session is closed.

## Streams and refresh

- `/api/sessions/:id/stream` sends `trace` events for the open session. Activity in subagent sessions is also sent to their ancestors.
- `/api/stream` sends session changes for the whole database, including `session_updated` when another process writes to it.
- `scheduleRefresh()` in `web/src/main.ts` waits 110 ms and groups the events that arrive meanwhile. New events do not restart the timer, so a continuous burst cannot delay the refresh indefinitely.

Cloudflare Quick Tunnels do not support SSE. Use the local viewer for live updates.
