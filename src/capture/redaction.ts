export const MAX_CAPTURE_BYTES = 512 * 1024;
export const MAX_THOUGHT_DETAIL = 4000;
export const MAX_THOUGHT_SUMMARY = 120;

const SENSITIVE_BASENAME_PATTERNS: RegExp[] = [
  /^\.env(\..+)?$/i,
  /\.env$/i,
  /\.pem$/i,
  /\.key$/i,
  /\.p12$/i,
  /\.pfx$/i,
  /^id_rsa(\..+)?$/i,
  /^id_ed25519(\..+)?$/i,
  /secret/i,
];

const SECRET_VALUE_PATTERNS: Array<{ regex: RegExp; replacement: string }> = [
  {
    regex: /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g,
    replacement: "[REDACTED]",
  },
  {
    regex: /\bBearer\s+[A-Za-z0-9._~+/-]{8,}=*/g,
    replacement: "Bearer [REDACTED]",
  },
  {
    regex: /\bgithub_pat_[A-Za-z0-9_]{10,}\b/g,
    replacement: "[REDACTED]",
  },
  {
    regex: /\bgh[pousr]_[A-Za-z0-9]{16,}\b/g,
    replacement: "[REDACTED]",
  },
  {
    regex: /\bsk-(?:proj-|live-|test-)?[A-Za-z0-9_-]{16,}\b/g,
    replacement: "[REDACTED]",
  },
  {
    regex: /\bAKIA[0-9A-Z]{16}\b/g,
    replacement: "[REDACTED]",
  },
];

export function isSensitivePath(filePath: string): boolean {
  const normalized = filePath.replace(/\\/g, "/").trim();
  if (!normalized) return false;
  const segments = normalized.split("/").filter(Boolean);
  const basename = segments[segments.length - 1] ?? normalized;
  return SENSITIVE_BASENAME_PATTERNS.some((pattern) => pattern.test(basename));
}

export function isBinaryContent(content: string | Uint8Array): boolean {
  if (typeof content === "string") {
    const sample = content.length > 8192 ? content.slice(0, 8192) : content;
    return sample.includes("\u0000");
  }
  const limit = Math.min(content.byteLength, 8192);
  for (let i = 0; i < limit; i++) {
    if (content[i] === 0) return true;
  }
  return false;
}

export function redactSecrets(text: string): string {
  let out = text;
  for (const { regex, replacement } of SECRET_VALUE_PATTERNS) {
    out = out.replace(regex, replacement);
  }
  return out;
}

export function sanitizeUnknown(value: unknown, depth = 0): unknown {
  if (depth > 8) return "[TRUNCATED]";
  if (typeof value === "string") {
    const redacted = redactSecrets(value);
    return redacted.length > MAX_THOUGHT_DETAIL
      ? `${redacted.slice(0, MAX_THOUGHT_DETAIL - 1)}…`
      : redacted;
  }
  if (Array.isArray(value)) {
    return value.slice(0, 100).map((item) => sanitizeUnknown(item, depth + 1));
  }
  if (value && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
      out[key] = sanitizeUnknown(entry, depth + 1);
    }
    return out;
  }
  return value;
}

export function truncateThought(text: string): { summary: string; detail: string } {
  const cleaned = redactSecrets(text).trim();
  const detail =
    cleaned.length > MAX_THOUGHT_DETAIL
      ? `${cleaned.slice(0, MAX_THOUGHT_DETAIL - 1)}…`
      : cleaned;

  const firstLine =
    cleaned
      .split(/\r?\n/)
      .map((line) => line.trim())
      .find((line) => line.length > 0) ?? "";

  const summary =
    firstLine.length > MAX_THOUGHT_SUMMARY
      ? `${firstLine.slice(0, MAX_THOUGHT_SUMMARY - 1)}…`
      : firstLine;

  return { summary, detail };
}
