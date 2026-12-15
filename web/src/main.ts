import type { CompiledGraph, GraphNode, LayoutMode, TraceSession } from "../../src/graph/types";
import { GraphCanvas } from "./canvas";
import { InspectorDrawer } from "./inspector";

const sessionSelect = document.getElementById("session-select") as HTMLSelectElement;
const layoutSelect = document.getElementById("layout-select") as HTMLSelectElement;
const livePill = document.getElementById("live-pill") as HTMLElement;
const liveLabel = document.getElementById("live-label") as HTMLElement;
const canvasStage = document.getElementById("canvas-stage") as HTMLElement;
const graphSvg = document.getElementById("graph-svg") as unknown as SVGSVGElement;
const emptyState = document.getElementById("empty-state") as HTMLElement;
const statsBar = document.getElementById("stats-bar") as HTMLElement;
const zoomLabel = document.getElementById("zoom-label") as HTMLElement;
const inspectorEl = document.getElementById("inspector") as HTMLElement;

let sessions: TraceSession[] = [];
let activeSessionId: string | null = null;
let currentLayout: LayoutMode = "wrapped";
let currentGraph: CompiledGraph | null = null;
let selectedNodeId: string | null = null;
let sessionEventSource: EventSource | null = null;
let globalEventSource: EventSource | null = null;
let refreshTimer: ReturnType<typeof setTimeout> | null = null;

const inspector = new InspectorDrawer(
  inspectorEl,
  () => stepSelection(-1),
  () => stepSelection(1),
  () => selectNode(null),
);

const canvas = new GraphCanvas(canvasStage, graphSvg, zoomLabel, (node) => {
  selectNode(node);
});

function selectNode(node: GraphNode | null): void {
  selectedNodeId = node?.id ?? null;
  canvas.setSelectedNode(selectedNodeId);
  if (node && activeSessionId) {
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

  // Keep selected node drawer in sync if still present
  if (selectedNodeId) {
    const stillThere = graph.nodes.find((n) => n.id === selectedNodeId);
    if (!stillThere) {
      selectNode(null);
    }
  }
}

function scheduleRefresh(): void {
  if (refreshTimer) clearTimeout(refreshTimer);
  refreshTimer = setTimeout(() => {
    void fetchSessions().then(() => loadGraph(false));
  }, 110);
}

function connectSessionStream(sessionId: string): void {
  if (sessionEventSource) {
    sessionEventSource.close();
    sessionEventSource = null;
  }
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

function deleteCurrentEvent(): void {
  const loc = inspector.getCurrentEventLocation();
  if (!loc) return;
  if (!window.confirm("Delete this logged interaction? This cannot be undone.")) return;
  const url = `/api/sessions/${encodeURIComponent(loc.sessionId)}/events/${encodeURIComponent(loc.eventId)}`;
  void fetch(url, { method: "DELETE" }).then((res) => {
    if (!res.ok) return;
    inspector.close();
    scheduleRefresh();
  });
}

// Toolbar event bindings
sessionSelect.addEventListener("change", async () => {
  activeSessionId = sessionSelect.value || null;
  selectNode(null);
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

document.getElementById("export-btn")?.addEventListener("click", () => {
  if (!activeSessionId) return;
  const url = `/api/sessions/${encodeURIComponent(activeSessionId)}/export.excalidraw?layout=${currentLayout}`;
  window.location.href = url;
});

window.addEventListener("keydown", (e) => {
  if (e.target instanceof HTMLInputElement || e.target instanceof HTMLSelectElement) return;
  if (e.key === "Escape") selectNode(null);
  else if (e.key === "ArrowRight") stepSelection(1);
  else if (e.key === "ArrowLeft") stepSelection(-1);
  else if (e.key.toLowerCase() === "f") canvas.fitToView();
});

// Boot
async function boot(): Promise<void> {
  connectGlobalStream();
  await fetchSessions();
  if (activeSessionId) {
    connectSessionStream(activeSessionId);
    await loadGraph(true);
  } else {
    emptyState.classList.remove("hidden");
    renderStats(null);
  }
}

void boot();
