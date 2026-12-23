import { describe, expect, test } from "bun:test";
import { describeEvent } from "../src/graph/describe";
import type { EventPayloadMap, EventType, TraceEvent } from "../src/graph/types";

function event<T extends EventType>(
  type: T,
  payload: Partial<EventPayloadMap[T]>,
  extra: Partial<TraceEvent> = {},
): TraceEvent {
  return {
    id: "e",
    sessionId: "s",
    seq: 1,
    type,
    source: "claude-hook",
    timestamp: 1000,
    payload: payload as EventPayloadMap[T],
    ...extra,
  };
}

const command = (text: string) => describeEvent(event("command", { command: text, status: "ok" }));

describe("describeEvent", () => {
  test("shows the agent description on every action type, redacted", () => {
    const description = "Revisa el token Bearer abcdefgh12345678 del servidor";
    const events = [
      event("command", { command: "bun test", status: "ok", description }),
      event("file_read", { path: "a.ts", description }),
      event("file_edit", { path: "a.ts", additions: 1, deletions: 0, description }),
      event("explore", { path: ".", action: "list", entries: [], description }),
      event("tool_call", { toolName: "mcp__engram__mem_save", status: "ok", description }),
      event("subagent", { agentName: "r", task: "t", status: "ok", description }),
    ];
    for (const item of events) {
      expect(describeEvent(item).sentence).toBe("Revisa el token Bearer [REDACTED] del servidor");
    }
    expect(describeEvent(events[0]).category).toBe("verify");
  });

  test.each([
    ["bun test", "verify", "Ejecutó los tests"],
    ["cd /tmp/x && bun test tests/a.test.ts 2>&1 | tail -20", "verify", "Ejecutó los tests"],
    ["CI=1 timeout 60 npx vitest run", "verify", "Ejecutó los tests"],
    ["/tmp/scratch/test.sh", "verify", "Ejecutó los tests"],
    ["bun run typecheck", "verify", "Comprobó los tipos"],
    ["bunx tsc --noEmit", "verify", "Comprobó los tipos"],
    ["npm run lint", "verify", "Ejecutó el linter"],
    ["mkdir -p dist && bun run build:web", "verify", "Compiló el proyecto"],
    ["bun install", "run", "Instaló dependencias"],
    ["git status --short", "explore", "Consultó el estado de git"],
    ["git -C /repo log --oneline | head -5", "explore", "Consultó el historial de git"],
    ['cd /a && git add -A && git commit -m "fix: bun test && lint"', "run", "Creó un commit"],
    ['grep -rn "resolveServerUrl" src | head', "explore", "Buscó «resolveServerUrl»"],
    ["rg --files-with-matches TODO", "explore", "Buscó «TODO»"],
    ["find . -name '*.ts'", "explore", "Buscó archivos"],
    ["ls -la src", "explore", "$ ls -la src"],
    ["cd /tmp/x && cat package.json | jq .name", "explore", "$ cat package.json | jq .name"],
    ["sed -n 1,20p src/a.ts", "explore", "$ sed -n 1,20p src/a.ts"],
    ["sed -i 's/a/b/' src/a.ts", "edit", "$ sed -i 's/a/b/' src/a.ts"],
    ["cat > notes.txt <<'EOF'\nbun test\nEOF", "edit", "$ cat > notes.txt"],
    ["bun run src/cli.ts serve", "run", "$ bun run src/cli.ts serve"],
    ["grep foo a.txt && rm a.txt", "run", "$ grep foo a.txt && rm a.txt"],
    ["sed --in-place s/a/b/ src/a.ts", "edit", "$ sed --in-place s/a/b/ src/a.ts"],
    ['cat <<< "hola"\nbun test', "verify", "Ejecutó los tests"],
    ["test -f a.txt && [ -d src ] && cat a.txt", "explore", "$ cat a.txt"],
  ])("classifies %j by what it does", (text, category, sentence) => {
    expect(command(text)).toEqual({ category: category as never, sentence });
  });

  test("never labels a command as verification just for mentioning it", () => {
    expect(command('echo "bun test"').category).not.toBe("verify");
    expect(command("cat tests/build.log").category).toBe("explore");
  });

  test("truncates a long command after redacting its secrets", () => {
    const sentence = command(`curl -H "Authorization: Bearer ${"a".repeat(200)}" http://localhost`).sentence;
    expect(sentence).toContain("Bearer [REDACTED]");
    expect(sentence.length).toBeLessThanOrEqual(82);
    expect(command(`node ${"x".repeat(300)}`).sentence.length).toBeLessThanOrEqual(82);
  });

  test("reports failures and diff sizes as the outcome", () => {
    expect(describeEvent(event("command", { command: "bun test", exitCode: 1, status: "error" })).outcome).toBe(
      "falló · código 1",
    );
    expect(describeEvent(event("tool_call", { toolName: "x", status: "error" })).outcome).toBe("falló");
    expect(describeEvent(event("file_edit", { path: "src/cli.ts", additions: 12, deletions: 3 })).outcome).toBe(
      "+12 −3",
    );
  });

  test.each([
    [event("file_read", { path: "README.md" }), "explore", "Leyó README.md"],
    [event("file_edit", { path: "src/cli.ts", changeType: "modify" }), "edit", "Editó src/cli.ts"],
    [event("file_edit", { path: "a.ts", changeType: "create" }), "edit", "Creó a.ts"],
    [event("explore", { path: ".", action: "list", entries: [] }), "explore", "Listó el proyecto"],
    [event("explore", { path: "src", action: "grep", pattern: "foo", entries: [] }), "explore", "Buscó «foo» en src"],
    [event("tool_call", { toolName: "mcp__engram__mem_save", status: "ok" }), "other", "Usó engram: mem_save"],
    [event("tool_call", { toolName: "mcp__engram__mem_search", status: "ok" }), "explore", "Usó engram: mem_search"],
    [event("tool_call", { toolName: "WebSearch", status: "ok" }), "explore", "Usó WebSearch"],
    [event("subagent", { agentName: "Revisor", task: "revisar la interfaz", status: "ok" }), "delegate", "Delegó en «Revisor»: revisar la interfaz"],
    [event("subagent", { agentName: "subagent", task: "", status: "ok" }), "delegate", "Delegó en un subagente"],
    [event("thought", { summary: "Falta el tipo", detail: "…" }), "other", "Falta el tipo"],
    [event("session_end", { status: "completed" }), "other", "Sesión terminada"],
  ])("describes %#", (item, category, sentence) => {
    const described = describeEvent(item);
    expect(described.category).toBe(category as never);
    expect(described.sentence).toBe(sentence);
  });

  test("names the server and tool of an Antigravity MCP call", () => {
    const call = describeEvent(
      event("tool_call", { toolName: "call_mcp_tool", args: { ServerName: "engram", ToolName: "mem_search" }, status: "ok" }),
    );
    expect(call).toMatchObject({ category: "explore", sentence: "Usó engram: mem_search" });
  });

  test("tolerates payloads that only carry a type", () => {
    const types: EventType[] = ["command", "file_read", "file_edit", "explore", "tool_call", "subagent", "thought"];
    for (const type of types) {
      expect(describeEvent(event(type, {})).sentence.length).toBeGreaterThan(0);
    }
  });
});
