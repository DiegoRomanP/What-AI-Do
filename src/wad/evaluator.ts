import { existsSync, readdirSync, readFileSync, realpathSync, statSync, type Dirent } from "node:fs";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { installWad, WAD_MANIFEST_RELATIVE } from "./install";
import { loadLearningLedger, WAD_LEARNING_RELATIVE } from "./ledger";
import { detectWadPlatform, wadPaths, type WadPlatform } from "./platform";

export interface WadCheck {
  id: string;
  label: string;
  status: "pass" | "fail";
  detail: string;
}

export interface WadEvaluation {
  platform: WadPlatform;
  checks: WadCheck[];
  passed: number;
  total: number;
  passedAll: boolean;
}

const SECRET_PATTERNS: Array<{ name: string; pattern: RegExp }> = [
  { name: "openai_sk", pattern: /sk-[A-Za-z0-9]{16,}/g },
  { name: "github_ghp", pattern: /ghp_[A-Za-z0-9]{20,}/g },
  { name: "bearer_header", pattern: /Authorization:\s*Bearer\s+\S+/gi },
  { name: "generic_secret", pattern: /(?:api[_-]?key|token|password|secret)["']?\s*[:=]\s*["']?[A-Za-z0-9_\-]{12,}/gi },
];

function isInsideDir(root: string, target: string): boolean {
  return target === root || target.startsWith(root + sep);
}

function resolveContainedArtifact(
  projectRoot: string,
  artifact: string,
): { ok: true; path: string } | { ok: false; detail: string } {
  if (artifact.length === 0) {
    return { ok: false, detail: "El manifiesto contiene un artifact inválido." };
  }
  if (isAbsolute(artifact) || /^[A-Za-z]:[\\/]/.test(artifact) || artifact.startsWith("~")) {
    return { ok: false, detail: `Artifact fuera del proyecto: ${artifact}` };
  }
  const segments = artifact.split(/[\\/]/);
  if (segments.includes("..")) {
    return { ok: false, detail: `Artifact con segmento .. no permitido: ${artifact}` };
  }
  const resolved = resolve(projectRoot, artifact);
  if (!isInsideDir(projectRoot, resolved)) {
    return { ok: false, detail: `Artifact fuera del proyecto: ${artifact}` };
  }
  if (existsSync(resolved)) {
    try {
      const realRoot = realpathSync(projectRoot);
      const realResolved = realpathSync(resolved);
      if (!isInsideDir(realRoot, realResolved)) {
        return { ok: false, detail: `Artifact fuera del proyecto: ${artifact}` };
      }
    } catch {
      return { ok: false, detail: `Artifact fuera del proyecto: ${artifact}` };
    }
  }
  return { ok: true, path: resolved };
}

function isRealFileInside(projectRoot: string, file: string): boolean {
  try {
    const realRoot = realpathSync(projectRoot);
    const realFile = realpathSync(file);
    return isInsideDir(realRoot, realFile);
  } catch {
    return false;
  }
}

function hasCommandFrontmatter(content: string): boolean {
  const match = content.match(/^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/);
  if (!match) return false;
  return match[1].split(/\r?\n/).some((line) => /^description:\s*\S/.test(line));
}

function hasGlobalPathReference(content: string): boolean {
  return /(?:^|[^A-Za-z0-9_])(?:~\/|\/home\/)/.test(content) || /\b(?:process\.env\.HOME|homedir\s*\()/.test(content);
}

function parseMarkdownAgent(
  content: string,
): { ok: true; name: string; description: string } | { ok: false; detail: string } {
  const match = content.match(/^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/);
  if (!match) return { ok: false, detail: "falta frontmatter YAML" };
  const fields: Record<string, string> = {};
  for (const line of match[1].split(/\r?\n/)) {
    const kv = line.match(/^([A-Za-z0-9_-]+):\s*(.*)$/);
    if (!kv) continue;
    let value = kv[2].trim();
    if (
      (value.startsWith('"') && value.endsWith('"')) ||
      (value.startsWith("'") && value.endsWith("'"))
    ) {
      value = value.slice(1, -1).trim();
    }
    fields[kv[1]] = value;
  }
  const name = fields.name ?? "";
  const description = fields.description ?? "";
  const body = content.slice(match[0].length).trim();
  if (name.length === 0) return { ok: false, detail: "frontmatter sin name" };
  if (description.length === 0) return { ok: false, detail: "frontmatter sin description" };
  if (body.length === 0) return { ok: false, detail: "cuerpo vacío" };
  return { ok: true, name, description };
}

function parseCodexAgentToml(
  content: string,
): { ok: true; name: string } | { ok: false; detail: string } {
  const nameMatch = content.match(/^\s*name\s*=\s*(?:"((?:[^"\\]|\\.)*)"|'([^']*)')/m);
  const name = (nameMatch?.[1] ?? nameMatch?.[2] ?? "").trim();
  if (name.length === 0) return { ok: false, detail: "falta name no vacío" };
  const devMatch = content.match(
    /developer_instructions\s*=\s*(?:'''([\s\S]*?)'''|"""([\s\S]*?)"""|"((?:[^"\\]|\\.)*)"|'([^']*)')/,
  );
  const instructions = (devMatch?.[1] ?? devMatch?.[2] ?? devMatch?.[3] ?? devMatch?.[4] ?? "").trim();
  if (instructions.length === 0) return { ok: false, detail: "falta developer_instructions no vacío" };
  return { ok: true, name };
}

function collectFilesByExtension(dir: string, extensions: Set<string>, out: string[]): void {
  if (!existsSync(dir)) return;
  let entries: Dirent[];
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of entries) {
    if (entry.name === "node_modules" || entry.name === ".git") continue;
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      collectFilesByExtension(full, extensions, out);
    } else if (entry.isFile()) {
      const ext = entry.name.includes(".") ? entry.name.slice(entry.name.lastIndexOf(".")) : "";
      if (extensions.has(ext)) out.push(full);
    }
  }
}

function readText(path: string): string | undefined {
  if (!existsSync(path)) return undefined;
  try {
    if (!statSync(path).isFile()) return undefined;
    return readFileSync(path, "utf8");
  } catch {
    return undefined;
  }
}

function nonEmptyFile(path: string): boolean {
  const content = readText(path);
  return content !== undefined && content.trim().length > 0;
}

function transpileError(content: string): string | null {
  try {
    new Bun.Transpiler({ loader: "ts" }).transformSync(content);
    return null;
  } catch (err) {
    return err instanceof Error ? err.message : String(err);
  }
}

function fail(id: string, label: string, detail: string): WadCheck {
  return { id, label, status: "fail", detail };
}

function pass(id: string, label: string, detail: string): WadCheck {
  return { id, label, status: "pass", detail };
}

function checkCommands(projectDir: string, platform: WadPlatform): WadCheck {
  const id = "commands";
  const label = "Comandos /wad:improve y /wad:review";
  const paths = wadPaths(projectDir, platform);

  if (platform === "pi") {
    const file = paths.piExtensionPath as string;
    const content = readText(file);
    if (content === undefined) return fail(id, label, `Falta la extensión de comandos de Pi: ${file}`);
    const missing: string[] = [];
    if (!content.includes("wad:improve")) missing.push("wad:improve");
    if (!content.includes("wad:review")) missing.push("wad:review");
    if (missing.length > 0) {
      return fail(id, label, `La extensión de Pi no declara ${missing.join(", ")}`);
    }
    const err = transpileError(content);
    if (err) return fail(id, label, `La extensión de Pi no transpila: ${err}`);
    return pass(id, label, "Extensión de Pi con wad:improve y wad:review válida.");
  }

  if (platform === "generic" || platform === "antigravity") {
    const improve = join(paths.skillsDir, "wad-improve", "SKILL.md");
    const review = join(paths.skillsDir, "wad-review", "SKILL.md");
    const missing: string[] = [];
    if (!nonEmptyFile(improve)) missing.push(".agents/skills/wad-improve/SKILL.md");
    if (!nonEmptyFile(review)) missing.push(".agents/skills/wad-review/SKILL.md");
    if (missing.length > 0) return fail(id, label, `Faltan skills: ${missing.join(", ")}`);
    return pass(id, label, `Plataforma ${platform}: los comandos se cubren mediante las skills wad-improve y wad-review.`);
  }

  const commandsDir = paths.commandsDir as string;
  const improve = join(commandsDir, "improve.md");
  const review = join(commandsDir, "review.md");
  const missing: string[] = [];
  const invalid: string[] = [];
  for (const [name, file] of [["improve.md", improve], ["review.md", review]] as const) {
    const content = readText(file);
    if (content === undefined || content.trim().length === 0) {
      missing.push(file);
    } else if (!hasCommandFrontmatter(content)) {
      invalid.push(name);
    }
  }
  if (missing.length > 0) return fail(id, label, `Faltan comandos: ${missing.join(", ")}`);
  if (invalid.length > 0) {
    return fail(
      id,
      label,
      `Comandos sin frontmatter YAML válido con description no vacía: ${invalid.join(", ")}`,
    );
  }
  return pass(id, label, "Comandos improve.md y review.md presentes, no vacíos y con frontmatter description.");
}

function checkAgents(projectDir: string, platform: WadPlatform): WadCheck {
  const id = "agents";
  const label = "Agentes project-scoped";
  const paths = wadPaths(projectDir, platform);

  if (platform === "generic" || platform === "antigravity") {
    const improve = join(paths.skillsDir, "wad-improve", "SKILL.md");
    if (existsSync(improve)) {
      return pass(id, label, `Plataforma ${platform} sin agentes nativos; se apoya en la skill wad-improve.`);
    }
    return fail(id, label, `Plataforma ${platform} sin agentes nativos y falta la skill wad-improve.`);
  }

  const agentsDir = paths.agentsDir as string;
  const requiredName = platform === "codex" ? "wad-reviewer.toml" : "wad-reviewer.md";
  const requiredPath = join(agentsDir, requiredName);
  const agentFiles: string[] = [];
  collectFilesByExtension(agentsDir, new Set([".md", ".toml"]), agentFiles);
  agentFiles.sort();
  if (!agentFiles.includes(requiredPath)) {
    return fail(id, label, `Falta el agente requerido: ${requiredPath}`);
  }

  const projectRoot = resolve(projectDir);
  const issues: string[] = [];
  for (const file of agentFiles) {
    const rel = relative(projectDir, file).split(sep).join("/");
    if (!isRealFileInside(projectRoot, file)) {
      issues.push(`${rel}: fuera del proyecto`);
      continue;
    }
    const content = readText(file);
    if (content === undefined || content.trim().length === 0) {
      issues.push(`${rel}: vacío o ilegible`);
      continue;
    }
    if (hasGlobalPathReference(content)) {
      issues.push(`${rel}: referencia a ruta global (~/, /home/ o HOME)`);
    }
    if (file.endsWith(".toml")) {
      const parsed = parseCodexAgentToml(content);
      if (!parsed.ok) issues.push(`${rel}: ${parsed.detail}`);
    } else {
      const parsed = parseMarkdownAgent(content);
      if (!parsed.ok) {
        issues.push(`${rel}: ${parsed.detail}`);
      } else if (rel.endsWith("wad-reviewer.md") && parsed.name !== "wad-reviewer") {
        issues.push(`${rel}: name debe ser wad-reviewer`);
      }
    }
  }

  if (issues.length > 0) {
    return fail(id, label, `Agentes inválidos: ${issues.join("; ")}`);
  }
  return pass(
    id,
    label,
    `${agentFiles.length} agente(s) project-scoped válidos: frontmatter/TOML completo, cuerpo no vacío y sin rutas globales.`,
  );
}

function checkSkills(projectDir: string, _platform: WadPlatform): WadCheck {
  const id = "skills";
  const label = "Skills project-scoped en .agents/skills";
  const skillsDir = join(projectDir, ".agents", "skills");
  const required = ["find-skills", "wad-improve", "wad-review"];
  const missing: string[] = [];
  for (const skill of required) {
    const file = join(skillsDir, skill, "SKILL.md");
    if (!nonEmptyFile(file)) missing.push(`.agents/skills/${skill}/SKILL.md`);
  }
  if (missing.length > 0) return fail(id, label, `Faltan skills: ${missing.join(", ")}`);
  return pass(id, label, "Skills find-skills, wad-improve y wad-review presentes.");
}

const HOOK_WRITE_CALL = /(?:\b(?:writeFileSync|writeFile|appendFileSync|appendFile|createWriteStream|mkdirSync|mkdir|rmSync|rm|unlinkSync|unlink|renameSync|rename|copyFileSync|copyFile|openSync|open|truncateSync|truncate|symlinkSync|symlink)\s*\(|\bBun\.(?:write|file)\s*\()/;
const HOOK_RAW_OUTSIDE_WRITE = /(?:\b(?:writeFileSync|writeFile|appendFileSync|appendFile|createWriteStream|mkdirSync|mkdir|rmSync|rm|unlinkSync|unlink|renameSync|rename|copyFileSync|copyFile|openSync|open|truncateSync|truncate|symlinkSync|symlink)\s*\(\s*["'`](?:\/|~|[A-Za-z]:[\\/])|\bBun\.(?:write|file)\s*\(\s*["'`](?:\/|~|[A-Za-z]:[\\/]))/;
const HOOK_ABSOLUTE_PATH_LITERAL = /["'`](?:\/(?:tmp|home|etc|var|usr|opt|root|private|mnt|srv)(?:\/|["'`])|~\/|[A-Za-z]:[\\/])/;
const HOOK_PROJECT_ANCHOR = /\b(?:projectDir|process\.cwd|CLAUDE_PROJECT_DIR|CODEX_PROJECT_DIR|input\.directory)\b/;

function validateHookFile(projectDir: string, file: string): string | null {
  const rel = relative(projectDir, file).split(sep).join("/");
  const content = readText(file);
  if (content === undefined || content.trim().length === 0) return `${rel}: vacío o ilegible`;
  const err = transpileError(content);
  if (err) return `${rel}: no transpila (${err})`;
  if (hasGlobalPathReference(content)) {
    return `${rel}: referencia rutas globales fuera del proyecto`;
  }
  if (HOOK_RAW_OUTSIDE_WRITE.test(content) || HOOK_ABSOLUTE_PATH_LITERAL.test(content)) {
    return `${rel}: escribe o referencia una ruta absoluta/global fuera del proyecto`;
  }
  if (HOOK_WRITE_CALL.test(content) && !HOOK_PROJECT_ANCHOR.test(content)) {
    return `${rel}: escribe archivos sin anclar la ruta al proyecto`;
  }
  return null;
}

function collectHookFiles(dir: string): string[] {
  const files: string[] = [];
  collectFilesByExtension(dir, new Set([".ts"]), files);
  return files.sort();
}

function validateHookSet(projectDir: string, files: string[]): string | null {
  for (const file of files) {
    const error = validateHookFile(projectDir, file);
    if (error) return error;
  }
  return null;
}

function checkHooks(projectDir: string, platform: WadPlatform): WadCheck {
  const id = "hooks";
  const label = "Hooks project-scoped";
  const paths = wadPaths(projectDir, platform);

  if (platform === "generic") {
    const genericHooks = collectHookFiles(join(projectDir, ".agents", "hooks"));
    const genericError = validateHookSet(projectDir, genericHooks);
    if (genericError) return fail(id, label, `Hook inválido: ${genericError}`);
    return pass(id, label, "Plataforma generic sin hooks nativos.");
  }

  if (platform === "antigravity") {
    const hooksConfigPath = paths.hooksPath as string;
    const raw = readText(hooksConfigPath);
    if (raw === undefined) return fail(id, label, `Falta .agents/hooks.json: ${hooksConfigPath}`);
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      return fail(id, label, ".agents/hooks.json no es JSON válido.");
    }
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return fail(id, label, ".agents/hooks.json debe ser un objeto JSON.");
    }
    const record = parsed as Record<string, unknown>;
    const hasHooksObject =
      record.hooks !== undefined &&
      record.hooks !== null &&
      typeof record.hooks === "object" &&
      !Array.isArray(record.hooks);
    const hasNamespacedObject = Object.values(record).some(
      (value) => value !== null && typeof value === "object" && !Array.isArray(value),
    );
    if (!hasHooksObject && !hasNamespacedObject) {
      return fail(id, label, ".agents/hooks.json debe declarar el objeto hooks o un namespace de hooks.");
    }
    const antigravityHooks = collectHookFiles(join(projectDir, ".agents", "hooks"));
    const antigravityError = validateHookSet(projectDir, antigravityHooks);
    if (antigravityError) return fail(id, label, `Hook inválido: ${antigravityError}`);
    return pass(
      id,
      label,
      `Configuración .agents/hooks.json válida y ${antigravityHooks.length} hook(s) sin escribir fuera del proyecto.`,
    );
  }

  if (platform === "pi" || platform === "opencode") {
    const file = paths.hooksPath as string;
    const content = readText(file);
    if (content === undefined) return fail(id, label, `Falta el hook: ${file}`);
    if (!content.includes("export default")) {
      return fail(id, label, "El hook debe tener export default.");
    }
    const hookFiles = Array.from(new Set([file, ...collectHookFiles(dirname(file))]));
    const hookError = validateHookSet(projectDir, hookFiles);
    if (hookError) return fail(id, label, `Hook inválido: ${hookError}`);
    return pass(
      id,
      label,
      `Hook principal con export default y ${hookFiles.length} hook(s) transpilan sin escribir fuera del proyecto.`,
    );
  }

  if (platform === "claude") {
    const settingsPath = paths.hooksPath as string;
    const raw = readText(settingsPath);
    if (raw === undefined) return fail(id, label, `Falta .claude/settings.json: ${settingsPath}`);
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      return fail(id, label, ".claude/settings.json no es JSON válido.");
    }
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return fail(id, label, ".claude/settings.json debe ser un objeto JSON.");
    }
    const hooks = (parsed as Record<string, unknown>).hooks;
    const sessionStart =
      hooks && typeof hooks === "object" && !Array.isArray(hooks)
        ? (hooks as Record<string, unknown>).SessionStart
        : undefined;
    if (!Array.isArray(sessionStart)) {
      return fail(id, label, ".claude/settings.json debe declarar hooks.SessionStart como array.");
    }
    const hasWadHook = sessionStart.some((entry) => {
      if (!entry || typeof entry !== "object" || Array.isArray(entry)) return false;
      const entryHooks = (entry as Record<string, unknown>).hooks;
      if (!Array.isArray(entryHooks)) return false;
      return entryHooks.some((hook) => {
        if (!hook || typeof hook !== "object" || Array.isArray(hook)) return false;
        const record = hook as Record<string, unknown>;
        return (
          record.type === "command" &&
          typeof record.command === "string" &&
          record.command.includes("wad-hook.ts")
        );
      });
    });
    if (!hasWadHook) {
      return fail(
        id,
        label,
        ".claude/settings.json no configura un hook SessionStart de tipo command que ejecute wad-hook.ts.",
      );
    }
    const hookScript = join(projectDir, ".claude", "hooks", "wad-hook.ts");
    const content = readText(hookScript);
    if (content === undefined) return fail(id, label, `Falta el script de hook: ${hookScript}`);
    const hookFiles = Array.from(new Set([hookScript, ...collectHookFiles(join(projectDir, ".claude", "hooks"))]));
    const hookError = validateHookSet(projectDir, hookFiles);
    if (hookError) return fail(id, label, `Hook inválido: ${hookError}`);
    return pass(
      id,
      label,
      `settings.json con SessionStart wad-hook.ts y ${hookFiles.length} hook(s) válidos que no escriben fuera del proyecto.`,
    );
  }

  const hookFile = paths.hooksPath as string;
  const content = readText(hookFile);
  if (content === undefined) return fail(id, label, `Falta el hook: ${hookFile}`);
  const hookFiles = Array.from(new Set([hookFile, ...collectHookFiles(dirname(hookFile))]));
  const hookError = validateHookSet(projectDir, hookFiles);
  if (hookError) return fail(id, label, `Hook inválido: ${hookError}`);
  return pass(id, label, `Hook de Codex y ${hookFiles.length} hook(s) transpilan sin escribir fuera del proyecto.`);
}

const REPORT_SESSION_EVIDENCE = [
  /\b(?:sessionId|session_id|session|sesión)\s*[:=#-]\s*["']?[A-Za-z0-9][A-Za-z0-9_.:-]{3,}/i,
  /\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/i,
  /\b(?:evidenceId|evidenceIds|eventId|eventIds|findingId|finding)\s*[:=#-]\s*["']?[A-Za-z0-9][A-Za-z0-9_.:-]{3,}/i,
  /\bseqs?\s*[:=#-]\s*\d+/i,
];
const REPORT_LOCATION = /\b[A-Za-z0-9_.-]+(?:\/[A-Za-z0-9_.-]+)+|\b[A-Za-z0-9_-]+\.(?:ts|tsx|js|jsx|mjs|cjs|md|json|toml|ya?ml|py|go|rs|sh|log|env)\b/;
const REPORT_TOOL = /\b(?:tool|herramienta|comando|command|bash|shell|file_edit|file_read|grep|explore|subagent|wad-hooks\.log|bun\s+(?:test|run)|typecheck|tests?|build|lectura|edici\u00f3n|escritura)\b/i;
const REPORT_PROPOSAL_CLASS = /\b(?:kind|tipo)\s*[:=]\s*["']?(?:agent|agente|skill|hook)\b/i;
const REPORT_PROPOSAL_CONTEXT = /(?:\b(?:proposal|propuesta|mejora|improvement)\b[^\n]{0,120}\b(?:agent|agente|skill|hook)\b|\b(?:agent|agente|skill|hook)\b[^\n]{0,120}\b(?:proposal|propuesta|mejora|improvement)\b)/i;

function checkReport(projectDir: string): WadCheck {
  const id = "report";
  const label = "Informe del proceso";
  const file = join(projectDir, "docs", "wad", "process-report.md");
  const content = readText(file);
  if (content === undefined) return fail(id, label, "Falta docs/wad/process-report.md.");
  if (content.trim().length < 80) {
    return fail(id, label, "docs/wad/process-report.md tiene menos de 80 caracteres.");
  }
  const missing: string[] = [];
  if (!REPORT_SESSION_EVIDENCE.some((pattern) => pattern.test(content))) {
    missing.push("referencia a sessionId/evidenceId/seq real");
  }
  if (!REPORT_LOCATION.test(content)) missing.push("ubicación concreta (archivo/ruta)");
  if (!REPORT_TOOL.test(content)) missing.push("herramienta o comando observado");
  if (!REPORT_PROPOSAL_CLASS.test(content) && !REPORT_PROPOSAL_CONTEXT.test(content)) {
    missing.push("propuesta clasificada como agent|skill|hook");
  }
  if (missing.length > 0) {
    return fail(id, label, `docs/wad/process-report.md incompleto; falta: ${missing.join(", ")}.`);
  }
  return pass(
    id,
    label,
    "docs/wad/process-report.md cita evidencia real, un hallazgo con ubicación/herramienta y una propuesta clasificada.",
  );
}

function checkLearning(projectDir: string): WadCheck {
  const id = "learning";
  const label = "Ledger de aprendizaje WAD";
  const loaded = loadLearningLedger(projectDir);
  if (loaded.exists) {
    if (!loaded.valid) {
      return fail(
        id,
        label,
        `Ledger inválido en ${WAD_LEARNING_RELATIVE}: ${loaded.errors.slice(0, 4).join("; ")}`,
      );
    }
    const entries = loaded.ledger.entries;
    return pass(
      id,
      label,
      `Ledger válido en ${WAD_LEARNING_RELATIVE} con ${entries.length} propuesta(s) project-scoped y sin secretos.`,
    );
  }
  const verdictPath = join(projectDir, "docs", "wad", "wad-verdict.md");
  if (existsSync(verdictPath)) {
    return fail(
      id,
      label,
      `Falta ${WAD_LEARNING_RELATIVE} en el flujo completo wad:improve; registra el ciclo con analyze_session_process y el ledger antes de cerrar.`,
    );
  }
  return pass(
    id,
    label,
    `Sin ledger todavía; en el flujo wad:improve registra las propuestas en ${WAD_LEARNING_RELATIVE}.`,
  );
}

function checkScope(projectDir: string, platform: WadPlatform): WadCheck {
  const id = "scope";
  const label = "Alcance project-scoped del manifiesto";
  const manifestPath = join(projectDir, WAD_MANIFEST_RELATIVE);
  const raw = readText(manifestPath);
  if (raw === undefined) return fail(id, label, `Falta el manifiesto: ${WAD_MANIFEST_RELATIVE}`);
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return fail(id, label, "El manifiesto no es JSON válido.");
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return fail(id, label, "El manifiesto no es un objeto JSON.");
  }
  const manifest = parsed as Record<string, unknown>;
  if (manifest.version !== 1) return fail(id, label, "El manifiesto debe tener version 1.");
  if (manifest.projectScope !== true) {
    return fail(id, label, "El manifiesto debe declarar projectScope: true para alcance project-scoped.");
  }
  if (manifest.platform !== platform) {
    return fail(id, label, `El manifiesto declara plataforma ${String(manifest.platform)} y se evaluó ${platform}.`);
  }
  const artifacts = manifest.artifacts;
  if (!Array.isArray(artifacts) || artifacts.length === 0) {
    return fail(id, label, "El manifiesto debe declarar artifacts no vacío.");
  }
  const projectRoot = resolve(projectDir);
  for (const artifact of artifacts) {
    if (typeof artifact !== "string" || artifact.length === 0) {
      return fail(id, label, "El manifiesto contiene un artifact inválido.");
    }
    const contained = resolveContainedArtifact(projectRoot, artifact);
    if (!contained.ok) return fail(id, label, contained.detail);
    if (!existsSync(contained.path)) {
      return fail(id, label, `Artifact no existe en disco: ${artifact}`);
    }
  }
  return pass(id, label, `Manifiesto válido con ${artifacts.length} artifacts dentro del proyecto.`);
}

function collectArtifactFiles(dir: string, out: string[]): void {
  if (!existsSync(dir)) return;
  let entries: Dirent[];
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of entries) {
    if (entry.name === "node_modules" || entry.name === ".git") continue;
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      collectArtifactFiles(full, out);
    } else if (entry.isFile()) {
      out.push(full);
    }
  }
}

function checkSecrets(projectDir: string): WadCheck {
  const id = "secrets";
  const label = "Sin secretos en artefactos y documentos";
  const candidates = new Set<string>();

  const projectRoot = resolve(projectDir);
  const manifestPath = join(projectDir, WAD_MANIFEST_RELATIVE);
  const rawManifest = readText(manifestPath);
  if (rawManifest !== undefined) {
    try {
      const parsed: unknown = JSON.parse(rawManifest);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        const artifacts = (parsed as Record<string, unknown>).artifacts;
        if (Array.isArray(artifacts)) {
          for (const artifact of artifacts) {
            if (typeof artifact !== "string") continue;
            const contained = resolveContainedArtifact(projectRoot, artifact);
            if (!contained.ok) continue;
            try {
              if (existsSync(contained.path) && statSync(contained.path).isFile()) {
                candidates.add(contained.path);
              }
            } catch {
              // ignore
            }
          }
        }
      }
    } catch {
      // manifest checked elsewhere
    }
  }

  for (const relDir of [".agents", ".pi", ".claude", ".opencode", ".codex", join("docs", "wad")]) {
    const artifactFiles: string[] = [];
    collectArtifactFiles(join(projectDir, relDir), artifactFiles);
    for (const file of artifactFiles) candidates.add(file);
  }

  const findings: string[] = [];
  for (const file of Array.from(candidates).sort()) {
    const rel = relative(projectDir, file).split(sep).join("/");
    if (rel.split("/").some((part) => part === "node_modules" || part === ".git")) continue;
    if (!isRealFileInside(projectRoot, file)) continue;
    const content = readText(file);
    if (content === undefined) continue;
    for (const { name, pattern } of SECRET_PATTERNS) {
      pattern.lastIndex = 0;
      const matches = content.match(pattern);
      if (matches && matches.length > 0) {
        findings.push(`${rel}:${name} x${matches.length}`);
      }
    }
  }

  if (findings.length > 0) {
    return fail(id, label, `Coincidencias potenciales de secretos: ${findings.join(", ")}`);
  }
  return pass(id, label, "Sin secretos detectados en artefactos y documentos escaneados.");
}

function checkIdempotency(projectDir: string, platform: WadPlatform): WadCheck {
  const id = "idempotency";
  const label = "Idempotencia de la instalación";
  const result = installWad({ projectDir, platform, dryRun: true });
  if (result.actions.length === 0) {
    return fail(id, label, "La instalación en dry-run no produjo acciones.");
  }
  if (result.actions.every((action) => action.kind === "skip")) {
    return pass(id, label, "Instalación idempotente: todas las acciones en dry-run son skip.");
  }
  const pending = result.actions
    .filter((action) => action.kind !== "skip")
    .map((action) => `${action.kind}:${action.path}`)
    .join(", ");
  return fail(id, label, `La instalación no es idempotente; acciones pendientes: ${pending}`);
}

export function evaluateWad(opts: { projectDir: string; platform?: WadPlatform }): WadEvaluation {
  const projectDir = resolve(opts.projectDir);
  const platform = opts.platform ?? detectWadPlatform({ cwd: projectDir }).platform;

  const checks: WadCheck[] = [
    checkCommands(projectDir, platform),
    checkAgents(projectDir, platform),
    checkSkills(projectDir, platform),
    checkHooks(projectDir, platform),
    checkReport(projectDir),
    checkLearning(projectDir),
    checkScope(projectDir, platform),
    checkSecrets(projectDir),
    checkIdempotency(projectDir, platform),
  ];
  const passed = checks.filter((check) => check.status === "pass").length;
  const total = checks.length;
  return {
    platform,
    checks,
    passed,
    total,
    passedAll: passed === total,
  };
}
