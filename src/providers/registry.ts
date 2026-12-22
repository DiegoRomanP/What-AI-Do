import type { Provider, ProviderId } from "./types";

const providers = new Map<ProviderId, Provider>();

export function registerProvider(provider: Provider): void {
  providers.set(provider.id, provider);
}

export function getProvider(id: ProviderId): Provider | undefined {
  return providers.get(id);
}

export function listProviders(): Provider[] {
  return Array.from(providers.values());
}

export function isProviderId(value: string): value is ProviderId {
  return (
    value === "claude" ||
    value === "codex" ||
    value === "antigravity" ||
    value === "pi" ||
    value === "opencode"
  );
}
