import { appendFileSync, mkdirSync } from "node:fs";
import { join } from "node:path";

export default function wadHooks(pi: any): void {
  const record = (event: string, ctx: any, data: Record<string, unknown>) => {
    try {
      const projectDir = ctx?.cwd ?? process.cwd();
      const dir = join(projectDir, ".what-ai-do");
      mkdirSync(dir, { recursive: true });
      const entry = { event, at: new Date().toISOString(), data };
      appendFileSync(join(dir, "wad-hooks.log"), JSON.stringify(entry) + "\n", "utf8");
    } catch {
      // Los hooks son pasivos: nunca deben romper la sesión.
    }
  };

  pi.on("session_start", (_event: any, ctx: any) => {
    record("session_start", ctx, { cwd: ctx?.cwd ?? process.cwd() });
    return undefined;
  });

  pi.on("tool_execution_start", (event: any, ctx: any) => {
    record("tool_execution_start", ctx, {
      tool: typeof event?.toolName === "string" ? event.toolName : undefined,
    });
    return undefined;
  });

  pi.on("tool_execution_end", (event: any, ctx: any) => {
    record("tool_execution_end", ctx, {
      tool: typeof event?.toolName === "string" ? event.toolName : undefined,
      ok: event?.isError === true ? false : true,
    });
    return undefined;
  });
}
