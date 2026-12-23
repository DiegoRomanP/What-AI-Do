import type { CompiledGraph, EventType, GraphNode, PhaseFrame } from "./types";

interface ExcalidrawBinding {
  elementId: string;
  focus: number;
  gap: number;
}

export interface ExcalidrawElement {
  id: string;
  type: "rectangle" | "ellipse" | "text" | "arrow";
  x: number;
  y: number;
  width: number;
  height: number;
  angle: number;
  strokeColor: string;
  backgroundColor: string;
  fillStyle: "hachure" | "solid";
  strokeWidth: number;
  strokeStyle: "solid" | "dashed" | "dotted";
  roughness: number;
  opacity: number;
  groupIds: string[];
  frameId: null;
  roundness: { type: number } | null;
  seed: number;
  version: number;
  versionNonce: number;
  isDeleted: boolean;
  boundElements: Array<{ id: string; type: "text" | "arrow" }> | null;
  updated: number;
  link: null;
  locked: boolean;
  text?: string;
  fontSize?: number;
  fontFamily?: number;
  textAlign?: "left" | "center";
  verticalAlign?: "top" | "middle";
  containerId?: string | null;
  originalText?: string;
  lineHeight?: number;
  points?: Array<[number, number]>;
  startBinding?: ExcalidrawBinding | null;
  endBinding?: ExcalidrawBinding | null;
  startArrowhead?: null;
  endArrowhead?: "arrow" | null;
}

export interface ExcalidrawDocument {
  type: "excalidraw";
  version: 2;
  source: string;
  elements: ExcalidrawElement[];
  appState: {
    gridSize: number;
    viewBackgroundColor: string;
  };
  files: Record<string, never>;
}

const NODE_PALETTE: Record<EventType, { stroke: string; bg: string }> = {
  session_start: { stroke: "#475569", bg: "#e2e8f0" },
  session_end: { stroke: "#475569", bg: "#e2e8f0" },
  thought: { stroke: "#9333ea", bg: "#f3e8ff" },
  explore: { stroke: "#d97706", bg: "#fef3c7" },
  file_read: { stroke: "#2563eb", bg: "#dbeafe" },
  file_edit: { stroke: "#16a34a", bg: "#dcfce7" },
  tool_call: { stroke: "#0d9488", bg: "#ccfbf1" },
  subagent: { stroke: "#db2777", bg: "#fce7f3" },
  command: { stroke: "#475569", bg: "#f1f5f9" },
};

const PHASE_PALETTE: Record<PhaseFrame["kind"], { stroke: string; bg: string }> = {
  explore: { stroke: "#d97706", bg: "#fffbeb" },
  edit: { stroke: "#16a34a", bg: "#f0fdf4" },
  run: { stroke: "#64748b", bg: "#f8fafc" },
  verify: { stroke: "#4f46e5", bg: "#eef2ff" },
};

function baseElement(
  id: string,
  type: ExcalidrawElement["type"],
  x: number,
  y: number,
  width: number,
  height: number,
  seed: number,
  updated: number,
): ExcalidrawElement {
  return {
    id,
    type,
    x,
    y,
    width,
    height,
    angle: 0,
    strokeColor: "#1e293b",
    backgroundColor: "transparent",
    fillStyle: "hachure",
    strokeWidth: 2,
    strokeStyle: "solid",
    roughness: 1,
    opacity: 100,
    groupIds: [],
    frameId: null,
    roundness: type === "rectangle" ? { type: 3 } : null,
    seed,
    version: 1,
    versionNonce: seed + 17,
    isDeleted: false,
    boundElements: [],
    updated,
    link: null,
    locked: false,
  };
}

function nodeLabel(node: GraphNode): string {
  const badge = node.badgeCount > 1 ? ` (×${node.badgeCount})` : "";
  const prefix = node.number ? `#${node.number} ` : "";
  const header = wrapText(`${prefix}${node.title}${badge}`);
  return node.subtitle ? `${header}\n${node.subtitle}` : header;
}

function wrapText(text: string, width = 28, maxLines = 3): string {
  const lines = [""];
  for (const word of text.split(" ")) {
    const line = lines[lines.length - 1];
    if (!line) lines[lines.length - 1] = word;
    else if (line.length + word.length < width) lines[lines.length - 1] = `${line} ${word}`;
    else lines.push(word);
  }
  const shown = lines.slice(0, maxLines).map((line) => (line.length > width ? `${line.slice(0, width - 1)}…` : line));
  if (lines.length > maxLines) shown[maxLines - 1] = `${shown[maxLines - 1].slice(0, width - 1)}…`;
  return shown.join("\n");
}

export function exportToExcalidraw(graph: CompiledGraph): ExcalidrawDocument {
  const updated = graph.session.updatedAt || Date.now();
  const elements: ExcalidrawElement[] = [];

  // 1. Phase background frames
  for (const phase of graph.phases) {
    const colors = PHASE_PALETTE[phase.kind];
    const frameId = `ex_${phase.id}`;
    const frameEl = baseElement(
      frameId,
      "rectangle",
      phase.x,
      phase.y,
      phase.width,
      phase.height,
      phase.seed,
      updated,
    );
    frameEl.strokeColor = colors.stroke;
    frameEl.backgroundColor = colors.bg;
    frameEl.fillStyle = "solid";
    frameEl.strokeStyle = "dashed";
    frameEl.strokeWidth = 1;
    frameEl.opacity = 65;
    elements.push(frameEl);

    const labelEl = baseElement(
      `ex_${phase.id}_label`,
      "text",
      phase.x + 12,
      phase.y + 8,
      140,
      20,
      phase.seed + 3,
      updated,
    );
    labelEl.strokeColor = colors.stroke;
    labelEl.text = phase.label.toUpperCase();
    labelEl.originalText = phase.label.toUpperCase();
    labelEl.fontSize = 14;
    labelEl.fontFamily = 1;
    labelEl.textAlign = "left";
    labelEl.verticalAlign = "top";
    labelEl.containerId = null;
    labelEl.lineHeight = 1.25;
    elements.push(labelEl);
  }

  // 2. Node shapes + bound texts
  const shapeIdByNodeId = new Map<string, string>();
  const shapeByNodeId = new Map<string, ExcalidrawElement>();
  const nodeById = new Map<string, GraphNode>();

  for (const node of graph.nodes) {
    nodeById.set(node.id, node);
    const palette =
      node.status === "error"
        ? { stroke: "#dc2626", bg: "#fee2e2" }
        : NODE_PALETTE[node.type];
    const shapeType: "rectangle" | "ellipse" =
      node.type === "session_start" || node.type === "session_end" ? "ellipse" : "rectangle";
    const shapeId = `ex_${node.id}`;
    const textId = `ex_${node.id}_text`;

    const shape = baseElement(
      shapeId,
      shapeType,
      node.x,
      node.y,
      node.width,
      node.height,
      node.seed,
      updated,
    );
    shape.strokeColor = palette.stroke;
    shape.backgroundColor = palette.bg;
    shape.fillStyle = "hachure";
    shape.strokeStyle = node.type === "thought" ? "dashed" : "solid";
    shape.boundElements = [{ id: textId, type: "text" }];

    const text = nodeLabel(node);
    const textEl = baseElement(
      textId,
      "text",
      node.x + 12,
      node.y + 18,
      node.width - 24,
      node.height - 36,
      node.seed + 7,
      updated,
    );
    textEl.strokeColor = "#1e293b";
    textEl.text = text;
    textEl.originalText = text;
    textEl.fontSize = 15;
    textEl.fontFamily = 1;
    textEl.textAlign = "center";
    textEl.verticalAlign = "middle";
    textEl.containerId = shapeId;
    textEl.lineHeight = 1.25;
    textEl.boundElements = null;

    shapeIdByNodeId.set(node.id, shapeId);
    shapeByNodeId.set(node.id, shape);
    elements.push(shape, textEl);
  }

  // 3. Arrows for sequence & reference edges
  for (const edge of graph.edges) {
    const fromNode = nodeById.get(edge.from);
    const toNode = nodeById.get(edge.to);
    const fromShapeId = shapeIdByNodeId.get(edge.from);
    const toShapeId = shapeIdByNodeId.get(edge.to);
    if (!fromNode || !toNode || !fromShapeId || !toShapeId) continue;

    const startX = fromNode.x + fromNode.width / 2;
    const startY = fromNode.y + fromNode.height / 2;
    const endX = toNode.x + toNode.width / 2;
    const endY = toNode.y + toNode.height / 2;
    const dx = endX - startX;
    const dy = endY - startY;

    const arrowId = `ex_${edge.id}`;
    const arrow = baseElement(
      arrowId,
      "arrow",
      startX,
      startY,
      Math.abs(dx),
      Math.abs(dy),
      (fromNode.seed ^ toNode.seed) || 11,
      updated,
    );
    arrow.strokeColor =
      edge.kind === "reference" ? "#16a34a" : edge.kind === "branch" ? "#db2777" : "#64748b";
    arrow.strokeStyle = edge.dashed ? "dashed" : "solid";
    arrow.strokeWidth = edge.kind === "reference" ? 1.5 : 2;
    arrow.points = [
      [0, 0],
      [dx, dy],
    ];
    arrow.startBinding = { elementId: fromShapeId, focus: 0, gap: 6 };
    arrow.endBinding = { elementId: toShapeId, focus: 0, gap: 6 };
    arrow.startArrowhead = null;
    arrow.endArrowhead = "arrow";
    arrow.boundElements = null;

    shapeByNodeId.get(edge.from)?.boundElements?.push({ id: arrowId, type: "arrow" });
    shapeByNodeId.get(edge.to)?.boundElements?.push({ id: arrowId, type: "arrow" });
    elements.push(arrow);
  }

  return {
    type: "excalidraw",
    version: 2,
    source: "mcp-what-ai-do",
    elements,
    appState: {
      gridSize: 20,
      viewBackgroundColor: "#faf9f6",
    },
    files: {},
  };
}
