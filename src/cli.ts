#!/usr/bin/env bun
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { existsSync } from "node:fs";
import { join, resolve } from "node:path";
import { WorkspaceWatcher } from "./capture/watcher";
import { createMcpServer } from "./server/mcp";
import { startHttpServer } from "./server/http";
import { formatDoctorReport, runDoctor } from "./server/doctor";
import {
  installForPlatform,
  setupProviders,
  type McpTransport,
  type Platform,
  type SetupTarget,
} from "./install";
import { isProviderId } from "./harness/registry";
import { HUMAN_TRANSITIONS } from "./improvement/schema";
import { detectWadPlatform, type WadPlatform } from "./wad/platform";
import { installWad } from "./wad/install";
import { evaluateWad } from "./wad/evaluator";
import { analyzeProcesses } from "./wad/analyzer";
import { loadLearningLedger, recordProposalInLedger } from "./wad/ledger";
import { defaultDbPath, projectServerPort } from "./paths";
import { TraceBus } from "./store/bus";
import { TraceStore } from "./store/sqlite";
import { runSmokeTest, verifySmokeSession } from "./verification/smoke";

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

function resolveDbPath(args: string[], opts?: { create?: boolean; projectDir?: string }): string {
  return (
    getFlag(args, "--db") ??
    process.env.WHAT_AI_DO_DB ??
    defaultDbPath({
      create: opts?.create,
      projectDir: opts?.projectDir ?? getFlag(args, "--project") ?? process.cwd(),
    })
  );
}

async function main() {
  const args = process.argv.slice(2);
  const command = args[0];

  const requestedPort = getFlag(args, "--port") ?? process.env.WHAT_AI_DO_PORT;
  const portFor = (dbPath: string) => Number(requestedPort ?? projectServerPort(dbPath) ?? 4317);
  const host = getFlag(args, "--host") ?? process.env.WHAT_AI_DO_HOST ?? "127.0.0.1";
  const authToken = getFlag(args, "--token") ?? process.env.WHAT_AI_DO_TOKEN ?? undefined;
  const publicUrl = getFlag(args, "--public-url") ?? process.env.WHAT_AI_DO_PUBLIC_URL ?? undefined;

  if (command === "--stdio" || hasFlag(args, "--stdio")) {
    const dbPath = resolveDbPath(args);
    const store = new TraceStore(dbPath);
    const bus = new TraceBus();
    const port = portFor(dbPath);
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
    const dbPath = resolveDbPath(args);
    const store = new TraceStore(dbPath);
    const bus = new TraceBus();
    const watchDir = getFlag(args, "--watch") ?? process.env.WHAT_AI_DO_WATCH;
    const running = startHttpServer({
      store,
      bus,
      port: portFor(dbPath),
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
    if (hasFlag(args, "--smoke")) {
      const result = await runSmokeTest({
        projectDir: getFlag(args, "--project"),
        homeDir: getFlag(args, "--home"),
        dbPath: getFlag(args, "--db"),
        keep: hasFlag(args, "--keep"),
      });
      if (hasFlag(args, "--json")) {
        console.log(JSON.stringify(result, null, 2));
      } else {
        console.log(
          `[smoke] ok=${result.ok} harness=${result.harness} sessionId=${result.sessionId} read=${result.capturedEvents.read} delegated=${result.capturedEvents.delegated} cleaned=${result.tempDirCleaned} durationMs=${result.durationMs}`,
        );
        for (const check of result.checks) {
          const tag = check.status === "ok" ? "[OK]" : check.status === "warn" ? "[WARN]" : "[FAIL]";
          console.log(`${tag} ${check.id} — ${check.message}`);
        }
      }
      process.exitCode = result.ok ? 0 : 1;
      return;
    }
    const report = await runDoctor({
      url: getFlag(args, "--url"),
      token: authToken,
      projectDir: getFlag(args, "--project"),
      dbPath: resolveDbPath(args, { create: false }),
    });
    if (hasFlag(args, "--json")) {
      console.log(JSON.stringify(report, null, 2));
    } else {
      console.log(formatDoctorReport(report));
    }
    process.exitCode = report.ok ? 0 : 1;
    return;
  }

  if (command === "setup" || (command === "install" && hasFlag(args, "--provider"))) {
    const providerFlag = getFlag(args, "--provider");
    if (
      providerFlag !== undefined &&
      providerFlag !== "all" &&
      providerFlag !== "generic" &&
      !isProviderId(providerFlag)
    ) {
      console.error(
        `Unknown provider: ${providerFlag} (use claude|codex|antigravity|pi|opencode|generic|all)`,
      );
      process.exit(1);
    }
    const scopeFlag = getFlag(args, "--scope");
    if (scopeFlag !== undefined && scopeFlag !== "user" && scopeFlag !== "project") {
      console.error(`Unknown scope: ${scopeFlag} (use user|project)`);
      process.exit(1);
    }
    const dryRun = hasFlag(args, "--dry-run");
    const remove = hasFlag(args, "--remove");
    const projectDir = getFlag(args, "--project");
    const homeDir = getFlag(args, "--home");
    const url = getFlag(args, "--url");

    const result = setupProviders({
      provider: providerFlag as SetupTarget | undefined,
      scope: scopeFlag as "user" | "project" | undefined,
      projectDir,
      homeDir,
      dryRun,
      remove,
      serverUrl: url,
    });

    if (hasFlag(args, "--json")) {
      console.log(JSON.stringify(result, null, 2));
      return;
    }

    for (const warning of result.warnings) {
      console.log(`[warn] ${warning}`);
    }
    console.log(`[setup] scope=${result.scope} targets=${result.targets.join(",")}`);
    for (const action of result.actions) {
      const prefix = dryRun ? "[dry-run] " : "";
      console.log(`${prefix}[${action.provider}] ${action.operation} (${action.kind}): ${action.target} — ${action.summary}`);
      if (action.snippet) {
        console.log(action.snippet);
      }
    }
    return;
  }

  if (command === "proposals") {
    const subcommand = args[1] ?? "list";
    const workspaceFlag = getFlag(args, "--workspace");
    const workspaceRoot = workspaceFlag ? resolve(workspaceFlag) : undefined;
    const id = getFlag(args, "--id");
    const note = getFlag(args, "--note");
    const asJson = hasFlag(args, "--json");

    if (subcommand === "list") {
      const store = new TraceStore(resolveDbPath(args, { create: false }));
      try {
        const proposals = store.listProposals(workspaceRoot);
        if (asJson) {
          console.log(JSON.stringify(proposals, null, 2));
        } else if (proposals.length === 0) {
          console.log("No proposals found.");
        } else {
          for (const p of proposals) {
            console.log(`${p.id} [${p.status}] (${p.effort}) ${p.title} — ${p.workspaceRoot}`);
          }
        }
      } finally {
        store.close();
      }
      return;
    }

    if (subcommand === "approve" || subcommand === "reject") {
      if (!id) {
        console.error(`Missing required --id for proposals ${subcommand}`);
        process.exit(1);
      }
      const nextStatus = subcommand === "approve" ? "approved" : "rejected";
      const store = new TraceStore(resolveDbPath(args));
      try {
        const existing = store.getProposal(id);
        if (!existing) {
          console.error(`Proposal not found: ${id}`);
          process.exitCode = 1;
          return;
        }
        if (!HUMAN_TRANSITIONS[existing.status].includes(nextStatus)) {
          console.error(`Cannot transition proposal ${id} from ${existing.status} to ${nextStatus}`);
          process.exitCode = 1;
          return;
        }
        const updated = store.updateProposal(id, {
          status: nextStatus,
          verificationNote: note,
        });
        if (asJson) {
          console.log(JSON.stringify(updated, null, 2));
        } else {
          console.log(`${updated?.id} -> ${updated?.status}`);
        }
      } finally {
        store.close();
      }
      return;
    }

    console.error(`Unknown proposals subcommand: ${subcommand}`);
    console.error("Usage: bun run src/cli.ts proposals <list|approve|reject> [--workspace DIR] [--id ID] [--note TEXT] [--json]");
    process.exit(1);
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
        projectDir: getFlag(args, "--project"),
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
    const validPlatforms: WadPlatform[] = ["pi", "claude", "opencode", "codex", "antigravity", "generic"];
    if (hasFlag(args, "--platform") && (!platformFlag || !validPlatforms.includes(platformFlag as WadPlatform))) {
      console.error(`Unknown wad platform: ${platformFlag ?? "(missing)"} (use ${validPlatforms.join("|")})`);
      process.exit(1);
    }

    if (subcommand === "doctor") {
      const verifySessionId = getFlag(args, "--verify-session");
      if (hasFlag(args, "--verify-session") && !verifySessionId) {
        console.error("Missing value for --verify-session");
        process.exit(1);
      }
      const dbFlag = getFlag(args, "--db");
      if (hasFlag(args, "--db") && !dbFlag) {
        console.error("Missing value for --db");
        process.exit(1);
      }
      if (verifySessionId) {
        const explicitDb = dbFlag ?? process.env.WHAT_AI_DO_DB;
        const projectDb = join(resolve(projectDir), ".what-ai-do", "traces.db");
        const verifyDbPath = explicitDb
          ? explicitDb
          : existsSync(projectDb)
            ? projectDb
            : defaultDbPath({ create: false, projectDir });
        const verification = verifySmokeSession({
          dbPath: verifyDbPath,
          sessionId: verifySessionId,
          tempPrefix: getFlag(args, "--temp-prefix"),
        });
        if (hasFlag(args, "--json")) {
          console.log(JSON.stringify(verification, null, 2));
        } else {
          console.log(
            `[verify-session] ok=${verification.ok} read=${verification.read} delegated=${verification.delegated} matched=${verification.matchedEvents} — ${verification.detail}`,
          );
        }
        process.exitCode = verification.ok ? 0 : 1;
        return;
      }
      if (hasFlag(args, "--smoke")) {
        const result = await runSmokeTest({
          projectDir,
          homeDir: getFlag(args, "--home"),
          dbPath: dbFlag,
          keep: hasFlag(args, "--keep"),
        });
        if (hasFlag(args, "--json")) {
          console.log(JSON.stringify(result, null, 2));
        } else {
          console.log(
            `[smoke] ok=${result.ok} harness=${result.harness} sessionId=${result.sessionId} read=${result.capturedEvents.read} delegated=${result.capturedEvents.delegated} cleaned=${result.tempDirCleaned} durationMs=${result.durationMs}`,
          );
          for (const check of result.checks) {
            const tag = check.status === "ok" ? "[OK]" : check.status === "warn" ? "[WARN]" : "[FAIL]";
            console.log(`${tag} ${check.id} — ${check.message}`);
          }
        }
        process.exitCode = result.ok ? 0 : 1;
        return;
      }
      const report = await runDoctor({
        url: getFlag(args, "--url"),
        token: authToken,
        projectDir,
        homeDir: getFlag(args, "--home"),
        dbPath: resolveDbPath(args, { create: false, projectDir }),
      });
      if (hasFlag(args, "--json")) {
        console.log(JSON.stringify(report, null, 2));
      } else {
        console.log(formatDoctorReport(report));
      }
      process.exitCode = report.ok ? 0 : 1;
      return;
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

    if (subcommand === "analyze") {
      const sessionId = getFlag(args, "--session");
      if (hasFlag(args, "--session") && !sessionId) {
        console.error("Missing value for --session");
        process.exit(1);
      }
      const lastRaw = getFlag(args, "--last");
      if (hasFlag(args, "--last") && !lastRaw) {
        console.error("Missing value for --last");
        process.exit(1);
      }
      let lastN: number | undefined;
      if (lastRaw !== undefined) {
        const parsed = Number(lastRaw);
        if (!Number.isInteger(parsed) || parsed < 1 || parsed > 100) {
          console.error(`Invalid --last value: ${lastRaw} (use an integer between 1 and 100)`);
          process.exit(1);
        }
        lastN = parsed;
      }
      const dbFlag = getFlag(args, "--db");
      if (hasFlag(args, "--db") && !dbFlag) {
        console.error("Missing value for --db");
        process.exit(1);
      }
      const explicitDb = dbFlag ?? process.env.WHAT_AI_DO_DB;
      let analyzeDbPath: string;
      if (explicitDb) {
        analyzeDbPath = explicitDb;
      } else {
        const projectDb = join(resolve(projectDir), ".what-ai-do", "traces.db");
        const homeDb = defaultDbPath({ create: false, projectDir });
        analyzeDbPath = existsSync(projectDb) ? projectDb : homeDb;
      }
      if (!existsSync(analyzeDbPath)) {
        console.error(`Trace database not found: ${analyzeDbPath}`);
        process.exit(1);
      }

      const store = new TraceStore(analyzeDbPath);
      let exitCode = 0;
      try {
        const report = analyzeProcesses({
          store,
          sessionId,
          lastN,
          projectDir,
          platform: platformFlag as WadPlatform | undefined,
        });
        const platform =
          (platformFlag as WadPlatform | undefined) ??
          report.proposals[0]?.targetPlatform ??
          detectWadPlatform({ cwd: projectDir }).platform;

        let ledgerSummary:
          | {
              path: string;
              created: number;
              updated: number;
              entries: number;
              recorded: Array<{ fingerprint: string; created: boolean; changed: boolean }>;
            }
          | undefined;
        if (hasFlag(args, "--record-ledger")) {
          let created = 0;
          let updated = 0;
          let ledgerPath = "";
          const recorded: Array<{ fingerprint: string; created: boolean; changed: boolean }> = [];
          for (const proposal of report.proposals) {
            const result = recordProposalInLedger(projectDir, proposal, {
              metricsBefore: report.metrics,
            });
            ledgerPath = result.path;
            if (result.created) created += 1;
            else if (result.changed) updated += 1;
            recorded.push({
              fingerprint: result.entry.fingerprint,
              created: result.created,
              changed: result.changed,
            });
          }
          const loaded = loadLearningLedger(projectDir);
          ledgerSummary = {
            path:
              ledgerPath ||
              loaded.path ||
              join(projectDir, ".what-ai-do", "wad-learning.json"),
            created,
            updated,
            entries: loaded.ledger.entries.length,
            recorded,
          };
        }

        if (hasFlag(args, "--json")) {
          const payload = ledgerSummary ? { ...report, ledger: ledgerSummary } : report;
          console.log(JSON.stringify(payload, null, 2));
        } else {
          console.log(`platform: ${platform}`);
          console.log(
            `analyzed sessions: ${report.analyzedSessions.length}${
              report.analyzedSessions.length > 0
                ? ` (${report.analyzedSessions.join(", ")})`
                : ""
            }`,
          );
          console.log("metrics:");
          for (const [key, value] of Object.entries(report.metrics)) {
            console.log(`  ${key}: ${value}`);
          }
          if (report.baselineComparison) {
            console.log(
              `baseline: ${report.baselineComparison.baselineSessions} prior session(s), improved=${report.baselineComparison.improved}`,
            );
          }
          console.log(`findings: ${report.findings.length}`);
          for (const finding of report.findings) {
            const seqs = finding.evidence.seqs.length > 0 ? finding.evidence.seqs.join(",") : "-";
            console.log(
              `  [${finding.severity}] ${finding.category} — ${finding.title} (session=${finding.evidence.sessionId}, seq=${seqs})`,
            );
          }
          console.log(`proposals: ${report.proposals.length}`);
          for (const proposal of report.proposals) {
            console.log(
              `  [${proposal.kind}] ${proposal.title} -> ${proposal.suggestedArtifactPath} (${proposal.fingerprint})`,
            );
          }
          if (ledgerSummary) {
            console.log(
              `ledger: created=${ledgerSummary.created} updated=${ledgerSummary.updated} entries=${ledgerSummary.entries} path=${ledgerSummary.path}`,
            );
          }
        }
      } catch (err) {
        console.error(err instanceof Error ? err.message : String(err));
        exitCode = 1;
      } finally {
        store.close();
      }
      if (exitCode !== 0) process.exit(1);
      return;
    }

    console.error(`Unknown wad subcommand: ${subcommand ?? "(missing)"}`);
    console.error("Usage: bun run src/cli.ts wad <detect|install|evaluate|analyze|doctor> [options]");
    process.exit(1);
  }

  console.error(`Unknown command: ${command}`);
  console.error("Usage: bun run src/cli.ts [serve|--stdio|setup|install|proposals|doctor|wad] [options]");
  console.error("  serve [--port 4317] [--host 127.0.0.1] [--db path] [--token secret] [--watch dir]");
  console.error(
    "  setup [--provider claude|codex|antigravity|pi|opencode|generic|all] [--scope user|project] [--dry-run] [--remove] [--project DIR] [--home DIR]",
  );
  console.error(
    "  install <pi|claude|opencode|all> [--dry-run] [--project] [--mcp] [--transport stdio|http] [--url URL] [--token TOKEN] [--home DIR] [--config-dir DIR]",
  );
  console.error(
    "  proposals <list|approve|reject> [--workspace DIR] [--id ID] [--note TEXT] [--json]",
  );
  console.error("  doctor [--url URL] [--token TOKEN] [--project DIR] [--smoke] [--db PATH] [--keep] [--json]");
  console.error("  wad detect [--project DIR] [--json]");
  console.error("  wad install [--platform P] [--project DIR] [--dry-run]");
  console.error("  wad evaluate [--project DIR] [--platform P] [--json]");
  console.error("  wad doctor [--smoke] [--verify-session ID] [--db PATH] [--project DIR] [--keep] [--json]");
  console.error(
    "  wad analyze [--session ID] [--last N] [--db PATH] [--project DIR] [--record-ledger] [--json]",
  );
  process.exit(1);
}

main().catch((err) => {
  console.error("[mcp-what-ai-do] Fatal error:", err);
  process.exit(1);
});
