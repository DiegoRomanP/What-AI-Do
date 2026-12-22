import type {
  CommandPayload,
  ExplorePayload,
  FileEditPayload,
  FileReadPayload,
  GraphNode,
  SessionEndPayload,
  SessionStartPayload,
  SubagentPayload,
  ThoughtPayload,
  ToolCallPayload,
  TraceEvent,
} from "../../src/graph/types";
import { renderDiffView, type DiffViewMode } from "./diffView";

function escapeHtml(text: string): string {
  return text
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function formatTime(ts: number): string {
  return new Date(ts).toLocaleTimeString([], {
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
  });
}

export class InspectorDrawer {
  private drawerEl: HTMLElement;
  private badgesEl: HTMLElement;
  private titleEl: HTMLElement;
  private metaEl: HTMLElement;
  private tabsEl: HTMLElement;
  private bodyEl: HTMLElement;

  private diffMode: DiffViewMode = "unified";
  private currentSessionId: string | null = null;
  private currentNode: GraphNode | null = null;
  private currentEventId: string | null = null;
  private eventCache = new Map<string, TraceEvent>();

  constructor(
    drawerEl: HTMLElement,
    onPrev: () => void,
    onNext: () => void,
    onClose: () => void,
  ) {
    this.drawerEl = drawerEl;
    this.badgesEl = drawerEl.querySelector("#inspector-badges")!;
    this.titleEl = drawerEl.querySelector("#inspector-title")!;
    this.metaEl = drawerEl.querySelector("#inspector-meta")!;
    this.tabsEl = drawerEl.querySelector("#inspector-tabs")!;
    this.bodyEl = drawerEl.querySelector("#inspector-body")!;

    drawerEl.querySelector("#prev-node-btn")?.addEventListener("click", onPrev);
    drawerEl.querySelector("#next-node-btn")?.addEventListener("click", onNext);
    drawerEl.querySelector("#close-inspector-btn")?.addEventListener("click", onClose);
  }

  close(): void {
    this.currentNode = null;
    this.currentEventId = null;
    this.drawerEl.classList.add("hidden");
  }

  /** Session + event id currently shown, so the viewer can delete the open interaction. */
  getCurrentEventLocation(): { sessionId: string; eventId: string } | null {
    if (!this.currentSessionId || !this.currentEventId) return null;
    const owningSessionId = this.currentNode?.sessionId ?? this.currentSessionId;
    return { sessionId: owningSessionId, eventId: this.currentEventId };
  }

  getCurrentNode(): GraphNode | null {
    return this.currentNode;
  }

  evictEvent(sessionId: string, eventId: string): void {
    this.eventCache.delete(`${sessionId}:${eventId}`);
  }

  async open(sessionId: string, node: GraphNode, eventId?: string): Promise<void> {
    const initialEventId =
      eventId && node.eventIds.includes(eventId) ? eventId : node.primaryEventId;
    this.currentSessionId = sessionId;
    this.currentNode = node;
    this.currentEventId = initialEventId;
    this.drawerEl.classList.remove("hidden");

    this.renderHeader(node);
    this.renderTabs(node);
    await this.loadAndRenderEvent(sessionId, initialEventId, node);
  }

  private renderHeader(node: GraphNode): void {
    const badges: string[] = [
      `<span class="badge">#${node.stepNumber}</span>`,
      `<span class="badge type-${escapeHtml(node.type)}">${escapeHtml(node.type)}</span>`,
      `<span class="badge">${escapeHtml(node.source)}</span>`,
    ];
    if (node.state === "running") {
      badges.push(`<span class="badge state-running">en ejecución</span>`);
    } else if (node.state === "interrupted") {
      badges.push(`<span class="badge state-interrupted">interrupted</span>`);
    }
    if (node.status === "error") {
      badges.push(`<span class="badge status-error">error</span>`);
    }
    if (node.agentName) {
      badges.push(`<span class="badge agent-badge">agent: ${escapeHtml(node.agentName)}</span>`);
    }
    this.badgesEl.innerHTML = badges.join("");
    this.titleEl.textContent = node.filePath ?? node.title;

    const metaParts = [formatTime(node.timestamp)];
    if (node.durationMs !== undefined) {
      metaParts.push(`${node.durationMs} ms`);
    }
    if (node.turnIndex !== undefined) {
      metaParts.push(`turn ${node.turnIndex}`);
    }
    this.metaEl.textContent = metaParts.join(" · ");
  }

  private renderTabs(node: GraphNode): void {
    if (node.eventIds.length <= 1) {
      this.tabsEl.classList.add("hidden");
      this.tabsEl.innerHTML = "";
      return;
    }

    this.tabsEl.classList.remove("hidden");
    this.tabsEl.innerHTML = node.eventIds
      .map(
        (eid, idx) =>
          `<button type="button" class="tab-btn ${eid === this.currentEventId ? "active" : ""}" data-eid="${escapeHtml(eid)}">Event ${idx + 1}</button>`,
      )
      .join("");

    this.tabsEl.querySelectorAll<HTMLButtonElement>("[data-eid]").forEach((btn) => {
      btn.addEventListener("click", async () => {
        const eid = btn.dataset.eid;
        if (!eid || !this.currentSessionId || !this.currentNode) return;
        this.currentEventId = eid;
        this.renderTabs(this.currentNode);
        await this.loadAndRenderEvent(this.currentSessionId, eid, this.currentNode);
      });
    });
  }

  private async loadAndRenderEvent(
    sessionId: string,
    eventId: string,
    node: GraphNode | null = this.currentNode,
  ): Promise<void> {
    const owningSessionId = node?.sessionId ?? sessionId;
    const cacheKey = `${owningSessionId}:${eventId}`;
    let event = this.eventCache.get(cacheKey);
    if (!event) {
      this.bodyEl.innerHTML = `<div class="detail-card"><p class="thought-prose">Loading details…</p></div>`;
      const res = await fetch(
        `/api/sessions/${encodeURIComponent(owningSessionId)}/events/${encodeURIComponent(eventId)}`,
      );
      if (!res.ok) {
        this.bodyEl.innerHTML = `<div class="diff-notice">Failed to load event details (${res.status}).</div>`;
        return;
      }
      event = (await res.json()) as TraceEvent;
      this.eventCache.set(cacheKey, event);
    }

    if (this.currentEventId !== eventId) return;
    this.renderEventBody(event);
  }

  private renderEventBody(event: TraceEvent): void {
    this.bodyEl.innerHTML = "";

    switch (event.type) {
      case "file_edit": {
        const payload = event.payload as FileEditPayload;
        const container = document.createElement("div");
        this.bodyEl.appendChild(container);
        const rerender = (nextMode: DiffViewMode) => {
          this.diffMode = nextMode;
          renderDiffView(container, payload, this.diffMode, rerender);
        };
        renderDiffView(container, payload, this.diffMode, rerender);
        return;
      }

      case "thought": {
        const payload = event.payload as ThoughtPayload;
        this.bodyEl.innerHTML =
          `<p class="section-heading">Summary</p>` +
          `<div class="detail-card"><p class="thought-prose"><strong>${escapeHtml(payload.summary)}</strong></p></div>` +
          `<p class="section-heading">Reasoning Detail</p>` +
          `<div class="detail-card"><p class="thought-prose">${escapeHtml(payload.detail)}</p></div>`;
        return;
      }

      case "explore": {
        const payload = event.payload as ExplorePayload;
        const entriesHtml =
          payload.entries.length > 0
            ? `<ul class="entry-list">${payload.entries.map((e) => `<li>${escapeHtml(e)}</li>`).join("")}</ul>`
            : `<p class="thought-prose">No matching entries returned.</p>`;
        this.bodyEl.innerHTML =
          `<p class="section-heading">Exploration Target</p>` +
          `<div class="detail-card"><p class="thought-prose"><code>${escapeHtml(payload.action)}</code> in <code>${escapeHtml(payload.path)}</code>${payload.pattern ? ` · pattern <code>${escapeHtml(payload.pattern)}</code>` : ""}</p></div>` +
          `<p class="section-heading">Entries (${payload.totalCount ?? payload.entries.length})</p>` +
          `<div class="detail-card">${entriesHtml}</div>`;
        return;
      }

      case "file_read": {
        const payload = event.payload as FileReadPayload;
        const range =
          payload.lineStart && payload.lineEnd
            ? `Lines ${payload.lineStart}–${payload.lineEnd}`
            : payload.lineStart
              ? `From line ${payload.lineStart}`
              : "Full file read";
        const notice = payload.redacted
          ? `<div class="diff-notice">Sensitive file path — content preview omitted.</div>`
          : "";
        const preview = payload.preview
          ? `<p class="section-heading">Preview</p><pre class="code-block">${escapeHtml(payload.preview)}</pre>`
          : "";
        this.bodyEl.innerHTML =
          `${notice}` +
          `<p class="section-heading">File Read</p>` +
          `<div class="detail-card"><p class="thought-prose"><code>${escapeHtml(payload.path)}</code> · ${escapeHtml(range)}</p></div>` +
          `${preview}`;
        return;
      }

      case "command": {
        const payload = event.payload as CommandPayload;
        const stdoutBlock = payload.stdout
          ? `<p class="section-heading">Stdout</p><pre class="code-block">${escapeHtml(payload.stdout)}</pre>`
          : "";
        const stderrBlock = payload.stderr
          ? `<p class="section-heading">Stderr</p><pre class="code-block">${escapeHtml(payload.stderr)}</pre>`
          : "";
        this.bodyEl.innerHTML =
          `<p class="section-heading">Command</p>` +
          `<pre class="code-block">$ ${escapeHtml(payload.command)}</pre>` +
          `<div class="detail-card" style="margin-top:12px"><p class="thought-prose">Exit code: <strong>${payload.exitCode ?? "unknown"}</strong>${payload.cwd ? ` · cwd: <code>${escapeHtml(payload.cwd)}</code>` : ""}</p></div>` +
          `${stdoutBlock}${stderrBlock}`;
        return;
      }

      case "tool_call": {
        const payload = event.payload as ToolCallPayload;
        const argsStr =
          payload.args !== undefined ? JSON.stringify(payload.args, null, 2) : "{}";
        this.bodyEl.innerHTML =
          `<p class="section-heading">Tool Arguments</p>` +
          `<pre class="code-block">${escapeHtml(argsStr)}</pre>` +
          (payload.resultPreview
            ? `<p class="section-heading" style="margin-top:14px">Result Preview</p><pre class="code-block">${escapeHtml(payload.resultPreview)}</pre>`
            : "");
        return;
      }

      case "session_start": {
        const payload = event.payload as SessionStartPayload;
        this.bodyEl.innerHTML =
          `<p class="section-heading">Session Info</p>` +
          `<div class="detail-card"><p class="thought-prose">` +
          `<strong>${escapeHtml(payload.title)}</strong>\n` +
          `Agent: ${escapeHtml(payload.agentName)}${payload.model ? ` (${escapeHtml(payload.model)})` : ""}\n` +
          (payload.workspaceRoot ? `Workspace: ${escapeHtml(payload.workspaceRoot)}\n` : "") +
          (payload.prompt ? `\nPrompt:\n${escapeHtml(payload.prompt)}` : "") +
          `</p></div>`;
        return;
      }

      case "subagent": {
        const payload = event.payload as SubagentPayload;
        const launchInfo =
          `<div><strong>Run ID:</strong> ${payload.runId ? `<code>${escapeHtml(payload.runId)}</code>` : "—"}</div>` +
          `<div><strong>Child session:</strong> ${payload.childSessionId ? `<code>${escapeHtml(payload.childSessionId)}</code>` : "not linked yet"}</div>` +
          (event.toolCallId
            ? `<div><strong>Launch tool call:</strong> <code>${escapeHtml(event.toolCallId)}</code></div>`
            : "");
        this.bodyEl.innerHTML =
          `<p class="section-heading">Subagent</p>` +
          `<div class="detail-card"><div class="thought-prose">` +
          `<div><strong>Agent:</strong> ${escapeHtml(payload.agentName)}</div>` +
          `<div><strong>Status:</strong> ${escapeHtml(payload.status)}</div>` +
          `</div></div>` +
          `<p class="section-heading">Task</p>` +
          `<div class="detail-card"><p class="thought-prose">${escapeHtml(payload.task || "No task description")}</p></div>` +
          `<p class="section-heading">Launch Info</p><div class="detail-card"><div class="thought-prose">${launchInfo}</div></div>` +
          (payload.prompt
            ? `<p class="section-heading">Prompt</p><pre class="code-block">${escapeHtml(payload.prompt)}</pre>`
            : "") +
          (payload.summary
            ? `<p class="section-heading">Summary</p><div class="detail-card"><p class="thought-prose">${escapeHtml(payload.summary)}</p></div>`
            : "");
        return;
      }

      case "session_end": {
        const payload = event.payload as SessionEndPayload;
        this.bodyEl.innerHTML =
          `<p class="section-heading">Session Completed</p>` +
          `<div class="detail-card"><p class="thought-prose">` +
          `Status: <strong>${escapeHtml(payload.status)}</strong>` +
          (payload.summary ? `\n\n${escapeHtml(payload.summary)}` : "") +
          `</p></div>`;
      }
    }
  }
}
