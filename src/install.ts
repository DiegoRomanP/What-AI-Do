import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, resolve } from "node:path";
import type { InstallAction as ProviderInstallAction, InstallContext, ProviderId, ProviderStatus } from "./providers/types";
import { claudeInstall, claudeInspect } from "./providers/claude/install";
import { codexInstall, codexInspect } from "./providers/codex/install";
import { antigravityInstall, antigravityInspect } from "./providers/antigravity/install";
import { piInstall, piInspect } from "./providers/pi/install";
import { opencodeInstall, opencodeInspect } from "./providers/opencode/install";
import { detectHarness } from "./harness/detect";
import { writeProjectConfig } from "./paths";

export type Platform = "pi" | "claude" | "opencode";
export type McpTransport = "stdio" | "http";

export interface InstallOptions {
  homeDir?: string;
  projectDir?: string;
  serverUrl?: string;
  authToken?: string;
  dryRun?: boolean;
  project?: boolean;
  configDir?: string;
  mcp?: boolean;
  transport?: McpTransport;
}

export interface InstallAction {
  kind: "write" | "merge" | "skip";
  path: string;
  description: string;
}

export interface InstallResult {
  platform: Platform;
  actions: InstallAction[];
  notes: string[];
}

const REPO_ROOT = resolve(import.meta.dir, "..");
const ADAPTERS_DIR = join(REPO_ROOT, "adapters");
const PI_BRIDGE_PATH = join(ADAPTERS_DIR, "pi-bridge.ts");
const HOOK_CLI_PATH = join(ADAPTERS_DIR, "hook-cli.ts");
const OPENCODE_PLUGIN_PATH = join(ADAPTERS_DIR, "opencode-plugin.ts");
const CLI_PATH = join(REPO_ROOT, "src", "cli.ts");
const PI_MCP_SERVER_NAME = "what-ai-do";
const PI_BEARER_TOKEN_ENV = "WHAT_AI_DO_TOKEN";

const CLAUDE_HOOK_EVENTS = [
  "PreToolUse",
  "PostToolUse",
  "SubagentStart",
  "SubagentStop",
  "Stop",
  "SessionEnd",
] as const;

interface ResolvedInstallContext {
  homeDir: string;
  projectDir: string;
  serverUrl: string;
  authToken?: string;
  dryRun: boolean;
}

function resolveContext(opts: InstallOptions): ResolvedInstallContext {
  return {
    homeDir: opts.homeDir ?? homedir(),
    projectDir: opts.projectDir ?? process.cwd(),
    serverUrl: (opts.serverUrl ?? process.env.WHAT_AI_DO_URL ?? "http://127.0.0.1:4317").replace(
      /\/+$/,
      "",
    ),
    authToken: opts.authToken ?? process.env.WHAT_AI_DO_TOKEN,
    dryRun: opts.dryRun === true,
  };
}

function shellQuote(value: string): string {
  return `"${value.replace(/(["\\$`])/g, "\\$1")}"`;
}

function buildClaudeHookCommand(serverUrl: string, authToken?: string): string {
  const parts = [`WHAT_AI_DO_URL=${shellQuote(serverUrl)}`];
  if (authToken) {
    parts.push(`WHAT_AI_DO_TOKEN=${shellQuote(authToken)}`);
  }
  parts.push("bun", shellQuote(HOOK_CLI_PATH), "--source", "claude-hook");
  return parts.join(" ");
}

function writeOrPlanFile(
  targetPath: string,
  content: string,
  description: string,
  dryRun: boolean,
): InstallAction {
  let existing: string | undefined;
  if (existsSync(targetPath)) {
    try {
      existing = readFileSync(targetPath, "utf8");
    } catch {
      existing = undefined;
    }
  }

  if (existing === content) {
    return { kind: "skip", path: targetPath, description: `${description} (already up to date)` };
  }

  if (!dryRun) {
    mkdirSync(dirname(targetPath), { recursive: true });
    writeFileSync(targetPath, content, "utf8");
  }
  return { kind: "write", path: targetPath, description };
}

function shimContent(adapterPath: string): string {
  return `export { default } from ${JSON.stringify(adapterPath)};\n`;
}

export function desiredPiMcpServerConfig(
  transport: McpTransport,
  serverUrl: string,
): Record<string, unknown> {
  if (transport === "stdio") {
    return {
      command: "bun",
      args: ["run", CLI_PATH, "--stdio"],
    };
  }
  return {
    url: `${serverUrl.replace(/\/+$/, "")}/mcp`,
    auth: "bearer",
    bearerTokenEnv: PI_BEARER_TOKEN_ENV,
  };
}

export function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) {
    return `[${value.map((item) => canonicalJson(item)).join(",")}]`;
  }
  if (value && typeof value === "object") {
    const entries = Object.entries(value as Record<string, unknown>).sort(([a], [b]) =>
      a.localeCompare(b),
    );
    return `{${entries.map(([key, item]) => `${JSON.stringify(key)}:${canonicalJson(item)}`).join(",")}}`;
  }
  return JSON.stringify(value);
}

export function mergePiMcpConfig(
  opts: InstallOptions,
  ctx: ResolvedInstallContext,
  transport: McpTransport,
): InstallAction {
  const configPath = opts.project
    ? join(ctx.projectDir, ".pi", "mcp.json")
    : join(ctx.homeDir, ".pi", "agent", "mcp.json");
  const desired = desiredPiMcpServerConfig(transport, ctx.serverUrl);

  let root: Record<string, unknown> = {};
  let existed = false;
  if (existsSync(configPath)) {
    existed = true;
    let raw: string;
    try {
      raw = readFileSync(configPath, "utf8");
    } catch {
      return {
        kind: "skip",
        path: configPath,
        description: "Existing Pi MCP config could not be read; update it manually",
      };
    }
    if (raw.trim() !== "") {
      try {
        const parsed: unknown = JSON.parse(raw);
        if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
          return {
            kind: "skip",
            path: configPath,
            description: "Existing Pi MCP config is not a JSON object; update it manually",
          };
        }
        root = parsed as Record<string, unknown>;
      } catch {
        return {
          kind: "skip",
          path: configPath,
          description: "Existing Pi MCP config is not valid JSON; update it manually",
        };
      }
    }
  }

  const currentServers = root.mcpServers;
  if (
    currentServers !== undefined &&
    (!currentServers || typeof currentServers !== "object" || Array.isArray(currentServers))
  ) {
    return {
      kind: "skip",
      path: configPath,
      description: "Existing Pi MCP config mcpServers field has an unexpected shape; update it manually",
    };
  }
  const mcpServers: Record<string, unknown> = currentServers
    ? { ...(currentServers as Record<string, unknown>) }
    : {};
  const existingEntry = mcpServers[PI_MCP_SERVER_NAME];

  if (
    existingEntry !== undefined &&
    canonicalJson(existingEntry) === canonicalJson(desired)
  ) {
    return {
      kind: "skip",
      path: configPath,
      description: `Pi MCP config already up to date for ${PI_MCP_SERVER_NAME} (${transport})`,
    };
  }

  mcpServers[PI_MCP_SERVER_NAME] = desired;
  const next = { ...root, mcpServers };
  if (!ctx.dryRun) {
    mkdirSync(dirname(configPath), { recursive: true });
    writeFileSync(configPath, `${JSON.stringify(next, null, 2)}\n`, "utf8");
  }

  return {
    kind: existed ? "merge" : "write",
    path: configPath,
    description: `Configure Pi MCP server ${PI_MCP_SERVER_NAME} using ${transport} transport (no embedded secrets)`,
  };
}

function piMcpCacheWarning(homeDir: string): string | undefined {
  const cachePath = join(homeDir, ".pi", "agent", "mcp-cache.json");
  if (!existsSync(cachePath)) return undefined;
  try {
    const parsed: unknown = JSON.parse(readFileSync(cachePath, "utf8"));
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return undefined;
    const servers = (parsed as Record<string, unknown>).servers;
    const entry =
      servers && typeof servers === "object" && !Array.isArray(servers)
        ? (servers as Record<string, unknown>)[PI_MCP_SERVER_NAME]
        : undefined;
    if (
      entry &&
      typeof entry === "object" &&
      !Array.isArray(entry) &&
      (entry as Record<string, unknown>).discoveryFailed === true
    ) {
      return `Warning: ${cachePath} records discoveryFailed: true for ${PI_MCP_SERVER_NAME}. Remove the ${PI_MCP_SERVER_NAME} entry from that cache file (or delete it) and let Pi rediscover after restarting.`;
    }
  } catch {
    return undefined;
  }
  return undefined;
}

function installPi(opts: InstallOptions, ctx: ResolvedInstallContext): InstallResult {
  const shimPath = opts.project
    ? join(ctx.projectDir, ".pi", "extensions", "mcp-what-ai-do.ts")
    : join(ctx.homeDir, ".pi", "agent", "extensions", "mcp-what-ai-do.ts");
  const action = writeOrPlanFile(
    shimPath,
    shimContent(PI_BRIDGE_PATH),
    opts.project
      ? "Write Pi project extension shim re-exporting adapters/pi-bridge.ts"
      : "Write Pi ambient extension shim re-exporting adapters/pi-bridge.ts",
    ctx.dryRun,
  );
  const actions: InstallAction[] = [action];
  const notes: string[] = [
    `Parent sessions: start Pi with \`pi -e adapters/pi-bridge.ts\` (absolute path: ${PI_BRIDGE_PATH}) and optionally set WHAT_AI_DO_URL / WHAT_AI_DO_TOKEN.`,
    "Background subagents load ambient extensions from ~/.pi/agent/extensions automatically and carry PI_SUBAGENT_PARENT_SESSION, so their traces link to the parent session.",
    "Foreground subagents are captured via a subagent event summary fallback in the parent session rather than a separate child trace.",
  ];

  if (opts.mcp) {
    const transport = opts.transport ?? "stdio";
    if (transport !== "stdio" && transport !== "http") {
      throw new Error(`Unsupported Pi MCP transport: ${String(transport)} (use stdio or http)`);
    }
    actions.push(mergePiMcpConfig(opts, ctx, transport));
    if (transport === "http") {
      notes.push(
        `Pi MCP HTTP config uses bearerTokenEnv: ${PI_BEARER_TOKEN_ENV}. Export that variable before starting Pi; tokens are never written to mcp.json.`,
      );
    } else {
      notes.push(
        `Pi MCP stdio config runs ${CLI_PATH} --stdio directly and does not require the HTTP server or a token.`,
      );
    }
    const warning = piMcpCacheWarning(ctx.homeDir);
    if (warning) notes.push(warning);
  }

  return {
    platform: "pi",
    actions,
    notes,
  };
}

function hookEntryContainsCommand(entry: unknown, command: string): boolean {
  if (!entry || typeof entry !== "object") return false;
  const record = entry as Record<string, unknown>;
  if (record.command === command) return true;
  if (!Array.isArray(record.hooks)) return false;
  return record.hooks.some((hook) => {
    if (!hook || typeof hook !== "object") return false;
    return (hook as Record<string, unknown>).command === command;
  });
}

function installClaude(opts: InstallOptions, ctx: ResolvedInstallContext): InstallResult {
  const settingsPath = opts.project
    ? join(ctx.projectDir, ".claude", "settings.json")
    : join(ctx.homeDir, ".claude", "settings.json");
  const scope = opts.project ? "project" : "user";
  const command = buildClaudeHookCommand(ctx.serverUrl, ctx.authToken);
  const notes: string[] = [];

  const skipManual = (reason: string): InstallResult => ({
    platform: "claude",
    actions: [
      {
        kind: "skip",
        path: settingsPath,
        description: `${reason}; add the hook command manually to settings.hooks for ${CLAUDE_HOOK_EVENTS.join(", ")}: ${command}`,
      },
    ],
    notes: [
      `${reason}. Left ${settingsPath} untouched. Configure hooks manually for ${CLAUDE_HOOK_EVENTS.join(", ")} using: ${command}`,
    ],
  });

  let raw: string | undefined;
  if (existsSync(settingsPath)) {
    try {
      raw = readFileSync(settingsPath, "utf8");
    } catch {
      return skipManual("Existing Claude settings file could not be read");
    }
  }

  let settings: Record<string, unknown> = {};
  if (raw !== undefined && raw.trim() !== "") {
    try {
      const parsed: unknown = JSON.parse(raw);
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
        return skipManual("Existing Claude settings file is not a JSON object");
      }
      settings = parsed as Record<string, unknown>;
    } catch {
      return skipManual("Existing Claude settings file is not valid JSON");
    }
  }

  const existingHooks = settings.hooks;
  if (
    existingHooks !== undefined &&
    (!existingHooks || typeof existingHooks !== "object" || Array.isArray(existingHooks))
  ) {
    return skipManual("Existing Claude settings hooks field has an unexpected shape");
  }

  const hooks: Record<string, unknown> = existingHooks
    ? { ...(existingHooks as Record<string, unknown>) }
    : {};
  let added = 0;

  for (const event of CLAUDE_HOOK_EVENTS) {
    const current = hooks[event];
    if (current !== undefined && !Array.isArray(current)) {
      return skipManual(`Existing Claude settings hooks.${event} is not an array`);
    }
    const entries = Array.isArray(current) ? [...current] : [];
    if (!entries.some((entry) => hookEntryContainsCommand(entry, command))) {
      const hookGroup =
        event === "PreToolUse" || event === "PostToolUse"
          ? { matcher: "*", hooks: [{ type: "command", command }] }
          : { hooks: [{ type: "command", command }] };
      entries.push(hookGroup);
      added += 1;
    }
    hooks[event] = entries;
  }

  if (added === 0) {
    return {
      platform: "claude",
      actions: [
        {
          kind: "skip",
          path: settingsPath,
          description: `Claude hook commands already configured in ${scope} settings`,
        },
      ],
      notes: [
        `All ${CLAUDE_HOOK_EVENTS.length} Claude hook events are already present in ${settingsPath}.`,
      ],
    };
  }

  const next = { ...settings, hooks };
  const nextText = `${JSON.stringify(next, null, 2)}\n`;

  if (!ctx.dryRun) {
    mkdirSync(dirname(settingsPath), { recursive: true });
    writeFileSync(settingsPath, nextText, "utf8");
  } else {
    const maxExcerpt = 900;
    const excerpt =
      nextText.length > maxExcerpt ? `${nextText.slice(0, maxExcerpt)}\n... (truncated)` : nextText;
    notes.push(`Dry run: planned ${settingsPath} contents:\n${excerpt}`);
  }

  notes.push(`Claude hooks execute: ${command}`);
  notes.push(
    `Restart Claude Code (or reload hooks) after installation. Hooks are passive, print nothing, and always exit 0.`,
  );

  return {
    platform: "claude",
    actions: [
      {
        kind: "merge",
        path: settingsPath,
        description: `Merge ${added} Claude hook entr${added === 1 ? "y" : "ies"} (${CLAUDE_HOOK_EVENTS.join(", ")}) into ${scope} settings`,
      },
    ],
    notes,
  };
}

function installOpencode(opts: InstallOptions, ctx: ResolvedInstallContext): InstallResult {
  const configDir = opts.configDir ?? (opts.project ? join(ctx.projectDir, ".opencode") : join(ctx.homeDir, ".config", "opencode"));
  const shimPath = join(configDir, "plugins", "mcp-what-ai-do.ts");
  const action = writeOrPlanFile(
    shimPath,
    shimContent(OPENCODE_PLUGIN_PATH),
    "Write OpenCode plugin shim re-exporting adapters/opencode-plugin.ts",
    ctx.dryRun,
  );

  return {
    platform: "opencode",
    actions: [action],
    notes: [
      "OpenCode child sessions carry parentID natively; adapters/opencode-plugin.ts maps parentID to parent_session_id.",
      "The OpenCode plugin captures session.created and tool.execute.after events.",
      `Restart OpenCode after installing the shim. Plugin hooks depend on OpenCode's plugin API version; if hook signatures change upstream, update adapters/opencode-plugin.ts (target: ${OPENCODE_PLUGIN_PATH}).`,
    ],
  };
}

export function installForPlatform(
  platform: Platform,
  opts?: InstallOptions,
): InstallResult {
  const options = opts ?? {};
  const ctx = resolveContext(options);
  switch (platform) {
    case "pi":
      return installPi(options, ctx);
    case "claude":
      return installClaude(options, ctx);
    case "opencode":
      return installOpencode(options, ctx);
    default: {
      const unsupported: never = platform;
      throw new Error(`Unsupported platform: ${String(unsupported)}`);
    }
  }
}

export const SERVER_NAME = "what-ai-do";

export function resolveBunPath(): string {
  if (process.execPath && isAbsolute(process.execPath) && existsSync(process.execPath)) {
    return process.execPath;
  }
  const found = Bun.which("bun");
  if (found && isAbsolute(found)) return found;
  return process.execPath || "bun";
}

export function isTemporaryBunxPath(pkgRoot: string): boolean {
  const normalized = pkgRoot.replace(/\\/g, "/");
  return (
    normalized.includes("/bunx-") ||
    normalized.includes("/.bun/install/cache/") ||
    normalized.includes("/_npx/")
  );
}

export function hookCliPath(pkgRoot: string): string {
  return join(pkgRoot, "adapters", "hook-cli.ts");
}

export function cliEntryPath(pkgRoot: string): string {
  return join(pkgRoot, "src", "cli.ts");
}

export function buildHookCommand(ctx: InstallContext, source: string): string {
  const parts = [shellQuote(ctx.bunPath), shellQuote(hookCliPath(ctx.packageRoot)), "--source", source];
  return parts.join(" ");
}

export function isOwnedHookCommand(command: unknown): boolean {
  if (typeof command !== "string") return false;
  return command.includes("hook-cli.ts") || command.includes("mcp-what-ai-do");
}

export function atomicWriteFile(targetPath: string, content: string, backup = true): void {
  mkdirSync(dirname(targetPath), { recursive: true });
  if (backup && existsSync(targetPath)) {
    copyFileSync(targetPath, `${targetPath}.bak`);
  }
  const tmpPath = `${targetPath}.tmp.${process.pid}.${Date.now()}.${Math.random().toString(16).slice(2)}`;
  writeFileSync(tmpPath, content, "utf8");
  renameSync(tmpPath, targetPath);
}

export type JsonReadResult =
  | { ok: true; existed: boolean; data: Record<string, unknown> }
  | { ok: false; reason: string };

export function readJsonObject(filePath: string): JsonReadResult {
  if (!existsSync(filePath)) {
    return { ok: true, existed: false, data: {} };
  }
  let raw: string;
  try {
    raw = readFileSync(filePath, "utf8");
  } catch {
    return { ok: false, reason: "Existing file could not be read" };
  }
  if (raw.trim() === "") {
    return { ok: true, existed: true, data: {} };
  }
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return { ok: false, reason: "Existing file is not a JSON object" };
    }
    return { ok: true, existed: true, data: parsed as Record<string, unknown> };
  } catch {
    return { ok: false, reason: "Existing file is not strict JSON (possible JSONC comments or syntax error)" };
  }
}

export function mergeMcpJsonFile(
  ctx: InstallContext,
  provider: ProviderId,
  filePath: string,
  desired: Record<string, unknown>,
  rootKey: "mcpServers" | "mcp" = "mcpServers",
): ProviderInstallAction {
  const snippet = JSON.stringify({ [rootKey]: { [SERVER_NAME]: desired } }, null, 2);
  const parsed = readJsonObject(filePath);
  if (!parsed.ok) {
    return {
      provider,
      target: filePath,
      kind: "mcp",
      operation: "manual",
      summary: `${parsed.reason}; update ${filePath} manually`,
      snippet,
    };
  }

  const currentServers = parsed.data[rootKey];
  if (
    currentServers !== undefined &&
    (!currentServers || typeof currentServers !== "object" || Array.isArray(currentServers))
  ) {
    return {
      provider,
      target: filePath,
      kind: "mcp",
      operation: "manual",
      summary: `Existing ${rootKey} field is not an object; update ${filePath} manually`,
      snippet,
    };
  }

  const servers: Record<string, unknown> = currentServers
    ? { ...(currentServers as Record<string, unknown>) }
    : {};

  if (ctx.remove) {
    if (!(SERVER_NAME in servers)) {
      return {
        provider,
        target: filePath,
        kind: "mcp",
        operation: "skip",
        summary: `MCP entry ${SERVER_NAME} not present in ${filePath}`,
      };
    }
    delete servers[SERVER_NAME];
    const next = { ...parsed.data, [rootKey]: servers };
    if (!ctx.dryRun) {
      atomicWriteFile(filePath, `${JSON.stringify(next, null, 2)}\n`, true);
    }
    return {
      provider,
      target: filePath,
      kind: "mcp",
      operation: "remove",
      summary: `Remove MCP entry ${SERVER_NAME} from ${filePath}`,
    };
  }

  const existing = servers[SERVER_NAME];
  if (existing !== undefined && canonicalJson(existing) === canonicalJson(desired)) {
    return {
      provider,
      target: filePath,
      kind: "mcp",
      operation: "skip",
      summary: `MCP entry ${SERVER_NAME} already up to date in ${filePath}`,
    };
  }

  servers[SERVER_NAME] = desired;
  const next = { ...parsed.data, [rootKey]: servers };
  if (!ctx.dryRun) {
    atomicWriteFile(filePath, `${JSON.stringify(next, null, 2)}\n`, parsed.existed);
  }
  return {
    provider,
    target: filePath,
    kind: "mcp",
    operation: parsed.existed ? "update" : "create",
    summary: `Configure MCP server ${SERVER_NAME} in ${filePath}`,
  };
}

function stripOwnedHooks(entries: unknown[]): { remaining: unknown[]; removed: number } {
  const remaining: unknown[] = [];
  let removed = 0;
  for (const entry of entries) {
    if (!entry || typeof entry !== "object") {
      remaining.push(entry);
      continue;
    }
    const record = entry as Record<string, unknown>;
    if (isOwnedHookCommand(record.command)) {
      removed += 1;
      continue;
    }
    if (Array.isArray(record.hooks)) {
      const keptHooks = record.hooks.filter((hook) => {
        if (!hook || typeof hook !== "object") return true;
        if (isOwnedHookCommand((hook as Record<string, unknown>).command)) {
          removed += 1;
          return false;
        }
        return true;
      });
      if (keptHooks.length > 0) {
        remaining.push({ ...record, hooks: keptHooks });
      }
      continue;
    }
    remaining.push(entry);
  }
  return { remaining, removed };
}

export function mergeHooksJsonFile(
  ctx: InstallContext,
  provider: ProviderId,
  filePath: string,
  events: readonly string[],
  source: string,
  opts?: { matcherEvents?: readonly string[]; extraNote?: string },
): ProviderInstallAction {
  const command = buildHookCommand(ctx, source);
  const matcherSet = new Set(opts?.matcherEvents ?? []);
  const snippetObj: Record<string, unknown> = {};
  for (const event of events) {
    snippetObj[event] = [
      matcherSet.has(event)
        ? { matcher: "*", hooks: [{ type: "command", command }] }
        : { hooks: [{ type: "command", command }] },
    ];
  }
  const snippet = JSON.stringify({ hooks: snippetObj }, null, 2);

  const parsed = readJsonObject(filePath);
  if (!parsed.ok) {
    return {
      provider,
      target: filePath,
      kind: "hook",
      operation: "manual",
      summary: `${parsed.reason}; add hooks manually to ${filePath}`,
      snippet,
    };
  }

  const existingHooks = parsed.data.hooks;
  if (
    existingHooks !== undefined &&
    (!existingHooks || typeof existingHooks !== "object" || Array.isArray(existingHooks))
  ) {
    return {
      provider,
      target: filePath,
      kind: "hook",
      operation: "manual",
      summary: `Existing hooks field is not an object; update ${filePath} manually`,
      snippet,
    };
  }

  const hooks: Record<string, unknown> = existingHooks
    ? { ...(existingHooks as Record<string, unknown>) }
    : {};

  if (ctx.remove) {
    let removedTotal = 0;
    for (const [event, value] of Object.entries(hooks)) {
      if (!Array.isArray(value)) continue;
      const { remaining, removed } = stripOwnedHooks(value);
      removedTotal += removed;
      if (remaining.length === 0) {
        delete hooks[event];
      } else {
        hooks[event] = remaining;
      }
    }
    if (removedTotal === 0) {
      return {
        provider,
        target: filePath,
        kind: "hook",
        operation: "skip",
        summary: `No mcp-what-ai-do hooks found in ${filePath}`,
      };
    }
    const next = { ...parsed.data, hooks };
    if (!ctx.dryRun) {
      atomicWriteFile(filePath, `${JSON.stringify(next, null, 2)}\n`, true);
    }
    return {
      provider,
      target: filePath,
      kind: "hook",
      operation: "remove",
      summary: `Removed ${removedTotal} mcp-what-ai-do hook(s) from ${filePath}`,
    };
  }

  let changed = 0;
  for (const event of events) {
    const current = hooks[event];
    if (current !== undefined && !Array.isArray(current)) {
      return {
        provider,
        target: filePath,
        kind: "hook",
        operation: "manual",
        summary: `Existing hooks.${event} is not an array; update ${filePath} manually`,
        snippet,
      };
    }
    const entries = Array.isArray(current) ? [...current] : [];
    const hasExact = entries.some((entry) => hookEntryContainsCommand(entry, command));
    if (hasExact) {
      hooks[event] = entries;
      continue;
    }
    const { remaining } = stripOwnedHooks(entries);
    const group = matcherSet.has(event)
      ? { matcher: "*", hooks: [{ type: "command", command }] }
      : { hooks: [{ type: "command", command }] };
    remaining.push(group);
    hooks[event] = remaining;
    changed += 1;
  }

  if (changed === 0) {
    return {
      provider,
      target: filePath,
      kind: "hook",
      operation: "skip",
      summary: `Hooks already up to date in ${filePath}`,
    };
  }

  const next = { ...parsed.data, hooks };
  if (!ctx.dryRun) {
    atomicWriteFile(filePath, `${JSON.stringify(next, null, 2)}\n`, parsed.existed);
  }
  const suffix = opts?.extraNote ? ` (${opts.extraNote})` : "";
  return {
    provider,
    target: filePath,
    kind: "hook",
    operation: parsed.existed ? "update" : "create",
    summary: `Configured ${changed} hook event(s) in ${filePath}${suffix}`,
  };
}

export function installShimFile(
  ctx: InstallContext,
  provider: ProviderId,
  kind: "extension" | "plugin",
  targetPath: string,
  adapterPath: string,
): ProviderInstallAction {
  if (ctx.remove) {
    if (!existsSync(targetPath)) {
      return {
        provider,
        target: targetPath,
        kind,
        operation: "skip",
        summary: `${kind} shim not present at ${targetPath}`,
      };
    }
    if (!ctx.dryRun) {
      unlinkSync(targetPath);
    }
    return {
      provider,
      target: targetPath,
      kind,
      operation: "remove",
      summary: `Removed ${kind} shim at ${targetPath}`,
    };
  }

  const content = shimContent(adapterPath);
  const existed = existsSync(targetPath);
  if (existed) {
    try {
      if (readFileSync(targetPath, "utf8") === content) {
        return {
          provider,
          target: targetPath,
          kind,
          operation: "skip",
          summary: `${kind} shim already up to date at ${targetPath}`,
        };
      }
    } catch {
    }
  }
  if (!ctx.dryRun) {
    atomicWriteFile(targetPath, content, existed);
  }
  return {
    provider,
    target: targetPath,
    kind,
    operation: existed ? "update" : "create",
    summary: `Write ${kind} shim re-exporting ${adapterPath}`,
  };
}

const BUNDLED_SKILLS = ["wad-improve", "wad-review"] as const;

export function installSkillDir(
  ctx: InstallContext,
  provider: ProviderId,
  skillsDir: string,
): ProviderInstallAction {
  const primaryTarget = join(skillsDir, "wad-improve", "SKILL.md");

  if (ctx.remove) {
    let removedAny = false;
    for (const skillName of BUNDLED_SKILLS) {
      const targetDir = join(skillsDir, skillName);
      if (!existsSync(targetDir)) continue;
      removedAny = true;
      if (!ctx.dryRun) {
        rmSync(targetDir, { recursive: true, force: true });
      }
    }
    if (!removedAny) {
      return {
        provider,
        target: primaryTarget,
        kind: "skill",
        operation: "skip",
        summary: `Skills not present under ${skillsDir}`,
      };
    }
    return {
      provider,
      target: primaryTarget,
      kind: "skill",
      operation: "remove",
      summary: `Removed WAD skills from ${skillsDir}`,
    };
  }

  let installedAny = false;
  let updatedAny = false;
  let createdAny = false;
  const installedNames: string[] = [];

  for (const skillName of BUNDLED_SKILLS) {
    const srcSkill = join(ctx.packageRoot, "skills", skillName, "SKILL.md");
    if (!existsSync(srcSkill)) continue;
    installedAny = true;
    installedNames.push(skillName);
    const targetFile = join(skillsDir, skillName, "SKILL.md");
    const content = readFileSync(srcSkill, "utf8");
    const existed = existsSync(targetFile);
    if (existed) {
      try {
        if (readFileSync(targetFile, "utf8") === content) continue;
      } catch {
      }
      updatedAny = true;
    } else {
      createdAny = true;
    }
    if (!ctx.dryRun) {
      atomicWriteFile(targetFile, content, existed);
    }
  }

  if (!installedAny) {
    return {
      provider,
      target: primaryTarget,
      kind: "skill",
      operation: "skip",
      summary: `Source skills not found under ${join(ctx.packageRoot, "skills")}`,
    };
  }

  if (!createdAny && !updatedAny) {
    return {
      provider,
      target: primaryTarget,
      kind: "skill",
      operation: "skip",
      summary: `Skills (${installedNames.join(", ")}) already up to date under ${skillsDir}`,
    };
  }

  return {
    provider,
    target: primaryTarget,
    kind: "skill",
    operation: createdAny ? "create" : "update",
    summary: `Install skills (${installedNames.join(", ")}) to ${skillsDir}`,
  };
}

export function extractCommandPathTokens(command: string): string[] {
  const matches = command.match(/"([^"]+)"|'([^']+)'|\S+/g) ?? [];
  return matches.map((token) => token.replace(/^["']|["']$/g, ""));
}

export function isValidAbsoluteHookCommand(command: string): boolean {
  const tokens = extractCommandPathTokens(command);
  if (tokens.length < 2) return false;
  const [bin, script] = tokens;
  if (!bin || !script) return false;
  const binOk = isAbsolute(bin) && existsSync(bin);
  const scriptOk = isAbsolute(script) && existsSync(script);
  return binOk && scriptOk;
}

export function inspectJsonMcp(
  filePath: string,
  rootKey: "mcpServers" | "mcp" = "mcpServers",
): { registered: boolean; validPaths: boolean; note?: string } {
  if (!existsSync(filePath)) {
    return { registered: false, validPaths: true };
  }
  const parsed = readJsonObject(filePath);
  if (!parsed.ok) {
    return { registered: false, validPaths: false, note: `${filePath}: ${parsed.reason}` };
  }
  const servers = parsed.data[rootKey];
  if (!servers || typeof servers !== "object" || Array.isArray(servers)) {
    return { registered: false, validPaths: true };
  }
  const entry = (servers as Record<string, unknown>)[SERVER_NAME];
  if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
    return { registered: false, validPaths: true };
  }
  const rec = entry as Record<string, unknown>;
  if (typeof rec.url === "string" && rec.url.length > 0) {
    return { registered: true, validPaths: true };
  }
  if (Array.isArray(rec.command)) {
    const cmdBin = rec.command[0];
    const cmdScript = rec.command.find(
      (part) => typeof part === "string" && part.endsWith("cli.ts"),
    );
    const binOk = typeof cmdBin === "string" && (!isAbsolute(cmdBin) || existsSync(cmdBin));
    const scriptOk =
      typeof cmdScript === "string" && (!isAbsolute(cmdScript) || existsSync(cmdScript));
    return { registered: true, validPaths: binOk && scriptOk };
  }
  if (typeof rec.command === "string") {
    const args = Array.isArray(rec.args) ? rec.args : [];
    const cmdScript = args.find((part) => typeof part === "string" && part.endsWith("cli.ts"));
    const binOk = !isAbsolute(rec.command) || existsSync(rec.command);
    const scriptOk =
      typeof cmdScript !== "string" || !isAbsolute(cmdScript) || existsSync(cmdScript);
    return { registered: true, validPaths: binOk && scriptOk };
  }
  return { registered: true, validPaths: false, note: `${filePath}: incomplete MCP entry` };
}

export function inspectHooksJson(
  filePath: string,
  events: readonly string[],
): { installed: boolean; validPaths: boolean; duplicateHooks: boolean; note?: string } {
  if (!existsSync(filePath)) {
    return { installed: false, validPaths: true, duplicateHooks: false };
  }
  const parsed = readJsonObject(filePath);
  if (!parsed.ok) {
    return {
      installed: false,
      validPaths: false,
      duplicateHooks: false,
      note: `${filePath}: ${parsed.reason}`,
    };
  }
  const hooks = parsed.data.hooks;
  if (!hooks || typeof hooks !== "object" || Array.isArray(hooks)) {
    return { installed: false, validPaths: true, duplicateHooks: false };
  }
  const hooksObj = hooks as Record<string, unknown>;
  let foundAny = false;
  let validPaths = true;
  let duplicateHooks = false;

  for (const event of events) {
    const list = hooksObj[event];
    if (!Array.isArray(list)) continue;
    let countForEvent = 0;
    for (const entry of list) {
      if (!entry || typeof entry !== "object") continue;
      const rec = entry as Record<string, unknown>;
      if (isOwnedHookCommand(rec.command)) {
        foundAny = true;
        countForEvent += 1;
        if (!isValidAbsoluteHookCommand(rec.command as string)) validPaths = false;
      }
      if (Array.isArray(rec.hooks)) {
        for (const h of rec.hooks) {
          if (!h || typeof h !== "object") continue;
          const cmd = (h as Record<string, unknown>).command;
          if (isOwnedHookCommand(cmd)) {
            foundAny = true;
            countForEvent += 1;
            if (!isValidAbsoluteHookCommand(cmd as string)) validPaths = false;
          }
        }
      }
    }
    if (countForEvent > 1) duplicateHooks = true;
  }

  return { installed: foundAny, validPaths, duplicateHooks };
}

export type SetupTarget = ProviderId | "generic" | "all";

export interface SetupOptions {
  provider?: SetupTarget;
  scope?: "user" | "project";
  projectDir?: string;
  homeDir?: string;
  packageRoot?: string;
  bunPath?: string;
  dryRun?: boolean;
  remove?: boolean;
  serverUrl?: string;
}

export interface SetupResult {
  scope: "user" | "project";
  targets: Array<ProviderId | "generic">;
  actions: ProviderInstallAction[];
  warnings: string[];
  statuses: ProviderStatus[];
}

export function genericMcpSnippet(ctx: InstallContext): string {
  return JSON.stringify(
    {
      mcpServers: {
        [SERVER_NAME]: {
          command: ctx.bunPath,
          args: ["run", cliEntryPath(ctx.packageRoot), "--stdio"],
        },
      },
    },
    null,
    2,
  );
}

const PROVIDER_INSTALLERS: Record<ProviderId, (ctx: InstallContext) => ProviderInstallAction[]> = {
  claude: claudeInstall,
  codex: codexInstall,
  antigravity: antigravityInstall,
  pi: piInstall,
  opencode: opencodeInstall,
};

const PROVIDER_INSPECTORS: Record<ProviderId, (ctx: InstallContext) => ProviderStatus> = {
  claude: claudeInspect,
  codex: codexInspect,
  antigravity: antigravityInspect,
  pi: piInspect,
  opencode: opencodeInspect,
};

export function inspectProvider(id: ProviderId, ctx: InstallContext): ProviderStatus {
  return PROVIDER_INSPECTORS[id](ctx);
}

export function detectInstalledProviders(ctx: InstallContext): ProviderId[] {
  const detection = detectHarness({ cwd: ctx.projectDir, homeDir: ctx.homeDir });
  if (ctx.scope === "project") {
    if (detection.scope === "env" && detection.harness !== "generic") {
      return [detection.harness];
    }
    return detection.detectedProjectHarnesses;
  }
  return detection.detectedUserHarnesses;
}

export function setupProviders(opts: SetupOptions = {}): SetupResult {
  const ctx: InstallContext = {
    scope: opts.scope ?? "project",
    projectDir: resolve(opts.projectDir ?? process.cwd()),
    homeDir: opts.homeDir ?? homedir(),
    packageRoot: resolve(opts.packageRoot ?? REPO_ROOT),
    bunPath: opts.bunPath ?? resolveBunPath(),
    dryRun: opts.dryRun === true,
    remove: opts.remove === true,
    serverUrl: opts.serverUrl,
  };

  const warnings: string[] = [];
  if (isTemporaryBunxPath(ctx.packageRoot)) {
    warnings.push(
      `Running from a temporary bunx/npx cache (${ctx.packageRoot}). Install globally with \`bun add -g mcp-what-ai-do\` so hook paths remain valid.`,
    );
  }

  let targets: Array<ProviderId | "generic">;
  if (opts.provider === "all") {
    targets = ["claude", "codex", "antigravity", "pi", "opencode"];
  } else if (opts.provider) {
    targets = [opts.provider];
  } else {
    const detected = detectInstalledProviders(ctx);
    targets = detected.length > 0 ? detected : ["generic"];
  }

  const actions: ProviderInstallAction[] = [];
  const statuses: ProviderStatus[] = [];

  for (const target of targets) {
    if (target === "generic") {
      const snippet = genericMcpSnippet(ctx);
      actions.push({
        provider: "claude",
        target: "manual",
        kind: "mcp",
        operation: "manual",
        summary: "Generic MCP client: register the server snippet and use log_* tools for capture",
        snippet,
      });
      continue;
    }
    statuses.push(PROVIDER_INSPECTORS[target](ctx));
    actions.push(...PROVIDER_INSTALLERS[target](ctx));
  }

  if (ctx.scope === "project" && !ctx.dryRun && !ctx.remove && targets.length > 0) {
    const primary = targets[0];
    writeProjectConfig(ctx.projectDir, {
      harness: primary === "generic" ? undefined : primary,
    });
  }

  return {
    scope: ctx.scope,
    targets,
    actions,
    warnings,
    statuses,
  };
}

export { installWad, WAD_MANIFEST_RELATIVE } from "./wad/install";
export type { WadInstallOptions, WadInstallResult, WadInstallAction } from "./wad/install";
