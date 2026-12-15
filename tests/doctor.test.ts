import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import {
  formatDoctorReport,
  inspectPiMcpCache,
  inspectPiMcpConfig,
  runDoctor,
  type DoctorReport,
} from "../src/server/doctor";
import { startHttpServer } from "../src/server/http";
import { TraceBus } from "../src/store/bus";
import { TraceStore } from "../src/store/sqlite";

const REPO_ROOT = resolve(import.meta.dir, "..");
const CLI_PATH = join(REPO_ROOT, "src", "cli.ts");
const UNREACHABLE_URL = "http://127.0.0.1:1";

const tempRoots: string[] = [];

function makeTempDirs(): { homeDir: string; projectDir: string } {
  const root = mkdtempSync(join(tmpdir(), "what-ai-do-doctor-test-"));
  tempRoots.push(root);
  const homeDir = join(root, "home");
  const projectDir = join(root, "project");
  mkdirSync(join(homeDir, ".pi", "agent"), { recursive: true });
  mkdirSync(join(projectDir, ".pi"), { recursive: true });
  return { homeDir, projectDir };
}

function stdioEntry(): Record<string, unknown> {
  return { command: "bun", args: ["run", CLI_PATH, "--stdio"] };
}

function httpEntry(url: string, extra: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    url: `${url}/mcp`,
    auth: "bearer",
    bearerTokenEnv: "WHAT_AI_DO_TOKEN",
    ...extra,
  };
}

function writeMcpConfig(configPath: string, entry: Record<string, unknown>): void {
  writeFileSync(
    configPath,
    JSON.stringify({ mcpServers: { "what-ai-do": entry } }, null, 2),
  );
}

function writeCache(homeDir: string, discoveryFailed: boolean): void {
  writeFileSync(
    join(homeDir, ".pi", "agent", "mcp-cache.json"),
    JSON.stringify({ servers: { "what-ai-do": { discoveryFailed } } }),
  );
}

function checkStatus(report: DoctorReport, id: string): string | undefined {
  return report.checks.find((check) => check.id === id)?.status;
}

function checkById(report: DoctorReport, id: string) {
  return report.checks.find((check) => check.id === id);
}

afterEach(() => {
  for (const root of tempRoots.splice(0)) {
    rmSync(root, { recursive: true, force: true });
  }
});

describe("doctor", () => {
  test("reports ok for a healthy HTTP server and valid stdio configs", async () => {
    const { homeDir, projectDir } = makeTempDirs();
    writeMcpConfig(join(projectDir, ".pi", "mcp.json"), stdioEntry());
    writeMcpConfig(join(homeDir, ".pi", "agent", "mcp.json"), stdioEntry());

    const store = new TraceStore(":memory:");
    const srv = startHttpServer({
      store,
      bus: new TraceBus(),
      port: 0,
      host: "127.0.0.1",
    });

    try {
      const report = await runDoctor({
        url: srv.url,
        token: "",
        projectDir,
        homeDir,
        timeoutMs: 5000,
      });

      expect(report.ok).toBe(true);
      expect(report.summary).toEqual({ ok: 6, warn: 0, fail: 0 });
      expect(checkStatus(report, "http-health")).toBe("ok");
      expect(checkById(report, "http-health")?.message).toContain("authRequired: false");
      expect(checkStatus(report, "http-mcp")).toBe("ok");
      expect(checkById(report, "http-mcp")?.details?.tools).toHaveLength(12);
      expect(checkStatus(report, "stdio-mcp")).toBe("ok");
      expect(checkById(report, "stdio-mcp")?.details?.tools).toHaveLength(12);
      expect(checkStatus(report, "pi-config-project")).toBe("ok");
      expect(checkStatus(report, "pi-config-user")).toBe("ok");
      expect(checkStatus(report, "pi-mcp-cache")).toBe("ok");

      const text = formatDoctorReport(report);
      expect(text).toContain("[OK] http-health");
      expect(text).toContain("summary: 6 ok, 0 warn, 0 fail");
    } finally {
      srv.stop();
      store.close();
    }
  });

  test("authenticates against an auth-enabled server and fails on wrong or missing tokens with guidance", async () => {
    const { homeDir, projectDir } = makeTempDirs();
    writeMcpConfig(join(projectDir, ".pi", "mcp.json"), stdioEntry());
    writeMcpConfig(join(homeDir, ".pi", "agent", "mcp.json"), stdioEntry());

    const store = new TraceStore(":memory:");
    const srv = startHttpServer({
      store,
      bus: new TraceBus(),
      port: 0,
      host: "127.0.0.1",
      authToken: "doctor-secret",
    });

    try {
      const good = await runDoctor({
        url: srv.url,
        token: "doctor-secret",
        projectDir,
        homeDir,
        timeoutMs: 5000,
      });
      expect(good.ok).toBe(true);
      expect(checkStatus(good, "http-health")).toBe("ok");
      expect(checkById(good, "http-health")?.message).toContain("authRequired: true");
      expect(checkStatus(good, "http-mcp")).toBe("ok");

      const wrong = await runDoctor({
        url: srv.url,
        token: "wrong-secret",
        projectDir,
        homeDir,
        timeoutMs: 5000,
      });
      expect(wrong.ok).toBe(false);
      expect(checkStatus(wrong, "http-mcp")).toBe("fail");
      expect(checkById(wrong, "http-mcp")?.guidance).toContain(
        "matches the server token",
      );

      const missing = await runDoctor({
        url: srv.url,
        token: "",
        projectDir,
        homeDir,
        timeoutMs: 5000,
      });
      expect(missing.ok).toBe(false);
      expect(checkStatus(missing, "http-mcp")).toBe("fail");
      expect(checkById(missing, "http-mcp")?.guidance).toContain(
        "--token or set WHAT_AI_DO_TOKEN",
      );
    } finally {
      srv.stop();
      store.close();
    }
  });

  test("warns but stays ok when the HTTP server is unreachable", async () => {
    const { homeDir, projectDir } = makeTempDirs();
    writeMcpConfig(join(projectDir, ".pi", "mcp.json"), stdioEntry());
    writeMcpConfig(join(homeDir, ".pi", "agent", "mcp.json"), stdioEntry());

    const report = await runDoctor({
      url: UNREACHABLE_URL,
      token: "",
      projectDir,
      homeDir,
      timeoutMs: 2000,
    });

    expect(report.ok).toBe(true);
    expect(checkStatus(report, "http-health")).toBe("warn");
    expect(checkById(report, "http-health")?.guidance).toContain("src/cli.ts serve");
    expect(checkStatus(report, "http-mcp")).toBe("warn");
    expect(checkStatus(report, "stdio-mcp")).toBe("ok");
    expect(report.summary.fail).toBe(0);
  });

  test("fails on hardcoded tokens and warns on missing bearer auth, URL conflicts, and poisoned cache", async () => {
    const { homeDir, projectDir } = makeTempDirs();
    writeMcpConfig(
      join(projectDir, ".pi", "mcp.json"),
      httpEntry("http://127.0.0.1:4317", {
        headers: { Authorization: "Bearer leaked-secret" },
      }),
    );
    writeMcpConfig(
      join(homeDir, ".pi", "agent", "mcp.json"),
      { url: "http://127.0.0.1:4318/mcp" },
    );
    writeCache(homeDir, true);

    const report = await runDoctor({
      url: UNREACHABLE_URL,
      token: "",
      projectDir,
      homeDir,
      timeoutMs: 2000,
    });

    expect(report.ok).toBe(false);
    expect(report.summary.fail).toBe(1);
    expect(checkStatus(report, "pi-config-project")).toBe("fail");
    expect(checkById(report, "pi-config-project")?.message).toContain("hardcoded secret");
    expect(checkById(report, "pi-config-project")?.guidance).toContain("WHAT_AI_DO_TOKEN");
    expect(checkById(report, "pi-config-project")?.guidance).toContain("rotate");
    expect(checkStatus(report, "pi-config-user-bearer")).toBe("warn");
    expect(checkStatus(report, "pi-config-url-conflict")).toBe("warn");
    expect(checkStatus(report, "pi-mcp-cache")).toBe("warn");
    expect(checkById(report, "pi-mcp-cache")?.guidance).toContain("mcp-cache.json");

    writeCache(homeDir, false);
    const healthyCache = await runDoctor({
      url: UNREACHABLE_URL,
      token: "",
      projectDir,
      homeDir,
      timeoutMs: 2000,
    });
    expect(checkStatus(healthyCache, "pi-mcp-cache")).toBe("ok");
    expect(checkStatus(healthyCache, "pi-config-url-conflict")).toBe("warn");
    expect(healthyCache.ok).toBe(false);
  });

  test("inspects config and cache files read-only, including invalid input", () => {
    const { homeDir, projectDir } = makeTempDirs();
    const configPath = join(projectDir, ".pi", "mcp.json");
    const missing = inspectPiMcpConfig(join(projectDir, "missing.json"));
    expect(missing.exists).toBe(false);
    expect(missing.valid).toBe(true);

    writeFileSync(configPath, "{ not valid json");
    const invalid = inspectPiMcpConfig(configPath);
    expect(invalid.exists).toBe(true);
    expect(invalid.valid).toBe(false);
    expect(invalid.error).toContain("invalid JSON");

    writeMcpConfig(configPath, httpEntry("http://127.0.0.1:4317"));
    const rawBefore = readFileSync(configPath, "utf8");
    const good = inspectPiMcpConfig(configPath);
    expect(good.valid).toBe(true);
    expect(good.transport).toBe("http");
    expect(good.hardcodedSecrets).toEqual([]);
    expect(good.missingBearer).toBe(false);
    expect(good.bearerTokenEnv).toBe("WHAT_AI_DO_TOKEN");
    expect(readFileSync(configPath, "utf8")).toBe(rawBefore);

    const cachePath = join(homeDir, ".pi", "agent", "mcp-cache.json");
    expect(inspectPiMcpCache(homeDir)).toMatchObject({ exists: false, discoveryFailed: false });
    writeFileSync(cachePath, "{ broken");
    const badCache = inspectPiMcpCache(homeDir);
    expect(badCache.exists).toBe(true);
    expect(badCache.discoveryFailed).toBe(false);
    expect(badCache.error).toContain("invalid JSON");
  });

  test("CLI doctor --json exits 0 when no check fails and 1 when a check fails", () => {
    const { homeDir, projectDir } = makeTempDirs();
    writeMcpConfig(join(projectDir, ".pi", "mcp.json"), stdioEntry());
    writeMcpConfig(join(homeDir, ".pi", "agent", "mcp.json"), stdioEntry());
    const env = { ...process.env, HOME: homeDir, WHAT_AI_DO_TOKEN: "" };
    const command = [
      "bun",
      "run",
      CLI_PATH,
      "doctor",
      "--url",
      UNREACHABLE_URL,
      "--project",
      projectDir,
      "--json",
    ];

    const okRun = Bun.spawnSync(command, { cwd: projectDir, env });
    expect(okRun.exitCode).toBe(0);
    const okReport = JSON.parse(okRun.stdout.toString()) as DoctorReport;
    expect(okReport.ok).toBe(true);

    writeFileSync(join(projectDir, ".pi", "mcp.json"), "{ invalid");
    const failRun = Bun.spawnSync(command, { cwd: projectDir, env });
    expect(failRun.exitCode).toBe(1);
    const failReport = JSON.parse(failRun.stdout.toString()) as DoctorReport;
    expect(failReport.ok).toBe(false);
    expect(failReport.summary.fail).toBeGreaterThanOrEqual(1);
  });
});
