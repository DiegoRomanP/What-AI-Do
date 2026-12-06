# Feature: `mcp-what-ai-do`
Spec: `docs/superpowers/specs/2026-12-05-mcp-what-ai-do-design.md`
Plan: `docs/superpowers/plans/2026-12-05-mcp-what-ai-do.md`

## Specs
- S1: "un mcp que haga lo siguiente, que pueda grafica todas las herramientas, cambios en archivos(el cambio se marca en rojo y verde como git), carpetas exploradas, etc, básicamente un seguimiento en forma de grafo que replique la secuencilidad de como penso el agente y que al final lo plasme en un grafico estilo excalidraw, que sea interactuable para poder dar click ingresar y ver lo que hizo."
- S2: "El mcp obvio tiene que tener un servidor, poder conectarse a diferentes proveedores como claude, pi agent, codex, etc."
- S3: "si prefiero que lo hagas con bun." (100% Bun + TypeScript, Streamable HTTP `/mcp` + `--stdio`, `bun:sqlite`).
- S4: "el mcp registre lo que cambia, lo que edita, lo que abre, etc y con ello puede ir armando de forma inteligente el grafo" (Hybrid capture: universal MCP tracing tools + passive `adapters/pi-bridge.ts` + `adapters/hook-cli.ts` for Claude/Codex + optional workspace watcher; intelligent phase clustering, dedup, `read -> edit` edges, `.excalidraw` v2 export).
- S5: "todo eso solo lea los movimientos y no los altere" (Strict read-only passive observer contract: zero mutations, zero blocks, zero context injection, fixed minimal MCP tool responses, 2-layer secret redaction, tunnel Bearer + cookie auth).
- S6: "Para que vayas probando el mcp levanta temparalmente el servicio con cloudflare tunnel, y vas probando" / "vas a intarlarlo en un sandbox, vas a probarlo con pi y luego vas a probar como funciona".

## Tasks
- [x] T1 (S1, S3, S5) [inline] (`15725d8`) — Scaffold Bun project, canonical types, 2-layer secret redaction & Myers red/green diff engine
- [x] T2 (S3, S4) [inline] (`aa57a7a`) — Implement `bun:sqlite` TraceStore (WAL) & live TraceBus pub/sub
- [x] T3 (S1, S4) [inline] (`0c1fb2c`) — Implement intelligent graph compiler (phases, dedup, causal edges, layout) & `.excalidraw` v2 exporter
- [x] T4 (S2, S3, S5) [inline] (`765e97e`) — Implement Streamable HTTP `/mcp` + `--stdio` MCP server, Bearer/cookie auth guard & `/api/ingest` + SSE API
- [x] T5 (S2, S4, S5) [inline] (`0ba104c`) — Implement passive read-only `adapters/pi-bridge.ts` (fire-and-forget), `adapters/hook-cli.ts` (Claude/Codex) & workspace watcher
- [x] T6 (S1, S5) [inline] (`e921de4`) — Build interactive Rough.js SVG Excalidraw-style web viewer, red/green diff Inspector Drawer & keyboard stepper
- [x] T7 (S2, S6) [inline] (`5c2b88d`) — Add `cloudflared` tunnel runner, sandbox setup, multi-client docs & live end-to-end Pi + tunnel verification

## Log
- L1 (User original request): "ira quiero construir un mcp que haga lo siguiente, que pueda grafica todas las herramientas, cambios en archivos(el cambio se marca en rojo y verde como git), carpetas exploradas, etc, básicamente un seguimiento en forma de grafo que replique la secuencilidad de como penso el agente y que al final lo plasme en un grafico estilo excalidraw, que sea interactuable para poder dar click ingresar y ver lo que hizo. El mcp obvio tiene que tener un servidor, poder conectarse a diferentes proveedores como claude, pi agent, codex, etc. Para que vayas probando el mcp levanta temparalmente el servicio con cloudflare tunnel, y vas probando"
- L2 (User): "si prefiero que lo hagas con bun. Con respecto a lo que hace no lo vas a probar con Claude, ni con otros agentes, sino vas a intarlarlo en un sandbox, vas a probarlo con pi y luego vas a probar como funciona, la cosa que tu veas que hace, sino que el mcp registre lo que cambia, lo que edita, lo que abre, etc y con ello puede ir armando de forma inteligente el grafo"
- L3 (User decisions): Selected Hybrid capture (tracking + auto-capture) and Custom Rough.js Excalidraw-style canvas + `.excalidraw` export.
- L4 (User): "me parece bien, pero algo que talvez puede pasar son cuestiones de seguridad, pues si alguien hace un ataque malicioso para poder usar el mcp como via para modificar el comportamiento de las ordenes que hace el agente, por eso tienes que poner que todo eso solo lea los movimientos y no los altere, otra cosa que quiero preguntes es que al intersectar los hook y poner el pi-bridge ¿se genera algo de latencia para el envio de mensajes o no? y en ese caso ¿estaría bien manejar eso con typescript y python? sería posible manejarlo con rust o go para mayor eficiencia, si vez que eso no importa me lo dices para terminar de armar el plan"
- L5 (User): Approved design ("ya entonces me parece a hacer el mcp") and selected Native inline execution for the 7-task plan.
- L6 (Evidence): `bun test` (22/22 pass, 195 expect calls), `bun run typecheck` (clean), `bun run build:web` (clean), and live E2E via temporary `cloudflared` HTTPS tunnel + real Pi session in `.sandbox/demo-repo` (captured 7 nodes, 7 edges including `read -> edit` arc, 3 phases `Explore`/`Edit`/`Verify`, `+1 -2` diff on `src/math.ts`, 27-element Excalidraw v2 export, 401 unauth / 200 auth verified).
- L7 (Independent Verify & Hardening): `gentle-ai-verify` audited Risk item 2 and surfaced 5 boundary gaps (caller-supplied `diffHunks` bypass on `/api/ingest`, 8192-byte NUL scan limit, `id_rsa*`/`*credentials*` path matching, object-key secret redaction, length-mismatch timing in `constantTimeEquals`, plus unbounded `pi-bridge` queue). All fixed with regression tests (`24/24` pass, 212 expect calls, `typecheck` & `build:web` clean).
