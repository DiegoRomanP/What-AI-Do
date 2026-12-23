import { homedir } from "node:os";
import { BUILT_IN_HARNESS_ADAPTERS } from "./adapters/index";
import type { ConcreteHarnessId, HarnessAdapter, HarnessId, HarnessPaths } from "./types";

export const CONCRETE_HARNESS_IDS: readonly ConcreteHarnessId[] = [
  "claude",
  "codex",
  "antigravity",
  "pi",
  "opencode",
];

export const HARNESS_IDS: readonly HarnessId[] = [
  ...CONCRETE_HARNESS_IDS,
  "generic",
];

const harnessAdapters = new Map<HarnessId, HarnessAdapter>(
  BUILT_IN_HARNESS_ADAPTERS.map((adapter) => [adapter.id, adapter]),
);

export function registerHarness(adapter: HarnessAdapter): void {
  harnessAdapters.set(adapter.id, adapter);
}

export function getHarness(id: HarnessId): HarnessAdapter | undefined {
  return harnessAdapters.get(id);
}

export function listHarnesses(): HarnessAdapter[] {
  return Array.from(harnessAdapters.values());
}

export function listConcreteHarnesses(): HarnessAdapter[] {
  return listHarnesses().filter((adapter) => adapter.concrete);
}

export function resolveHarnessBySource(source: string): HarnessId | undefined {
  for (const adapter of harnessAdapters.values()) {
    if (adapter.eventSources.includes(source)) {
      return adapter.id;
    }
  }
  return undefined;
}

export function isConcreteHarnessId(value: string): value is ConcreteHarnessId {
  return (CONCRETE_HARNESS_IDS as readonly string[]).includes(value);
}

export const isProviderId = isConcreteHarnessId;

export function isHarnessId(value: string): value is HarnessId {
  return (HARNESS_IDS as readonly string[]).includes(value);
}

export function resolveHarnessPaths(
  harness: HarnessId,
  scope: "project" | "user",
  projectDir: string,
  homeDir: string = homedir(),
): HarnessPaths {
  const registered = harnessAdapters.get(harness);
  if (!registered) {
    throw new Error(`Harness adapter not registered: ${harness}`);
  }
  return registered.resolvePaths(scope, projectDir, homeDir);
}
