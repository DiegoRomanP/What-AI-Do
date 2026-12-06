import rough from "roughjs";
import type {
  CompiledGraph,
  EventType,
  GraphEdge,
  GraphNode,
  PhaseFrame,
} from "../../src/graph/types";

const SVG_NS = "http://www.w3.org/2000/svg";

const NODE_COLORS: Record<EventType, { stroke: string; fill: string; accent: string }> = {
  session_start: { stroke: "#475569", fill: "#e2e8f0", accent: "#334155" },
  session_end: { stroke: "#475569", fill: "#e2e8f0", accent: "#334155" },
  thought: { stroke: "#9333ea", fill: "#f3e8ff", accent: "#7e22ce" },
  explore: { stroke: "#d97706", fill: "#fef3c7", accent: "#b45309" },
  file_read: { stroke: "#2563eb", fill: "#dbeafe", accent: "#1d4ed8" },
  file_edit: { stroke: "#16a34a", fill: "#dcfce7", accent: "#15803d" },
  tool_call: { stroke: "#0d9488", fill: "#ccfbf1", accent: "#0f766e" },
  command: { stroke: "#475569", fill: "#f1f5f9", accent: "#334155" },
};

const PHASE_COLORS: Record<PhaseFrame["kind"], { stroke: string; fill: string }> = {
  explore: { stroke: "#d97706", fill: "rgba(254, 243, 199, 0.35)" },
  edit: { stroke: "#16a34a", fill: "rgba(220, 252, 231, 0.35)" },
  verify: { stroke: "#64748b", fill: "rgba(241, 245, 249, 0.45)" },
};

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
  private activeFilter: string = "all";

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
      if ((e.target as Element).closest(".graph-node")) return;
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
    if (!this.graph || this.graph.nodes.length === 0) {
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
    const bw = Math.max(400, this.graph.bounds.width);
    const bh = Math.max(300, this.graph.bounds.height);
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

  setGraph(graph: CompiledGraph | null, autoFit = false): void {
    this.graph = graph;
    this.render();
    if (autoFit) {
      this.fitToView();
    }
  }

  private matchesFilter(node: GraphNode): boolean {
    if (this.activeFilter === "all") return true;
    if (node.type === "session_start" || node.type === "session_end") return true;
    return node.type === this.activeFilter;
  }

  render(): void {
    while (this.viewport.firstChild) {
      this.viewport.removeChild(this.viewport.firstChild);
    }
    if (!this.graph || this.graph.nodes.length === 0) return;

    const rc = rough.svg(this.svg);
    const nodeById = new Map<string, GraphNode>();
    for (const node of this.graph.nodes) {
      nodeById.set(node.id, node);
    }

    // 1. Render semantic phase frames behind everything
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

    // 2. Render edges
    for (const edge of this.graph.edges) {
      const from = nodeById.get(edge.from);
      const to = nodeById.get(edge.to);
      if (!from || !to) continue;

      const dimmed = !this.matchesFilter(from) || !this.matchesFilter(to);
      const stroke = edge.kind === "reference" ? "#16a34a" : "#64748b";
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

    // 3. Render interactive hand-drawn nodes
    for (const node of this.graph.nodes) {
      const isSelected = node.id === this.selectedNodeId;
      const dimmed = !this.matchesFilter(node);
      const colors =
        node.status === "error"
          ? { stroke: "#dc2626", fill: "#fee2e2", accent: "#991b1b" }
          : NODE_COLORS[node.type];

      const group = createSvgEl("g", {
        class: `graph-node${isSelected ? " selected" : ""}${dimmed ? " dimmed" : ""}`,
        "data-node-id": node.id,
        role: "button",
        tabindex: "0",
        "aria-label": `Step ${node.stepNumber}: ${node.title}`,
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
              stroke: isSelected ? "#2563eb" : colors.stroke,
              fill: colors.fill,
              fillStyle: "hachure",
              hachureGap: 7,
              strokeWidth: isSelected ? 2.8 : 2,
              roughness: 1.15,
              seed: node.seed,
            },
          ),
        );
      } else {
        hitGroup.appendChild(
          rc.rectangle(node.x, node.y, node.width, node.height, {
            stroke: isSelected ? "#2563eb" : colors.stroke,
            fill: colors.fill,
            fillStyle: "hachure",
            hachureGap: 8,
            fillWeight: 1.1,
            strokeWidth: isSelected ? 2.8 : 2,
            strokeLineDash: node.type === "thought" ? [6, 4] : undefined,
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
            rx: 6,
            fill: "rgba(255, 255, 255, 0.72)",
          }),
        );
      }

      // Step number label
      const stepText = createSvgEl("text", {
        x: node.type === "session_start" || node.type === "session_end" ? node.x + node.width / 2 : node.x + 14,
        y: node.type === "session_start" || node.type === "session_end" ? node.y + 18 : node.y + 23,
        class: "node-step-label",
        "text-anchor": node.type === "session_start" || node.type === "session_end" ? "middle" : "start",
      });
      stepText.textContent = `#${node.stepNumber} · ${node.type.replace("_", " ")}`;
      hitGroup.appendChild(stepText);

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

      // Main title
      const titleEl = createSvgEl("text", {
        x: node.type === "session_start" || node.type === "session_end" ? node.x + node.width / 2 : node.x + 14,
        y: node.type === "session_start" || node.type === "session_end" ? node.y + 40 : node.y + 52,
        class: "node-title-text",
        "text-anchor": node.type === "session_start" || node.type === "session_end" ? "middle" : "start",
      });
      titleEl.textContent = node.title;
      hitGroup.appendChild(titleEl);

      // Subtitle / stats line
      if (node.subtitle) {
        const subEl = createSvgEl("text", {
          x: node.type === "session_start" || node.type === "session_end" ? node.x + node.width / 2 : node.x + 14,
          y: node.type === "session_start" || node.type === "session_end" ? node.y + 55 : node.y + 74,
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
