import type { CompiledGraph, GraphNode, LayoutMode, TraceSession } from "../../src/graph/types";
import { GraphCanvas } from "./canvas";
import {
  confirmDestructiveAction,
  httpErrorMessage,
  showToast,
} from "./confirmDialog";
import { ImproveDrawer } from "./improve";
import { InspectorDrawer } from "./inspector";

const sessionSelect = document.getElementById("session-select") as HTMLSelectElement;
const deleteSessionBtn = document.getElementById("delete-session-btn") as HTMLButtonElement | null;
const layoutSelect = document.getElementById("layout-select") as HTMLSelectElement;
const livePill = document.getElementById("live-pill") as HTMLElement;
const liveLabel = document.getElementById("live-label") as HTMLElement;
const canvasStage = document.getElementById("canvas-stage") as HTMLElement;
const graphSvg = document.getElementById("graph-svg") as unknown as SVGSVGElement;
const emptyState = document.getElementById("empty-state") as HTMLElement;
const statsBar = document.getElementById("stats-bar") as HTMLElement;
const zoomLabel = document.getElementById("zoom-label") as HTMLElement;
const inspectorEl = document.getElementById("inspector") as HTMLElement;
const improvePanelEl = document.getElementById("improve-panel") as HTMLElement | null;
const improveBtn = document.getElementById("improve-btn") as HTMLButtonElement | null;

let sessions: TraceSession[] = [];
let activeSessionId: string | null = null;
let currentLayout: LayoutMode = "wrapped";
let currentGraph: CompiledGraph | null = null;
let selectedNodeId: string | null = null;
let sessionEventSource: EventSource | null = null;
let sessionStreamSessionId: string | null = null;
let globalEventSource: EventSource | null = null;
let refreshTimer: ReturnType<typeof setTimeout> | null = null;
let refreshPending = false;
let runningTicker: ReturnType<typeof setInterval> | null = null;

const inspector = new InspectorDrawer(
  inspectorEl,
  () => stepSelection(-1),
  () => stepSelection(1),
  () => selectNode(null),
);

const canvas = new GraphCanvas(canvasStage, graphSvg, zoomLabel, (node) => {
  selectNode(node);
});

const improveDrawer = improvePanelEl
  ? new ImproveDrawer(improvePanelEl, {
      getContext: () => ({
        sessionId: activeSessionId,
        workspaceRoot:
          sessions.find((s) => s.id === activeSessionId)?.workspaceRoot ?? "",
      }),
      onHighlightEvents: (eventIds) => canvas.focusEventIds(eventIds),
      onClearHighlights: () => canvas.clearHighlights(),
      onClose: () => {
        improveBtn?.setAttribute("aria-expanded", "false");
      },
    })
  : null;

function selectNode(node: GraphNode | null): void {
  selectedNodeId = node?.id ?? null;
  canvas.setSelectedNode(selectedNodeId);
  if (node && activeSessionId) {
    if (improveDrawer?.opened) {
      improveDrawer.close();
    }
    void inspector.open(activeSessionId, node);
  } else {
    inspector.close();
  }
}

function stepSelection(delta: number): void {
  if (!currentGraph || currentGraph.nodes.length === 0) return;
  const idx = currentGraph.nodes.findIndex((n) => n.id === selectedNodeId);
  const nextIdx =
    idx === -1
      ? 0
      : (idx + delta + currentGraph.nodes.length) % currentGraph.nodes.length;
  selectNode(currentGraph.nodes[nextIdx]);
}

function renderStats(graph: CompiledGraph | null): void {
  if (!graph) {
    statsBar.innerHTML = "No active trace selected";
    return;
  }
  const s = graph.summary;
  const subagents =
    s.subagents > 0
      ? `<span>· ${s.subagents} ${s.subagents === 1 ? "subagent" : "subagents"}</span>`
      : "";
  statsBar.innerHTML =
    `<span>${s.totalNodes} nodes (${s.totalEvents} events)</span>` +
    `<span>· ${s.foldersExplored} explore</span>` +
    `<span>· ${s.filesRead} reads</span>` +
    `<span>· ${s.filesEdited} edits</span>` +
    `<span class="stat-add">+${s.totalAdditions}</span>` +
    `<span class="stat-del">−${s.totalDeletions}</span>` +
    `<span>· ${s.commandsRun} cmds</span>` +
    subagents;
}

function renderSessionOptions(): void {
  sessionSelect.innerHTML = "";
  if (deleteSessionBtn) deleteSessionBtn.disabled = !activeSessionId || sessions.length === 0;
  if (sessions.length === 0) {
    const opt = document.createElement("option");
    opt.value = "";
    opt.textContent = "No trace sessions yet";
    sessionSelect.appendChild(opt);
    return;
  }
  for (const s of sessions) {
    const opt = document.createElement("option");
    opt.value = s.id;
    const dot = s.status === "active" ? "● " : "○ ";
    const isChild = Boolean(s.parentSessionId);
    const prefix = isChild ? "↳ " : "";
    const suffix = isChild ? " [subagent]" : "";
    opt.textContent = `${prefix}${dot}${s.title} (${s.agentName} · ${s.eventCount})${suffix}`;
    if (s.id === activeSessionId) opt.selected = true;
    sessionSelect.appendChild(opt);
  }
}

async function fetchSessions(): Promise<void> {
  const res = await fetch("/api/sessions");
  if (!res.ok) return;
  const data = (await res.json()) as { sessions: TraceSession[] };
  sessions = data.sessions;
  const previousActive = activeSessionId;

  // A deleted (or otherwise vanished) session must not stay active.
  if (activeSessionId && !sessions.some((s) => s.id === activeSessionId)) {
    activeSessionId = null;
  }

  const urlSession = new URLSearchParams(window.location.search).get("session");
  if (!activeSessionId) {
    if (urlSession && sessions.some((s) => s.id === urlSession)) {
      activeSessionId = urlSession;
    } else if (sessions.length > 0) {
      activeSessionId = sessions[0].id;
    }
  }
  if (activeSessionId !== previousActive) {
    selectNode(null);
    if (activeSessionId) {
      const url = new URL(window.location.href);
      url.searchParams.set("session", activeSessionId);
      window.history.replaceState({}, "", url.toString());
      connectSessionStream(activeSessionId);
    } else {
      if (sessionEventSource) {
        sessionEventSource.close();
        sessionEventSource = null;
      }
      sessionStreamSessionId = null;
      const url = new URL(window.location.href);
      url.searchParams.delete("session");
      window.history.replaceState({}, "", url.toString());
    }
  }
  renderSessionOptions();
}

async function loadGraph(autoFit = false): Promise<void> {
  if (!activeSessionId) {
    currentGraph = null;
    canvas.setGraph(null);
    emptyState.classList.remove("hidden");
    renderStats(null);
    return;
  }
  const res = await fetch(
    `/api/sessions/${encodeURIComponent(activeSessionId)}/graph?layout=${currentLayout}`,
  );
  if (!res.ok) return;
  const graph = (await res.json()) as CompiledGraph;
  currentGraph = graph;
  emptyState.classList.toggle("hidden", graph.nodes.length > 0);
  canvas.setGraph(graph, autoFit);
  renderStats(graph);

  const hasRunning = graph.nodes.some((n) => n.state === "running");
  if (hasRunning && !runningTicker) {
    runningTicker = setInterval(() => {
      canvas.updateRunningTimers();
    }, 250);
  } else if (!hasRunning && runningTicker) {
    clearInterval(runningTicker);
    runningTicker = null;
  }

  // Keep selected node drawer in sync if still present
  if (selectedNodeId) {
    const stillThere = graph.nodes.find((n) => n.id === selectedNodeId);
    if (!stillThere) {
      selectNode(null);
    }
  }
}

function scheduleRefresh(): void {
  if (refreshTimer) {
    refreshPending = true;
    return;
  }
  refreshTimer = setTimeout(() => {
    refreshTimer = null;
    void fetchSessions()
      .then(() => loadGraph(false))
      .finally(() => {
        if (refreshPending) {
          refreshPending = false;
          scheduleRefresh();
        }
      });
  }, 110);
}

function connectSessionStream(sessionId: string): void {
  if (sessionEventSource) {
    sessionEventSource.close();
    sessionEventSource = null;
  }
  sessionStreamSessionId = sessionId;
  const es = new EventSource(`/api/sessions/${encodeURIComponent(sessionId)}/stream`);
  es.addEventListener("open", () => {
    livePill.classList.add("connected");
    liveLabel.textContent = "Live";
  });
  es.addEventListener("trace", () => {
    scheduleRefresh();
  });
  es.addEventListener("error", () => {
    livePill.classList.remove("connected");
    liveLabel.textContent = "Reconnecting";
  });
  sessionEventSource = es;
}

function connectGlobalStream(): void {
  if (globalEventSource) {
    globalEventSource.close();
  }
  const es = new EventSource("/api/stream");
  es.addEventListener("open", () => {
    livePill.classList.add("connected");
    liveLabel.textContent = "Live";
  });
  es.addEventListener("session_created", async (ev) => {
    try {
      const parsed = JSON.parse((ev as MessageEvent).data) as { sessionId?: string };
      await fetchSessions();
      if (!activeSessionId && parsed.sessionId) {
        activeSessionId = parsed.sessionId;
        renderSessionOptions();
        connectSessionStream(activeSessionId);
        await loadGraph(true);
      }
    } catch {
      scheduleRefresh();
    }
  });
  es.addEventListener("session_updated", () => scheduleRefresh());
  es.addEventListener("event", () => {
    if (!activeSessionId) {
      scheduleRefresh();
    }
  });
  es.addEventListener("event_deleted", () => scheduleRefresh());
  es.addEventListener("session_deleted", () => scheduleRefresh());
  globalEventSource = es;
}

async function deleteInteraction(sessionId: string, eventId: string): Promise<void> {
  let res: Response;
  try {
    res = await fetch(
      `/api/sessions/${encodeURIComponent(sessionId)}/events/${encodeURIComponent(eventId)}`,
      { method: "DELETE" },
    );
  } catch {
    throw new Error("Couldn't reach the server to delete the interaction.");
  }
  if (!res.ok) {
    throw new Error(await httpErrorMessage(res, "Deleting interaction"));
  }
}

async function refreshAfterEventDeletion(
  loc: { sessionId: string; eventId: string },
  node: GraphNode,
): Promise<void> {
  const deletedIndex = node.eventIds.indexOf(loc.eventId);
  const remaining = node.eventIds.filter((id) => id !== loc.eventId);
  const nextEventId =
    remaining.length > 0
      ? remaining[Math.min(Math.max(deletedIndex, 0), remaining.length - 1)]
      : null;

  await fetchSessions();
  await loadGraph(false);

  if (nextEventId && activeSessionId && currentGraph) {
    const nextNode =
      currentGraph.nodes.find((n) => n.eventIds.includes(nextEventId)) ??
      currentGraph.nodes.find((n) => n.id === node.id);
    if (nextNode) {
      selectedNodeId = nextNode.id;
      canvas.setSelectedNode(nextNode.id);
      await inspector.open(loc.sessionId, nextNode, nextEventId);
      return;
    }
  }

  selectedNodeId = null;
  canvas.setSelectedNode(null);
  inspector.close();
}

function deleteCurrentEvent(): void {
  const loc = inspector.getCurrentEventLocation();
  const node = inspector.getCurrentNode();
  if (!loc || !node) return;

  const index = node.eventIds.indexOf(loc.eventId);
  const position =
    node.eventIds.length > 1 && index >= 0
      ? `Event ${index + 1} of ${node.eventIds.length} · `
      : "";
  const detail = `${position}#${node.stepNumber} · ${node.type}`;

  void confirmDestructiveAction({
    title: "Delete this interaction?",
    description:
      "This removes the logged interaction from the trace. This cannot be undone.",
    detail,
    confirmLabel: "Delete interaction",
    busyLabel: "Deleting…",
    onConfirm: async () => {
      await deleteInteraction(loc.sessionId, loc.eventId);
      inspector.evictEvent(loc.sessionId, loc.eventId);
      showToast("Interaction deleted.", "info");
      await refreshAfterEventDeletion(loc, node);
    },
  });
}

async function deleteSessionRequest(sessionId: string): Promise<void> {
  let res: Response;
  try {
    res = await fetch(`/api/sessions/${encodeURIComponent(sessionId)}`, { method: "DELETE" });
  } catch {
    throw new Error("Couldn't reach the server to delete the session.");
  }
  if (!res.ok) {
    throw new Error(await httpErrorMessage(res, "Deleting session"));
  }
}

function countDescendantSessions(sessionId: string): number {
  let count = 0;
  const seen = new Set<string>([sessionId]);
  const queue = [sessionId];
  while (queue.length > 0) {
    const parentId = queue.shift()!;
    for (const candidate of sessions) {
      if (candidate.parentSessionId === parentId && !seen.has(candidate.id)) {
        seen.add(candidate.id);
        count += 1;
        queue.push(candidate.id);
      }
    }
  }
  return count;
}

function deleteActiveSession(): void {
  if (!activeSessionId) return;
  const sessionId = activeSessionId;
  const session = sessions.find((s) => s.id === sessionId);
  const title = session?.title || "Untitled session";
  const children = countDescendantSessions(sessionId);
  const description =
    children > 0
      ? `Delete "${title}", its ${children} child subagent ${children === 1 ? "session" : "sessions"}, and all interactions? This cannot be undone.`
      : `Delete "${title}" and all interactions? This cannot be undone.`;
  const detail = session
    ? `${session.eventCount} ${session.eventCount === 1 ? "interaction" : "interactions"} · ${session.status}`
    : undefined;

  void confirmDestructiveAction({
    title: "Delete active session?",
    description,
    detail,
    confirmLabel: "Delete session",
    busyLabel: "Deleting…",
    onConfirm: async () => {
      await deleteSessionRequest(sessionId);
      showToast(`Deleted "${title}".`, "info");
      activeSessionId = null;
      selectedNodeId = null;
      inspector.close();
      const url = new URL(window.location.href);
      url.searchParams.delete("session");
      window.history.replaceState({}, "", url.toString());
      await fetchSessions();
      renderSessionOptions();
      if (activeSessionId) {
        const nextUrl = new URL(window.location.href);
        nextUrl.searchParams.set("session", activeSessionId);
        window.history.replaceState({}, "", nextUrl.toString());
        connectSessionStream(activeSessionId);
        await loadGraph(true);
      } else {
        if (sessionEventSource) {
          sessionEventSource.close();
          sessionEventSource = null;
        }
        currentGraph = null;
        canvas.setGraph(null);
        emptyState.classList.remove("hidden");
        renderStats(null);
      }
    },
  });
}

// Toolbar event bindings
sessionSelect.addEventListener("change", async () => {
  activeSessionId = sessionSelect.value || null;
  if (deleteSessionBtn) deleteSessionBtn.disabled = !activeSessionId;
  selectNode(null);
  improveDrawer?.onContextChanged();
  if (activeSessionId) {
    const url = new URL(window.location.href);
    url.searchParams.set("session", activeSessionId);
    window.history.replaceState({}, "", url.toString());
    connectSessionStream(activeSessionId);
    await loadGraph(true);
  }
});

layoutSelect.addEventListener("change", async () => {
  currentLayout = layoutSelect.value as LayoutMode;
  await loadGraph(true);
});

document.getElementById("filter-chips")?.addEventListener("click", (e) => {
  const btn = (e.target as Element).closest<HTMLButtonElement>("[data-filter]");
  if (!btn) return;
  const filter = btn.dataset.filter ?? "all";
  document.querySelectorAll("#filter-chips .chip").forEach((c) => c.classList.remove("active"));
  btn.classList.add("active");
  canvas.setFilter(filter);
});

document.getElementById("zoom-in")?.addEventListener("click", () => canvas.zoomBy(1.2));
document.getElementById("zoom-out")?.addEventListener("click", () => canvas.zoomBy(0.82));
document.getElementById("zoom-fit")?.addEventListener("click", () => canvas.fitToView());

document.getElementById("delete-event-btn")?.addEventListener("click", deleteCurrentEvent);
deleteSessionBtn?.addEventListener("click", deleteActiveSession);

improveBtn?.addEventListener("click", () => {
  if (!improveDrawer) return;
  if (!improveDrawer.opened) {
    selectNode(null);
  }
  improveDrawer.toggle(improveBtn);
  improveBtn.setAttribute("aria-expanded", String(improveDrawer.opened));
});

document.getElementById("export-btn")?.addEventListener("click", () => {
  if (!activeSessionId) return;
  const url = `/api/sessions/${encodeURIComponent(activeSessionId)}/export.excalidraw?layout=${currentLayout}`;
  window.location.href = url;
});

window.addEventListener("keydown", (e) => {
  if (document.querySelector("dialog[open]")) return;
  if (e.target instanceof HTMLInputElement || e.target instanceof HTMLSelectElement) return;
  if (e.key === "Escape") {
    if (improveDrawer?.opened) {
      improveDrawer.close();
    } else {
      selectNode(null);
    }
  } else if (e.key === "ArrowRight" && !improveDrawer?.opened) stepSelection(1);
  else if (e.key === "ArrowLeft" && !improveDrawer?.opened) stepSelection(-1);
  else if (e.key.toLowerCase() === "f") canvas.fitToView();
});

// Boot
async function boot(): Promise<void> {
  connectGlobalStream();
  await fetchSessions();
  if (activeSessionId) {
    if (sessionStreamSessionId !== activeSessionId) connectSessionStream(activeSessionId);
    await loadGraph(true);
  } else {
    emptyState.classList.remove("hidden");
    renderStats(null);
  }
}

void boot();
