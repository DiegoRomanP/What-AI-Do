#!/usr/bin/env bun
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { WorkspaceWatcher } from "../src/capture/watcher";
import { startHttpServer } from "../src/server/http";
import { TraceBus } from "../src/store/bus";
import { TraceStore } from "../src/store/sqlite";

function readArg(flag: string): string | undefined {
  const idx = process.argv.indexOf(flag);
  return idx !== -1 && idx + 1 < process.argv.length ? process.argv[idx + 1] : undefined;
}

const port = Number(readArg("--port") ?? process.env.WHAT_AI_DO_PORT ?? 4317);
const dbPath = resolve(readArg("--db") ?? process.env.WHAT_AI_DO_DB ?? ".what-ai-do/traces.db");
const watchDir = readArg("--watch") ?? process.env.WHAT_AI_DO_WATCH;
const token =
  readArg("--token") ?? process.env.WHAT_AI_DO_TOKEN ?? randomBytes(24).toString("hex");

// Ensure web viewer bundle exists before booting tunnel
const webDistIndex = resolve(import.meta.dir, "..", "dist", "web", "index.html");
if (!existsSync(webDistIndex)) {
  console.log("[tunnel] Building web viewer bundle first...");
  const build = Bun.spawnSync(["bun", "run", "build:web"], {
    cwd: resolve(import.meta.dir, ".."),
    stdout: "inherit",
    stderr: "inherit",
  });
  if (build.exitCode !== 0) {
    process.exit(build.exitCode);
  }
}

mkdirSync(dirname(dbPath), { recursive: true });
const store = new TraceStore(dbPath);
const bus = new TraceBus();

const running = startHttpServer({
  store,
  bus,
  host: "127.0.0.1",
  port,
  authToken: token,
});

let watcher: WorkspaceWatcher | null = null;
if (watchDir) {
  watcher = new WorkspaceWatcher(resolve(watchDir), (payload) => {
    const active = store.getLatestActiveSession();
    if (!active) return;
    const ev = store.appendEvent(active.id, {
      type: "file_edit",
      source: "watcher",
      payload,
    });
    bus.publish({ kind: "event", sessionId: active.id, data: ev });
  });
  watcher.start();
}

console.log(`[tunnel] Local server running on ${running.url}`);
console.log("[tunnel] Starting temporary Cloudflare Quick Tunnel (cloudflared)...");

const cf = Bun.spawn(
  ["cloudflared", "tunnel", "--url", running.url, "--no-autoupdate"],
  {
    stdout: "pipe",
    stderr: "pipe",
  },
);

const urlRegex = /https:\/\/[a-z0-9-]+\.trycloudflare\.com/i;
let publicUrlFound: string | null = null;
let printed = false;

function printBanner(publicUrl: string): void {
  if (printed) return;
  printed = true;
  const adapterPath = resolve(import.meta.dir, "..", "adapters", "pi-bridge.ts");
  console.log("\n==============================================================");
  console.log("  mcp-what-ai-do · Temporary Cloudflare Tunnel READY");
  console.log("==============================================================");
  console.log(`  Public Viewer : ${publicUrl}/?token=${token}`);
  console.log(`  MCP Endpoint  : ${publicUrl}/mcp`);
  console.log(`  Bearer Token  : ${token}`);
  console.log(`  Local Viewer  : ${running.url}/?token=${token}`);
  console.log("--------------------------------------------------------------");
  console.log("  Run Pi with passive live capture:");
  console.log(
    `    WHAT_AI_DO_URL="${publicUrl}" WHAT_AI_DO_TOKEN="${token}" pi -e "${adapterPath}"`,
  );
  console.log("");
  console.log("  Or add to Pi / MCP client config (Streamable HTTP):");
  console.log(
    JSON.stringify(
      {
        mcpServers: {
          "what-ai-do": {
            url: `${publicUrl}/mcp`,
            headers: { Authorization: `Bearer ${token}` },
          },
        },
      },
      null,
      2,
    ),
  );
  console.log("==============================================================\n");
}

async function readStream(stream: ReadableStream<Uint8Array>): Promise<void> {
  const reader = stream.getReader();
  const decoder = new TextDecoder();
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    const text = decoder.decode(value, { stream: true });
    if (!publicUrlFound) {
      const match = text.match(urlRegex);
      if (match) {
        publicUrlFound = match[0];
        // Wait briefly so edge DNS propagates before first client lookup avoids NXDOMAIN cache
        setTimeout(() => {
          if (publicUrlFound) printBanner(publicUrlFound);
        }, 4000);
      }
    }
    if (publicUrlFound && !printed && text.includes("Registered tunnel connection")) {
      const url = publicUrlFound;
      setTimeout(() => printBanner(url), 2000);
    }
  }
}

void readStream(cf.stderr);
void readStream(cf.stdout);

const shutdown = async (): Promise<void> => {
  console.log("\n[tunnel] Shutting down tunnel and local server...");
  watcher?.stop();
  try {
    cf.kill();
  } catch {
    // ignore
  }
  await running.stop();
  store.close();
  process.exit(0);
};

process.on("SIGINT", () => void shutdown());
process.on("SIGTERM", () => void shutdown());

await cf.exited;
await shutdown();
