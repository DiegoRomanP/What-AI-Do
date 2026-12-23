import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { detectWadPlatform, wadPaths, type WadPlatform } from "./platform";

export const WAD_MANIFEST_RELATIVE = ".what-ai-do/wad-manifest.json";

export interface WadInstallOptions {
  projectDir: string;
  platform?: WadPlatform;
  dryRun?: boolean;
  repoRoot?: string;
}

export interface WadInstallAction {
  kind: "write" | "skip" | "merge";
  path: string;
  description: string;
}

export interface WadInstallResult {
  platform: WadPlatform;
  actions: WadInstallAction[];
  notes: string[];
}

function toPosixRelative(projectDir: string, absPath: string): string {
  return relative(projectDir, absPath).split(sep).join("/");
}

function readIfExists(path: string): string | undefined {
  if (!existsSync(path)) return undefined;
  try {
    return readFileSync(path, "utf8");
  } catch {
    return undefined;
  }
}

function assertPathInsideProject(projectDir: string, targetPath: string): void {
  const lexicalRoot = resolve(projectDir);
  const realRoot = realpathSync(lexicalRoot);
  const absTarget = resolve(targetPath);
  const rel = relative(lexicalRoot, absTarget);
  if (rel === "" || rel.startsWith("..") || isAbsolute(rel)) {
    throw new Error(`Refusing to write outside project: ${targetPath}`);
  }
  let current = lexicalRoot;
  for (const part of rel.split(sep)) {
    current = join(current, part);
    let stat;
    try {
      stat = lstatSync(current);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") break;
      throw err;
    }
    if (stat.isSymbolicLink()) {
      const realCurrent = realpathSync(current);
      const realRel = relative(realRoot, realCurrent);
      if (realRel.startsWith("..") || isAbsolute(realRel)) {
        throw new Error(`Refusing to follow symlink outside project: ${current}`);
      }
    }
  }
}

function planWrite(
  projectDir: string,
  targetPath: string,
  content: string,
  description: string,
  dryRun: boolean,
): WadInstallAction {
  assertPathInsideProject(projectDir, targetPath);
  const existing = readIfExists(targetPath);
  if (existing === content) {
    return { kind: "skip", path: targetPath, description: `${description} (already up to date)` };
  }
  if (!dryRun) {
    mkdirSync(dirname(targetPath), { recursive: true });
    writeFileSync(targetPath, content, "utf8");
  }
  return { kind: "write", path: targetPath, description };
}

function listFilesRecursive(dir: string): string[] {
  const out: string[] = [];
  const entries = readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
  for (const entry of entries) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      out.push(...listFilesRecursive(full));
    } else if (entry.isFile()) {
      out.push(full);
    }
  }
  return out;
}

function agentInstructions(): string {
  return [
    "Eres el revisor read-only del proceso propio. Analizas los artefactos y la traza del proceso (skills, comandos, hooks, informe) sin modificar ningún archivo: nunca editas ni escribes en el repositorio.",
    "",
    "Invoca list_sessions y analyze_session_process (o `bun run src/cli.ts wad analyze --project . --json` como fallback) para basar tu propuesta en evidencia real de la sesión.",
    "",
    "Tu tarea es proponer UNA mejora concreta, pequeña y verificable, clasificada explícitamente como agent, skill o hook. Cita el sessionId, seq y path/command reales de la evidencia, describe el problema observado, el cambio exacto project-scoped sugerido y cómo comprobarlo. No propongas múltiples mejoras ni cambios amplios.",
  ].join("\n");
}

function agentMarkdown(): string {
  return [
    "---",
    "name: wad-reviewer",
    "description: Revisor read-only del proceso que propone una mejora concreta.",
    "tools: Read, Grep, Glob",
    "---",
    "",
    agentInstructions(),
    "",
  ].join("\n");
}

function agentToml(): string {
  return [
    'name = "wad-reviewer"',
    'description = "Revisor read-only del proceso que propone una mejora concreta."',
    "developer_instructions = '''",
    agentInstructions(),
    "'''",
    "",
  ].join("\n");
}

function piHooksScript(): string {
  return [
    'import { appendFileSync, mkdirSync } from "node:fs";',
    'import { join } from "node:path";',
    "",
    "export default function wadHooks(pi: any): void {",
    "  const toolStarts = new Map<string, number>();",
    "  const callKey = (event: any): string | undefined => {",
    "    const id = event?.toolCallId ?? event?.tool_call_id ?? event?.callId ?? event?.id;",
    '    return typeof id === "string" && id.length > 0 ? id : undefined;',
    "  };",
    "  const sessionIdOf = (event: any, ctx: any): string | undefined => {",
    "    const candidate = ctx?.sessionId ?? ctx?.session_id ?? event?.sessionId ?? event?.session_id;",
    '    return typeof candidate === "string" && candidate.length > 0 ? candidate : undefined;',
    "  };",
    "  const record = (eventName: string, ctx: any, data: Record<string, unknown>, event?: any) => {",
    "    try {",
    "      const projectDir = ctx?.cwd ?? process.cwd();",
    '      const dir = join(projectDir, ".what-ai-do");',
    "      mkdirSync(dir, { recursive: true });",
    "      const sessionId = sessionIdOf(event, ctx);",
    "      const entry: Record<string, unknown> = { event: eventName, at: new Date().toISOString(), data };",
    "      if (sessionId) entry.sessionId = sessionId;",
    '      appendFileSync(join(dir, "wad-hooks.log"), JSON.stringify(entry) + "\\n", "utf8");',
    "    } catch {",
    "      // Los hooks son pasivos: nunca deben romper la sesión.",
    "    }",
    "  };",
    "",
    '  pi.on("session_start", (event: any, ctx: any) => {',
    '    record("session_start", ctx, { cwd: ctx?.cwd ?? process.cwd() }, event);',
    "    return undefined;",
    "  });",
    "",
    '  pi.on("tool_execution_start", (event: any, ctx: any) => {',
    '    const tool = typeof event?.toolName === "string" ? event.toolName : undefined;',
    "    const key = callKey(event) ?? tool;",
    "    if (key) toolStarts.set(key, Date.now());",
    '    record("tool_execution_start", ctx, { tool }, event);',
    "    return undefined;",
    "  });",
    "",
    '  pi.on("tool_execution_end", (event: any, ctx: any) => {',
    '    const tool = typeof event?.toolName === "string" ? event.toolName : undefined;',
    "    const key = callKey(event) ?? tool;",
    "    let durationMs: number | undefined;",
    "    if (typeof event?.durationMs === \"number\" && Number.isFinite(event.durationMs)) {",
    "      durationMs = event.durationMs;",
    "    } else if (typeof event?.duration === \"number\" && Number.isFinite(event.duration)) {",
    "      durationMs = event.duration;",
    "    } else if (key && toolStarts.has(key)) {",
    "      durationMs = Date.now() - (toolStarts.get(key) as number);",
    "    }",
    "    if (key) toolStarts.delete(key);",
    "    const data: Record<string, unknown> = {",
    "      tool,",
    "      ok: event?.isError === true ? false : true,",
    "    };",
    "    if (durationMs !== undefined) data.durationMs = durationMs;",
    '    record("tool_execution_end", ctx, data, event);',
    "    return undefined;",
    "  });",
    "}",
    "",
  ].join("\n");
}

function hookScript(hook: "claude" | "codex", projectDirEnv: string): string {
  return [
    'import { appendFileSync, mkdirSync, readFileSync } from "node:fs";',
    'import { join } from "node:path";',
    "",
    "try {",
    '  const raw = readFileSync(0, "utf8");',
    `  const projectDir = process.env.${projectDirEnv} ?? process.cwd();`,
    '  const dir = join(projectDir, ".what-ai-do");',
    "  mkdirSync(dir, { recursive: true });",
    "  const at = new Date().toISOString();",
    "  let data: Record<string, unknown> | null = null;",
    "  try {",
    "    const parsed: unknown = JSON.parse(raw);",
    '    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {',
    "      data = parsed as Record<string, unknown>;",
    "    }",
    "  } catch {",
    "    data = null;",
    "  }",
    "  const sessionCandidate = data?.session_id ?? data?.sessionId;",
    "  const sessionId = typeof sessionCandidate === \"string\" && sessionCandidate.length > 0 ? sessionCandidate : null;",
    "  const durationCandidate = data?.duration_ms ?? data?.durationMs ?? data?.duration;",
    "  const durationMs = typeof durationCandidate === \"number\" && Number.isFinite(durationCandidate) ? durationCandidate : null;",
    "  const entry = data",
    "    ? {",
    `        hook: "${hook}",`,
    "        at,",
    "        ...(sessionId ? { sessionId } : {}),",
    "        keys: Object.keys(data).slice(0, 20),",
    "        summary: {",
    '          event: typeof data.hook_event_name === "string" ? data.hook_event_name : typeof data.event === "string" ? data.event : null,',
    '          tool: typeof data.tool_name === "string" ? data.tool_name : typeof data.tool === "string" ? data.tool : null,',
    "          ...(durationMs !== null ? { durationMs } : {}),",
    "        },",
    "      }",
    `    : { hook: "${hook}", at, parseError: true };`,
    '  appendFileSync(join(dir, "wad-hooks.log"), JSON.stringify(entry) + "\\n", "utf8");',
    "} catch {",
    "  // Los hooks son pasivos: nunca deben romper la sesión.",
    "}",
    "",
  ].join("\n");
}

function claudeHookScript(): string {
  return hookScript("claude", "CLAUDE_PROJECT_DIR");
}

function opencodeHooksScript(): string {
  return [
    'import { appendFileSync, mkdirSync } from "node:fs";',
    'import { join } from "node:path";',
    "",
    "export default function wadHooks(input: { directory?: string; sessionId?: string; sessionID?: string }) {",
    "  const write = (hookInput: any) => {",
    "    try {",
    "      const projectDir = input.directory ?? process.cwd();",
    '      const dir = join(projectDir, ".what-ai-do");',
    "      mkdirSync(dir, { recursive: true });",
    "      const sessionCandidate =",
    "        hookInput?.sessionID ?? hookInput?.sessionId ?? input?.sessionID ?? input?.sessionId;",
    "      const sessionId =",
    "        typeof sessionCandidate === \"string\" && sessionCandidate.length > 0 ? sessionCandidate : undefined;",
    "      const durationCandidate = hookInput?.durationMs ?? hookInput?.duration_ms ?? hookInput?.duration;",
    "      const durationMs =",
    "        typeof durationCandidate === \"number\" && Number.isFinite(durationCandidate) ? durationCandidate : undefined;",
    "      const entry: Record<string, unknown> = {",
    '        event: "tool.execute.after",',
    "        at: new Date().toISOString(),",
    "        data: {",
    '          tool: typeof hookInput?.tool === "string" ? hookInput.tool : undefined,',
    "          ...(durationMs !== undefined ? { durationMs } : {}),",
    "        },",
    "      };",
    "      if (sessionId) entry.sessionId = sessionId;",
    '      appendFileSync(join(dir, "wad-hooks.log"), JSON.stringify(entry) + "\\n", "utf8");',
    "    } catch {",
    "      // Los hooks son pasivos: nunca deben romper la sesión.",
    "    }",
    "  };",
    "",
    "  return {",
    '    "tool.execute.after": async (hookInput: any) => {',
    "      write(hookInput);",
    "    },",
    "  };",
    "}",
    "",
  ].join("\n");
}

function codexHookScript(): string {
  return hookScript("codex", "CODEX_PROJECT_DIR");
}

const CLAUDE_HOOK_COMMAND = 'bun "$CLAUDE_PROJECT_DIR/.claude/hooks/wad-hook.ts"';

function doctorCommandMarkdown(): string {
  return [
    "---",
    "description: Diagnose mcp-what-ai-do and optionally run a live smoke test in a temp folder after user confirmation.",
    "---",
    "",
    "# /wad:doctor",
    "",
    "1. Read and follow `.agents/skills/wad-doctor/SKILL.md`.",
    "2. Run `bun run src/cli.ts doctor --project . --json` and summarize the status.",
    "3. Ask explicit confirmation before running any live `/tmp/wad-smoke-*` probe.",
    "",
    "Optional focus: $ARGUMENTS",
    "",
  ].join("\n");
}

function claudeSettingsHasHook(entries: unknown[]): boolean {
  return entries.some((entry) => {
    if (!entry || typeof entry !== "object") return false;
    const record = entry as Record<string, unknown>;
    if (!Array.isArray(record.hooks)) return false;
    return record.hooks.some((hook) => {
      if (!hook || typeof hook !== "object") return false;
      return (hook as Record<string, unknown>).command === CLAUDE_HOOK_COMMAND;
    });
  });
}

export function installWad(opts: WadInstallOptions): WadInstallResult {
  const projectDir = resolve(opts.projectDir);
  const platform = opts.platform ?? detectWadPlatform({ cwd: projectDir }).platform;
  const repoRoot = opts.repoRoot ?? resolve(import.meta.dir, "../..");
  const dryRun = opts.dryRun === true;
  const paths = wadPaths(projectDir, platform);

  const actions: WadInstallAction[] = [];
  const notes: string[] = [...paths.notes];
  const artifactAbsPaths: string[] = [];

  const recordArtifact = (absPath: string) => {
    artifactAbsPaths.push(absPath);
  };

  // Skills (always under <project>/.agents/skills)
  for (const skillName of ["wad-improve", "wad-review", "wad-doctor"]) {
    const sourceDir = join(repoRoot, "skills", skillName);
    const targetDir = join(paths.skillsDir, skillName);
    const sourceSkill = join(sourceDir, "SKILL.md");
    if (!existsSync(sourceSkill)) {
      notes.push(`Skill source missing: ${sourceSkill}; skipped ${skillName}.`);
      actions.push({
        kind: "skip",
        path: join(targetDir, "SKILL.md"),
        description: `Skill ${skillName} source missing`,
      });
      continue;
    }
    const sourceFiles = listFilesRecursive(sourceDir);
    for (const sourceFile of sourceFiles) {
      const rel = relative(sourceDir, sourceFile);
      const targetFile = join(targetDir, rel);
      const content = readFileSync(sourceFile, "utf8");
      actions.push(planWrite(projectDir, targetFile, content, `Skill ${skillName}: ${rel.split(sep).join("/")}`, dryRun));
      recordArtifact(targetFile);
    }
  }

  if (platform === "pi") {
    const source = join(repoRoot, "adapters", "wad-commands.ts");
    const target = join(projectDir, ".pi", "extensions", "wad-commands.ts");
    if (!existsSync(source)) {
      notes.push(`Pi extension source missing: ${source}; skipped wad-commands.`);
      actions.push({
        kind: "skip",
        path: target,
        description: "Pi slash commands wad:* (source missing)",
      });
    } else {
      const content = readFileSync(source, "utf8");
      actions.push(planWrite(projectDir, target, content, "Pi slash commands wad:*", dryRun));
      recordArtifact(target);
    }
  } else if (platform === "claude" || platform === "opencode" || platform === "codex") {
    const commandsDir = paths.commandsDir as string;
    for (const commandName of ["improve", "review", "doctor"]) {
      const source = join(repoRoot, "commands", "wad", `${commandName}.md`);
      const target = join(commandsDir, `${commandName}.md`);
      let content: string | undefined;
      if (existsSync(source)) {
        content = readFileSync(source, "utf8");
      } else if (commandName === "doctor") {
        content = doctorCommandMarkdown();
      } else {
        notes.push(`Command source missing: ${source}; skipped /wad:${commandName}.`);
        actions.push({
          kind: "skip",
          path: target,
          description: `Command /wad:${commandName} (source missing)`,
        });
        continue;
      }
      actions.push(planWrite(projectDir, target, content, `Command /wad:${commandName}`, dryRun));
      recordArtifact(target);
    }
  }

  // Agent
  if (paths.agentsDir !== null) {
    const isCodex = platform === "codex";
    const target = join(paths.agentsDir, isCodex ? "wad-reviewer.toml" : "wad-reviewer.md");
    const content = isCodex ? agentToml() : agentMarkdown();
    actions.push(planWrite(projectDir, target, content, "Subagente wad-reviewer", dryRun));
    recordArtifact(target);
  }

  // Hooks
  if (platform === "pi") {
    const target = join(projectDir, ".pi", "extensions", "wad-hooks.ts");
    actions.push(
      planWrite(projectDir, target, piHooksScript(), "Pi hooks extension (session_start/tool_execution_start/tool_execution_end)", dryRun),
    );
    recordArtifact(target);
  } else if (platform === "claude") {
    const hookScriptPath = join(projectDir, ".claude", "hooks", "wad-hook.ts");
    actions.push(planWrite(projectDir, hookScriptPath, claudeHookScript(), "Claude hook script (SessionStart)", dryRun));
    recordArtifact(hookScriptPath);

    const settingsPath = join(projectDir, ".claude", "settings.json");
    assertPathInsideProject(projectDir, settingsPath);
    const existingRaw = readIfExists(settingsPath);
    let invalidSettings = false;
    let settings: Record<string, unknown> | undefined;

    if (existingRaw === undefined) {
      if (existsSync(settingsPath)) {
        invalidSettings = true;
        notes.push(`Existing Claude settings could not be read: ${settingsPath}; left untouched.`);
      }
    } else if (existingRaw.trim() !== "") {
      try {
        const parsed: unknown = JSON.parse(existingRaw);
        if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
          invalidSettings = true;
        } else {
          settings = parsed as Record<string, unknown>;
        }
      } catch {
        invalidSettings = true;
      }
    } else {
      settings = {};
    }

    if (invalidSettings) {
      notes.push(`Existing Claude settings is not a valid JSON object: ${settingsPath}; left untouched.`);
      actions.push({
        kind: "skip",
        path: settingsPath,
        description: "Claude settings untouched (invalid JSON; add SessionStart wad-hook.ts manually)",
      });
    } else {
      const existingHooks = settings?.hooks;
      const hooksValid =
        existingHooks === undefined ||
        (!!existingHooks && typeof existingHooks === "object" && !Array.isArray(existingHooks));
      if (!hooksValid) {
        notes.push(`Existing Claude settings hooks field has an unexpected shape: ${settingsPath}; left untouched.`);
        actions.push({
          kind: "skip",
          path: settingsPath,
          description: "Claude settings untouched (unexpected hooks shape)",
        });
      } else {
        const hooks: Record<string, unknown> = existingHooks
          ? { ...(existingHooks as Record<string, unknown>) }
          : {};
        const existingSessionStart = hooks.SessionStart;
        const sessionStartValid = existingSessionStart === undefined || Array.isArray(existingSessionStart);
        if (!sessionStartValid) {
          notes.push(`Existing Claude settings hooks.SessionStart is not an array: ${settingsPath}; left untouched.`);
          actions.push({
            kind: "skip",
            path: settingsPath,
            description: "Claude settings untouched (unexpected SessionStart shape)",
          });
        } else {
          const entries = Array.isArray(existingSessionStart) ? [...existingSessionStart] : [];
          if (claudeSettingsHasHook(entries)) {
            actions.push({
              kind: "skip",
              path: settingsPath,
              description: "Claude SessionStart hook already configured",
            });
            recordArtifact(settingsPath);
          } else {
            entries.push({ hooks: [{ type: "command", command: CLAUDE_HOOK_COMMAND }] });
            hooks.SessionStart = entries;
            const next = { ...(settings ?? {}), hooks };
            const nextText = `${JSON.stringify(next, null, 2)}\n`;
            const existed = existsSync(settingsPath);
            if (!dryRun) {
              mkdirSync(dirname(settingsPath), { recursive: true });
              writeFileSync(settingsPath, nextText, "utf8");
            }
            actions.push({
              kind: existed ? "merge" : "write",
              path: settingsPath,
              description: existed
                ? "Merge Claude SessionStart hook into .claude/settings.json"
                : "Create Claude settings with SessionStart hook",
            });
            recordArtifact(settingsPath);
          }
        }
      }
    }
  } else if (platform === "opencode") {
    const target = join(projectDir, ".opencode", "plugins", "wad-hooks.ts");
    actions.push(
      planWrite(projectDir, target, opencodeHooksScript(), "OpenCode plugin hook (tool.execute.after)", dryRun),
    );
    recordArtifact(target);
  } else if (platform === "codex") {
    const target = join(projectDir, ".codex", "hooks", "wad-hook.ts");
    actions.push(
      planWrite(projectDir, target, codexHookScript(), "Codex hook script (experimental wiring)", dryRun),
    );
    notes.push(
      "Los hooks de Codex son experimentales: .codex/hooks/wad-hook.ts se instala como script autónomo y no se modifica .codex/config.toml.",
    );
    recordArtifact(target);
  } else if (platform === "antigravity") {
    const hooksConfigPath = join(projectDir, ".agents", "hooks.json");
    if (existsSync(hooksConfigPath)) {
      actions.push({
        kind: "skip",
        path: hooksConfigPath,
        description: "Antigravity hooks.json already exists; left untouched",
      });
      recordArtifact(hooksConfigPath);
    } else {
      notes.push("Antigravity usa .agents/hooks.json; configúralo con what-ai-do setup --provider antigravity --scope project.");
    }
  } else {
    notes.push("Plataforma genérica: sin agente, comandos ni hooks; solo skills project-scoped.");
  }

  // Manifest
  const artifacts = Array.from(
    new Set(artifactAbsPaths.map((absPath) => toPosixRelative(projectDir, absPath))),
  ).sort();
  const manifest = {
    version: 1,
    platform,
    projectScope: true,
    artifacts,
  };
  const manifestPath = join(projectDir, WAD_MANIFEST_RELATIVE);
  const manifestContent = `${JSON.stringify(manifest, null, 2)}\n`;
  actions.push(
    planWrite(projectDir, manifestPath, manifestContent, `WAD install manifest (${platform})`, dryRun),
  );

  return { platform, actions, notes };
}
