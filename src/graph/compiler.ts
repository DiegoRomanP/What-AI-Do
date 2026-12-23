import { compileActivity, harnessOf } from "./activity";
import { describeEvent, eventStatus, shortPath, truncateText } from "./describe";
import type {
  ActivityAction,
  ActivityCategory,
  ActivityGroup,
  CompiledGraph,
  EventType,
  ExplorePayload,
  FileEditPayload,
  FileReadPayload,
  GraphBranch,
  GraphEdge,
  GraphNode,
  LayoutMode,
  PhaseFrame,
  SessionEndPayload,
  SessionStartPayload,
  SessionTree,
  ThoughtPayload,
  ToolCallPayload,
  TraceEvent,
  TraceSession,
} from "./types";

const NODE_WIDTH = 236;
const NODE_HEIGHT = 96;
const PILL_WIDTH = 200;
const PILL_HEIGHT = 64;
const GAP_X = 76;
const GAP_Y = 74;
const MARGIN_X = 72;
const MARGIN_Y = 76;
const WRAP_COLUMNS = 4;

function deterministicSeed(input: string): number {
  let hash = 2166136261;
  for (let i = 0; i < input.length; i++) {
    hash ^= input.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  return (hash >>> 0) % 2147483647 || 1;
}

function getFilePath(event: TraceEvent): string | undefined {
  if (event.type === "file_read") return (event.payload as FileReadPayload).path;
  if (event.type === "file_edit") return (event.payload as FileEditPayload).path;
  if (event.type === "explore") return (event.payload as ExplorePayload).path;
  return undefined;
}

const PHASE_LABELS: Record<PhaseFrame["kind"], string> = {
  explore: "Explorar",
  edit: "Editar",
  run: "Ejecutar",
  verify: "Verificar",
};

const THOUGHT_LABELS: Record<NonNullable<ThoughtPayload["kind"]>, string> = {
  prompt: "petición",
  plan: "plan",
  thinking: "razonamiento",
  decision: "decisión",
  response: "respuesta",
};

const CHANGE_LABELS: Record<FileEditPayload["changeType"], string> = {
  create: "creado",
  modify: "modificado",
  delete: "eliminado",
  rename: "renombrado",
};

const SKIP_LABELS: Record<NonNullable<FileEditPayload["skippedReason"]>, string> = {
  sensitive: "sensible",
  binary: "binario",
  too_large: "demasiado grande",
};

const STATUS_TYPES = new Set<EventType>(["tool_call", "command", "subagent", "session_end"]);

function phaseKindFor(category: ActivityCategory | undefined): PhaseFrame["kind"] | null {
  return category && category in PHASE_LABELS ? (category as PhaseFrame["kind"]) : null;
}

function nodeSizeForType(type: EventType): { width: number; height: number } {
  if (type === "session_start" || type === "session_end") {
    return { width: PILL_WIDTH, height: PILL_HEIGHT };
  }
  return { width: NODE_WIDTH, height: NODE_HEIGHT };
}

function buildSubtitle(events: TraceEvent[], action: ActivityAction | undefined): string | undefined {
  const first = events[0];
  const last = events[events.length - 1];

  switch (first.type) {
    case "session_start": {
      const p = first.payload as SessionStartPayload;
      return truncateText(p.model ? `${p.agentName} · ${p.model}` : p.agentName, 30);
    }
    case "session_end": {
      const { summary } = first.payload as SessionEndPayload;
      return summary ? truncateText(summary, 30) : undefined;
    }
    case "thought":
      return THOUGHT_LABELS[(first.payload as ThoughtPayload).kind ?? "thinking"];
    case "explore": {
      const { pattern } = first.payload as ExplorePayload;
      const items = `${countEntries(events)} elementos`;
      return pattern ? truncateText(`/${pattern}/ · ${items}`, 30) : items;
    }
    case "file_read": {
      const ranges = events
        .map((ev) => ev.payload as FileReadPayload)
        .filter((p) => p.lineStart && p.lineEnd)
        .map((p) => `L${p.lineStart}-${p.lineEnd}`);
      const lastRange = ranges[ranges.length - 1];
      if (events.length === 1) return lastRange ?? "lectura";
      return `${events.length} lecturas${lastRange ? ` · ${lastRange}` : ""}`;
    }
    case "file_edit": {
      const p = last.payload as FileEditPayload;
      const { additions, deletions } = sumChanges(events);
      const suffix = p.skippedReason ? ` (${SKIP_LABELS[p.skippedReason]})` : p.redacted ? " (oculto)" : "";
      return `+${additions} −${deletions} · ${CHANGE_LABELS[p.changeType] ?? "modificado"}${suffix}`;
    }
    case "tool_call": {
      const p = first.payload as ToolCallPayload;
      return p.status === "error" ? "falló" : truncateText(p.resultPreview || p.toolName || "herramienta", 30);
    }
    case "command":
      if (first.state) return first.state === "running" ? "en ejecución" : "interrumpido";
      return action?.outcome ?? "correcto";
    case "subagent":
      return action?.subagent ? truncateText(action.subagent.name, 30) : undefined;
  }
}

function countEntries(events: TraceEvent[]): number {
  return events.reduce((total, ev) => {
    const p = ev.payload as ExplorePayload;
    return total + (p.totalCount ?? p.entries?.length ?? 0);
  }, 0);
}

function sumChanges(events: TraceEvent[]): { additions: number; deletions: number } {
  return {
    additions: events.reduce((sum, ev) => sum + ((ev.payload as FileEditPayload).additions ?? 0), 0),
    deletions: events.reduce((sum, ev) => sum + ((ev.payload as FileEditPayload).deletions ?? 0), 0),
  };
}

function buildNodeMeta(
  events: TraceEvent[],
  actions: Map<string, ActivityAction>,
): Pick<GraphNode, "title" | "subtitle" | "number" | "category" | "harness" | "status" | "stats" | "filePath"> {
  const first = events[0];
  const action = actions.get(first.id);
  const lastNumber = actions.get(events[events.length - 1].id)?.number;
  const isLifecycle = first.type === "session_start" || first.type === "session_end";
  const described = action ?? describeEvent(first);
  const state = eventStatus(first);
  const harness = harnessOf(first.source);
  const filePath = getFilePath(first);

  return {
    title:
      first.type === "session_start"
        ? truncateText((first.payload as SessionStartPayload).title || described.sentence, 26)
        : described.sentence,
    subtitle: buildSubtitle(events, action),
    ...(action
      ? { number: lastNumber && lastNumber !== action.number ? `${action.number}–${lastNumber}` : action.number }
      : {}),
    ...(isLifecycle ? {} : { category: described.category }),
    ...(harness ? { harness } : {}),
    status: STATUS_TYPES.has(first.type) && (state === "ok" || state === "error") ? state : undefined,
    stats:
      first.type === "explore"
        ? { entriesCount: countEntries(events) }
        : first.type === "file_edit"
          ? sumChanges(events)
          : undefined,
    filePath,
  };
}

function canCollapse(group: TraceEvent[], next: TraceEvent): boolean {
  const prev = group[group.length - 1];
  if (prev.state || next.state) return false;
  if (prev.type !== next.type) return false;
  if (prev.type !== "file_read" && prev.type !== "file_edit") return false;
  if (prev.turnIndex !== undefined && next.turnIndex !== undefined && prev.turnIndex !== next.turnIndex) {
    return false;
  }
  const description = (event: TraceEvent) => (event.payload as { description?: string }).description;
  if (description(prev) !== description(next)) return false;
  const prevPath = getFilePath(prev);
  const nextPath = getFilePath(next);
  return Boolean(prevPath && nextPath && prevPath === nextPath);
}

export interface CompileChildInput {
  session: TraceSession;
  events: TraceEvent[];
}

const BRANCH_GAP_Y = 84;
const BRANCH_PAD_X = 32;
const BRANCH_PAD_TOP = 52;
const BRANCH_PAD_BOTTOM = 28;

function collapseGroups(sorted: TraceEvent[]): TraceEvent[][] {
  const groups: TraceEvent[][] = [];
  for (const event of sorted) {
    const lastGroup = groups[groups.length - 1];
    if (lastGroup && canCollapse(lastGroup, event)) {
      lastGroup.push(event);
    } else {
      groups.push([event]);
    }
  }
  return groups;
}

function buildNodesForSession(
  sessionId: string,
  groups: TraceEvent[][],
  layout: LayoutMode,
  actions: Map<string, ActivityAction>,
): GraphNode[] {
  return groups.map((group, index) => {
    const first = group[0];
    const last = group[group.length - 1];
    const meta = buildNodeMeta(group, actions);
    const { width, height } = nodeSizeForType(first.type);

    const cellW = NODE_WIDTH + GAP_X;
    const cellH = NODE_HEIGHT + GAP_Y;
    let x = MARGIN_X;
    let y = MARGIN_Y;

    if (layout === "horizontal") {
      x = MARGIN_X + index * cellW;
      y = MARGIN_Y + (NODE_HEIGHT - height) / 2;
    } else if (layout === "vertical") {
      x = MARGIN_X + (NODE_WIDTH - width) / 2;
      y = MARGIN_Y + index * cellH;
    } else {
      // Wrapped serpentine/reading rows (4 nodes per row, left-to-right for crisp readability)
      const col = index % WRAP_COLUMNS;
      const row = Math.floor(index / WRAP_COLUMNS);
      x = MARGIN_X + col * cellW + (NODE_WIDTH - width) / 2;
      y = MARGIN_Y + row * cellH + (NODE_HEIGHT - height) / 2;
    }

    const totalDuration = group.reduce((sum, ev) => sum + (ev.durationMs ?? 0), 0);
    const nodeState = group.some((ev) => ev.state === "running")
      ? "running"
      : group.some((ev) => ev.state === "interrupted")
        ? "interrupted"
        : undefined;

    return {
      id: `node_${first.id}`,
      eventIds: group.map((e) => e.id),
      primaryEventId: last.id,
      seq: first.seq,
      stepNumber: index + 1,
      type: first.type,
      source: first.source,
      ...meta,
      turnIndex: first.turnIndex,
      timestamp: first.timestamp,
      durationMs: totalDuration > 0 ? totalDuration : undefined,
      badgeCount: group.length,
      ...(nodeState ? { state: nodeState } : {}),
      sessionId,
      x: Math.round(x),
      y: Math.round(y),
      width,
      height,
      seed: deterministicSeed(`${sessionId}:${first.id}`),
    };
  });
}

function buildSequenceEdges(nodes: GraphNode[]): GraphEdge[] {
  const edges: GraphEdge[] = [];
  for (let i = 1; i < nodes.length; i++) {
    const prev = nodes[i - 1];
    const curr = nodes[i];
    edges.push({
      id: `seq_${prev.id}_${curr.id}`,
      from: prev.id,
      to: curr.id,
      kind: "sequence",
      dashed: false,
    });
  }
  return edges;
}

function buildReferenceEdges(nodes: GraphNode[], existing: GraphEdge[]): GraphEdge[] {
  const edges: GraphEdge[] = [];
  const lastReadByPath = new Map<string, GraphNode>();
  for (const node of nodes) {
    if (node.type === "file_read" && node.filePath) {
      lastReadByPath.set(node.filePath, node);
    } else if (node.type === "file_edit" && node.filePath) {
      const readNode = lastReadByPath.get(node.filePath);
      if (readNode && readNode.id !== node.id) {
        const alreadyAdjacent = existing.some(
          (e) => e.kind === "sequence" && e.from === readNode.id && e.to === node.id,
        );
        edges.push({
          id: `ref_${readNode.id}_${node.id}`,
          from: readNode.id,
          to: node.id,
          kind: "reference",
          label: alreadyAdjacent ? undefined : "editado",
          dashed: true,
        });
      }
    }
  }
  return edges;
}

function buildPhases(sessionId: string, nodes: GraphNode[], layout: LayoutMode): PhaseFrame[] {
  const phases: PhaseFrame[] = [];
  let activePhase: { kind: PhaseFrame["kind"]; nodes: GraphNode[] } | null = null;

  const flushPhase = () => {
    if (!activePhase || activePhase.nodes.length === 0) return;
    const minX = Math.min(...activePhase.nodes.map((n) => n.x)) - 22;
    const minY = Math.min(...activePhase.nodes.map((n) => n.y)) - 34;
    const maxX = Math.max(...activePhase.nodes.map((n) => n.x + n.width)) + 22;
    const maxY = Math.max(...activePhase.nodes.map((n) => n.y + n.height)) + 20;
    const phaseId = `phase_${phases.length + 1}_${activePhase.kind}`;

    for (const node of activePhase.nodes) {
      node.phaseId = phaseId;
    }

    phases.push({
      id: phaseId,
      kind: activePhase.kind,
      label: PHASE_LABELS[activePhase.kind],
      nodeIds: activePhase.nodes.map((n) => n.id),
      x: Math.round(minX),
      y: Math.round(minY),
      width: Math.round(maxX - minX),
      height: Math.round(maxY - minY),
      seed: deterministicSeed(`${sessionId}:${phaseId}`),
    });
    activePhase = null;
  };

  for (const node of nodes) {
    const kind = phaseKindFor(node.category);
    if (!kind) {
      flushPhase();
      continue;
    }
    if (activePhase && activePhase.kind === kind) {
      // Keep frames compact on wrapped layout: split if wrapping onto a new row would create a giant frame
      const sameRow = activePhase.nodes.every((n) => Math.abs(n.y - node.y) < 30);
      if (layout === "wrapped" && !sameRow) {
        flushPhase();
        activePhase = { kind, nodes: [node] };
      } else {
        activePhase.nodes.push(node);
      }
    } else {
      flushPhase();
      activePhase = { kind, nodes: [node] };
    }
  }
  flushPhase();
  return phases;
}

function findAnchorNode(parentNodes: GraphNode[], spawnEventId: string, child: TraceSession): string {
  const exact = parentNodes.find((node) => node.eventIds.includes(spawnEventId));
  if (exact) return exact.id;
  const preceding = parentNodes.filter((node) => node.timestamp <= child.createdAt);
  const nearest = [...preceding].reverse().find((node) => node.type === "subagent") ?? preceding.at(-1);
  return (nearest ?? parentNodes.at(-1))?.id ?? "";
}

function buildSessionTree(session: TraceSession, events: TraceEvent[], descendants: CompileChildInput[]): SessionTree {
  const root: SessionTree = { session, events, children: [] };
  const pending = new Map(descendants.map((child) => [child.session.id, child]));
  pending.delete(session.id);

  const adopt = (parent: SessionTree, child: CompileChildInput): void => {
    pending.delete(child.session.id);
    const node: SessionTree = { ...child, children: [] };
    parent.children.push(node);
    attach(node);
  };
  const attach = (parent: SessionTree): void => {
    for (const child of pending.values()) {
      if (child.session.parentSessionId === parent.session.id) adopt(parent, child);
    }
  };

  attach(root);
  while (pending.size) {
    const remaining = [...pending.values()];
    const next = remaining.find((child) => !pending.has(child.session.parentSessionId ?? "")) ?? remaining[0];
    adopt(root, next);
  }
  return root;
}

function indexActions(
  groups: ActivityGroup[],
  byEvent: Map<string, ActivityAction>,
  spawnBySession: Map<string, string>,
): void {
  for (const action of groups.flatMap((group) => group.actions)) {
    for (const eventId of action.eventIds) byEvent.set(eventId, action);
    if (!action.subagent) continue;
    if (action.subagent.sessionId) spawnBySession.set(action.subagent.sessionId, action.primaryEventId);
    indexActions(action.subagent.groups, byEvent, spawnBySession);
  }
}

function branchStatus(child: TraceSession, events: TraceEvent[]): GraphBranch["status"] {
  const end = [...events].reverse().find((ev) => ev.type === "session_end");
  if (end && (end.payload as SessionEndPayload).status === "failed") return "error";
  if (child.status === "failed") return "error";
  if (child.status === "active") return "running";
  return "ok";
}

export function compileGraph(
  session: TraceSession,
  events: TraceEvent[],
  layout: LayoutMode = "wrapped",
  children: CompileChildInput[] = [],
): CompiledGraph {
  const actions = new Map<string, ActivityAction>();
  const spawnBySession = new Map<string, string>();
  const tree = buildSessionTree(session, events, children);
  indexActions(compileActivity(tree).groups, actions, spawnBySession);

  const sorted = [...events].sort((a, b) => a.seq - b.seq);
  const rootGroups = collapseGroups(sorted);
  const rootNodes = buildNodesForSession(session.id, rootGroups, layout, actions);
  const phases = buildPhases(session.id, rootNodes, layout);

  const allNodes: GraphNode[] = [...rootNodes];
  const edges: GraphEdge[] = [];
  edges.push(...buildSequenceEdges(rootNodes));
  edges.push(...buildReferenceEdges(rootNodes, edges));

  const rootBottom = rootNodes.length
    ? Math.max(
        ...rootNodes.map((n) => n.y + n.height),
        ...phases.map((p) => p.y + p.height),
      )
    : MARGIN_Y + 200;

  const branches: GraphBranch[] = [];
  let cursorY = rootBottom + BRANCH_GAP_Y;

  const addBranch = (child: SessionTree, parentNodes: GraphNode[], parentAnchorId: string): void => {
    const childSorted = [...child.events].sort((a, b) => a.seq - b.seq);
    // The branch header already summarizes this child session lifecycle.
    const visibleChildEvents = childSorted.filter(
      (ev) => ev.type !== "session_start" && ev.type !== "session_end",
    );
    const childGroups = collapseGroups(visibleChildEvents);
    const childNodes = buildNodesForSession(child.session.id, childGroups, layout, actions);
    const agentName = child.session.agentName || "subagente";
    for (const node of childNodes) {
      node.branchId = child.session.id;
      node.agentName = agentName;
    }

    const anchorNodeId =
      findAnchorNode(parentNodes, spawnBySession.get(child.session.id) ?? "", child.session) || parentAnchorId;
    const startEv = childSorted.find((ev) => ev.type === "session_start");
    const task =
      child.session.prompt ??
      (startEv ? ((startEv.payload as SessionStartPayload).prompt ?? "") : "");

    if (childNodes.length > 0) {
      const minX = Math.min(...childNodes.map((n) => n.x));
      const minY = Math.min(...childNodes.map((n) => n.y));
      const maxX = Math.max(...childNodes.map((n) => n.x + n.width));
      const maxY = Math.max(...childNodes.map((n) => n.y + n.height));
      const dy = cursorY + BRANCH_PAD_TOP - minY;
      for (const node of childNodes) node.y = Math.round(node.y + dy);

      const frameX = Math.min(MARGIN_X - 24, minX - BRANCH_PAD_X);
      const frameY = cursorY;
      const frameWidth = Math.max(320, maxX - minX + BRANCH_PAD_X * 2);
      const frameHeight = maxY - minY + BRANCH_PAD_TOP + BRANCH_PAD_BOTTOM;

      branches.push({
        id: child.session.id,
        anchorNodeId,
        agentName,
        task,
        status: branchStatus(child.session, childSorted),
        runId: child.session.runId,
        nodeIds: childNodes.map((n) => n.id),
        eventIds: childSorted.map((e) => e.id),
        x: Math.round(frameX),
        y: Math.round(frameY),
        width: Math.round(frameWidth),
        height: Math.round(frameHeight),
        seed: deterministicSeed(`${session.id}:branch:${child.session.id}`),
      });

      if (anchorNodeId) {
        edges.push({
          id: `branch_${anchorNodeId}_${childNodes[0].id}`,
          from: anchorNodeId,
          to: childNodes[0].id,
          kind: "branch",
          label: `subagente ${agentName}`,
          dashed: true,
        });
      }
      edges.push(...buildSequenceEdges(childNodes));
      edges.push(...buildReferenceEdges(childNodes, edges));
      allNodes.push(...childNodes);
      cursorY = frameY + frameHeight + BRANCH_GAP_Y;
    } else {
      branches.push({
        id: child.session.id,
        anchorNodeId,
        agentName,
        task,
        status: branchStatus(child.session, childSorted),
        runId: child.session.runId,
        nodeIds: [],
        eventIds: childSorted.map((e) => e.id),
        x: MARGIN_X - 24,
        y: Math.round(cursorY),
        width: 420,
        height: 110,
        seed: deterministicSeed(`${session.id}:branch:${child.session.id}`),
      });
      cursorY += 110 + BRANCH_GAP_Y;
    }

    for (const next of child.children) addBranch(next, childNodes, anchorNodeId);
  };

  for (const child of tree.children) addBranch(child, rootNodes, "");

  // Canvas bounds include every branch frame and node
  const maxX = allNodes.length
    ? Math.max(
        ...allNodes.map((n) => n.x + n.width),
        ...phases.map((p) => p.x + p.width),
        ...branches.map((b) => b.x + b.width),
      ) + MARGIN_X
    : 800;
  const maxY = allNodes.length || branches.length
    ? Math.max(
        ...allNodes.map((n) => n.y + n.height),
        ...phases.map((p) => p.y + p.height),
        ...branches.map((b) => b.y + b.height),
      ) + MARGIN_Y
    : 500;

  let filesRead = 0;
  let filesEdited = 0;
  let foldersExplored = 0;
  let commandsRun = 0;
  let toolsCalled = 0;
  let thoughtsRecorded = 0;
  let totalAdditions = 0;
  let totalDeletions = 0;

  const allEvents: TraceEvent[] = [
    ...sorted,
    ...children.flatMap((child) => [...child.events].sort((a, b) => a.seq - b.seq)),
  ];

  for (const ev of allEvents) {
    if (ev.type === "file_read") filesRead++;
    else if (ev.type === "file_edit") {
      filesEdited++;
      const p = ev.payload as FileEditPayload;
      totalAdditions += p.additions ?? 0;
      totalDeletions += p.deletions ?? 0;
    } else if (ev.type === "explore") foldersExplored++;
    else if (ev.type === "command") commandsRun++;
    else if (ev.type === "tool_call") toolsCalled++;
    else if (ev.type === "thought") thoughtsRecorded++;
  }

  return {
    session,
    layout,
    nodes: allNodes,
    edges,
    phases,
    branches,
    bounds: {
      width: Math.max(800, Math.round(maxX)),
      height: Math.max(480, Math.round(maxY)),
    },
    summary: {
      totalNodes: allNodes.length,
      totalEvents: allEvents.length,
      filesRead,
      filesEdited,
      foldersExplored,
      commandsRun,
      toolsCalled,
      thoughtsRecorded,
      subagents: children.length,
      totalAdditions,
      totalDeletions,
    },
  };
}
