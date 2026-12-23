export const SECRET_PATTERNS: Array<{ name: string; pattern: RegExp }> = [
  { name: "openai_sk", pattern: /sk-[A-Za-z0-9]{16,}/g },
  { name: "github_ghp", pattern: /ghp_[A-Za-z0-9]{20,}/g },
  { name: "bearer_header", pattern: /Authorization:\s*Bearer\s+\S+/gi },
  {
    name: "generic_secret",
    pattern: /(?:api[_-]?key|token|password|secret)["']?\s*[:=]\s*["']?[A-Za-z0-9_\-]{12,}/gi,
  },
];

export function scanForHardcodedSecrets(
  value: unknown,
  path: string[] = [],
  found: string[] = [],
): string[] {
  if (typeof value === "string") {
    const key = path[path.length - 1] ?? "";
    if (key === "bearerTokenEnv") return found;
    const trimmed = value.trim();
    const referencesEnv = /\$\{[A-Za-z_][A-Za-z0-9_]*\}/.test(trimmed);
    if (/^bearer\s+\S+/i.test(trimmed) && !referencesEnv) {
      found.push(path.join("."));
    } else if (
      /^(authorization|token|bearer_?token|api_?key|secret|password|auth_?token)$/i.test(key) &&
      trimmed !== "" &&
      !referencesEnv
    ) {
      found.push(path.join("."));
    }
    return found;
  }
  if (Array.isArray(value)) {
    value.forEach((item, index) => {
      scanForHardcodedSecrets(item, [...path, String(index)], found);
    });
    return found;
  }
  if (value && typeof value === "object") {
    for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
      scanForHardcodedSecrets(item, [...path, key], found);
    }
  }
  return found;
}

export function scanTextForSecrets(text: string): string[] {
  const hits: string[] = [];
  for (const { name, pattern } of SECRET_PATTERNS) {
    const re = new RegExp(pattern.source, pattern.flags);
    if (re.test(text)) {
      hits.push(name);
    }
  }
  return hits;
}
