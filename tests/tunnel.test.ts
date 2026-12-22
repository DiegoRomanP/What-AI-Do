import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  buildPiMcpConfig,
  formatPiMcpConfig,
  resolveTunnelToken,
} from "../scripts/tunnel";

const tempRoots: string[] = [];

function makeTempDir(): string {
  const root = mkdtempSync(join(tmpdir(), "what-ai-do-tunnel-"));
  tempRoots.push(root);
  return root;
}

afterEach(() => {
  for (const root of tempRoots.splice(0)) {
    rmSync(root, { recursive: true, force: true });
  }
});

describe("tunnel token and Pi config helpers", () => {
  test("resolves --token before WHAT_AI_DO_TOKEN and persists it with 0600 permissions", () => {
    const cwd = makeTempDir();
    const resolved = resolveTunnelToken({
      cwd,
      tokenFlag: "flag-token",
      envToken: "env-token",
      persistToken: true,
      generate: () => "generated-token",
    });
    const tokenFile = join(cwd, ".what-ai-do", "token");
    expect(resolved).toMatchObject({
      token: "flag-token",
      source: "flag",
      tokenFile,
      persisted: true,
    });
    expect(existsSync(tokenFile)).toBe(true);
    expect(readFileSync(tokenFile, "utf8").trim()).toBe("flag-token");
    expect(statSync(tokenFile).mode & 0o777).toBe(0o600);
  });

  test("defaults token persistence to WHAT_AI_DO_HOME/token when cwd is omitted", () => {
    const home = makeTempDir();
    const prevHome = process.env.WHAT_AI_DO_HOME;
    process.env.WHAT_AI_DO_HOME = home;
    try {
      const resolved = resolveTunnelToken({
        persistToken: true,
        generate: () => "central-token",
      });
      expect(resolved.tokenFile).toBe(join(home, "token"));
      expect(readFileSync(join(home, "token"), "utf8").trim()).toBe("central-token");
    } finally {
      if (prevHome === undefined) delete process.env.WHAT_AI_DO_HOME;
      else process.env.WHAT_AI_DO_HOME = prevHome;
    }
  });

  test("resolves WHAT_AI_DO_TOKEN and ephemeral tokens without touching disk", () => {
    const cwd = makeTempDir();
    const fromEnv = resolveTunnelToken({
      cwd,
      envToken: "env-token",
      generate: () => "generated-token",
    });
    expect(fromEnv).toMatchObject({ token: "env-token", source: "env", persisted: false });
    expect(existsSync(join(cwd, ".what-ai-do", "token"))).toBe(false);

    const ephemeral = resolveTunnelToken({
      cwd,
      generate: () => "generated-token",
    });
    expect(ephemeral).toMatchObject({
      token: "generated-token",
      source: "ephemeral",
      persisted: false,
    });
    expect(existsSync(join(cwd, ".what-ai-do", "token"))).toBe(false);
  });

  test("--persist-token generates once and reuses the stored token with 0600 permissions", () => {
    const cwd = makeTempDir();
    const tokenFile = join(cwd, ".what-ai-do", "token");
    const first = resolveTunnelToken({
      cwd,
      persistToken: true,
      generate: () => "generated-once",
    });
    expect(first).toMatchObject({
      token: "generated-once",
      source: "generated",
      persisted: true,
      tokenFile,
    });
    expect(readFileSync(tokenFile, "utf8").trim()).toBe("generated-once");
    expect(statSync(tokenFile).mode & 0o777).toBe(0o600);

    const second = resolveTunnelToken({
      cwd,
      persistToken: true,
      generate: () => "should-not-be-used",
    });
    expect(second).toMatchObject({
      token: "generated-once",
      source: "file",
      persisted: true,
      tokenFile,
    });
    expect(statSync(tokenFile).mode & 0o777).toBe(0o600);
  });

  test("Pi MCP config snippet uses bearer env auth and never embeds the token", () => {
    const config = buildPiMcpConfig("https://demo.trycloudflare.com/");
    expect(config).toEqual({
      url: "https://demo.trycloudflare.com/mcp",
      auth: "bearer",
      bearerTokenEnv: "WHAT_AI_DO_TOKEN",
    });

    const rendered = formatPiMcpConfig("https://demo.trycloudflare.com");
    expect(rendered).toContain('"auth": "bearer"');
    expect(rendered).toContain('"bearerTokenEnv": "WHAT_AI_DO_TOKEN"');
    const parsed = JSON.parse(rendered) as {
      mcpServers: Record<string, Record<string, unknown>>;
    };
    expect(parsed.mcpServers["what-ai-do"]).toEqual(config);
    expect(Object.keys(parsed.mcpServers["what-ai-do"])).not.toContain("headers");
  });
});
