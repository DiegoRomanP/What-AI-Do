---
name: wad-review
description: Revisa el proceso del agente actual en solo lectura basándose en analyze_session_process y propone una única mejora de mayor impacto clasificada como agent, skill o hook.
---

# Revisar el proceso WAD del proyecto

Revisa el proceso del agente actual sin modificar nada y entrega exactamente una mejora de mayor impacto, accionable y basada en evidencia real obtenida de `analyze_session_process`.

## Alcance obligatorio

- Solo lectura en el proyecto actual. Prohibido crear, editar o borrar archivos (incluido `.what-ai-do/wad-learning.json`).
- Prohibido instalar skills, hooks o dependencias (`npx skills add`, `wad install`, etc.).
- Prohibido tocar configuración global del usuario o archivos fuera de la raíz (`~/`, `/home/`).
- Nunca pases `-g` ni `--global`.
- Si `$ARGUMENTS` trae foco, úsalo para orientar la revisión.
- La propuesta debe basarse en `analyze_session_process` y citar evidencia real (sessionId, seq, path/command); nunca propongas cambios sin evidencia.

## 1. Detectar plataforma

Ejecuta en modo lectura si está disponible:

```bash
bun run src/cli.ts wad detect --project . --json
```

Fallback: variables `PI_SESSION_ID`/`PI_CODING_AGENT` => `pi`, `CLAUDECODE` => `claude`, `OPENCODE` => `opencode`, `CODEX_HOME` => `codex`; si no, primer directorio existente entre `.pi`, `.claude`, `.opencode`, `.codex`; si nada coincide, `generic`.

## 2. Lanzar exactamente UN subagente

- Lanza exactamente un subagente `reviewer` con herramientas `read`, `grep`, `find`, `ls`; si el harness permite `bash`, úsalo únicamente para los comandos de lectura de `detect` y `analyze` (nunca para mutar archivos).
- Invocación nativa según plataforma: `pi` con tool `subagent` (pi-subagents); `claude` con tool `Task` y subagentes de `.claude/agents/`; `opencode` con tool `task` / `@agent` de `.opencode/agents/`; `codex` con subagentes de `.codex/agents/*.toml` vía tool de spawn; `generic` o harness sin subagentes, inspección directa read-only declarando la limitación.
- No le des `edit` ni `write`. No lances más subagentes ni trabajos en paralelo.
- Inspección obligatoria del proceso:
  1. Si el MCP `what-ai-do` responde, invoca `list_sessions` para localizar la sesión actual y `analyze_session_process` para obtener métricas, hallazgos y propuestas con evidencia.
  2. Si el MCP no responde, usa el fallback de solo lectura `bun run src/cli.ts wad analyze --project . --json`.
  3. Si existe `.what-ai-do/wad-learning.json`, léelo en modo read-only para comparar contra el baseline y evitar proponer una mejora ya registrada; no lo modifiques.
- Si no hay traza ni sesión legible, indícalo y basa la revisión en el proceso visible actual, dejando explícita la falta de evidencia.

## 3. Salida requerida

Selecciona la mejora de mayor impacto observada en `analyze_session_process` y responde con exactamente UNA mejora concreta, con estas secciones:

- **Qué**: la mejora puntual y project-scoped.
- **Clasificación**: `agent`, `skill` o `hook` (elige una).
- **Evidencia**: sessionId, seq y path/command reales que justifican la propuesta (y evidenceIds si están disponibles).
- **Por qué**: fricción observada y comparación con el baseline si existe.
- **Dónde**: archivo, herramienta o paso del proceso afectado.
- **Acción sugerida**: pasos exactos para aplicarla y cómo verificarla.

No modifiques archivos, no ejecutes instalaciones y no propongas varias mejoras.

## Fallback sin subagentes nativos

Si el harness no expone herramienta nativa de subagentes, realiza la inspección directamente en modo read-only, declara la limitación y entrega igualmente una única mejora con el formato anterior.
