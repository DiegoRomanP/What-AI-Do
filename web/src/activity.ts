import type {
  ActivityAction,
  ActivityCategory,
  ActivityGroup,
  ActivitySubagent,
  ActivityTree,
  SessionStatus,
} from "../../src/graph/types";
import { harnessLogo } from "./harnessLogo";

export type ActivityFilter = "all" | ActivityCategory;

export type ActivityRow =
  | { kind: "action"; action: ActivityAction }
  | { kind: "cluster"; label: string; sentence: string; actions: ActivityAction[] };

export const CATEGORY_LABEL: Record<ActivityCategory, string> = {
  explore: "Explorar",
  edit: "Editar",
  run: "Ejecutar",
  verify: "Verificar",
  delegate: "Delegar",
  other: "Otro",
};

const STALE_MS = 5 * 60_000;
const CLUSTER_MIN = 3;
const PROMPT_PREVIEW_CHARS = 240;

const STATUS_LABEL: Record<SessionStatus, string> = {
  active: "En vivo",
  completed: "Completada",
  failed: "Fallida",
  stopped: "Detenida",
};

export function statusLabel(status: SessionStatus, updatedAt: number, now = Date.now()): string {
  if (status === "active" && now - updatedAt >= STALE_MS) return "Inactiva";
  return STATUS_LABEL[status] ?? status;
}

export function formatDuration(ms?: number): string {
  if (ms === undefined) return "";
  if (ms < 1000) return `${Math.round(ms)} ms`;
  if (ms < 60_000) return `${(ms / 1000).toLocaleString("es", { maximumFractionDigits: 1 })} s`;
  return `${Math.round(ms / 60_000)} min`;
}

export function flattenActions(groups: ActivityGroup[]): ActivityAction[] {
  return groups.flatMap((group) =>
    group.actions.flatMap((action) => [action, ...flattenActions(action.subagent?.groups ?? [])]),
  );
}

export function actionKey(action: ActivityAction): string {
  return `${action.sessionId}:${action.primaryEventId || action.number}`;
}

export function matchesFilter(action: ActivityAction, filter: ActivityFilter): boolean {
  if (filter === "all" || action.category === filter) return true;
  return flattenActions(action.subagent?.groups ?? []).some((child) => child.category === filter);
}

export function branchFilter(action: ActivityAction, filter: ActivityFilter): ActivityFilter {
  return action.category === filter ? "all" : filter;
}

function clusterSentence(actions: ActivityAction[]): string {
  const paths = actions.flatMap((action) => action.path ?? []);
  if (paths.length < actions.length) return `Exploró el proyecto: ${actions.length} acciones`;
  const folders = paths.map((path) => path.split("/").slice(0, -1));
  const depth = folders[0].findIndex((part, i) => folders.some((other) => other[i] !== part));
  const common = folders[0].slice(0, depth === -1 ? folders[0].length : depth).join("/");
  const noun = paths.every((path) => /[^/]\.[^/]*$/.test(path)) ? "archivos" : "rutas";
  return `Exploró ${actions.length} ${noun}${common ? ` de ${common}/` : ""}`;
}

export function groupRows(actions: ActivityAction[]): ActivityRow[] {
  const rows: ActivityRow[] = [];
  let run: ActivityAction[] = [];

  const flush = (): void => {
    if (run.length >= CLUSTER_MIN) {
      rows.push({
        kind: "cluster",
        label: `${run[0].number}–${run[run.length - 1].number}`,
        sentence: clusterSentence(run),
        actions: run,
      });
    } else {
      rows.push(...run.map((action): ActivityRow => ({ kind: "action", action })));
    }
    run = [];
  };

  for (const action of actions) {
    if (action.category === "explore" && !action.subagent && action.status === "ok") {
      run.push(action);
      continue;
    }
    flush();
    rows.push({ kind: "action", action });
  }
  flush();
  return rows;
}

export function outcomeText(action: ActivityAction): string {
  if (action.status === "running") return "en curso";
  if (action.outcome) return action.outcome;
  if (action.status === "interrupted") return "interrumpida";
  return action.status === "error" ? "falló" : "";
}

function el<K extends keyof HTMLElementTagNameMap>(tag: K, className: string, text?: string) {
  const node = document.createElement(tag);
  node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

export class ActivityView {
  private tree: ActivityTree | null = null;
  private filter: ActivityFilter = "all";
  private selected: string | null = null;
  private toggled = new Map<string, boolean>();
  private openPrompts = new Set<string>();
  private branchSeq = 0;

  constructor(
    private container: HTMLElement,
    private onSelect: (action: ActivityAction) => void,
  ) {}

  setTree(tree: ActivityTree | null): void {
    if (tree?.session.id !== this.tree?.session.id) {
      this.toggled.clear();
      this.openPrompts.clear();
    }
    this.tree = tree;
    this.render();
  }

  setFilter(filter: ActivityFilter): void {
    this.filter = filter;
    this.render();
  }

  setSelected(key: string | null): void {
    this.selected = key;
    this.render();
  }

  find(key: string | null): ActivityAction | undefined {
    return flattenActions(this.tree?.groups ?? []).find((action) => actionKey(action) === key);
  }

  step(delta: number): ActivityAction | undefined {
    const visible = [...this.container.querySelectorAll<HTMLElement>("[data-key]")].map(
      (node) => node.dataset.key!,
    );
    if (visible.length === 0) return undefined;
    const index = visible.indexOf(this.selected ?? "");
    const next = index === -1 ? 0 : (index + delta + visible.length) % visible.length;
    return this.find(visible[next]);
  }

  private render(): void {
    const focused = (document.activeElement as HTMLElement | null)?.dataset.focus;
    this.branchSeq = 0;
    const groups = (this.tree?.groups ?? []).flatMap((group) => this.renderGroup(group) ?? []);
    if (groups.length === 0 && this.filter !== "all") {
      groups.push(el("p", "activity-empty", "Ninguna acción coincide con el filtro."));
    }
    this.container.replaceChildren(...groups);
    if (focused) {
      this.container
        .querySelector<HTMLElement>(`[data-focus="${CSS.escape(focused)}"]`)
        ?.focus({ preventScroll: true });
    }
  }

  private renderGroup(group: ActivityGroup): HTMLElement | null {
    const actions = group.actions.filter((action) => matchesFilter(action, this.filter));
    if (actions.length === 0 && (this.filter !== "all" || !group.prompt)) return null;
    const section = el("section", "activity-group");
    if (group.prompt) {
      const key = `prompt:${this.tree?.groups.indexOf(group)}`;
      section.append(this.renderPrompt(group.prompt, key));
    }
    section.append(this.renderList(actions, this.filter));
    return section;
  }

  private renderPrompt(prompt: string, key: string): HTMLElement {
    const heading = el("h2", "activity-prompt");
    if (prompt.length <= PROMPT_PREVIEW_CHARS) {
      heading.textContent = `Petición: «${prompt}»`;
      return heading;
    }
    const details = document.createElement("details");
    details.open = this.openPrompts.has(key);
    details.addEventListener("toggle", () => {
      if (details.open) this.openPrompts.add(key);
      else this.openPrompts.delete(key);
    });
    const summary = el("summary", "", `Petición: «${prompt.slice(0, PROMPT_PREVIEW_CHARS)}…»`);
    summary.dataset.focus = key;
    details.append(summary, el("p", "activity-prompt-full", prompt));
    heading.append(details);
    return heading;
  }

  private renderList(actions: ActivityAction[], filter: ActivityFilter): HTMLOListElement {
    const list = el("ol", "activity-list");
    list.append(
      ...groupRows(actions).map((row) =>
        row.kind === "action" ? this.renderAction(row.action, filter) : this.renderCluster(row, filter),
      ),
    );
    return list;
  }

  private renderToggle(key: string, open: boolean, label: string, branchId: string): HTMLButtonElement {
    const toggle = el("button", "activity-toggle", open ? "▾" : "▸");
    toggle.type = "button";
    toggle.dataset.focus = `toggle:${key}`;
    toggle.setAttribute("aria-expanded", String(open));
    toggle.setAttribute("aria-label", label);
    if (open) toggle.setAttribute("aria-controls", branchId);
    toggle.addEventListener("click", () => {
      this.toggled.set(key, !open);
      this.render();
    });
    return toggle;
  }

  private renderCluster(row: Extract<ActivityRow, { kind: "cluster" }>, filter: ActivityFilter): HTMLLIElement {
    const key = `cluster:${actionKey(row.actions[0])}`;
    const holdsSelection = row.actions.some((action) => actionKey(action) === this.selected);
    const open = this.toggled.get(key) ?? holdsSelection;
    const branchId = `activity-branch-${++this.branchSeq}`;
    const item = el("li", "activity-item");
    const line = el("div", "activity-row");
    const summary = el("span", "activity-main activity-cluster");
    summary.append(
      el("span", "activity-number", row.label),
      el("span", "activity-sentence", row.sentence),
    );
    line.append(
      summary,
      this.renderToggle(key, open, `Acciones ${row.label}: ${row.sentence}`, branchId),
    );
    item.append(line);
    if (open) {
      const list = el("ol", "activity-list activity-branch");
      list.id = branchId;
      list.append(...row.actions.map((action) => this.renderAction(action, filter)));
      item.append(list);
    }
    return item;
  }

  private renderAction(action: ActivityAction, filter: ActivityFilter): HTMLLIElement {
    const key = actionKey(action);
    const item = el("li", "activity-item");
    const line = el("div", `activity-row is-${action.status}${key === this.selected ? " selected" : ""}`);
    const main = el("button", "activity-main");
    main.type = "button";
    main.dataset.key = key;
    main.dataset.focus = `main:${key}`;
    if (key === this.selected) main.setAttribute("aria-current", "true");
    main.append(el("span", "activity-number", action.number));
    if (action.subagent) main.append(harnessLogo(action.subagent.harness));
    main.append(el("span", "activity-sentence", action.sentence));

    const meta = el("span", "activity-meta");
    const outcome = outcomeText(action);
    if (outcome) meta.append(el("span", "activity-outcome", outcome));
    if (action.parallelWith?.length) {
      meta.append(el("span", "activity-parallel", `en paralelo con ${action.parallelWith.join(", ")}`));
    }
    meta.append(el("span", "activity-duration", formatDuration(action.durationMs)));
    main.append(meta);
    main.addEventListener("click", () => this.onSelect(action));
    line.append(main);
    item.append(line);

    if (action.subagent) {
      const inner = branchFilter(action, filter);
      const open = this.toggled.get(key) ?? inner !== "all";
      const branchId = `activity-branch-${++this.branchSeq}`;
      const label = `Acciones del subagente ${action.subagent.name} (${action.number})`;
      line.append(this.renderToggle(key, open, label, branchId));
      if (open) item.append(this.renderBranch(action.subagent, branchId, inner));
    }
    return item;
  }

  private renderBranch(subagent: ActivitySubagent, id: string, filter: ActivityFilter): HTMLElement {
    const branch = el("div", "activity-branch");
    branch.id = id;
    if (subagent.task) branch.append(el("p", "activity-note", `Encargo: ${subagent.task}`));
    const actions = subagent.groups
      .flatMap((group) => group.actions)
      .filter((action) => matchesFilter(action, filter));
    if (actions.length) branch.append(this.renderList(actions, filter));
    else branch.append(el("p", "activity-note", "Sin acciones registradas."));
    if (subagent.result) branch.append(el("p", "activity-note", `Resultado: ${subagent.result}`));
    return branch;
  }
}
