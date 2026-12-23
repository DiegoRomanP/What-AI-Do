import type { HarnessAdapter } from "../harness/types";
import type { VerificationCheck, VerificationContext } from "./types";

export function runVerificationPipeline(
  ctx: VerificationContext,
  coreChecks: VerificationCheck[],
  adapters: readonly HarnessAdapter[],
): VerificationCheck[] {
  const checks: VerificationCheck[] = [...coreChecks];
  for (const adapter of adapters) {
    checks.push(...adapter.verify(ctx));
  }
  return checks;
}
