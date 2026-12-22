import type {
  CommandPayload,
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
  SubagentPayload,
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

function shortPath(path: string): string {
  const normalized = path.replace(/\\/g, "/");
  const parts = normalized.split("/").filter(Boolean);
  if (parts.length <= 2) return normalized || ".";
  return `…/${parts.slice(-2).join("/")}`;
}

function truncateText(text: string, max: number): string {
  const single = text.replace(/\s+/g, " ").trim();
  if (single.length <= max) return single;
  return `${single.slice(0, max - 1)}…`;
}

function getFilePath(event: TraceEvent): string | undefined {
  if (event.type === "file_read") return (event.payload as FileReadPayload).path;
  if (event.type === "file_edit") return (event.payload as FileEditPayload).path;
  if (event.type === "explore") return (event.payload as ExplorePayload).path;
  return undefined;
}

function phaseKindForType(type: EventType): PhaseFrame["kind"] | null {
  if (type === "explore" || type === "file_read") return "explore";
  if (type === "file_edit") return "edit";
  if (type === "command") return "verify";
  return null;
}

function phaseLabel(kind: PhaseFrame["kind"]): string {
  if (kind === "explore") return "Explore";
  if (kind === "edit") return "Edit";
  return "Verify";
}

function nodeSizeForType(type: EventType): { width: number; height: number } {
  if (type === "session_start" || type === "session_end") {
    return { width: PILL_WIDTH, height: PILL_HEIGHT };
  }
  return { width: NODE_WIDTH, height: NODE_HEIGHT };
}

function buildNodeMeta(events: TraceEvent[]): {
  title: string;
  subtitle?: string;
  status?: "ok" | "error";
  stats?: GraphNode["stats"];
  filePath?: string;
} {
  const first = events[0];
  const last = events[events.length - 1];

  switch (first.type) {
    case "session_start": {
      const p = first.payload as SessionStartPayload;
      return {
        title: truncateText(p.title || "Session Start", 26),
        subtitle: truncateText(p.model ? `${p.agentName} · ${p.model}` : p.agentName, 30),
      };
    }
    case "session_end": {
      const p = first.payload as SessionEndPayload;
      return {
        title: p.status === "failed" ? "Session Failed" : p.status === "stopped" ? "Session Stopped" : "Session Done",
        subtitle: p.summary ? truncateText(p.summary, 30) : p.status,
        status: p.status === "failed" ? "error" : "ok",
      };
    }
    case "thought": {
      const p = first.payload as ThoughtPayload;
      return {
        title: truncateText(p.summary || "Reasoning", 28),
        subtitle: p.kind ? `thought · ${p.kind}` : "thought",
      };
    }
    case "explore": {
      const p = first.payload as ExplorePayload;
      const totalEntries = events.reduce((acc, ev) => {
        const ep = ev.payload as ExplorePayload;
        return acc + (ep.totalCount ?? ep.entries.length);
      }, 0);
      return {
        title: `${p.action}: ${truncateText(shortPath(p.path), 22)}`,
        subtitle: p.pattern
          ? truncateText(`/${p.pattern}/ · ${totalEntries} items`, 30)
          : `${totalEntries} items`,
        stats: { entriesCount: totalEntries },
        filePath: p.path,
      };
    }
    case "file_read": {
      const p = first.payload as FileReadPayload;
      const ranges = events
        .map((ev) => {
          const rp = ev.payload as FileReadPayload;
          if (rp.lineStart && rp.lineEnd) return `L${rp.lineStart}-${rp.lineEnd}`;
          return null;
        })
        .filter(Boolean);
      return {
        title: truncateText(shortPath(p.path), 26),
        subtitle:
          events.length > 1
            ? `${events.length} reads${ranges.length ? ` · ${ranges[ranges.length - 1]}` : ""}`
            : ranges[0] ?? "read file",
        filePath: p.path,
      };
    }
    case "file_edit": {
      const p = last.payload as FileEditPayload;
      const additions = events.reduce((sum, ev) => sum + ((ev.payload as FileEditPayload).additions ?? 0), 0);
      const deletions = events.reduce((sum, ev) => sum + ((ev.payload as FileEditPayload).deletions ?? 0), 0);
      const suffix = p.skippedReason ? ` (${p.skippedReason})` : p.redacted ? " (redacted)" : "";
      return {
        title: truncateText(shortPath(p.path), 26),
        subtitle: `+${additions} -${deletions} · ${p.changeType}${suffix}`,
        stats: { additions, deletions },
        filePath: p.path,
      };
    }
    case "tool_call": {
      const p = first.payload as ToolCallPayload;
      return {
        title: truncateText(p.toolName, 26),
        subtitle: p.status === "error" ? "tool error" : truncateText(p.resultPreview || "tool call", 30),
        status: p.status,
      };
    }
    case "command": {
      const p = first.payload as CommandPayload;
      const codeLabel = p.exitCode === undefined || p.exitCode === null ? p.status : `exit ${p.exitCode}`;
      return {
        title: `$ ${truncateText(p.command, 25)}`,
        subtitle: codeLabel,
        status: p.status,
      };
    }
    case "subagent": {
      const p = first.payload as SubagentPayload;
      const status = p.status === "error" ? "error" : p.status === "running" ? undefined : "ok";
      return {
        title: `Subagent · ${truncateText(p.agentName, 16)}`,
        subtitle: truncateText(p.task || p.summary || p.status, 30),
        status,
      };
    }
  }
}

function canCollapse(group: TraceEvent[], next: TraceEvent): boolean {
  const prev = group[group.length - 1];
  if (prev.state || next.state) return false;
  if (prev.type !== next.type) return false;
  if (prev.type !== "file_read" && prev.type !== "file_edit") return false;
  if (prev.turnIndex !== undefined && next.turnIndex !== undefined && prev.turnIndex !== next.turnIndex) {
    return false;
  }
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
  seedPrefix: string,
): GraphNode[] {
  return groups.map((group, index) => {
    const first = group[0];
    const last = group[group.length - 1];
    const meta = buildNodeMeta(group);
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
      title: meta.title,
      subtitle: meta.subtitle,
      turnIndex: first.turnIndex,
      timestamp: first.timestamp,
      durationMs: totalDuration > 0 ? totalDuration : undefined,
      badgeCount: group.length,
      status: meta.status,
      ...(nodeState ? { state: nodeState } : {}),
      stats: meta.stats,
      filePath: meta.filePath,
      sessionId,
      x: Math.round(x),
      y: Math.round(y),
      width,
      height,
      seed: deterministicSeed(`${seedPrefix}:${first.id}`),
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
          label: alreadyAdjacent ? undefined : "edited",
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
      label: phaseLabel(activePhase.kind),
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
    const kind = phaseKindForType(node.type);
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

function findAnchorNode(rootNodes: GraphNode[], rootEvents: TraceEvent[], child: TraceSession): string {
  const nodeByEventId = new Map<string, GraphNode>();
  for (const node of rootNodes) {
    for (const eventId of node.eventIds) nodeByEventId.set(eventId, node);
  }

  // 1. Exact anchor via the spawning tool call id
  if (child.originToolCallId) {
    for (const ev of rootEvents) {
      if (ev.toolCallId === child.originToolCallId) {
        const node = nodeByEventId.get(ev.id);
        if (node) return node.id;
      }
    }
  }

  // 2. Exact anchor via runId recorded in a parent subagent event
  if (child.runId) {
    for (const ev of rootEvents) {
      if (ev.type !== "subagent") continue;
      const payload = ev.payload as SubagentPayload;
      if (payload.runId === child.runId) {
        const node = nodeByEventId.get(ev.id);
        if (node) return node.id;
      }
    }
  }

  // 3. Correlate the closest parent subagent node created before the child appeared
  const subagentNodes = rootNodes
    .filter((n) => n.type === "subagent" && n.timestamp <= child.createdAt)
    .sort((a, b) => b.timestamp - a.timestamp);
  if (subagentNodes.length > 0) return subagentNodes[0].id;

  // 4. Fallback: nearest preceding root node
  let fallback: GraphNode | undefined;
  for (const node of rootNodes) {
    if (node.timestamp <= child.createdAt) fallback = node;
  }
  return fallback?.id ?? rootNodes[rootNodes.length - 1]?.id ?? "";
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
  const sorted = [...events].sort((a, b) => a.seq - b.seq);
  const rootGroups = collapseGroups(sorted);
  const rootNodes = buildNodesForSession(session.id, rootGroups, layout, session.id);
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

  for (const child of children) {
    const childSorted = [...child.events].sort((a, b) => a.seq - b.seq);
    // The branch header already summarizes this child session lifecycle.
    const visibleChildEvents = childSorted.filter(
      (ev) => ev.type !== "session_start" && ev.type !== "session_end",
    );
    const childGroups = collapseGroups(visibleChildEvents);
    const childNodes = buildNodesForSession(child.session.id, childGroups, layout, child.session.id);
    const agentName = child.session.agentName || "subagent";
    for (const node of childNodes) {
      node.branchId = child.session.id;
      node.agentName = agentName;
    }

    const anchorNodeId = findAnchorNode(rootNodes, sorted, child.session);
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
          label: `subagent ${agentName}`,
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
  }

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
