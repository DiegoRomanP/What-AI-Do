#!/usr/bin/env bun
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { join } from "node:path";
import { WorkspaceWatcher } from "./capture/watcher";
import { createMcpServer } from "./server/mcp";
import { startHttpServer } from "./server/http";
import { TraceBus } from "./store/bus";
import { TraceStore } from "./store/sqlite";

function getFlag(args: string[], name: string): string | undefined {
  const idx = args.indexOf(name);
  if (idx === -1) return undefined;
  return args[idx + 1];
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

  console.error(`Unknown command: ${command}`);
  console.error("Usage: bun run src/cli.ts [serve|--stdio] [--port 4317] [--host 127.0.0.1] [--db path] [--token secret]");
  process.exit(1);
}

main().catch((err) => {
  console.error("[mcp-what-ai-do] Fatal error:", err);
  process.exit(1);
});
