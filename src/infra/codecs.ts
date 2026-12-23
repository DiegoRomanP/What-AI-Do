import { existsSync, readFileSync, unlinkSync } from "node:fs";
import { isAbsolute } from "node:path";
import {
  SERVER_NAME,
  atomicWriteFile,
  canonicalJson,
  isPlainObject,
  readJsonObject,
  type InfraAction,
  type PlanApplyContext,
} from "./fs";

export type ConfigCodecContext = Pick<PlanApplyContext, "dryRun" | "remove">;

export interface McpInspectionResult {
  registered: boolean;
  validPaths: boolean;
  note?: string;
}

export function mergeMcpJsonFile<P extends string>(
  ctx: ConfigCodecContext,
  provider: P,
  filePath: string,
  desired: Record<string, unknown>,
  rootKey: "mcpServers" | "mcp" = "mcpServers",
): InfraAction<P> {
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
  if (currentServers !== undefined && !isPlainObject(currentServers)) {
    return {
      provider,
      target: filePath,
      kind: "mcp",
      operation: "manual",
      summary: `Existing ${rootKey} field is not an object; update ${filePath} manually`,
      snippet,
    };
  }

  const servers: Record<string, unknown> = currentServers ? { ...currentServers } : {};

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

export function manageJsonKey<P extends string>(
  ctx: ConfigCodecContext,
  provider: P,
  kind: InfraAction<P>["kind"],
  filePath: string,
  key: string,
  desired: unknown,
  opts?: {
    createSummary?: string;
    skipSummary?: string;
    removeSummary?: string;
    removeSkipSummary?: string;
  },
): InfraAction<P> {
  const snippet = JSON.stringify({ [key]: desired }, null, 2);
  const parsed = readJsonObject(filePath);
  if (!parsed.ok) {
    return {
      provider,
      target: filePath,
      kind,
      operation: "manual",
      summary: `${parsed.reason}; update ${filePath} manually`,
      snippet,
    };
  }

  if (ctx.remove) {
    if (!(key in parsed.data)) {
      return {
        provider,
        target: filePath,
        kind,
        operation: "skip",
        summary: opts?.removeSkipSummary ?? `No ${key} entry found in ${filePath}`,
      };
    }
    const next = { ...parsed.data };
    delete next[key];
    if (!ctx.dryRun) {
      atomicWriteFile(filePath, `${JSON.stringify(next, null, 2)}\n`, true);
    }
    return {
      provider,
      target: filePath,
      kind,
      operation: "remove",
      summary: opts?.removeSummary ?? `Removed ${key} from ${filePath}`,
    };
  }

  if (key in parsed.data && canonicalJson(parsed.data[key]) === canonicalJson(desired)) {
    return {
      provider,
      target: filePath,
      kind,
      operation: "skip",
      summary: opts?.skipSummary ?? `${key} already up to date in ${filePath}`,
    };
  }

  const next = { ...parsed.data, [key]: desired };
  if (!ctx.dryRun) {
    atomicWriteFile(filePath, `${JSON.stringify(next, null, 2)}\n`, parsed.existed);
  }
  return {
    provider,
    target: filePath,
    kind,
    operation: parsed.existed ? "update" : "create",
    summary: opts?.createSummary ?? `Configured ${key} in ${filePath}`,
  };
}

export function inspectJsonMcp(
  filePath: string,
  rootKey: "mcpServers" | "mcp" = "mcpServers",
): McpInspectionResult {
  if (!existsSync(filePath)) {
    return { registered: false, validPaths: true };
  }
  const parsed = readJsonObject(filePath);
  if (!parsed.ok) {
    return { registered: false, validPaths: false, note: `${filePath}: ${parsed.reason}` };
  }
  const servers = parsed.data[rootKey];
  if (!isPlainObject(servers)) {
    return { registered: false, validPaths: true };
  }
  const entry = servers[SERVER_NAME];
  if (!isPlainObject(entry)) {
    return { registered: false, validPaths: true };
  }
  if (typeof entry.url === "string" && entry.url.length > 0) {
    return { registered: true, validPaths: true };
  }
  if (Array.isArray(entry.command)) {
    const cmdBin = entry.command[0];
    const cmdScript = entry.command.find(
      (part) => typeof part === "string" && part.endsWith("cli.ts"),
    );
    const binOk = typeof cmdBin === "string" && (!isAbsolute(cmdBin) || existsSync(cmdBin));
    const scriptOk =
      typeof cmdScript === "string" && (!isAbsolute(cmdScript) || existsSync(cmdScript));
    return { registered: true, validPaths: binOk && scriptOk };
  }
  if (typeof entry.command === "string") {
    const args = Array.isArray(entry.args) ? entry.args : [];
    const cmdScript = args.find((part) => typeof part === "string" && part.endsWith("cli.ts"));
    const binOk = !isAbsolute(entry.command) || existsSync(entry.command);
    const scriptOk =
      typeof cmdScript !== "string" || !isAbsolute(cmdScript) || existsSync(cmdScript);
    return { registered: true, validPaths: binOk && scriptOk };
  }
  return { registered: true, validPaths: false, note: `${filePath}: incomplete MCP entry` };
}

export const JsonConfigCodec = {
  read: readJsonObject,
  mergeMcp: mergeMcpJsonFile,
  manageKey: manageJsonKey,
  inspectMcp: inspectJsonMcp,
};

export function tomlString(value: string): string {
  return JSON.stringify(value);
}

export function removeTomlSection(raw: string, header: string): { text: string; removed: boolean } {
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

export function upsertTomlSection<P extends string>(
  ctx: ConfigCodecContext,
  provider: P,
  filePath: string,
  header: string,
  section: string,
): InfraAction<P> {
  const existed = existsSync(filePath);
  let raw = "";
  if (existed) {
    try {
      raw = readFileSync(filePath, "utf8");
    } catch {
      return {
        provider,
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
        provider,
        target: filePath,
        kind: "mcp",
        operation: "skip",
        summary: `TOML config not present at ${filePath}`,
      };
    }
    const { text, removed } = removeTomlSection(raw, header);
    if (!removed) {
      return {
        provider,
        target: filePath,
        kind: "mcp",
        operation: "skip",
        summary: `MCP section ${header} not present in ${filePath}`,
      };
    }
    if (!ctx.dryRun) {
      atomicWriteFile(filePath, text, true);
    }
    return {
      provider,
      target: filePath,
      kind: "mcp",
      operation: "remove",
      summary: `Removed ${header} from ${filePath}`,
    };
  }

  const normalizedRaw = raw.replace(/\r\n/g, "\n");
  if (normalizedRaw.includes(section.trim())) {
    return {
      provider,
      target: filePath,
      kind: "mcp",
      operation: "skip",
      summary: `MCP section ${header} already up to date`,
    };
  }

  const stripped = existed ? removeTomlSection(normalizedRaw, header).text : "";
  const separator = stripped.length > 0 && !stripped.endsWith("\n\n") ? "\n" : "";
  const next = `${stripped}${separator}${section}`;
  if (!ctx.dryRun) {
    atomicWriteFile(filePath, next, existed);
  }
  return {
    provider,
    target: filePath,
    kind: "mcp",
    operation: existed ? "update" : "create",
    summary: `Configure MCP server ${header} in ${filePath}`,
  };
}

export function inspectTomlSection(
  filePath: string,
  header: string,
): McpInspectionResult & { block?: string } {
  if (!existsSync(filePath)) return { registered: false, validPaths: true };
  let raw: string;
  try {
    raw = readFileSync(filePath, "utf8");
  } catch {
    return { registered: false, validPaths: false, note: `${filePath}: unreadable` };
  }
  const idx = raw.indexOf(header);
  if (idx === -1) return { registered: false, validPaths: true };
  const after = raw.slice(idx + header.length);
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
  return { registered: true, validPaths, block };
}

export const TomlConfigCodec = {
  tomlString,
  removeSection: removeTomlSection,
  upsertSection: upsertTomlSection,
  inspectSection: inspectTomlSection,
};

export function shimContent(adapterPath: string): string {
  return `export { default } from ${JSON.stringify(adapterPath)};\n`;
}

export function installShimFile<P extends string>(
  ctx: ConfigCodecContext,
  provider: P,
  kind: "extension" | "plugin",
  targetPath: string,
  adapterPath: string,
): InfraAction<P> {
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

export function inspectShimFile(targetPath: string): { exists: boolean; target?: string } {
  if (!existsSync(targetPath)) return { exists: false };
  try {
    const raw = readFileSync(targetPath, "utf8");
    const match = raw.match(/from\s+"([^"]+)"/);
    return { exists: true, target: match?.[1] };
  } catch {
    return { exists: true };
  }
}

export const ShimCodec = {
  content: shimContent,
  install: installShimFile,
  inspect: inspectShimFile,
};
