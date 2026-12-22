#!/usr/bin/env bun
import { randomBytes } from "node:crypto";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import { dirname, resolve } from "node:path";
import { WorkspaceWatcher } from "../src/capture/watcher";
import { startHttpServer } from "../src/server/http";
import { defaultDbPath, tokenFilePath } from "../src/paths";
import { TraceBus } from "../src/store/bus";
import { TraceStore } from "../src/store/sqlite";

export type TunnelTokenSource = "flag" | "env" | "file" | "generated" | "ephemeral";

export interface ResolvedTunnelToken {
  token: string;
  source: TunnelTokenSource;
  tokenFile: string;
  persisted: boolean;
}

export interface TunnelTokenOptions {
  tokenFlag?: string;
  envToken?: string;
  persistToken?: boolean;
  tokenFile?: string;
  cwd?: string;
  generate?: () => string;
}

export function buildPiMcpConfig(publicUrl: string): {
  url: string;
  auth: "bearer";
  bearerTokenEnv: "WHAT_AI_DO_TOKEN";
} {
  return {
    url: `${publicUrl.replace(/\/+$/, "")}/mcp`,
    auth: "bearer",
    bearerTokenEnv: "WHAT_AI_DO_TOKEN",
  };
}

export function formatPiMcpConfig(publicUrl: string): string {
  return JSON.stringify(
    {
      mcpServers: {
        "what-ai-do": buildPiMcpConfig(publicUrl),
      },
    },
    null,
    2,
  );
}

function cleanToken(value: string | undefined): string | undefined {
  if (value === undefined) return undefined;
  const trimmed = value.trim();
  if (trimmed === "" || trimmed.startsWith("-")) return undefined;
  return trimmed;
}

function readTokenFile(tokenFile: string): string | undefined {
  if (!existsSync(tokenFile)) return undefined;
  try {
    const value = readFileSync(tokenFile, "utf8").trim();
    return value === "" ? undefined : value;
  } catch {
    return undefined;
  }
}

function persistToken(tokenFile: string, token: string): void {
  mkdirSync(dirname(tokenFile), { recursive: true });
  writeFileSync(tokenFile, `${token}\n`, { encoding: "utf8", mode: 0o600 });
  try {
    chmodSync(tokenFile, 0o600);
  } catch {
    // Best effort on filesystems without POSIX permissions.
  }
}

export function resolveTunnelToken(opts: TunnelTokenOptions = {}): ResolvedTunnelToken {
  const tokenFile = opts.tokenFile ?? (opts.cwd ? resolve(opts.cwd, ".what-ai-do", "token") : tokenFilePath());
  const generate = opts.generate ?? (() => randomBytes(24).toString("hex"));
  const persist = opts.persistToken === true;

  const flagToken = cleanToken(opts.tokenFlag);
  if (flagToken) {
    if (persist) persistToken(tokenFile, flagToken);
    return { token: flagToken, source: "flag", tokenFile, persisted: persist };
  }

  const envToken = cleanToken(opts.envToken);
  if (envToken) {
    if (persist) persistToken(tokenFile, envToken);
    return { token: envToken, source: "env", tokenFile, persisted: persist };
  }

  if (persist) {
    const stored = readTokenFile(tokenFile);
    if (stored) {
      try {
        chmodSync(tokenFile, 0o600);
      } catch {
        // Best effort on filesystems without POSIX permissions.
      }
      return { token: stored, source: "file", tokenFile, persisted: true };
    }
    const token = generate();
    persistToken(tokenFile, token);
    return { token, source: "generated", tokenFile, persisted: true };
  }

  return { token: generate(), source: "ephemeral", tokenFile, persisted: false };
}

function readArg(argv: string[], flag: string): string | undefined {
  const idx = argv.indexOf(flag);
  return idx !== -1 && idx + 1 < argv.length ? argv[idx + 1] : undefined;
}

function hasFlag(argv: string[], flag: string): boolean {
  return argv.includes(flag);
}

function printBanner(
  publicUrl: string,
  localUrl: string,
  resolvedToken: ResolvedTunnelToken,
): void {
  const adapterPath = resolve(import.meta.dir, "..", "adapters", "pi-bridge.ts");
  console.log("\n==============================================================");
  console.log("  mcp-what-ai-do · Temporary Cloudflare Tunnel READY");
  console.log("==============================================================");
  console.log(`  Public Viewer : ${publicUrl}/?token=${resolvedToken.token}`);
  console.log(`  MCP Endpoint  : ${publicUrl}/mcp`);
  console.log(`  Bearer Token  : ${resolvedToken.token}`);
  console.log(`  Local Viewer  : ${localUrl}/?token=${resolvedToken.token}`);
  console.log("  Note          : Cloudflare Quick Tunnels do not support SSE; use Local Viewer for live updates.");
  console.log("--------------------------------------------------------------");
  console.log("  Run Pi with passive live capture:");
  console.log(
    `    WHAT_AI_DO_URL="${publicUrl}" WHAT_AI_DO_TOKEN="${resolvedToken.token}" pi -e "${adapterPath}"`,
  );
  console.log("");
  console.log("  Or add to Pi / MCP client config (pi-mcp-adapter v7, Streamable HTTP):");
  console.log(formatPiMcpConfig(publicUrl));
  console.log("");
  if (resolvedToken.persisted) {
    console.log(
      `  Persistent token (${resolvedToken.source}) stored at ${resolvedToken.tokenFile} with mode 0600.`,
    );
    console.log(
      `    export WHAT_AI_DO_TOKEN="$(cat "${resolvedToken.tokenFile}")"`,
    );
  } else {
    console.log(`    export WHAT_AI_DO_TOKEN="${resolvedToken.token}"`);
  }
  console.log("==============================================================\n");
}

async function readStream(
  stream: ReadableStream<Uint8Array>,
  urlRegex: RegExp,
  onUrl: (url: string) => void,
  onRegistered: (url: string) => void,
): Promise<void> {
  const reader = stream.getReader();
  const decoder = new TextDecoder();
  let publicUrlFound: string | null = null;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    const text = decoder.decode(value, { stream: true });
    if (!publicUrlFound) {
      const match = text.match(urlRegex);
      if (match) {
        publicUrlFound = match[0];
        onUrl(publicUrlFound);
      }
    }
    if (publicUrlFound && text.includes("Registered tunnel connection")) {
      onRegistered(publicUrlFound);
    }
  }
}

async function main(): Promise<void> {
  const argv = process.argv.slice(2);
  const port = Number(readArg(argv, "--port") ?? process.env.WHAT_AI_DO_PORT ?? 4317);
  const dbPath = resolve(readArg(argv, "--db") ?? process.env.WHAT_AI_DO_DB ?? defaultDbPath());
  const watchDir = readArg(argv, "--watch") ?? process.env.WHAT_AI_DO_WATCH;
  const resolvedToken = resolveTunnelToken({
    tokenFlag: readArg(argv, "--token"),
    envToken: process.env.WHAT_AI_DO_TOKEN,
    persistToken: hasFlag(argv, "--persist-token"),
  });
  const token = resolvedToken.token;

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

  const printOnce = (publicUrl: string): void => {
    if (printed) return;
    printed = true;
    printBanner(publicUrl, running.url, resolvedToken);
  };

  void readStream(
    cf.stderr,
    urlRegex,
    (url) => {
      publicUrlFound = url;
      // Wait briefly so edge DNS propagates before first client lookup avoids NXDOMAIN cache
      setTimeout(() => {
        if (publicUrlFound) printOnce(publicUrlFound);
      }, 4000);
    },
    (url) => {
      if (!printed) {
        setTimeout(() => printOnce(url), 2000);
      }
    },
  );
  void readStream(
    cf.stdout,
    urlRegex,
    (url) => {
      publicUrlFound = url;
      setTimeout(() => {
        if (publicUrlFound) printOnce(publicUrlFound);
      }, 4000);
    },
    (url) => {
      if (!printed) {
        setTimeout(() => printOnce(url), 2000);
      }
    },
  );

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
}

if (import.meta.main) {
  await main();
}
