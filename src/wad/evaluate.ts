#!/usr/bin/env bun
import { evaluateWad } from "./evaluator";
import type { WadPlatform } from "./platform";

const VALID_PLATFORMS: WadPlatform[] = ["pi", "claude", "opencode", "codex", "antigravity", "generic"];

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

function main(): number {
  const args = process.argv.slice(2);
  const projectFlag = getFlag(args, "--project");
  if (hasFlag(args, "--project") && !projectFlag) {
    console.error("Falta el valor de --project (ruta del proyecto)");
    return 1;
  }
  const projectDir = projectFlag ?? process.cwd();
  const platformFlag = getFlag(args, "--platform");
  if (hasFlag(args, "--platform") && (!platformFlag || !VALID_PLATFORMS.includes(platformFlag as WadPlatform))) {
    console.error(`Plataforma inválida: ${platformFlag ?? "(falta valor)"} (usa ${VALID_PLATFORMS.join("|")})`);
    return 1;
  }
  const evaluation = evaluateWad({
    projectDir,
    platform: platformFlag as WadPlatform | undefined,
  });

  if (hasFlag(args, "--json")) {
    console.log(JSON.stringify(evaluation, null, 2));
  } else {
    console.log(`Plataforma: ${evaluation.platform}`);
    for (const check of evaluation.checks) {
      const tag = check.status === "pass" ? "[PASS]" : "[FAIL]";
      console.log(`${tag} ${check.id} — ${check.label} — ${check.detail}`);
    }
    console.log(`Resultado: ${evaluation.passed}/${evaluation.total}`);
  }

  return evaluation.passedAll ? 0 : 1;
}

if (import.meta.main) {
  process.exit(main());
}
