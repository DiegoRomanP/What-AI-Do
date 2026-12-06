export type EventType =
  | "session_start"
  | "thought"
  | "explore"
  | "file_read"
  | "file_edit"
  | "tool_call"
  | "command"
  | "session_end";

export type EventSource = "mcp" | "pi-bridge" | "claude-hook" | "codex-hook" | "watcher";

export type SessionStatus = "active" | "completed" | "failed" | "stopped";

export interface DiffLine {
  kind: "add" | "del" | "context";
  oldLine: number | null;
  newLine: number | null;
  text: string;
}

export interface DiffHunk {
  oldStart: number;
  oldLines: number;
  newStart: number;
  newLines: number;
  header: string;
  lines: DiffLine[];
}

export interface SessionStartPayload {
  title: string;
  agentName: string;
  model?: string;
  workspaceRoot?: string;
  prompt?: string;
}

export interface ThoughtPayload {
  summary: string;
  detail: string;
  kind?: "plan" | "thinking" | "decision" | "response";
}

export interface ExplorePayload {
  path: string;
  action: "list" | "find" | "grep";
  pattern?: string;
  entries: string[];
  totalCount?: number;
}

export interface FileReadPayload {
  path: string;
  lineStart?: number;
  lineEnd?: number;
  preview?: string;
  byteSize?: number;
  redacted?: boolean;
}

export interface FileEditPayload {
  path: string;
  changeType: "create" | "modify" | "delete" | "rename";
  summary?: string;
  diffHunks: DiffHunk[];
  additions: number;
  deletions: number;
  redacted?: boolean;
  skippedReason?: "sensitive" | "binary" | "too_large";
  contentHash?: string;
}

export interface ToolCallPayload {
  toolName: string;
  args?: unknown;
  resultPreview?: string;
  status: "ok" | "error";
}

export interface CommandPayload {
  command: string;
  cwd?: string;
  exitCode?: number | null;
  stdout?: string;
  stderr?: string;
  status: "ok" | "error";
}

export interface SessionEndPayload {
  status: "completed" | "failed" | "stopped";
  summary?: string;
}

export type EventPayloadMap = {
  session_start: SessionStartPayload;
  thought: ThoughtPayload;
  explore: ExplorePayload;
  file_read: FileReadPayload;
  file_edit: FileEditPayload;
  tool_call: ToolCallPayload;
  command: CommandPayload;
  session_end: SessionEndPayload;
};

export interface TraceEvent<T extends EventType = EventType> {
  id: string;
  sessionId: string;
  seq: number;
  type: T;
  source: EventSource;
  turnIndex?: number;
  toolCallId?: string;
  parentToolCallId?: string;
  timestamp: number;
  durationMs?: number;
  payload: EventPayloadMap[T];
}

export interface TraceEventInput<T extends EventType = EventType> {
  id?: string;
  type: T;
  source: EventSource;
  turnIndex?: number;
  toolCallId?: string;
  parentToolCallId?: string;
  timestamp?: number;
  durationMs?: number;
  payload: EventPayloadMap[T];
}

export interface TraceSession {
  id: string;
  title: string;
  agentName: string;
  model?: string;
  workspaceRoot?: string;
  prompt?: string;
  status: SessionStatus;
  createdAt: number;
  updatedAt: number;
  endedAt?: number;
  summary?: string;
  eventCount: number;
  filesEdited: number;
  totalAdditions: number;
  totalDeletions: number;
}

export type LayoutMode = "wrapped" | "horizontal" | "vertical";

export interface GraphNode {
  id: string;
  eventIds: string[];
  primaryEventId: string;
  seq: number;
  stepNumber: number;
  type: EventType;
  source: EventSource;
  title: string;
  subtitle?: string;
  turnIndex?: number;
  timestamp: number;
  durationMs?: number;
  phaseId?: string;
  badgeCount: number;
  status?: "ok" | "error";
  stats?: {
    additions?: number;
    deletions?: number;
    entriesCount?: number;
  };
  filePath?: string;
  x: number;
  y: number;
  width: number;
  height: number;
  seed: number;
}

export interface GraphEdge {
  id: string;
  from: string;
  to: string;
  kind: "sequence" | "reference";
  label?: string;
  dashed: boolean;
}

export interface PhaseFrame {
  id: string;
  kind: "explore" | "edit" | "verify";
  label: string;
  nodeIds: string[];
  x: number;
  y: number;
  width: number;
  height: number;
  seed: number;
}

export interface CompiledGraph {
  session: TraceSession;
  layout: LayoutMode;
  nodes: GraphNode[];
  edges: GraphEdge[];
  phases: PhaseFrame[];
  bounds: {
    width: number;
    height: number;
  };
  summary: {
    totalNodes: number;
    totalEvents: number;
    filesRead: number;
    filesEdited: number;
    foldersExplored: number;
    commandsRun: number;
    toolsCalled: number;
    thoughtsRecorded: number;
    totalAdditions: number;
    totalDeletions: number;
  };
}
