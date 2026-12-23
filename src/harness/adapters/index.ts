import type { HarnessAdapter } from "../types";
import { antigravityAdapter } from "./antigravity";
import { claudeAdapter } from "./claude";
import { codexAdapter } from "./codex";
import { genericAdapter } from "./generic";
import { opencodeAdapter } from "./opencode";
import { piAdapter } from "./pi";

export const BUILT_IN_HARNESS_ADAPTERS: readonly HarnessAdapter[] = [
  claudeAdapter,
  codexAdapter,
  antigravityAdapter,
  piAdapter,
  opencodeAdapter,
  genericAdapter,
];

export {
  claudeAdapter,
  codexAdapter,
  antigravityAdapter,
  piAdapter,
  opencodeAdapter,
  genericAdapter,
};
