import { existsSync } from "node:fs";
import {
  atomicWriteFile,
  buildHookCommand,
  isOwnedHookCommand,
  isPlainObject,
  isValidAbsoluteHookCommand,
  readJsonObject,
  type InfraAction,
  type PlanApplyContext,
} from "./fs";

export function hookEntryContainsCommand(entry: unknown, command: string): boolean {
  if (!entry || typeof entry !== "object") return false;
  const record = entry as Record<string, unknown>;
  if (record.command === command) return true;
  if (!Array.isArray(record.hooks)) return false;
  return record.hooks.some((hook) => {
    if (!hook || typeof hook !== "object") return false;
    return (hook as Record<string, unknown>).command === command;
  });
}

export function stripOwnedHooks(entries: unknown[]): { remaining: unknown[]; removed: number } {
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

export function mergeHooksJsonFile<P extends string>(
  ctx: PlanApplyContext,
  provider: P,
  filePath: string,
  events: readonly string[],
  source: string,
  opts?: { matcherEvents?: readonly string[]; extraNote?: string },
): InfraAction<P> {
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
  if (existingHooks !== undefined && !isPlainObject(existingHooks)) {
    return {
      provider,
      target: filePath,
      kind: "hook",
      operation: "manual",
      summary: `Existing hooks field is not an object; update ${filePath} manually`,
      snippet,
    };
  }

  const hooks: Record<string, unknown> = existingHooks ? { ...existingHooks } : {};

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
    if (entries.some((entry) => hookEntryContainsCommand(entry, command))) {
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
  if (!isPlainObject(hooks)) {
    return { installed: false, validPaths: true, duplicateHooks: false };
  }
  let foundAny = false;
  let validPaths = true;
  let duplicateHooks = false;

  for (const event of events) {
    const list = hooks[event];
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
