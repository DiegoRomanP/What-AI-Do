import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";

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

function canonicalJson(value: unknown): string {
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

function mergePiMcpConfig(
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
  const shimPath = join(ctx.homeDir, ".pi", "agent", "extensions", "mcp-what-ai-do.ts");
  const action = writeOrPlanFile(
    shimPath,
    shimContent(PI_BRIDGE_PATH),
    "Write Pi ambient extension shim re-exporting adapters/pi-bridge.ts",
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
  const configDir = opts.configDir ?? join(ctx.homeDir, ".config", "opencode");
  const shimPath = join(configDir, "plugin", "mcp-what-ai-do.ts");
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

export { installWad, WAD_MANIFEST_RELATIVE } from "./wad/install";
export type { WadInstallOptions, WadInstallResult, WadInstallAction } from "./wad/install";
