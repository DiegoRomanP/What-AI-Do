---
name: wad-doctor
description: Verifica el estado de mcp-what-ai-do en el proyecto y, con confirmación explícita del usuario, ejecuta una prueba rápida en vivo en una carpeta temporal para comprobar captura de lectura y delegación.
---

# Diagnóstico con /wad:doctor

Sigue estos pasos en orden y sin modificar archivos del proyecto.

## Pasos

1. Ejecuta `bun run src/cli.ts doctor --project . --json` y resume de forma concisa el estado (`ok`, `warn`, `fail`, proveedores detectados y avisos relevantes).
2. **Pide confirmación explícita antes de ejecutar la prueba en vivo** — no crees ni ejecutes la sonda sin aprobación del usuario:
   > "¿Quieres ejecutar la prueba rápida en vivo en una carpeta temporal (`/tmp/wad-smoke-*`) para comprobar lectura de archivo y delegación con este agente?"
3. Solo después de que el usuario confirme:
   - Crea `/tmp/wad-smoke-<id>/probe.txt` con un nonce único y el directorio `/tmp/wad-smoke-<id>/out/`.
   - Lee `/tmp/wad-smoke-<id>/probe.txt`.
   - Delega un comando o subagente para escribir `/tmp/wad-smoke-<id>/out/result.txt` incluyendo el nonce leído.
   - Verifica la captura ejecutando `bun run src/cli.ts wad doctor --verify-session <sessionId> --project . --json` (o consultando `get_session_events` para la sesión).
   - Elimina `/tmp/wad-smoke-<id>/` y confirma que la carpeta ya no existe.
   - Reporta **PASS** o **FAIL** indicando si se capturaron la lectura y la delegación, el `sessionId` y cualquier fallo detectado.
4. Para verificación automatizada en pipelines, también está disponible `bun run src/cli.ts doctor --smoke --project . --json`.
