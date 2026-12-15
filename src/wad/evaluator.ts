import { existsSync, readdirSync, readFileSync, realpathSync, statSync, type Dirent } from "node:fs";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import { installWad, WAD_MANIFEST_RELATIVE } from "./install";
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

  if (platform === "generic") {
    const improve = join(paths.skillsDir, "wad-improve", "SKILL.md");
    const review = join(paths.skillsDir, "wad-review", "SKILL.md");
    const missing: string[] = [];
    if (!nonEmptyFile(improve)) missing.push(".agents/skills/wad-improve/SKILL.md");
    if (!nonEmptyFile(review)) missing.push(".agents/skills/wad-review/SKILL.md");
    if (missing.length > 0) return fail(id, label, `Faltan skills: ${missing.join(", ")}`);
    return pass(id, label, "Plataforma generic: los comandos se cubren mediante las skills wad-improve y wad-review.");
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
  const label = "Subagente wad-reviewer";
  const paths = wadPaths(projectDir, platform);

  if (platform === "generic") {
    const improve = join(paths.skillsDir, "wad-improve", "SKILL.md");
    if (existsSync(improve)) {
      return pass(id, label, "Plataforma generic sin agentes nativos; se apoya en la skill wad-improve.");
    }
    return fail(id, label, "Plataforma generic sin agentes nativos y falta la skill wad-improve.");
  }

  const agentsDir = paths.agentsDir as string;
  if (platform === "codex") {
    const file = join(agentsDir, "wad-reviewer.toml");
    const content = readText(file);
    if (content === undefined || content.trim().length === 0) {
      return fail(id, label, `Falta el agente Codex: ${file}`);
    }
    if (!content.includes("name") || !content.includes("developer_instructions")) {
      return fail(id, label, "El agente Codex debe incluir name y developer_instructions.");
    }
    return pass(id, label, "Agente Codex wad-reviewer.toml válido.");
  }

  const file = join(agentsDir, "wad-reviewer.md");
  const content = readText(file);
  if (content === undefined || content.trim().length === 0) {
    return fail(id, label, `Falta el agente wad-reviewer.md: ${file}`);
  }
  if (!content.includes("wad-reviewer")) {
    return fail(id, label, "El agente wad-reviewer.md no menciona wad-reviewer.");
  }
  return pass(id, label, "Agente wad-reviewer.md presente y no vacío.");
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

function checkHooks(projectDir: string, platform: WadPlatform): WadCheck {
  const id = "hooks";
  const label = "Hooks project-scoped";
  const paths = wadPaths(projectDir, platform);

  if (platform === "generic") {
    return pass(id, label, "Plataforma generic sin hooks nativos.");
  }

  if (platform === "pi" || platform === "opencode") {
    const file = paths.hooksPath as string;
    const content = readText(file);
    if (content === undefined) return fail(id, label, `Falta el hook: ${file}`);
    if (!content.includes("export default")) {
      return fail(id, label, "El hook debe tener export default.");
    }
    const err = transpileError(content);
    if (err) return fail(id, label, `El hook no transpila: ${err}`);
    return pass(id, label, "Hook presente, con export default y transpila correctamente.");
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
    const err = transpileError(content);
    if (err) return fail(id, label, `El script de hook no transpila: ${err}`);
    return pass(id, label, "settings.json con SessionStart wad-hook.ts y script válido.");
  }

  const hookFile = paths.hooksPath as string;
  const content = readText(hookFile);
  if (content === undefined) return fail(id, label, `Falta el hook: ${hookFile}`);
  const err = transpileError(content);
  if (err) return fail(id, label, `El hook no transpila: ${err}`);
  return pass(id, label, "Hook de Codex presente y transpila correctamente.");
}

function checkReport(projectDir: string): WadCheck {
  const id = "report";
  const label = "Informe del proceso";
  const file = join(projectDir, "docs", "wad", "process-report.md");
  const content = readText(file);
  if (content === undefined) return fail(id, label, "Falta docs/wad/process-report.md.");
  if (content.trim().length < 80) {
    return fail(id, label, "docs/wad/process-report.md tiene menos de 80 caracteres.");
  }
  return pass(id, label, "docs/wad/process-report.md presente y con contenido suficiente.");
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

function collectSkillFiles(dir: string, out: string[]): void {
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
      collectSkillFiles(full, out);
    } else if (entry.isFile() && entry.name === "SKILL.md") {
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

  const skillFiles: string[] = [];
  collectSkillFiles(join(projectDir, ".agents", "skills"), skillFiles);
  for (const file of skillFiles) candidates.add(file);

  const docsDir = join(projectDir, "docs", "wad");
  if (existsSync(docsDir)) {
    try {
      for (const entry of readdirSync(docsDir, { withFileTypes: true })) {
        if (entry.isFile() && entry.name.endsWith(".md")) {
          candidates.add(join(docsDir, entry.name));
        }
      }
    } catch {
      // ignore
    }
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
