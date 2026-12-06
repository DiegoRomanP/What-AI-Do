import type {
  CommandPayload,
  CompiledGraph,
  EventType,
  ExplorePayload,
  FileEditPayload,
  FileReadPayload,
  GraphEdge,
  GraphNode,
  LayoutMode,
  PhaseFrame,
  SessionEndPayload,
  SessionStartPayload,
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
  }
}

function canCollapse(group: TraceEvent[], next: TraceEvent): boolean {
  const prev = group[group.length - 1];
  if (prev.type !== next.type) return false;
  if (prev.type !== "file_read" && prev.type !== "file_edit") return false;
  if (prev.turnIndex !== undefined && next.turnIndex !== undefined && prev.turnIndex !== next.turnIndex) {
    return false;
  }
  const prevPath = getFilePath(prev);
  const nextPath = getFilePath(next);
  return Boolean(prevPath && nextPath && prevPath === nextPath);
}

export function compileGraph(
  session: TraceSession,
  events: TraceEvent[],
  layout: LayoutMode = "wrapped",
): CompiledGraph {
  const sorted = [...events].sort((a, b) => a.seq - b.seq);

  // 1. Collapse consecutive file_read or file_edit on the same file within the same turn
  const groups: TraceEvent[][] = [];
  for (const event of sorted) {
    const lastGroup = groups[groups.length - 1];
    if (lastGroup && canCollapse(lastGroup, event)) {
      lastGroup.push(event);
    } else {
      groups.push([event]);
    }
  }

  // 2. Build nodes with deterministic positions
  const nodes: GraphNode[] = groups.map((group, index) => {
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
      stats: meta.stats,
      filePath: meta.filePath,
      x: Math.round(x),
      y: Math.round(y),
      width,
      height,
      seed: deterministicSeed(`${session.id}:${first.id}`),
    };
  });

  // 3. Build sequence edges + dashed read->edit file reference edges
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

  const lastReadByPath = new Map<string, GraphNode>();
  for (const node of nodes) {
    if (node.type === "file_read" && node.filePath) {
      lastReadByPath.set(node.filePath, node);
    } else if (node.type === "file_edit" && node.filePath) {
      const readNode = lastReadByPath.get(node.filePath);
      if (readNode && readNode.id !== node.id) {
        const alreadyAdjacent = edges.some(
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

  // 4. Build contiguous semantic phase frames (Explore / Edit / Verify)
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
      seed: deterministicSeed(`${session.id}:${phaseId}`),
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

  // 5. Compute canvas bounds and summary counters
  const maxX = nodes.length
    ? Math.max(...nodes.map((n) => n.x + n.width), ...phases.map((p) => p.x + p.width)) + MARGIN_X
    : 800;
  const maxY = nodes.length
    ? Math.max(...nodes.map((n) => n.y + n.height), ...phases.map((p) => p.y + p.height)) + MARGIN_Y
    : 500;

  let filesRead = 0;
  let filesEdited = 0;
  let foldersExplored = 0;
  let commandsRun = 0;
  let toolsCalled = 0;
  let thoughtsRecorded = 0;
  let totalAdditions = 0;
  let totalDeletions = 0;

  for (const ev of sorted) {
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
    nodes,
    edges,
    phases,
    bounds: {
      width: Math.max(800, Math.round(maxX)),
      height: Math.max(480, Math.round(maxY)),
    },
    summary: {
      totalNodes: nodes.length,
      totalEvents: sorted.length,
      filesRead,
      filesEdited,
      foldersExplored,
      commandsRun,
      toolsCalled,
      thoughtsRecorded,
      totalAdditions,
      totalDeletions,
    },
  };
}
