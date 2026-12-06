import { describe, expect, test } from "bun:test";
import {
  MAX_CAPTURE_BYTES,
  MAX_THOUGHT_DETAIL,
  MAX_THOUGHT_SUMMARY,
  isBinaryContent,
  isSensitivePath,
  redactSecrets,
  sanitizeUnknown,
  truncateThought,
} from "../src/capture/redaction";

describe("redaction", () => {
  test("detects sensitive filenames and ignores normal code files", () => {
    expect(isSensitivePath(".env")).toBe(true);
    expect(isSensitivePath(".env.local")).toBe(true);
    expect(isSensitivePath("config/prod.env")).toBe(true);
    expect(isSensitivePath("certs/server.pem")).toBe(true);
    expect(isSensitivePath("keys/app.key")).toBe(true);
    expect(isSensitivePath("/home/user/.ssh/id_rsa")).toBe(true);
    expect(isSensitivePath("/home/user/.ssh/id_rsa.pub")).toBe(true);
    expect(isSensitivePath("config/api_secret.json")).toBe(true);

    expect(isSensitivePath("src/auth.ts")).toBe(false);
    expect(isSensitivePath("src/environment.ts")).toBe(false);
    expect(isSensitivePath("README.md")).toBe(false);
  });

  test("redacts high-confidence secret value patterns", () => {
    const sample = [
      "OPENAI=sk-proj-abc12345678901234567890",
      "GH=ghp_abcdefghijklmnopqrstuvwxyz1234567890",
      "PAT=github_pat_11ABCDEF1234567890_xyz987654321",
      "AWS=AKIAIOSFODNN7EXAMPLE",
      "AUTH=Bearer eyJhbGciOiJIUzI1NiJ9.payload.sig",
      "-----BEGIN RSA PRIVATE KEY-----\nMIIEpAIBAAKCAQEAtest\n-----END RSA PRIVATE KEY-----",
      "SAFE=hello-world",
    ].join("\n");

    const redacted = redactSecrets(sample);
    expect(redacted).not.toContain("sk-proj-abc12345678901234567890");
    expect(redacted).not.toContain("ghp_abcdefghijklmnopqrstuvwxyz1234567890");
    expect(redacted).not.toContain("github_pat_11ABCDEF1234567890_xyz987654321");
    expect(redacted).not.toContain("AKIAIOSFODNN7EXAMPLE");
    expect(redacted).not.toContain("eyJhbGciOiJIUzI1NiJ9.payload.sig");
    expect(redacted).not.toContain("MIIEpAIBAAKCAQEAtest");
    expect(redacted).toContain("[REDACTED]");
    expect(redacted).toContain("SAFE=hello-world");
  });

  test("detects binary content containing NUL bytes", () => {
    expect(isBinaryContent("plain utf8 text\nline 2")).toBe(false);
    expect(isBinaryContent("abc\u0000def")).toBe(true);
    expect(isBinaryContent(new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x00]))).toBe(true);
  });

  test("recursively redacts nested unknown values and bounds thought text", () => {
    const cleaned = sanitizeUnknown({
      token: "Bearer supersecret.token.value",
      nested: ["ok", { key: "AKIAIOSFODNN7EXAMPLE" }],
    }) as { token: string; nested: [string, { key: string }] };

    expect(cleaned.token).toBe("Bearer [REDACTED]");
    expect(cleaned.nested[1].key).toBe("[REDACTED]");

    const longText = "First line of reasoning " + "a".repeat(200) + "\n" + "b".repeat(5000);
    const truncated = truncateThought(longText);
    expect(truncated.summary.length).toBeLessThanOrEqual(MAX_THOUGHT_SUMMARY);
    expect(truncated.detail.length).toBeLessThanOrEqual(MAX_THOUGHT_DETAIL);
    expect(MAX_CAPTURE_BYTES).toBe(512 * 1024);
  });

  test("detects late NUL bytes, sensitive credential/key variants, and redacts secret object keys", () => {
    expect(isBinaryContent("x".repeat(9000) + "\u0000")).toBe(true);
    expect(isSensitivePath("id_rsa_backup")).toBe(true);
    expect(isSensitivePath("id_ed25519_work")).toBe(true);
    expect(isSensitivePath("config/service-credentials.json")).toBe(true);

    const token = "ghp_" + "A".repeat(36);
    const cleaned = sanitizeUnknown({ [token]: "ordinary" });
    expect(JSON.stringify(cleaned)).not.toContain(token);
  });
});
