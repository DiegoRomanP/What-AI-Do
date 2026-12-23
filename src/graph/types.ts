import type { ConcreteHarnessId } from "../harness/types";

export type EventType =
  | "session_start"
  | "thought"
  | "explore"
  | "file_read"
  | "file_edit"
  | "tool_call"
  | "command"
  | "subagent"
  | "session_end";

export type EventSource =
  | "mcp"
  | "pi-bridge"
  | "pi-bridge-child"
  | "claude-hook"
  | "claude-hook-child"
  | "codex-hook"
  | "antigravity-hook"
  | "opencode-plugin"
  | "watcher";

export type SessionStatus = "active" | "completed" | "failed" | "stopped";

export type EventState = "running" | "interrupted";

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

export interface Described {
  description?: string;
}

export interface ThoughtPayload {
  summary: string;
  detail: string;
  kind?: "prompt" | "plan" | "thinking" | "decision" | "response";
  requestId?: string;
}

export interface ExplorePayload extends Described {
  path: string;
  action: "list" | "find" | "grep";
  pattern?: string;
  entries: string[];
  totalCount?: number;
}

export interface FileReadPayload extends Described {
  path: string;
  lineStart?: number;
  lineEnd?: number;
  preview?: string;
  byteSize?: number;
  redacted?: boolean;
}

export interface FileEditPayload extends Described {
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

export interface ToolCallPayload extends Described {
  toolName: string;
  args?: unknown;
  resultPreview?: string;
  status: "ok" | "error";
}

export interface CommandPayload extends Described {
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

export interface SubagentPayload extends Described {
  agentName: string;
  task: string;
  prompt?: string;
  status: "running" | "ok" | "error";
  runId?: string;
  childSessionId?: string;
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
  subagent: SubagentPayload;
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
  state?: EventState;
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
  state?: EventState;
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
  parentSessionId?: string;
  runId?: string;
  agentType?: string;
  originToolCallId?: string;
}

export type LayoutMode = "wrapped" | "horizontal" | "vertical";

export interface GraphNode {
  id: string;
  eventIds: string[];
  primaryEventId: string;
  seq: number;
  stepNumber: number;
  number?: string;
  category?: ActivityCategory;
  harness?: ConcreteHarnessId;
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
  state?: EventState;
  stats?: {
    additions?: number;
    deletions?: number;
    entriesCount?: number;
  };
  filePath?: string;
  /** Session that owns the underlying event. Undefined/root session for main nodes. */
  sessionId?: string;
  /** Child session id when this node belongs to a subagent branch. */
  branchId?: string;
  agentName?: string;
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
  kind: "sequence" | "reference" | "branch";
  label?: string;
  dashed: boolean;
}

export interface GraphBranch {
  id: string;
  anchorNodeId: string;
  agentName: string;
  task: string;
  status: "running" | "ok" | "error";
  runId?: string;
  nodeIds: string[];
  eventIds: string[];
  x: number;
  y: number;
  width: number;
  height: number;
  seed: number;
}

export interface PhaseFrame {
  id: string;
  kind: "explore" | "edit" | "run" | "verify";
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
  branches: GraphBranch[];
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
    subagents: number;
    totalAdditions: number;
    totalDeletions: number;
  };
}

export interface SessionTree {
  session: TraceSession;
  events: TraceEvent[];
  children: SessionTree[];
}

export type ActivityCategory = "explore" | "edit" | "run" | "verify" | "delegate" | "other";

export type ActivityStatus = "ok" | "error" | "running" | "interrupted";

export interface ActionDescription {
  category: ActivityCategory;
  sentence: string;
  outcome?: string;
}

export interface ActivitySubagent {
  sessionId?: string;
  name: string;
  task?: string;
  result?: string;
  harness?: ConcreteHarnessId;
  model?: string;
  status: SessionStatus;
  updatedAt: number;
  groups: ActivityGroup[];
}

export interface ActivityAction extends ActionDescription {
  number: string;
  path?: string;
  sessionId: string;
  primaryEventId: string;
  eventIds: string[];
  status: ActivityStatus;
  harness?: ConcreteHarnessId;
  timestamp: number;
  durationMs?: number;
  parallelWith?: string[];
  subagent?: ActivitySubagent;
}

export interface ActivityGroup {
  prompt?: string;
  actions: ActivityAction[];
}

export interface ActivityTree {
  session: TraceSession;
  harness?: ConcreteHarnessId;
  groups: ActivityGroup[];
}
