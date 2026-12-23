import type {
  ActivityAction,
  ActivityCategory,
  ActivityStatus,
  ActivitySubagent,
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
import type { ConcreteHarnessId } from "../../src/harness/types";
import { CATEGORY_LABEL, formatDuration, outcomeText } from "./activity";
import { renderDiffView, type DiffViewMode } from "./diffView";
import { harnessLogo, harnessName } from "./harnessLogo";

function escapeHtml(text: string): string {
  return text
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function formatTime(ts: number): string {
  return new Date(ts).toLocaleTimeString("es", {
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
  });
}

export interface InspectorTarget {
  number: string;
  sessionId: string;
  eventIds: string[];
  primaryEventId: string;
  sentence: string;
  category?: ActivityCategory;
  outcome?: string;
  harness?: ConcreteHarnessId;
  timestamp: number;
  durationMs?: number;
  status: ActivityStatus;
  subagent?: ActivitySubagent;
}

export function targetFromNode(node: GraphNode, rootSessionId: string, action?: ActivityAction): InspectorTarget {
  return {
    subagent: action?.subagent,
    number: node.number ?? "",
    sessionId: node.sessionId ?? rootSessionId,
    eventIds: node.eventIds,
    primaryEventId: node.primaryEventId,
    sentence: node.title,
    category: node.category,
    harness: node.harness,
    timestamp: node.timestamp,
    durationMs: node.durationMs,
    status: node.state ?? node.status ?? "ok",
  };
}

const STATUS_TEXT: Record<ActivityStatus, string> = {
  ok: "Terminó correctamente",
  error: "Falló",
  running: "En curso",
  interrupted: "Interrumpida",
};

export class InspectorDrawer {
  private drawerEl: HTMLElement;
  private badgesEl: HTMLElement;
  private titleEl: HTMLElement;
  private metaEl: HTMLElement;
  private tabsEl: HTMLElement;
  private bodyEl: HTMLElement;

  private diffMode: DiffViewMode = "unified";
  private current: InspectorTarget | null = null;
  private currentEventId: string | null = null;
  private detailOpen = false;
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
    this.current = null;
    this.currentEventId = null;
    this.drawerEl.classList.add("hidden");
  }

  /** Session + event id currently shown, so the viewer can delete the open interaction. */
  getCurrentEventLocation(): { sessionId: string; eventId: string } | null {
    if (!this.current || !this.currentEventId) return null;
    return { sessionId: this.current.sessionId, eventId: this.currentEventId };
  }

  getCurrentTarget(): InspectorTarget | null {
    return this.current;
  }

  evictEvent(sessionId: string, eventId: string): void {
    this.eventCache.delete(`${sessionId}:${eventId}`);
  }

  async open(target: InspectorTarget, eventId?: string): Promise<void> {
    const initialEventId =
      eventId && target.eventIds.includes(eventId) ? eventId : target.primaryEventId;
    this.current = target;
    this.currentEventId = initialEventId;
    this.drawerEl.classList.remove("hidden");

    this.renderHeader(target);
    this.renderTabs(target);
    await this.loadAndRenderEvent(target, initialEventId);
  }

  private renderHeader(target: InspectorTarget): void {
    const badge = (text: string, extra = ""): HTMLSpanElement => {
      const span = document.createElement("span");
      span.className = `badge ${extra}`.trim();
      span.textContent = text;
      return span;
    };
    const harness = badge(harnessName(target.harness), "harness-badge");
    harness.prepend(harnessLogo(target.harness));
    this.badgesEl.replaceChildren(
      ...(target.number ? [badge(`#${target.number}`)] : []),
      harness,
      ...(target.category ? [badge(CATEGORY_LABEL[target.category])] : []),
      ...(target.status !== "ok" ? [badge(STATUS_TEXT[target.status], `status-${target.status}`)] : []),
    );
    this.titleEl.textContent = target.sentence;

    const metaParts = [formatTime(target.timestamp)];
    if (target.durationMs !== undefined) metaParts.push(formatDuration(target.durationMs));
    this.metaEl.textContent = metaParts.join(" · ");
  }

  private renderTabs(target: InspectorTarget): void {
    if (target.eventIds.length <= 1) {
      this.tabsEl.classList.add("hidden");
      this.tabsEl.innerHTML = "";
      return;
    }

    this.tabsEl.classList.remove("hidden");
    this.tabsEl.innerHTML = target.eventIds
      .map(
        (eid, idx) =>
          `<button type="button" class="tab-btn ${eid === this.currentEventId ? "active" : ""}" data-eid="${escapeHtml(eid)}">Evento ${idx + 1}</button>`,
      )
      .join("");

    this.tabsEl.querySelectorAll<HTMLButtonElement>("[data-eid]").forEach((btn) => {
      btn.addEventListener("click", async () => {
        const eid = btn.dataset.eid;
        if (!eid || !this.current) return;
        this.currentEventId = eid;
        this.renderTabs(this.current);
        await this.loadAndRenderEvent(this.current, eid);
      });
    });
  }

  private async loadAndRenderEvent(target: InspectorTarget, eventId: string): Promise<void> {
    const cacheKey = `${target.sessionId}:${eventId}`;
    let event = this.eventCache.get(cacheKey);
    let failure = "";
    if (!event && eventId) {
      this.renderBody(target, undefined, "Cargando el detalle…");
      const res = await fetch(
        `/api/sessions/${encodeURIComponent(target.sessionId)}/events/${encodeURIComponent(eventId)}`,
      );
      if (res.ok) {
        event = (await res.json()) as TraceEvent;
        this.eventCache.set(cacheKey, event);
      } else {
        failure = `No se pudo cargar el detalle (${res.status}).`;
      }
    }

    if (this.current !== target || this.currentEventId !== eventId) return;
    this.renderBody(target, event, failure);
  }

  private renderBody(target: InspectorTarget, event?: TraceEvent, notice = ""): void {
    const card = (heading: string, text: string): string =>
      `<p class="section-heading">${heading}</p><div class="detail-card"><p class="thought-prose">${escapeHtml(text)}</p></div>`;
    const subagent = target.subagent;
    const result = subagent?.result ?? (outcomeText(target as ActivityAction) || STATUS_TEXT[target.status]);
    this.bodyEl.innerHTML =
      card("Qué hizo", target.sentence) +
      (subagent?.task ? card("Encargo", subagent.task) : "") +
      card("Resultado", result) +
      (notice ? `<p class="diff-notice">${escapeHtml(notice)}</p>` : "");
    if (!event) return;

    const details = document.createElement("details");
    details.className = "technical-detail";
    details.open = this.detailOpen;
    const summary = document.createElement("summary");
    summary.textContent = "Detalle técnico";
    const content = document.createElement("div");
    details.append(summary, content);
    details.addEventListener("toggle", () => {
      this.detailOpen = details.open;
    });
    this.bodyEl.appendChild(details);
    this.renderEventBody(content, event);
  }

  private renderEventBody(body: HTMLElement, event: TraceEvent): void {
    switch (event.type) {
      case "file_edit": {
        const payload = event.payload as FileEditPayload;
        const rerender = (nextMode: DiffViewMode) => {
          this.diffMode = nextMode;
          renderDiffView(body, payload, this.diffMode, rerender);
        };
        renderDiffView(body, payload, this.diffMode, rerender);
        return;
      }

      case "thought": {
        const payload = event.payload as ThoughtPayload;
        body.innerHTML =
          `<p class="section-heading">Resumen</p>` +
          `<div class="detail-card"><p class="thought-prose"><strong>${escapeHtml(payload.summary)}</strong></p></div>` +
          `<p class="section-heading">Razonamiento</p>` +
          `<div class="detail-card"><p class="thought-prose">${escapeHtml(payload.detail)}</p></div>`;
        return;
      }

      case "explore": {
        const payload = event.payload as ExplorePayload;
        const entriesHtml =
          payload.entries.length > 0
            ? `<ul class="entry-list">${payload.entries.map((e) => `<li>${escapeHtml(e)}</li>`).join("")}</ul>`
            : `<p class="thought-prose">Sin resultados.</p>`;
        body.innerHTML =
          `<p class="section-heading">Objetivo de la exploración</p>` +
          `<div class="detail-card"><p class="thought-prose"><code>${escapeHtml(payload.action)}</code> en <code>${escapeHtml(payload.path)}</code>${payload.pattern ? ` · patrón <code>${escapeHtml(payload.pattern)}</code>` : ""}</p></div>` +
          `<p class="section-heading">Entradas (${payload.totalCount ?? payload.entries.length})</p>` +
          `<div class="detail-card">${entriesHtml}</div>`;
        return;
      }

      case "file_read": {
        const payload = event.payload as FileReadPayload;
        const range =
          payload.lineStart && payload.lineEnd
            ? `Líneas ${payload.lineStart}–${payload.lineEnd}`
            : payload.lineStart
              ? `Desde la línea ${payload.lineStart}`
              : "Archivo completo";
        const notice = payload.redacted
          ? `<div class="diff-notice">Ruta sensible: se omite la vista previa.</div>`
          : "";
        const preview = payload.preview
          ? `<p class="section-heading">Vista previa</p><pre class="code-block">${escapeHtml(payload.preview)}</pre>`
          : "";
        body.innerHTML =
          `${notice}` +
          `<p class="section-heading">Archivo leído</p>` +
          `<div class="detail-card"><p class="thought-prose"><code>${escapeHtml(payload.path)}</code> · ${escapeHtml(range)}</p></div>` +
          `${preview}`;
        return;
      }

      case "command": {
        const payload = event.payload as CommandPayload;
        const stdoutBlock = payload.stdout
          ? `<p class="section-heading">Salida estándar</p><pre class="code-block">${escapeHtml(payload.stdout)}</pre>`
          : "";
        const stderrBlock = payload.stderr
          ? `<p class="section-heading">Salida de error</p><pre class="code-block">${escapeHtml(payload.stderr)}</pre>`
          : "";
        body.innerHTML =
          `<p class="section-heading">Comando</p>` +
          `<pre class="code-block">$ ${escapeHtml(payload.command)}</pre>` +
          `<div class="detail-card"><p class="thought-prose">Código de salida: <strong>${payload.exitCode ?? "desconocido"}</strong>${payload.cwd ? ` · directorio: <code>${escapeHtml(payload.cwd)}</code>` : ""}</p></div>` +
          `${stdoutBlock}${stderrBlock}`;
        return;
      }

      case "tool_call": {
        const payload = event.payload as ToolCallPayload;
        const argsStr =
          payload.args !== undefined ? JSON.stringify(payload.args, null, 2) : "{}";
        body.innerHTML =
          `<p class="section-heading">Argumentos de ${escapeHtml(payload.toolName)}</p>` +
          `<pre class="code-block">${escapeHtml(argsStr)}</pre>` +
          (payload.resultPreview
            ? `<p class="section-heading">Vista previa del resultado</p><pre class="code-block">${escapeHtml(payload.resultPreview)}</pre>`
            : "");
        return;
      }

      case "session_start": {
        const payload = event.payload as SessionStartPayload;
        body.innerHTML =
          `<p class="section-heading">Sesión</p>` +
          `<div class="detail-card"><p class="thought-prose">` +
          `<strong>${escapeHtml(payload.title)}</strong>\n` +
          `Agente: ${escapeHtml(payload.agentName)}${payload.model ? ` (${escapeHtml(payload.model)})` : ""}\n` +
          (payload.workspaceRoot ? `Proyecto: ${escapeHtml(payload.workspaceRoot)}\n` : "") +
          (payload.prompt ? `\nPetición:\n${escapeHtml(payload.prompt)}` : "") +
          `</p></div>`;
        return;
      }

      case "subagent": {
        const payload = event.payload as SubagentPayload;
        const launchInfo =
          `<div><strong>ID de ejecución:</strong> ${payload.runId ? `<code>${escapeHtml(payload.runId)}</code>` : "—"}</div>` +
          `<div><strong>Sesión hija:</strong> ${payload.childSessionId ? `<code>${escapeHtml(payload.childSessionId)}</code>` : "sin enlazar"}</div>` +
          (event.toolCallId
            ? `<div><strong>Llamada de lanzamiento:</strong> <code>${escapeHtml(event.toolCallId)}</code></div>`
            : "");
        body.innerHTML =
          `<p class="section-heading">Subagente</p>` +
          `<div class="detail-card"><div class="thought-prose">${escapeHtml(payload.agentName)}</div></div>` +
          `<p class="section-heading">Lanzamiento</p><div class="detail-card"><div class="thought-prose">${launchInfo}</div></div>` +
          (payload.prompt
            ? `<p class="section-heading">Instrucciones</p><pre class="code-block">${escapeHtml(payload.prompt)}</pre>`
            : "") +
          (payload.summary
            ? `<p class="section-heading">Resumen</p><div class="detail-card"><p class="thought-prose">${escapeHtml(payload.summary)}</p></div>`
            : "");
        return;
      }

      case "session_end": {
        const payload = event.payload as SessionEndPayload;
        body.innerHTML =
          `<p class="section-heading">Fin de la sesión</p>` +
          `<div class="detail-card"><p class="thought-prose">` +
          (payload.summary ? escapeHtml(payload.summary) : "Sin resumen.") +
          `</p></div>`;
      }
    }
  }
}
