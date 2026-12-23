import type { ConcreteHarnessId } from "../../src/harness/types";
import antigravity from "../assets/harness/antigravity.svg" with { type: "text" };
import claude from "../assets/harness/claude.svg" with { type: "text" };
import codex from "../assets/harness/codex.svg" with { type: "text" };
import opencode from "../assets/harness/opencode.svg" with { type: "text" };
import pi from "../assets/harness/pi.svg" with { type: "text" };

const NEUTRAL =
  '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" stroke="#64748b" stroke-width="2"><circle cx="12" cy="12" r="8"/></svg>';

const HARNESSES: Record<ConcreteHarnessId, { name: string; svg: string }> = {
  claude: { name: "Claude Code", svg: String(claude) },
  codex: { name: "Codex", svg: String(codex) },
  antigravity: { name: "Antigravity", svg: String(antigravity) },
  opencode: { name: "OpenCode", svg: String(opencode) },
  pi: { name: "Pi", svg: String(pi) },
};

export function harnessName(id?: ConcreteHarnessId): string {
  return (id && HARNESSES[id]?.name) || "Agente";
}

export function harnessLogoUrl(id?: ConcreteHarnessId): string {
  return `data:image/svg+xml,${encodeURIComponent((id && HARNESSES[id]?.svg) || NEUTRAL)}`;
}

export function harnessLogo(id?: ConcreteHarnessId): HTMLImageElement {
  const img = document.createElement("img");
  img.className = "harness-logo";
  img.src = harnessLogoUrl(id);
  img.alt = harnessName(id);
  img.title = img.alt;
  img.width = 16;
  img.height = 16;
  return img;
}
