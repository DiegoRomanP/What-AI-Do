#!/usr/bin/env bun
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { join } from "node:path";
import { WorkspaceWatcher } from "./capture/watcher";
import { createMcpServer } from "./server/mcp";
import { startHttpServer } from "./server/http";
import { formatDoctorReport, runDoctor } from "./server/doctor";
import { installForPlatform, type McpTransport, type Platform } from "./install";
import { detectWadPlatform, type WadPlatform } from "./wad/platform";
import { installWad } from "./wad/install";
import { evaluateWad } from "./wad/evaluator";
import { TraceBus } from "./store/bus";
import { TraceStore } from "./store/sqlite";

function getFlag(args: string[], name: string): string | undefined {
  const idx = args.indexOf(name);
  if (idx === -1) return undefined;
  const value = args[idx + 1];
  if (value === undefined || value.startsWith("-")) return undefined;
  return value;
}

function hasFlag(args: string[], name: string): boolean {
  return args.includes(name);
}

async function main() {
  const args = process.argv.slice(2);
  const command = args[0];

  const dbPath =
    getFlag(args, "--db") ??
    process.env.WHAT_AI_DO_DB ??
    join(process.cwd(), ".what-ai-do", "traces.db");
  const port = Number(getFlag(args, "--port") ?? process.env.WHAT_AI_DO_PORT ?? 4317);
  const host = getFlag(args, "--host") ?? process.env.WHAT_AI_DO_HOST ?? "127.0.0.1";
  const authToken = getFlag(args, "--token") ?? process.env.WHAT_AI_DO_TOKEN ?? undefined;
  const publicUrl = getFlag(args, "--public-url") ?? process.env.WHAT_AI_DO_PUBLIC_URL ?? undefined;

  if (command === "--stdio" || hasFlag(args, "--stdio")) {
    const store = new TraceStore(dbPath);
    const bus = new TraceBus();
    let httpServer: ReturnType<typeof startHttpServer> | null = null;

    if (!hasFlag(args, "--no-http")) {
      try {
        httpServer = startHttpServer({
          store,
          bus,
          port,
          host,
          authToken,
          publicUrl,
        });
      } catch {
        // Another instance may already own the UI port; share the SQLite DB cleanly
      }
    }

    const mcp = createMcpServer({
      store,
      bus,
      viewerBaseUrl: () => publicUrl ?? httpServer?.url ?? `http://${host}:${port}`,
    });
    const transport = new StdioServerTransport();
    await mcp.connect(transport);
    console.error(`[mcp-what-ai-do] stdio ready · viewer ${publicUrl ?? httpServer?.url ?? `http://${host}:${port}`}`);
    return;
  }

  if (command === "serve" || !command || command.startsWith("--")) {
    const store = new TraceStore(dbPath);
    const bus = new TraceBus();
    const watchDir = getFlag(args, "--watch") ?? process.env.WHAT_AI_DO_WATCH;
    const running = startHttpServer({
      store,
      bus,
      port,
      host,
      authToken,
      publicUrl,
    });

    let watcher: WorkspaceWatcher | null = null;
    if (watchDir) {
      watcher = new WorkspaceWatcher(watchDir, (payload) => {
        let active = store.getLatestActiveSession();
        if (!active) {
          active = store.createSession({
            title: "Workspace Watch Session",
            agentName: "watcher",
            workspaceRoot: watchDir,
            source: "watcher",
          });
          bus.publish({ kind: "session_created", sessionId: active.id, data: active });
        }
        const ev = store.appendEvent(active.id, {
          type: "file_edit",
          source: "watcher",
          payload,
        });
        bus.publish({ kind: "event", sessionId: active.id, data: ev });
      });
      watcher.start();
      console.log(`[mcp-what-ai-do] Watching workspace: ${watchDir}`);
    }

    console.log(`[mcp-what-ai-do] Server listening on ${running.url}`);
    console.log(`[mcp-what-ai-do] MCP endpoint: ${running.url}/mcp`);
    console.log(`[mcp-what-ai-do] SQLite DB:    ${dbPath}`);
    if (authToken) {
      console.log(`[mcp-what-ai-do] Auth enabled: Bearer token / ${running.url}/?token=<token>`);
    }

    const shutdown = () => {
      watcher?.stop();
      running.stop();
      store.close();
      process.exit(0);
    };
    process.on("SIGINT", shutdown);
    process.on("SIGTERM", shutdown);
    return;
  }

  if (command === "doctor") {
    const report = await runDoctor({
      url: getFlag(args, "--url"),
      token: authToken,
      projectDir: getFlag(args, "--project"),
    });
    if (hasFlag(args, "--json")) {
      console.log(JSON.stringify(report, null, 2));
    } else {
      console.log(formatDoctorReport(report));
    }
    process.exitCode = report.ok ? 0 : 1;
    return;
  }

  if (command === "install") {
    const target = args[1];
    const platforms: Platform[] =
      target === "all"
        ? ["pi", "claude", "opencode"]
        : target === "pi" || target === "claude" || target === "opencode"
          ? [target]
          : [];
    if (platforms.length === 0) {
      console.error(`Unknown install platform: ${target ?? "(missing)"}`);
      console.error(
        "Usage: bun run src/cli.ts install <pi|claude|opencode|all> [--dry-run] [--project] [--mcp] [--transport stdio|http] [--url URL] [--token TOKEN] [--home DIR] [--config-dir DIR]",
      );
      process.exit(1);
    }

    const dryRun = hasFlag(args, "--dry-run");
    const project = hasFlag(args, "--project");
    const homeDir = getFlag(args, "--home");
    const configDir = getFlag(args, "--config-dir");
    const url = getFlag(args, "--url");
    const mcp = hasFlag(args, "--mcp");
    const transportFlag = getFlag(args, "--transport");
    if (hasFlag(args, "--transport") && transportFlag !== "stdio" && transportFlag !== "http") {
      console.error(`Unknown transport: ${transportFlag ?? "(missing)"} (use stdio|http)`);
      process.exit(1);
    }
    const transport = transportFlag as McpTransport | undefined;

    for (const platform of platforms) {
      const result = installForPlatform(platform, {
        homeDir,
        serverUrl: url,
        authToken,
        dryRun,
        project,
        configDir,
        mcp,
        transport,
      });
      console.log(`[install] ${platform}`);
      for (const action of result.actions) {
        const prefix = dryRun ? "[dry-run] " : "";
        console.log(`${prefix}${action.kind}: ${action.path} — ${action.description}`);
      }
      for (const note of result.notes) {
        console.log(`  note: ${note}`);
      }
    }
    return;
  }

  if (command === "wad") {
    const subcommand = args[1];
    const projectFlag = getFlag(args, "--project");
    if (hasFlag(args, "--project") && !projectFlag) {
      console.error("Falta el valor de --project (ruta del proyecto)");
      process.exit(1);
    }
    const projectDir = projectFlag ?? process.cwd();
    const platformFlag = getFlag(args, "--platform");
    const validPlatforms: WadPlatform[] = ["pi", "claude", "opencode", "codex", "generic"];
    if (hasFlag(args, "--platform") && (!platformFlag || !validPlatforms.includes(platformFlag as WadPlatform))) {
      console.error(`Unknown wad platform: ${platformFlag ?? "(missing)"} (use ${validPlatforms.join("|")})`);
      process.exit(1);
    }

    if (subcommand === "detect") {
      const detection = detectWadPlatform({ cwd: projectDir });
      if (hasFlag(args, "--json")) {
        console.log(JSON.stringify(detection, null, 2));
      } else {
        console.log(`platform: ${detection.platform}`);
        for (const evidence of detection.evidence) {
          console.log(`evidence: ${evidence}`);
        }
      }
      return;
    }

    if (subcommand === "install") {
      const dryRun = hasFlag(args, "--dry-run");
      const result = installWad({
        projectDir,
        platform: platformFlag as WadPlatform | undefined,
        dryRun,
      });
      console.log(`[wad] ${result.platform}`);
      for (const action of result.actions) {
        const prefix = dryRun ? "[dry-run] " : "";
        console.log(`${prefix}${action.kind}: ${action.path} — ${action.description}`);
      }
      for (const note of result.notes) {
        console.log(`  note: ${note}`);
      }
      return;
    }

    if (subcommand === "evaluate") {
      const evaluation = evaluateWad({
        projectDir,
        platform: platformFlag as WadPlatform | undefined,
      });
      if (hasFlag(args, "--json")) {
        console.log(JSON.stringify(evaluation, null, 2));
      } else {
        console.log(`platform: ${evaluation.platform}`);
        for (const check of evaluation.checks) {
          const tag = check.status === "pass" ? "[PASS]" : "[FAIL]";
          console.log(`${tag} ${check.id} — ${check.label} — ${check.detail}`);
        }
        console.log(`result: ${evaluation.passed}/${evaluation.total}`);
      }
      if (!evaluation.passedAll) process.exit(1);
      return;
    }

    console.error(`Unknown wad subcommand: ${subcommand ?? "(missing)"}`);
    console.error("Usage: bun run src/cli.ts wad <detect|install|evaluate> [options]");
    process.exit(1);
  }

  console.error(`Unknown command: ${command}`);
  console.error("Usage: bun run src/cli.ts [serve|--stdio|install|doctor|wad] [options]");
  console.error("  serve [--port 4317] [--host 127.0.0.1] [--db path] [--token secret] [--watch dir]");
  console.error(
    "  install <pi|claude|opencode|all> [--dry-run] [--project] [--mcp] [--transport stdio|http] [--url URL] [--token TOKEN] [--home DIR] [--config-dir DIR]",
  );
  console.error("  doctor [--url URL] [--token TOKEN] [--project DIR] [--json]");
  console.error("  wad detect [--project DIR] [--json]");
  console.error("  wad install [--platform P] [--project DIR] [--dry-run]");
  console.error("  wad evaluate [--project DIR] [--platform P] [--json]");
  process.exit(1);
}

main().catch((err) => {
  console.error("[mcp-what-ai-do] Fatal error:", err);
  process.exit(1);
});
