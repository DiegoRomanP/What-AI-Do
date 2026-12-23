import rough from "roughjs";
import type {
  CompiledGraph,
  EventType,
  GraphBranch,
  GraphEdge,
  GraphNode,
  PhaseFrame,
} from "../../src/graph/types";
import type { ConcreteHarnessId } from "../../src/harness/types";
import { CATEGORY_LABEL } from "./activity";
import { harnessLogoUrl, harnessName } from "./harnessLogo";

const SVG_NS = "http://www.w3.org/2000/svg";
const COLLAPSED_BRANCH_HEIGHT = 52;
const COLLAPSED_BRANCH_WIDTH = 420;

export function nodeLabel(node: GraphNode): string {
  if (node.type === "session_start") return "inicio";
  if (node.type === "session_end") return "fin";
  return node.number ? `${node.number} · ${CATEGORY_LABEL[node.category ?? "other"]}` : "Petición";
}

export function visibleGraph(graph: CompiledGraph, collapsed: ReadonlySet<string>) {
  const hiddenNodeIds = new Set<string>();
  const shifts = new Map<string, number>();
  const branches: GraphBranch[] = [];
  let removed = 0;
  graph.branches.forEach((branch, index) => {
    const hidden = hiddenNodeIds.has(branch.anchorNodeId);
    if (hidden || collapsed.has(branch.id)) for (const id of branch.nodeIds) hiddenNodeIds.add(id);
    if (hidden) {
      removed += (graph.branches[index + 1]?.y ?? branch.y + branch.height) - branch.y;
      return;
    }
    const folded = collapsed.has(branch.id);
    const height = folded ? COLLAPSED_BRANCH_HEIGHT : Math.max(COLLAPSED_BRANCH_HEIGHT, branch.height);
    const width = folded ? Math.min(COLLAPSED_BRANCH_WIDTH, branch.width) : branch.width;
    shifts.set(branch.id, removed);
    branches.push({ ...branch, y: branch.y - removed, width, height });
    removed += branch.height - height;
  });
  const nodes = graph.nodes
    .filter((node) => !hiddenNodeIds.has(node.id))
    .map((node) => ({ ...node, y: node.y - (shifts.get(node.branchId ?? "") ?? 0) }));
  const boxes = [...nodes, ...graph.phases, ...branches];
  return {
    nodes,
    branches,
    width: Math.max(0, ...boxes.map((box) => box.x + box.width)),
    height: Math.max(0, ...boxes.map((box) => box.y + box.height)),
  };
}

const NODE_COLORS: Record<EventType, { stroke: string; fill: string; accent: string }> = {
  session_start: { stroke: "#475569", fill: "#e2e8f0", accent: "#334155" },
  session_end: { stroke: "#475569", fill: "#e2e8f0", accent: "#334155" },
  thought: { stroke: "#9333ea", fill: "#f3e8ff", accent: "#7e22ce" },
  explore: { stroke: "#d97706", fill: "#fef3c7", accent: "#b45309" },
  file_read: { stroke: "#2563eb", fill: "#dbeafe", accent: "#1d4ed8" },
  file_edit: { stroke: "#16a34a", fill: "#dcfce7", accent: "#15803d" },
  tool_call: { stroke: "#0d9488", fill: "#ccfbf1", accent: "#0f766e" },
  command: { stroke: "#475569", fill: "#f1f5f9", accent: "#334155" },
  subagent: { stroke: "#db2777", fill: "#fce7f3", accent: "#be185d" },
};

const PHASE_COLORS: Record<PhaseFrame["kind"], { stroke: string; fill: string }> = {
  explore: { stroke: "#d97706", fill: "rgba(254, 243, 199, 0.35)" },
  edit: { stroke: "#16a34a", fill: "rgba(220, 252, 231, 0.35)" },
  run: { stroke: "#64748b", fill: "rgba(241, 245, 249, 0.45)" },
  verify: { stroke: "#4f46e5", fill: "rgba(224, 231, 255, 0.4)" },
};

const SUBAGENT_PALETTE: Array<{ stroke: string; fill: string; accent: string }> = [
  { stroke: "#db2777", fill: "#fce7f3", accent: "#be185d" },
  { stroke: "#7c3aed", fill: "#ede9fe", accent: "#6d28d9" },
  { stroke: "#0891b2", fill: "#cffafe", accent: "#0e7490" },
  { stroke: "#d97706", fill: "#fef3c7", accent: "#b45309" },
  { stroke: "#16a34a", fill: "#dcfce7", accent: "#15803d" },
];

const BRANCH_COLORS: Record<GraphBranch["status"], { stroke: string; fill: string }> = {
  running: { stroke: "#d97706", fill: "rgba(254, 243, 199, 0.42)" },
  ok: { stroke: "#db2777", fill: "rgba(252, 231, 243, 0.42)" },
  error: { stroke: "#dc2626", fill: "rgba(254, 226, 226, 0.45)" },
};

function hashString(value: string): number {
  let hash = 0;
  for (let i = 0; i < value.length; i++) {
    hash = (hash * 31 + value.charCodeAt(i)) >>> 0;
  }
  return hash;
}

function subagentPalette(agentName?: string): { stroke: string; fill: string; accent: string } {
  const key = agentName?.trim() || "subagent";
  return SUBAGENT_PALETTE[hashString(key) % SUBAGENT_PALETTE.length];
}

function truncateSnippet(text: string, maxLength: number): string {
  const clean = text.replace(/\s+/g, " ").trim();
  if (clean.length <= maxLength) return clean;
  return `${clean.slice(0, maxLength - 1)}…`;
}

const BRANCH_STATUS_LABEL: Record<GraphBranch["status"], string> = {
  running: "en curso",
  ok: "terminado",
  error: "error",
};

function wrapTitle(text: string, maxChars: number): string[] {
  const words = text.replace(/\s+/g, " ").trim().split(" ");
  let first = "";
  while (words.length && `${first} ${words[0]}`.trim().length <= maxChars) {
    first = `${first} ${words.shift()}`.trim();
  }
  if (!words.length) return [first];
  if (!first) return [truncateSnippet(words.join(" "), maxChars)];
  return [first, truncateSnippet(words.join(" "), maxChars)];
}

function logoImage(harness: ConcreteHarnessId | undefined, x: number, y: number): SVGImageElement {
  const image = createSvgEl("image", {
    x,
    y,
    width: 14,
    height: 14,
    href: harnessLogoUrl(harness),
  });
  const title = createSvgEl("title", {});
  title.textContent = harnessName(harness);
  image.appendChild(title);
  return image;
}

function roundedRectPath(x: number, y: number, width: number, height: number, radius = 14): string {
  const r = Math.max(0, Math.min(radius, width / 2, height / 2));
  return [
    `M ${x + r} ${y}`,
    `L ${x + width - r} ${y}`,
    `Q ${x + width} ${y} ${x + width} ${y + r}`,
    `L ${x + width} ${y + height - r}`,
    `Q ${x + width} ${y + height} ${x + width - r} ${y + height}`,
    `L ${x + r} ${y + height}`,
    `Q ${x} ${y + height} ${x} ${y + height - r}`,
    `L ${x} ${y + r}`,
    `Q ${x} ${y} ${x + r} ${y}`,
    "Z",
  ].join(" ");
}

function createSvgEl<K extends keyof SVGElementTagNameMap>(
  tag: K,
  attrs: Record<string, string | number>,
): SVGElementTagNameMap[K] {
  const el = document.createElementNS(SVG_NS, tag);
  for (const [k, v] of Object.entries(attrs)) {
    el.setAttribute(k, String(v));
  }
  return el;
}

function edgePathPoints(from: GraphNode, to: GraphNode, edge: GraphEdge): {
  d: string;
  endX: number;
  endY: number;
  angle: number;
} {
  const fcX = from.x + from.width / 2;
  const fcY = from.y + from.height / 2;
  const tcX = to.x + to.width / 2;
  const tcY = to.y + to.height / 2;

  if (edge.kind === "reference") {
    // Graceful overhead arc linking read -> edit on the same file
    const startX = fcX;
    const startY = from.y;
    const endX = tcX;
    const endY = to.y;
    const midX = (startX + endX) / 2;
    const arcLift = Math.min(95, Math.max(40, Math.abs(endX - startX) * 0.16));
    const ctrlY = Math.min(startY, endY) - arcLift;
    const angle = Math.atan2(endY - ctrlY, endX - midX);
    return {
      d: `M ${startX} ${startY} Q ${midX} ${ctrlY} ${endX} ${endY}`,
      endX,
      endY,
      angle,
    };
  }

  const sameRow = Math.abs(fcY - tcY) < 40;
  const sameCol = Math.abs(fcX - tcX) < 40;

  if (sameRow && tcX > fcX) {
    // Left -> right on the same row
    const startX = from.x + from.width;
    const startY = fcY;
    const endX = to.x - 4;
    const endY = tcY;
    return {
      d: `M ${startX} ${startY} L ${endX} ${endY}`,
      endX,
      endY,
      angle: 0,
    };
  }

  if (sameCol && tcY > fcY) {
    // Top -> bottom in vertical layout
    const startX = fcX;
    const startY = from.y + from.height;
    const endX = tcX;
    const endY = to.y - 4;
    return {
      d: `M ${startX} ${startY} L ${endX} ${endY}`,
      endX,
      endY,
      angle: Math.PI / 2,
    };
  }

  // Row wrap: route cleanly from bottom of `from` to top of `to` via midpoint
  const startX = fcX;
  const startY = from.y + from.height;
  const endX = tcX;
  const endY = to.y - 4;
  const midY = (startY + endY) / 2;
  return {
    d: `M ${startX} ${startY} L ${startX} ${midY} L ${endX} ${midY} L ${endX} ${endY}`,
    endX,
    endY,
    angle: Math.PI / 2,
  };
}

function drawArrowhead(
  rc: ReturnType<typeof rough.svg>,
  x: number,
  y: number,
  angle: number,
  stroke: string,
  seed: number,
): SVGGElement {
  const size = 10;
  const spread = Math.PI / 6;
  const x1 = x - size * Math.cos(angle - spread);
  const y1 = y - size * Math.sin(angle - spread);
  const x2 = x - size * Math.cos(angle + spread);
  const y2 = y - size * Math.sin(angle + spread);
  const g = createSvgEl("g", {});
  g.appendChild(rc.line(x1, y1, x, y, { stroke, strokeWidth: 1.8, roughness: 0.9, seed }));
  g.appendChild(rc.line(x2, y2, x, y, { stroke, strokeWidth: 1.8, roughness: 0.9, seed: seed + 1 }));
  return g;
}

export class GraphCanvas {
  private stage: HTMLElement;
  private svg: SVGSVGElement;
  private viewport: SVGGElement;
  private zoomLabel: HTMLElement;
  private onSelectNode: (node: GraphNode | null) => void;

  private graph: CompiledGraph | null = null;
  private selectedNodeId: string | null = null;
  private highlightedNodeIds = new Set<string>();
  private activeFilter: string = "all";
  private collapsedBranches = new Set<string>();
  private knownBranches = new Set<string>();
  private graphSessionId: string | null = null;

  private scale = 1;
  private tx = 40;
  private ty = 40;
  private isPanning = false;
  private panStartX = 0;
  private panStartY = 0;
  private panOriginTx = 0;
  private panOriginTy = 0;

  constructor(
    stage: HTMLElement,
    svg: SVGSVGElement,
    zoomLabel: HTMLElement,
    onSelectNode: (node: GraphNode | null) => void,
  ) {
    this.stage = stage;
    this.svg = svg;
    this.zoomLabel = zoomLabel;
    this.onSelectNode = onSelectNode;

    this.viewport = createSvgEl("g", { id: "graph-viewport" });
    this.svg.appendChild(this.viewport);
    this.bindInteractions();
  }

  private bindInteractions(): void {
    this.stage.addEventListener("mousedown", (e) => {
      if ((e.target as Element).closest(".graph-node, .branch-frame")) return;
      this.isPanning = true;
      this.stage.classList.add("panning");
      this.panStartX = e.clientX;
      this.panStartY = e.clientY;
      this.panOriginTx = this.tx;
      this.panOriginTy = this.ty;
    });

    window.addEventListener("mousemove", (e) => {
      if (!this.isPanning) return;
      this.tx = this.panOriginTx + (e.clientX - this.panStartX);
      this.ty = this.panOriginTy + (e.clientY - this.panStartY);
      this.applyTransform();
    });

    window.addEventListener("mouseup", () => {
      if (!this.isPanning) return;
      this.isPanning = false;
      this.stage.classList.remove("panning");
    });

    this.stage.addEventListener(
      "wheel",
      (e) => {
        e.preventDefault();
        const rect = this.stage.getBoundingClientRect();
        const cursorX = e.clientX - rect.left;
        const cursorY = e.clientY - rect.top;
        const factor = e.deltaY < 0 ? 1.1 : 0.91;
        this.zoomAt(cursorX, cursorY, this.scale * factor);
      },
      { passive: false },
    );
  }

  private applyTransform(): void {
    this.viewport.setAttribute("transform", `translate(${this.tx}, ${this.ty}) scale(${this.scale})`);
    this.zoomLabel.textContent = `${Math.round(this.scale * 100)}%`;
  }

  zoomAt(screenX: number, screenY: number, nextScale: number): void {
    const clamped = Math.max(0.25, Math.min(2.5, nextScale));
    const worldX = (screenX - this.tx) / this.scale;
    const worldY = (screenY - this.ty) / this.scale;
    this.scale = clamped;
    this.tx = screenX - worldX * this.scale;
    this.ty = screenY - worldY * this.scale;
    this.applyTransform();
  }

  zoomBy(factor: number): void {
    const rect = this.stage.getBoundingClientRect();
    this.zoomAt(rect.width / 2, rect.height / 2, this.scale * factor);
  }

  fitToView(): void {
    if (!this.graph || (this.graph.nodes.length === 0 && this.graph.branches.length === 0)) {
      this.scale = 1;
      this.tx = 40;
      this.ty = 40;
      this.applyTransform();
      return;
    }
    const rect = this.stage.getBoundingClientRect();
    const pad = 48;
    const availW = Math.max(200, rect.width - pad * 2);
    const availH = Math.max(200, rect.height - pad * 2);
    const visible = visibleGraph(this.graph, this.collapsedBranches);
    const bw = Math.max(400, visible.width);
    const bh = Math.max(300, visible.height);
    this.scale = Math.max(0.35, Math.min(1.15, Math.min(availW / bw, availH / bh)));
    this.tx = Math.round((rect.width - bw * this.scale) / 2);
    this.ty = Math.round((rect.height - bh * this.scale) / 2);
    this.applyTransform();
  }

  setFilter(filter: string): void {
    this.activeFilter = filter;
    this.render();
  }

  setSelectedNode(nodeId: string | null): void {
    this.selectedNodeId = nodeId;
    this.render();
  }

  updateRunningTimers(now = Date.now()): void {
    const els = this.viewport.querySelectorAll<SVGTextElement>("[data-elapsed-start]");
    for (const el of els) {
      const startedAt = Number(el.getAttribute("data-elapsed-start"));
      if (!Number.isFinite(startedAt)) continue;
      const elapsedSec = Math.max(0, (now - startedAt) / 1000);
      el.textContent = `en curso · ${elapsedSec.toFixed(1)}s`;
    }
  }

  setHighlightedEventIds(eventIds: string[]): GraphNode[] {
    this.highlightedNodeIds.clear();
    if (!this.graph || eventIds.length === 0) {
      this.render();
      return [];
    }
    const targetIds = new Set(eventIds);
    const matched: GraphNode[] = [];
    for (const node of this.graph.nodes) {
      if (node.eventIds.some((id) => targetIds.has(id))) {
        this.highlightedNodeIds.add(node.id);
        matched.push(node);
        this.expandBranch(node.branchId);
      }
    }
    this.render();
    const targets = new Set(matched.map((node) => node.id));
    return this.visibleNodes().filter((node) => targets.has(node.id));
  }

  visibleNodes(): GraphNode[] {
    return this.graph ? visibleGraph(this.graph, this.collapsedBranches).nodes : [];
  }

  private expandBranch(branchId: string | undefined): void {
    const seen = new Set<string>();
    let branch = this.graph?.branches.find((b) => b.id === branchId);
    while (branch && !seen.has(branch.id)) {
      seen.add(branch.id);
      this.collapsedBranches.delete(branch.id);
      const anchor = this.graph?.nodes.find((n) => n.id === branch?.anchorNodeId);
      branch = this.graph?.branches.find((b) => b.id === anchor?.branchId);
    }
  }

  frameNodes(nodes: GraphNode[]): void {
    if (nodes.length === 0) return;
    let minX = Infinity;
    let minY = Infinity;
    let maxX = -Infinity;
    let maxY = -Infinity;
    for (const node of nodes) {
      minX = Math.min(minX, node.x);
      minY = Math.min(minY, node.y);
      maxX = Math.max(maxX, node.x + node.width);
      maxY = Math.max(maxY, node.y + node.height);
    }
    const rect = this.stage.getBoundingClientRect();
    const pad = 64;
    const availW = Math.max(200, rect.width - pad * 2);
    const availH = Math.max(200, rect.height - pad * 2);
    const bw = Math.max(220, maxX - minX);
    const bh = Math.max(140, maxY - minY);
    this.scale = Math.max(0.35, Math.min(1.25, Math.min(availW / bw, availH / bh)));
    const cx = (minX + maxX) / 2;
    const cy = (minY + maxY) / 2;
    this.tx = Math.round(rect.width / 2 - cx * this.scale);
    this.ty = Math.round(rect.height / 2 - cy * this.scale);
    this.applyTransform();
  }

  focusEventIds(eventIds: string[]): GraphNode[] {
    const matched = this.setHighlightedEventIds(eventIds);
    if (matched.length > 0) {
      this.frameNodes(matched);
    }
    return matched;
  }

  clearHighlights(): void {
    if (this.highlightedNodeIds.size === 0) return;
    this.highlightedNodeIds.clear();
    this.render();
  }

  setGraph(graph: CompiledGraph | null, autoFit = false): void {
    const nextSessionId = graph?.session.id ?? null;
    if (nextSessionId !== this.graphSessionId) {
      this.collapsedBranches.clear();
      this.knownBranches.clear();
      this.highlightedNodeIds.clear();
      this.graphSessionId = nextSessionId;
    }
    this.graph = graph;
    for (const branch of graph?.branches ?? []) {
      if (this.knownBranches.has(branch.id)) continue;
      this.knownBranches.add(branch.id);
      this.collapsedBranches.add(branch.id);
    }
    this.render();
    if (autoFit) {
      this.fitToView();
    }
  }

  toggleBranch(branchId: string): void {
    if (this.collapsedBranches.has(branchId)) {
      this.collapsedBranches.delete(branchId);
    } else {
      this.collapsedBranches.add(branchId);
    }
    this.render();
  }

  isBranchCollapsed(branchId: string): boolean {
    return this.collapsedBranches.has(branchId);
  }

  private matchesFilter(node: GraphNode): boolean {
    if (this.activeFilter === "all") return true;
    if (node.type === "session_start" || node.type === "session_end") return true;
    return node.category === this.activeFilter;
  }

  render(): void {
    while (this.viewport.firstChild) {
      this.viewport.removeChild(this.viewport.firstChild);
    }
    if (!this.graph || (this.graph.nodes.length === 0 && this.graph.branches.length === 0)) return;

    const rc = rough.svg(this.svg);
    const visible = visibleGraph(this.graph, this.collapsedBranches);
    const nodeById = new Map(visible.nodes.map((node) => [node.id, node]));
    const allNodes = new Map(this.graph.nodes.map((node) => [node.id, node]));

    // 1. Render collapsible subagent branch frames behind phases, edges, and nodes
    for (const branch of visible.branches) {
      const collapsed = this.collapsedBranches.has(branch.id);
      const palette = BRANCH_COLORS[branch.status] ?? BRANCH_COLORS.ok;
      const branchNodes = branch.nodeIds
        .map((id) => allNodes.get(id))
        .filter((n): n is GraphNode => Boolean(n));
      const dimmed =
        branchNodes.length > 0
          ? branchNodes.every((n) => !this.matchesFilter(n))
          : this.activeFilter !== "all" && this.activeFilter !== "delegate";

      const frameGroup = createSvgEl("g", {
        class: `branch-frame${collapsed ? " collapsed" : ""}${dimmed ? " dimmed" : ""}`,
        "data-branch-id": branch.id,
        role: "button",
        tabindex: "0",
        "aria-label": `${collapsed ? "Desplegar" : "Plegar"} el subagente ${branch.agentName}`,
        "aria-expanded": String(!collapsed),
      });

      frameGroup.appendChild(
        rc.path(roundedRectPath(branch.x, branch.y, branch.width, branch.height, 16), {
          stroke: palette.stroke,
          fill: palette.fill,
          fillStyle: "solid",
          strokeWidth: 1.6,
          strokeLineDash: [8, 6],
          roughness: 1.2,
          seed: branch.seed,
        }),
      );

      const actionCount = branch.nodeIds.length;
      const countLabel = `${actionCount} ${actionCount === 1 ? "acción" : "acciones"}`;
      const harness = branchNodes[0]?.harness;

      if (collapsed) {
        const toggleText = createSvgEl("text", {
          x: branch.x + 36,
          y: branch.y + 32,
          class: "branch-label",
          fill: palette.stroke,
        });
        toggleText.textContent = `▸ Subagente · ${branch.agentName} · ${countLabel}`;
        frameGroup.appendChild(logoImage(harness, branch.x + 14, branch.y + 20));
        frameGroup.appendChild(toggleText);
      } else {
        const headerText = createSvgEl("text", {
          x: branch.x + 36,
          y: branch.y + 22,
          class: "branch-label",
          fill: palette.stroke,
        });
        headerText.textContent = `▾ Subagente · ${branch.agentName} · ${countLabel}`;
        frameGroup.appendChild(logoImage(harness, branch.x + 14, branch.y + 10));
        frameGroup.appendChild(headerText);

        const taskText = createSvgEl("text", {
          x: branch.x + 16,
          y: branch.y + 40,
          class: "branch-task",
        });
        taskText.textContent = truncateSnippet(branch.task || "Sin encargo registrado", 60);
        frameGroup.appendChild(taskText);

        const pillWidth = 82;
        frameGroup.appendChild(
          createSvgEl("rect", {
            x: branch.x + branch.width - pillWidth - 14,
            y: branch.y + 11,
            width: pillWidth,
            height: 20,
            rx: 10,
            fill: palette.stroke,
          }),
        );
        const pillText = createSvgEl("text", {
          x: branch.x + branch.width - pillWidth / 2 - 14,
          y: branch.y + 25,
          class: "branch-status-text",
          fill: "#ffffff",
          "text-anchor": "middle",
        });
        pillText.textContent = BRANCH_STATUS_LABEL[branch.status];
        frameGroup.appendChild(pillText);
      }

      frameGroup.addEventListener("mousedown", (e) => e.stopPropagation());
      frameGroup.addEventListener("click", (e) => {
        e.stopPropagation();
        this.toggleBranch(branch.id);
      });
      frameGroup.addEventListener("keydown", (e) => {
        if (e.key === "Enter" || e.key === " ") {
          e.preventDefault();
          e.stopPropagation();
          this.toggleBranch(branch.id);
          this.viewport.querySelector<SVGGElement>(`.branch-frame[data-branch-id="${CSS.escape(branch.id)}"]`)?.focus();
        }
      });

      this.viewport.appendChild(frameGroup);
    }

    // 2. Render semantic phase frames behind edges and nodes
    for (const phase of this.graph.phases) {
      const palette = PHASE_COLORS[phase.kind];
      const frameGroup = createSvgEl("g", { class: "phase-frame" });
      frameGroup.appendChild(
        rc.rectangle(phase.x, phase.y, phase.width, phase.height, {
          stroke: palette.stroke,
          fill: palette.fill,
          fillStyle: "solid",
          strokeWidth: 1.2,
          strokeLineDash: [7, 5],
          roughness: 1.2,
          seed: phase.seed,
        }),
      );
      const label = createSvgEl("text", {
        x: phase.x + 12,
        y: phase.y + 20,
        class: "phase-label",
        fill: palette.stroke,
      });
      label.textContent = phase.label.toUpperCase();
      frameGroup.appendChild(label);
      this.viewport.appendChild(frameGroup);
    }

    // 3. Render edges, skipping any edge touching a hidden branch node
    for (const edge of this.graph.edges) {
      const from = nodeById.get(edge.from);
      const to = nodeById.get(edge.to);
      if (!from || !to) continue;

      const hasHighlights = this.highlightedNodeIds.size > 0;
      const highlightDimmed =
        hasHighlights &&
        (!this.highlightedNodeIds.has(from.id) || !this.highlightedNodeIds.has(to.id));
      const dimmed = !this.matchesFilter(from) || !this.matchesFilter(to) || highlightDimmed;
      const stroke =
        edge.kind === "reference"
          ? "#16a34a"
          : edge.kind === "branch"
            ? "#db2777"
            : "#64748b";
      const geom = edgePathPoints(from, to, edge);
      const edgeGroup = createSvgEl("g", {
        class: `graph-edge${dimmed ? " dimmed" : ""}`,
      });

      const seed = (from.seed ^ to.seed) || 19;
      edgeGroup.appendChild(
        rc.path(geom.d, {
          stroke,
          strokeWidth: edge.kind === "reference" ? 1.5 : 1.9,
          strokeLineDash: edge.dashed ? [6, 5] : undefined,
          roughness: 1.0,
          seed,
        }),
      );
      edgeGroup.appendChild(drawArrowhead(rc, geom.endX, geom.endY, geom.angle, stroke, seed + 5));
      this.viewport.appendChild(edgeGroup);
    }

    // 4. Render interactive hand-drawn nodes, omitting nodes inside collapsed branches
    for (const node of visible.nodes) {
      const isSelected = node.id === this.selectedNodeId;
      const isHighlighted = this.highlightedNodeIds.has(node.id);
      const highlightDimmed =
        this.highlightedNodeIds.size > 0 &&
        !isHighlighted &&
        node.type !== "session_start" &&
        node.type !== "session_end";
      const dimmed = !this.matchesFilter(node);
      const baseColors =
        node.type === "subagent" ? subagentPalette(node.agentName) : NODE_COLORS[node.type];
      const isRunning = node.state === "running";
      const isInterrupted = node.state === "interrupted";
      const colors = isRunning
        ? { stroke: "#d97706", fill: "#fef3c7", accent: "#b45309" }
        : isInterrupted
          ? { stroke: "#64748b", fill: "#f1f5f9", accent: "#475569" }
          : node.status === "error"
            ? { stroke: "#dc2626", fill: "#fee2e2", accent: "#991b1b" }
            : baseColors;
      const nodeStroke = isSelected ? "#2563eb" : isHighlighted ? "#d97706" : colors.stroke;
      const nodeStrokeWidth = isSelected || isHighlighted || isRunning ? 3 : 2;

      const group = createSvgEl("g", {
        class: `graph-node${isSelected ? " selected" : ""}${isHighlighted ? " highlighted" : ""}${isRunning ? " state-running" : ""}${isInterrupted ? " state-interrupted" : ""}${dimmed ? " dimmed" : ""}${highlightDimmed ? " highlight-dimmed" : ""}`,
        "data-node-id": node.id,
        ...(node.state ? { "data-node-state": node.state } : {}),
        role: "button",
        tabindex: "0",
        "aria-label": `${node.number ? `Acción ${node.number}` : nodeLabel(node)}: ${node.title}${isRunning ? " (en curso)" : isInterrupted ? " (interrumpida)" : ""}`,
      });

      const hitGroup = createSvgEl("g", { class: "node-hit" });

      if (node.type === "session_start" || node.type === "session_end") {
        hitGroup.appendChild(
          rc.ellipse(
            node.x + node.width / 2,
            node.y + node.height / 2,
            node.width,
            node.height,
            {
              stroke: nodeStroke,
              fill: colors.fill,
              fillStyle: "hachure",
              hachureGap: 7,
              strokeWidth: nodeStrokeWidth,
              roughness: 1.15,
              seed: node.seed,
            },
          ),
        );
      } else {
        hitGroup.appendChild(
          rc.rectangle(node.x, node.y, node.width, node.height, {
            stroke: nodeStroke,
            fill: colors.fill,
            fillStyle: "hachure",
            hachureGap: 8,
            fillWeight: 1.1,
            strokeWidth: nodeStrokeWidth,
            strokeLineDash:
              isRunning || isInterrupted || node.type === "thought" ? [6, 4] : undefined,
            roughness: 1.2,
            seed: node.seed,
          }),
        );
      }

      // Inner translucent paper backdrop for crisp typography readability over hachure
      if (node.type !== "session_start" && node.type !== "session_end") {
        hitGroup.appendChild(
          createSvgEl("rect", {
            x: node.x + 8,
            y: node.y + 8,
            width: node.width - 16,
            height: node.height - 16,
            rx: node.type === "subagent" ? 10 : 6,
            fill: "rgba(255, 255, 255, 0.72)",
          }),
        );
      }

      const isBoundary = node.type === "session_start" || node.type === "session_end";
      const stepText = createSvgEl("text", {
        x: isBoundary ? node.x + node.width / 2 : node.x + 32,
        y: isBoundary ? node.y + 18 : node.y + 23,
        class: "node-step-label",
        "text-anchor": isBoundary ? "middle" : "start",
      });
      stepText.textContent = nodeLabel(node);
      if (!isBoundary) hitGroup.appendChild(logoImage(node.harness, node.x + 13, node.y + 12));
      hitGroup.appendChild(stepText);

      if (isRunning) {
        const runningText = createSvgEl("text", {
          x: node.x + node.width - 14,
          y: node.y + 23,
          class: "node-running-label",
          "text-anchor": "end",
          "data-elapsed-start": String(node.timestamp),
        });
        const elapsedSec = Math.max(0, (Date.now() - node.timestamp) / 1000);
        runningText.textContent = `en curso · ${elapsedSec.toFixed(1)}s`;
        hitGroup.appendChild(runningText);
      } else if (isInterrupted) {
        const intText = createSvgEl("text", {
          x: node.x + node.width - 14,
          y: node.y + 23,
          class: "node-interrupted-label",
          "text-anchor": "end",
        });
        intText.textContent = "interrumpida";
        hitGroup.appendChild(intText);
      }

      // Collapsed event count pill (×N)
      if (node.badgeCount > 1) {
        hitGroup.appendChild(
          createSvgEl("rect", {
            x: node.x + node.width - 42,
            y: node.y + 10,
            width: 30,
            height: 18,
            rx: 9,
            fill: colors.accent,
          }),
        );
        const badgeText = createSvgEl("text", {
          x: node.x + node.width - 27,
          y: node.y + 23,
          fill: "#ffffff",
          "font-family": "var(--font-mono)",
          "font-size": 10.5,
          "font-weight": 600,
          "text-anchor": "middle",
        });
        badgeText.textContent = `×${node.badgeCount}`;
        hitGroup.appendChild(badgeText);
      }

      const lines = wrapTitle(node.title, Math.floor((node.width - 28) / 7.4));
      lines.forEach((line, index) => {
        const titleEl = createSvgEl("text", {
          x: isBoundary ? node.x + node.width / 2 : node.x + 14,
          y: node.y + (isBoundary ? 40 : lines.length > 1 ? 44 : 52) + index * 16,
          class: "node-title-text",
          "text-anchor": isBoundary ? "middle" : "start",
        });
        titleEl.textContent = line;
        hitGroup.appendChild(titleEl);
      });
      const tooltip = createSvgEl("title", {});
      tooltip.textContent = node.title;
      hitGroup.appendChild(tooltip);

      // Subtitle / stats line
      if (node.subtitle) {
        const subEl = createSvgEl("text", {
          x: node.type === "session_start" || node.type === "session_end" ? node.x + node.width / 2 : node.x + 14,
          y: isBoundary ? node.y + 55 : node.y + 76,
          class: "node-sub-text",
          "text-anchor": node.type === "session_start" || node.type === "session_end" ? "middle" : "start",
        });
        subEl.textContent = node.subtitle;
        hitGroup.appendChild(subEl);
      }

      group.appendChild(hitGroup);
      group.addEventListener("click", (e) => {
        e.stopPropagation();
        this.onSelectNode(node);
      });
      group.addEventListener("keydown", (e) => {
        if (e.key === "Enter" || e.key === " ") {
          e.preventDefault();
          this.onSelectNode(node);
        }
      });

      this.viewport.appendChild(group);
    }

    this.applyTransform();
  }
}
