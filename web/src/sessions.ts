import type { SessionStatus, TraceSession } from "../../src/graph/types";
import {
  confirmDestructiveAction,
  httpErrorMessage,
  showToast,
  trashIconSvg,
} from "./confirmDialog";

const list = document.getElementById("session-list") as HTMLOListElement;
const countEl = document.getElementById("session-count") as HTMLElement;
const emptyEl = document.getElementById("sessions-empty") as HTMLElement;
const errorEl = document.getElementById("sessions-error") as HTMLElement;
const livePill = document.getElementById("live-pill") as HTMLElement;
const liveLabel = document.getElementById("live-label") as HTMLElement;
const deleteAllBtn = document.getElementById("delete-all-btn") as HTMLButtonElement | null;

async function deleteSessionRequest(id: string): Promise<void> {
  let res: Response;
  try {
    res = await fetch(`/api/sessions/${encodeURIComponent(id)}`, { method: "DELETE" });
  } catch {
    throw new Error("Couldn't reach the server to delete the session.");
  }
  if (!res.ok) {
    throw new Error(await httpErrorMessage(res, "Deleting session"));
  }
}

function countDescendantSessions(id: string): number {
  let count = 0;
  const seen = new Set<string>([id]);
  const queue = [id];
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

function deleteRowRequest(id: string, title: string): void {
  const children = countDescendantSessions(id);
  const description =
    children > 0
      ? `Delete "${title}", its ${children} child subagent ${children === 1 ? "session" : "sessions"}, and all interactions? This cannot be undone.`
      : `Delete "${title}" and all interactions? This cannot be undone.`;
  void confirmDestructiveAction({
    title: "Delete session?",
    description,
    confirmLabel: "Delete session",
    busyLabel: "Deleting…",
    onConfirm: async () => {
      await deleteSessionRequest(id);
      showToast(`Deleted "${title}".`, "info");
      await load();
    },
  });
}

async function deleteAllSessionsRequest(): Promise<void> {
  let res: Response;
  try {
    res = await fetch("/api/sessions?confirm=all", { method: "DELETE" });
  } catch {
    throw new Error("Couldn't reach the server to delete sessions.");
  }
  if (!res.ok) {
    throw new Error(await httpErrorMessage(res, "Deleting all sessions"));
  }
}

function deleteEverything(): void {
  if (sessions.length === 0) return;
  const total = sessions.length;
  void confirmDestructiveAction({
    title: "Delete all sessions?",
    description: `Delete all ${total} ${total === 1 ? "session" : "sessions"} and every stored interaction? This cannot be undone.`,
    confirmLabel: "Delete all",
    busyLabel: "Deleting…",
    onConfirm: async () => {
      await deleteAllSessionsRequest();
      showToast(`Deleted ${total} ${total === 1 ? "session" : "sessions"}.`, "info");
      await load();
    },
  });
}

deleteAllBtn?.addEventListener("click", deleteEverything);

const STATUS_LABEL: Record<SessionStatus, string> = {
  active: "Live",
  completed: "Completed",
  failed: "Failed",
  stopped: "Stopped",
};

const relative = new Intl.RelativeTimeFormat("en", { numeric: "auto" });
const absolute = new Intl.DateTimeFormat("en", { dateStyle: "medium", timeStyle: "short" });

let sessions: TraceSession[] = [];

function timeAgo(ts: number, now = Date.now()): string {
  const seconds = Math.round((ts - now) / 1000);
  if (Math.abs(seconds) < 45) return "just now";
  const minutes = Math.round(seconds / 60);
  if (Math.abs(minutes) < 60) return relative.format(minutes, "minute");
  const hours = Math.round(minutes / 60);
  if (Math.abs(hours) < 24) return relative.format(hours, "hour");
  return relative.format(Math.round(hours / 24), "day");
}

function el<K extends keyof HTMLElementTagNameMap>(tag: K, className: string, text?: string) {
  const node = document.createElement(tag);
  node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

function renderRow(s: TraceSession, depth = 0): HTMLLIElement {
  const isChild = Boolean(s.parentSessionId);
  const sessionTitle = s.title || "Untitled session";
  const li = document.createElement("li");
  if (isChild) {
    li.classList.add("session-child");
    li.style.setProperty("--session-depth", String(depth));
  }
  const link = el("a", `session-row status-${s.status}`);
  link.href = `/?session=${encodeURIComponent(s.id)}`;

  const status = el("span", "session-status");
  status.append(el("span", "status-dot"), STATUS_LABEL[s.status] ?? s.status);

  const main = el("span", "session-main");
  const title = el("span", "session-title");
  if (isChild) {
    const arrow = el("span", "session-child-arrow", "↳ ");
    arrow.setAttribute("aria-hidden", "true");
    title.append(arrow, sessionTitle);
  } else {
    title.textContent = sessionTitle;
  }
  main.append(title);
  const meta = el("span", "session-meta");
  meta.append(el("span", "", [s.agentName, s.model].filter(Boolean).join(" · ")));
  if (isChild) {
    meta.append(el("span", "session-subagent-badge", "subagent"));
  }
  if (s.workspaceRoot) {
    // LRM marks keep leading "/" in place inside the rtl (start-truncating) box.
    const path = el("span", "session-path", `\u200E${s.workspaceRoot}\u200E`);
    path.title = s.workspaceRoot;
    meta.append(path);
  }
  main.append(meta);

  const stats = el("span", "session-stats");
  stats.append(
    el("span", "", `${s.eventCount} ${s.eventCount === 1 ? "step" : "steps"}`),
    el("span", "", `${s.filesEdited} ${s.filesEdited === 1 ? "file" : "files"} edited`),
    el("span", "stat-add", `+${s.totalAdditions}`),
    el("span", "stat-del", `−${s.totalDeletions}`),
  );

  const time = el("time", "session-time", timeAgo(s.updatedAt));
  time.dateTime = new Date(s.updatedAt).toISOString();
  time.title = absolute.format(s.updatedAt);
  time.dataset.sessionId = s.id;

  link.append(status, main, stats, time);

  const deleteBtn = document.createElement("button");
  deleteBtn.type = "button";
  deleteBtn.className = "session-delete";
  deleteBtn.innerHTML = trashIconSvg();
  deleteBtn.title = `Delete "${sessionTitle}" and all its interactions`;
  deleteBtn.setAttribute("aria-label", `Delete "${sessionTitle}"`);
  deleteBtn.addEventListener("click", (ev) => {
    ev.preventDefault();
    deleteRowRequest(s.id, sessionTitle);
  });

  const actions = el("span", "session-actions");
  actions.append(deleteBtn);

  li.append(link, actions);
  return li;
}

function orderHierarchical(all: TraceSession[]): Array<{ session: TraceSession; depth: number }> {
  const knownIds = new Set(all.map((s) => s.id));
  const childrenByParent = new Map<string, TraceSession[]>();
  const roots: TraceSession[] = [];

  for (const s of all) {
    if (s.parentSessionId && knownIds.has(s.parentSessionId)) {
      const children = childrenByParent.get(s.parentSessionId) ?? [];
      children.push(s);
      childrenByParent.set(s.parentSessionId, children);
    } else {
      roots.push(s);
    }
  }

  const ordered: Array<{ session: TraceSession; depth: number }> = [];
  const visited = new Set<string>();
  const visit = (s: TraceSession, depth: number): void => {
    if (visited.has(s.id)) return;
    visited.add(s.id);
    ordered.push({ session: s, depth });
    for (const child of childrenByParent.get(s.id) ?? []) {
      visit(child, depth + 1);
    }
  };

  for (const root of roots) visit(root, 0);
  for (const s of all) {
    if (!visited.has(s.id)) visit(s, 0);
  }
  return ordered;
}

function render(): void {
  list.removeAttribute("aria-busy");
  list.replaceChildren(
    ...orderHierarchical(sessions).map(({ session, depth }) => renderRow(session, depth)),
  );
  emptyEl.classList.toggle("hidden", sessions.length > 0);
  if (deleteAllBtn) deleteAllBtn.disabled = sessions.length === 0;
  const live = sessions.filter((s) => s.status === "active").length;
  countEl.textContent =
    sessions.length === 0
      ? ""
      : `${sessions.length} ${sessions.length === 1 ? "session" : "sessions"}` +
        (live > 0 ? ` · ${live} live` : "");
}

async function load(): Promise<void> {
  try {
    const res = await fetch("/api/sessions");
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    sessions = ((await res.json()) as { sessions: TraceSession[] }).sessions;
    errorEl.classList.add("hidden");
    render();
  } catch {
    list.removeAttribute("aria-busy");
    if (sessions.length === 0) list.replaceChildren();
    errorEl.classList.remove("hidden");
  }
}

let refreshTimer: ReturnType<typeof setTimeout> | null = null;
function scheduleLoad(): void {
  if (refreshTimer) return;
  // Coalesce bursts of trace events into one refetch.
  refreshTimer = setTimeout(() => {
    refreshTimer = null;
    void load();
  }, 400);
}

function connect(): void {
  const es = new EventSource("/api/stream");
  es.addEventListener("open", () => {
    livePill.classList.add("connected");
    liveLabel.textContent = "Live";
  });
  es.addEventListener("error", () => {
    livePill.classList.remove("connected");
    liveLabel.textContent = "Reconnecting";
  });
  for (const type of ["session_created", "session_updated", "session_deleted", "event_deleted", "event"]) {
    es.addEventListener(type, scheduleLoad);
  }
}

document.getElementById("retry-btn")?.addEventListener("click", () => void load());
// Relative timestamps go stale without new events; update them in place so
// keyboard focus inside the list is preserved.
setInterval(() => {
  if (sessions.length === 0) return;
  for (const s of sessions) {
    const timeEl = list.querySelector<HTMLTimeElement>(
      `time.session-time[data-session-id="${CSS.escape(s.id)}"]`,
    );
    if (timeEl) timeEl.textContent = timeAgo(s.updatedAt);
  }
}, 30_000);

connect();
void load();
