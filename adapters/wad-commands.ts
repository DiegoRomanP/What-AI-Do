import { join } from "node:path";

export interface WadCommandContext {
  cwd?: string;
  sendUserMessage?: (message: string) => unknown;
  ui?: {
    notify?: (message: string, level?: string) => unknown;
  };
}

export interface WadCommandDefinition {
  description: string;
  handler: (args: string, ctx?: WadCommandContext) => unknown;
}

export interface PiCommandApi {
  registerCommand(name: string, definition: WadCommandDefinition): void;
}

const SKILL_PATHS = {
  improve: ".agents/skills/wad-improve/SKILL.md",
  review: ".agents/skills/wad-review/SKILL.md",
  doctor: ".agents/skills/wad-doctor/SKILL.md",
} as const;

const DESCRIPTIONS = {
  improve:
    "Analiza las trazas del proyecto y guarda una propuesta de mejora con evidencia para tu aprobación.",
  review:
    "Revisa en solo lectura el proceso del agente actual y propone una única mejora concreta.",
  doctor:
    "Diagnostica la instalación y, tras tu confirmación, ejecuta una prueba en vivo en /tmp/wad-smoke-*.",
} as const;

function buildMessage(cwd: string | undefined, skillFile: string, args: string): string {
  const root = cwd ?? process.cwd();
  const skillPath = join(root, skillFile);
  const focus = typeof args === "string" ? args.trim() : "";
  const lines = [
    `Lee y sigue literalmente la skill en ${skillPath}.`,
    "Trabaja solo en el proyecto actual; nunca modifiques ni referencies configuración global del usuario.",
  ];
  if (focus) lines.push(`Args: ${focus}`);
  return lines.join("\n");
}

async function dispatch(
  skillFile: string,
  args: string,
  ctx: WadCommandContext | undefined,
): Promise<void> {
  const message = buildMessage(ctx?.cwd, skillFile, args);
  if (typeof ctx?.sendUserMessage === "function") {
    await ctx.sendUserMessage(message);
    return;
  }
  ctx?.ui?.notify?.(message, "info");
}

export default function wadCommands(pi: PiCommandApi): void {
  pi.registerCommand("wad:improve", {
    description: DESCRIPTIONS.improve,
    handler: (args, ctx) => dispatch(SKILL_PATHS.improve, args, ctx),
  });
  pi.registerCommand("wad:review", {
    description: DESCRIPTIONS.review,
    handler: (args, ctx) => dispatch(SKILL_PATHS.review, args, ctx),
  });
  pi.registerCommand("wad:doctor", {
    description: DESCRIPTIONS.doctor,
    handler: (args, ctx) => dispatch(SKILL_PATHS.doctor, args, ctx),
  });
}
