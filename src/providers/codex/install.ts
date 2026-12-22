import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { InstallAction, InstallContext, ProviderStatus } from "../types";
import {
  atomicWriteFile,
  cliEntryPath,
  inspectHooksJson,
  installSkillDir,
  mergeHooksJsonFile,
} from "../../install";

const CODEX_EVENTS = ["PreToolUse", "PostToolUse", "UserPromptSubmit", "SessionEnd"] as const;
const CODEX_SECTION_HEADER = "[mcp_servers.what-ai-do]";

function codexPaths(ctx: InstallContext) {
  const baseDir =
    ctx.scope === "project" ? join(ctx.projectDir, ".codex") : join(ctx.homeDir, ".codex");
  const skillsDir =
    ctx.scope === "project"
      ? join(ctx.projectDir, ".agents", "skills")
      : join(ctx.homeDir, ".agents", "skills");
  return {
    baseDir,
    configTomlPath: join(baseDir, "config.toml"),
    hooksPath: join(baseDir, "hooks.json"),
    skillsDir,
  };
}

function tomlString(value: string): string {
  return JSON.stringify(value);
}

function buildCodexTomlSection(ctx: InstallContext): string {
  const args = ["run", cliEntryPath(ctx.packageRoot), "--stdio"].map(tomlString).join(", ");
  return `${CODEX_SECTION_HEADER}\ncommand = ${tomlString(ctx.bunPath)}\nargs = [${args}]\n`;
}

function removeTomlSection(raw: string, header: string): { text: string; removed: boolean } {
  const lines = raw.split(/\r?\n/);
  const out: string[] = [];
  let skipping = false;
  let removed = false;
  for (const line of lines) {
    const trimmed = line.trim();
    if (trimmed === header) {
      skipping = true;
      removed = true;
      continue;
    }
    if (skipping && trimmed.startsWith("[") && trimmed.endsWith("]")) {
      skipping = false;
    }
    if (!skipping) {
      out.push(line);
    }
  }
  const text = out.join("\n").replace(/\n{3,}/g, "\n\n").trimEnd();
  return { text: text ? `${text}\n` : "", removed };
}

function mergeCodexToml(ctx: InstallContext, filePath: string): InstallAction {
  const section = buildCodexTomlSection(ctx);
  const existed = existsSync(filePath);
  let raw = "";
  if (existed) {
    try {
      raw = readFileSync(filePath, "utf8");
    } catch {
      return {
        provider: "codex",
        target: filePath,
        kind: "mcp",
        operation: "manual",
        summary: `Could not read ${filePath}; add section manually`,
        snippet: section,
      };
    }
  }

  if (ctx.remove) {
    if (!existed) {
      return {
        provider: "codex",
        target: filePath,
        kind: "mcp",
        operation: "skip",
        summary: `Codex config not present at ${filePath}`,
      };
    }
    const { text, removed } = removeTomlSection(raw, CODEX_SECTION_HEADER);
    if (!removed) {
      return {
        provider: "codex",
        target: filePath,
        kind: "mcp",
        operation: "skip",
        summary: `MCP section ${CODEX_SECTION_HEADER} not present in ${filePath}`,
      };
    }
    if (!ctx.dryRun) {
      atomicWriteFile(filePath, text, true);
    }
    return {
      provider: "codex",
      target: filePath,
      kind: "mcp",
      operation: "remove",
      summary: `Removed ${CODEX_SECTION_HEADER} from ${filePath}`,
    };
  }

  const normalizedRaw = raw.replace(/\r\n/g, "\n");
  if (normalizedRaw.includes(section.trim())) {
    return {
      provider: "codex",
      target: filePath,
      kind: "mcp",
      operation: "skip",
      summary: `Codex MCP section ${CODEX_SECTION_HEADER} already up to date`,
    };
  }

  const stripped = existed ? removeTomlSection(normalizedRaw, CODEX_SECTION_HEADER).text : "";
  const separator = stripped.length > 0 && !stripped.endsWith("\n\n") ? "\n" : "";
  const next = `${stripped}${separator}${section}`;
  if (!ctx.dryRun) {
    atomicWriteFile(filePath, next, existed);
  }
  return {
    provider: "codex",
    target: filePath,
    kind: "mcp",
    operation: existed ? "update" : "create",
    summary: `Configure Codex MCP server ${CODEX_SECTION_HEADER} in ${filePath}`,
  };
}

function inspectCodexToml(filePath: string): { registered: boolean; validPaths: boolean; note?: string } {
  if (!existsSync(filePath)) return { registered: false, validPaths: true };
  let raw: string;
  try {
    raw = readFileSync(filePath, "utf8");
  } catch {
    return { registered: false, validPaths: false, note: `${filePath}: unreadable` };
  }
  const idx = raw.indexOf(CODEX_SECTION_HEADER);
  if (idx === -1) return { registered: false, validPaths: true };
  const after = raw.slice(idx + CODEX_SECTION_HEADER.length);
  const nextSectionIdx = after.search(/^\s*\[/m);
  const block = nextSectionIdx === -1 ? after : after.slice(0, nextSectionIdx);
  const cmdMatch = block.match(/^\s*command\s*=\s*"([^"]+)"/m);
  const argsMatch = block.match(/^\s*args\s*=\s*\[([^\]]*)\]/m);
  let validPaths = true;
  if (cmdMatch?.[1] && cmdMatch[1].startsWith("/") && !existsSync(cmdMatch[1])) {
    validPaths = false;
  }
  if (argsMatch?.[1]) {
    const cliMatch = argsMatch[1].match(/"([^"]*cli\.ts)"/);
    if (cliMatch?.[1] && cliMatch[1].startsWith("/") && !existsSync(cliMatch[1])) {
      validPaths = false;
    }
  }
  return { registered: true, validPaths };
}

export function codexInstall(ctx: InstallContext): InstallAction[] {
  const p = codexPaths(ctx);
  return [
    mergeCodexToml(ctx, p.configTomlPath),
    mergeHooksJsonFile(ctx, "codex", p.hooksPath, CODEX_EVENTS, "codex-hook", {
      extraNote: "approve hooks inside Codex with /hooks",
    }),
    installSkillDir(ctx, "codex", p.skillsDir),
  ];
}

export function codexInspect(ctx: InstallContext): ProviderStatus {
  const p = codexPaths(ctx);
  const detected =
    existsSync(join(ctx.projectDir, ".codex")) || existsSync(join(ctx.homeDir, ".codex"));
  const mcp = inspectCodexToml(p.configTomlPath);
  const hooks = inspectHooksJson(p.hooksPath, CODEX_EVENTS);
  const notes: string[] = [];
  if (mcp.note) notes.push(mcp.note);
  if (hooks.note) notes.push(hooks.note);
  if (hooks.installed) notes.push("Remember to approve Codex hooks with /hooks.");
  return {
    provider: "codex",
    detected,
    mcpRegistered: mcp.registered,
    hookInstalled: hooks.installed,
    validPaths: mcp.validPaths && hooks.validPaths,
    duplicateHooks: hooks.duplicateHooks,
    notes,
  };
}
