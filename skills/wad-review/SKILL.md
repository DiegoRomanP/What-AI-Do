---
name: wad-review
description: Revisa el proceso del agente actual en solo lectura y propone una única mejora concreta y accionable.
---

# Revisar el proceso WAD del proyecto

Revisa el proceso del agente actual sin modificar nada y entrega exactamente una mejora accionable.

## Alcance obligatorio

- Solo lectura en el proyecto actual. Prohibido crear, editar o borrar archivos.
- Prohibido instalar skills, hooks o dependencias (`npx skills add`, `wad install`, etc.).
- Prohibido tocar configuración global del usuario o archivos fuera de la raíz.
- Nunca pases `-g` ni `--global`.
- Si `$ARGUMENTS` trae foco, úsalo para orientar la revisión.

## 1. Detectar plataforma

Ejecuta en modo lectura si está disponible:

```bash
bun run src/cli.ts wad detect --project . --json
```

Fallback: variables `PI_SESSION_ID`/`PI_CODING_AGENT` => `pi`, `CLAUDECODE` => `claude`, `OPENCODE` => `opencode`, `CODEX_HOME` => `codex`; si no, primer directorio existente entre `.pi`, `.claude`, `.opencode`, `.codex`; si nada coincide, `generic`.

## 2. Lanzar exactamente UN subagente

- Lanza exactamente un subagente `reviewer` con herramientas `read`, `grep`, `find`, `ls`.
- Invocación nativa según plataforma: `pi` con tool `subagent` (pi-subagents); `claude` con tool `Task` y subagentes de `.claude/agents/`; `opencode` con tool `task` / `@agent` de `.opencode/agents/`; `codex` con subagentes de `.codex/agents/*.toml` vía tool de spawn; `generic` o harness sin subagentes, inspección directa read-only declarando la limitación.
- No le des `edit`, `write` ni `bash`. No lances más subagentes ni trabajos en paralelo.
- Inspección del proceso:
  1. Si el MCP `what-ai-do` responde, usa la tool `get_session_graph`.
  2. Si no, lee en solo lectura el archivo de sesión indicado por `PI_SESSION_FILE`, o `.what-ai-do/traces.db` si es legible.
- Si no hay traza ni sesión legible, indícalo y basa la revisión en el proceso visible actual.

## 3. Salida requerida

Responde con exactamente UNA mejora concreta, con estas secciones:

- **Qué**: la mejora puntual.
- **Por qué**: evidencia concreta de la fricción observada.
- **Dónde**: archivo, herramienta o paso del proceso afectado.
- **Acción sugerida**: pasos exactos para aplicarla.

No modifiques archivos, no ejecutes instalaciones y no propongas varias mejoras.

## Fallback sin subagentes nativos

Si el harness no expone herramienta nativa de subagentes, realiza la inspección directamente en modo read-only, declara la limitación y entrega igualmente una única mejora con el formato anterior.
