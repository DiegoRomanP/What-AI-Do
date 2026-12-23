import type {
  ActivityTree,
  CompiledGraph,
  GraphNode,
  LayoutMode,
  TraceSession,
} from "../../src/graph/types";
import type { ConcreteHarnessId } from "../../src/harness/types";
import { ActivityView, actionKey, statusLabel, type ActivityFilter } from "./activity";
import { GraphCanvas } from "./canvas";
import {
  confirmDestructiveAction,
  httpErrorMessage,
  showToast,
} from "./confirmDialog";
import { harnessLogo, harnessName } from "./harnessLogo";
import { ImproveDrawer } from "./improve";
import { InspectorDrawer, targetFromNode, type InspectorTarget } from "./inspector";

const sessionSelect = document.getElementById("session-select") as HTMLSelectElement;
const deleteSessionBtn = document.getElementById("delete-session-btn") as HTMLButtonElement | null;
const layoutSelect = document.getElementById("layout-select") as HTMLSelectElement;
const livePill = document.getElementById("live-pill") as HTMLElement;
const liveLabel = document.getElementById("live-label") as HTMLElement;
const canvasStage = document.getElementById("canvas-stage") as HTMLElement;
const graphSvg = document.getElementById("graph-svg") as unknown as SVGSVGElement;
const emptyState = document.getElementById("empty-state") as HTMLElement;
const activityPanel = document.getElementById("activity-panel") as HTMLElement;
const graphControls = document.getElementById("graph-controls") as HTMLElement;
const sessionHeader = document.getElementById("session-header") as HTMLElement;
const viewTabs = [...document.querySelectorAll<HTMLButtonElement>("#view-tabs [data-view]")];
const statsBar = document.getElementById("stats-bar") as HTMLElement;
const zoomLabel = document.getElementById("zoom-label") as HTMLElement;
const inspectorEl = document.getElementById("inspector") as HTMLElement;
const improvePanelEl = document.getElementById("improve-panel") as HTMLElement | null;
const improveBtn = document.getElementById("improve-btn") as HTMLButtonElement | null;

type SessionRow = TraceSession & { harness?: ConcreteHarnessId };
type ViewName = "activity" | "graph";

let sessions: SessionRow[] = [];
let currentView: ViewName = "activity";
let graphNeedsFit = true;
let activeSessionId: string | null = null;
let currentLayout: LayoutMode = "wrapped";
let currentGraph: CompiledGraph | null = null;
let selectedKey: string | null = null;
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
  () => select(null),
);

const canvas = new GraphCanvas(canvasStage, graphSvg, zoomLabel, (node) => {
  select(node && activeSessionId ? targetFor(node) : null);
});

const activityView = new ActivityView(activityPanel, (action) => {
  select({ ...action });
});

const improveDrawer = improvePanelEl
  ? new ImproveDrawer(improvePanelEl, {
      getContext: () => ({
        sessionId: activeSessionId,
        workspaceRoot:
          sessions.find((s) => s.id === activeSessionId)?.workspaceRoot ?? "",
      }),
      onHighlightEvents: (eventIds) => {
        showView("graph");
        return canvas.focusEventIds(eventIds);
      },
      onClearHighlights: () => canvas.clearHighlights(),
      onClose: () => {
        improveBtn?.setAttribute("aria-expanded", "false");
      },
    })
  : null;

function nodeForKey(key: string | null) {
  return currentGraph?.nodes.find((node) =>
    node.eventIds.some((id) => `${node.sessionId ?? activeSessionId}:${id}` === key),
  );
}

function targetFor(node: GraphNode): InspectorTarget {
  const rootId = activeSessionId!;
  const action = activityView.find(`${node.sessionId ?? rootId}:${node.primaryEventId}`);
  return targetFromNode(node, rootId, action);
}

function highlight(key: string | null): void {
  selectedKey = key;
  canvas.setSelectedNode(nodeForKey(key)?.id ?? null);
  activityView.setSelected(key);
}

function select(target: InspectorTarget | null): void {
  highlight(target ? `${target.sessionId}:${target.primaryEventId || target.number}` : null);
  if (target) {
    if (improveDrawer?.opened) improveDrawer.close();
    void inspector.open(target);
  } else {
    inspector.close();
  }
}

function showView(view: ViewName): void {
  currentView = view;
  for (const tab of viewTabs) {
    const selected = tab.dataset.view === view;
    tab.setAttribute("aria-selected", String(selected));
    tab.tabIndex = selected ? 0 : -1;
  }
  activityPanel.classList.toggle("hidden", view !== "activity");
  canvasStage.classList.toggle("hidden", view !== "graph");
  graphControls.classList.toggle("hidden", view !== "graph");
  if (view === "graph" && graphNeedsFit && currentGraph) {
    canvas.fitToView();
    graphNeedsFit = false;
  }
}

function stepSelection(delta: number): void {
  if (currentView === "activity") {
    const action = activityView.step(delta);
    if (action) select({ ...action });
    return;
  }
  const nodes = canvas.visibleNodes();
  if (nodes.length === 0 || !activeSessionId) return;
  const idx = nodes.findIndex((n) => n.id === nodeForKey(selectedKey)?.id);
  const nextIdx = idx === -1 ? 0 : (idx + delta + nodes.length) % nodes.length;
  select(targetFor(nodes[nextIdx]));
}

function renderSessionHeader(): void {
  const session = sessions.find((s) => s.id === activeSessionId);
  if (!session) {
    sessionHeader.replaceChildren();
    return;
  }
  const project = session.workspaceRoot?.split("/").filter(Boolean).pop();
  const name = document.createElement("span");
  name.textContent = [harnessName(session.harness), session.model, project].filter(Boolean).join(" · ");
  const status = document.createElement("span");
  status.className = `session-state status-${session.status}`;
  status.textContent = statusLabel(session.status, session.updatedAt);
  sessionHeader.replaceChildren(harnessLogo(session.harness), name, status);
}

function renderStats(graph: CompiledGraph | null): void {
  if (!graph) {
    statsBar.innerHTML = "Ninguna sesión seleccionada";
    return;
  }
  const s = graph.summary;
  const subagents =
    s.subagents > 0
      ? `<span>· ${s.subagents} ${s.subagents === 1 ? "subagente" : "subagentes"}</span>`
      : "";
  statsBar.innerHTML =
    `<span>${s.totalNodes} nodos (${s.totalEvents} eventos)</span>` +
    `<span>· ${s.foldersExplored} exploraciones</span>` +
    `<span>· ${s.filesRead} lecturas</span>` +
    `<span>· ${s.filesEdited} ediciones</span>` +
    `<span class="stat-add">+${s.totalAdditions}</span>` +
    `<span class="stat-del">−${s.totalDeletions}</span>` +
    `<span>· ${s.commandsRun} comandos</span>` +
    subagents;
}

function renderSessionOptions(): void {
  sessionSelect.innerHTML = "";
  if (deleteSessionBtn) deleteSessionBtn.disabled = !activeSessionId || sessions.length === 0;
  if (sessions.length === 0) {
    const opt = document.createElement("option");
    opt.value = "";
    opt.textContent = "Aún no hay sesiones";
    sessionSelect.appendChild(opt);
    return;
  }
  for (const s of sessions) {
    const opt = document.createElement("option");
    opt.value = s.id;
    const dot = s.status === "active" ? "● " : "○ ";
    const isChild = Boolean(s.parentSessionId);
    const prefix = isChild ? "↳ " : "";
    const suffix = isChild ? " [subagente]" : "";
    opt.textContent = `${prefix}${dot}${s.title} (${s.agentName} · ${s.eventCount})${suffix}`;
    if (s.id === activeSessionId) opt.selected = true;
    sessionSelect.appendChild(opt);
  }
}

async function fetchSessions(): Promise<void> {
  const res = await fetch("/api/sessions");
  if (!res.ok) return;
  const data = (await res.json()) as { sessions: SessionRow[] };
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
    select(null);
    graphNeedsFit = true;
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
  renderSessionHeader();
}

function clearViews(): void {
  currentGraph = null;
  canvas.setGraph(null);
  activityView.setTree(null);
  emptyState.classList.remove("hidden");
  renderStats(null);
  renderSessionHeader();
}

async function loadViews(autoFit = false): Promise<void> {
  const sessionId = activeSessionId;
  if (!sessionId) {
    clearViews();
    return;
  }
  const base = `/api/sessions/${encodeURIComponent(sessionId)}`;
  const [graphRes, activityRes] = await Promise.all([
    fetch(`${base}/graph?layout=${currentLayout}`),
    fetch(`${base}/activity`),
  ]);
  if (!graphRes.ok || !activityRes.ok || sessionId !== activeSessionId) return;
  const graph = (await graphRes.json()) as CompiledGraph;
  const activity = (await activityRes.json()) as ActivityTree;
  currentGraph = graph;
  emptyState.classList.toggle("hidden", graph.nodes.length > 0);
  if (autoFit) graphNeedsFit = true;
  const fit = graphNeedsFit && currentView === "graph";
  canvas.setGraph(graph, fit);
  if (fit) graphNeedsFit = false;
  activityView.setTree(activity);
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

  if (selectedKey && !activityView.find(selectedKey) && !nodeForKey(selectedKey)) {
    select(null);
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
      .then(() => loadViews(false))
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
    liveLabel.textContent = "En vivo";
  });
  es.addEventListener("trace", () => {
    scheduleRefresh();
  });
  es.addEventListener("error", () => {
    livePill.classList.remove("connected");
    liveLabel.textContent = "Reconectando";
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
    liveLabel.textContent = "En vivo";
  });
  es.addEventListener("session_created", async (ev) => {
    try {
      const parsed = JSON.parse((ev as MessageEvent).data) as { sessionId?: string };
      await fetchSessions();
      if (!activeSessionId && parsed.sessionId) {
        activeSessionId = parsed.sessionId;
        renderSessionOptions();
        connectSessionStream(activeSessionId);
        await loadViews(true);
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
    throw new Error("No se pudo contactar con el servidor para eliminar la interacción.");
  }
  if (!res.ok) {
    throw new Error(await httpErrorMessage(res, "Eliminar la interacción"));
  }
}

async function refreshAfterEventDeletion(
  loc: { sessionId: string; eventId: string },
  target: InspectorTarget,
): Promise<void> {
  const deletedIndex = target.eventIds.indexOf(loc.eventId);
  const remaining = target.eventIds.filter((id) => id !== loc.eventId);
  const nextEventId =
    remaining.length > 0
      ? remaining[Math.min(Math.max(deletedIndex, 0), remaining.length - 1)]
      : null;

  await fetchSessions();
  await loadViews(false);

  const node = nextEventId ? nodeForKey(`${loc.sessionId}:${nextEventId}`) : undefined;
  if (node && activeSessionId) {
    highlight(`${loc.sessionId}:${nextEventId}`);
    await inspector.open(targetFor(node), nextEventId!);
    return;
  }
  select(null);
}

function deleteCurrentEvent(): void {
  const loc = inspector.getCurrentEventLocation();
  const target = inspector.getCurrentTarget();
  if (!loc || !target) return;

  const index = target.eventIds.indexOf(loc.eventId);
  const position =
    target.eventIds.length > 1 && index >= 0
      ? `Evento ${index + 1} de ${target.eventIds.length} · `
      : "";

  void confirmDestructiveAction({
    title: "¿Eliminar esta interacción?",
    description:
      "Se quitará esta interacción registrada de la traza. No se puede deshacer.",
    detail: `${position}${target.number ? `#${target.number} · ` : ""}${target.sentence}`,
    confirmLabel: "Eliminar interacción",
    busyLabel: "Eliminando…",
    onConfirm: async () => {
      await deleteInteraction(loc.sessionId, loc.eventId);
      inspector.evictEvent(loc.sessionId, loc.eventId);
      showToast("Interacción eliminada.", "info");
      await refreshAfterEventDeletion(loc, target);
    },
  });
}

async function deleteSessionRequest(sessionId: string): Promise<void> {
  let res: Response;
  try {
    res = await fetch(`/api/sessions/${encodeURIComponent(sessionId)}`, { method: "DELETE" });
  } catch {
    throw new Error("No se pudo contactar con el servidor para eliminar la sesión.");
  }
  if (!res.ok) {
    throw new Error(await httpErrorMessage(res, "Eliminar la sesión"));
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
  const title = session?.title || "Sesión sin título";
  const children = countDescendantSessions(sessionId);
  const description =
    children > 0
      ? `¿Eliminar "${title}", sus ${children} ${children === 1 ? "sesión hija" : "sesiones hijas"} de subagentes y todas las interacciones? No se puede deshacer.`
      : `¿Eliminar "${title}" y todas sus interacciones? No se puede deshacer.`;
  const detail = session
    ? `${session.eventCount} ${session.eventCount === 1 ? "interacción" : "interacciones"} · ${statusLabel(session.status, session.updatedAt)}`
    : undefined;

  void confirmDestructiveAction({
    title: "¿Eliminar la sesión activa?",
    description,
    detail,
    confirmLabel: "Eliminar sesión",
    busyLabel: "Eliminando…",
    onConfirm: async () => {
      await deleteSessionRequest(sessionId);
      showToast(`Se eliminó "${title}".`, "info");
      activeSessionId = null;
      select(null);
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
        await loadViews(true);
      } else {
        if (sessionEventSource) {
          sessionEventSource.close();
          sessionEventSource = null;
        }
        clearViews();
      }
    },
  });
}

// Toolbar event bindings
sessionSelect.addEventListener("change", async () => {
  activeSessionId = sessionSelect.value || null;
  if (deleteSessionBtn) deleteSessionBtn.disabled = !activeSessionId;
  select(null);
  renderSessionHeader();
  improveDrawer?.onContextChanged();
  if (activeSessionId) {
    const url = new URL(window.location.href);
    url.searchParams.set("session", activeSessionId);
    window.history.replaceState({}, "", url.toString());
    connectSessionStream(activeSessionId);
    await loadViews(true);
  }
});

layoutSelect.addEventListener("change", async () => {
  currentLayout = layoutSelect.value as LayoutMode;
  await loadViews(true);
});

document.getElementById("filter-chips")?.addEventListener("click", (e) => {
  const btn = (e.target as Element).closest<HTMLButtonElement>("[data-filter]");
  if (!btn) return;
  const filter = (btn.dataset.filter ?? "all") as ActivityFilter;
  document.querySelectorAll("#filter-chips .chip").forEach((chip) => {
    chip.classList.toggle("active", chip === btn);
    chip.setAttribute("aria-pressed", String(chip === btn));
  });
  canvas.setFilter(filter);
  activityView.setFilter(filter);
});

for (const tab of viewTabs) {
  tab.addEventListener("click", () => showView(tab.dataset.view as ViewName));
  tab.addEventListener("keydown", (e) => {
    const step = e.key === "ArrowRight" ? 1 : e.key === "ArrowLeft" ? -1 : 0;
    if (!step) return;
    e.preventDefault();
    e.stopPropagation();
    const next = viewTabs[(viewTabs.indexOf(tab) + step + viewTabs.length) % viewTabs.length];
    showView(next.dataset.view as ViewName);
    next.focus();
  });
}

document.getElementById("zoom-in")?.addEventListener("click", () => canvas.zoomBy(1.2));
document.getElementById("zoom-out")?.addEventListener("click", () => canvas.zoomBy(0.82));
document.getElementById("zoom-fit")?.addEventListener("click", () => canvas.fitToView());

document.getElementById("delete-event-btn")?.addEventListener("click", deleteCurrentEvent);
deleteSessionBtn?.addEventListener("click", deleteActiveSession);

improveBtn?.addEventListener("click", () => {
  if (!improveDrawer) return;
  if (!improveDrawer.opened) {
    select(null);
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
      select(null);
    }
  } else if (e.key === "ArrowRight" && !improveDrawer?.opened) stepSelection(1);
  else if (e.key === "ArrowLeft" && !improveDrawer?.opened) stepSelection(-1);
  else if (e.key.toLowerCase() === "f" && currentView === "graph") canvas.fitToView();
});

// Boot
async function boot(): Promise<void> {
  connectGlobalStream();
  await fetchSessions();
  if (activeSessionId) {
    if (sessionStreamSessionId !== activeSessionId) connectSessionStream(activeSessionId);
    await loadViews(true);
  } else {
    clearViews();
  }
  setInterval(renderSessionHeader, 30_000);
}

void boot();
