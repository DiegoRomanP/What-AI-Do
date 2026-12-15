---
name: wad-improve
description: Inspecciona el proceso del agente actual con subagentes, instala agentes y find-skills a nivel de proyecto, genera hooks nativos y verifica con una checklist final.
---

# Mejorar el proceso WAD del proyecto

Mejora el proceso del agente actual dentro de este proyecto: inspecciona la traza real, crea subagentes, skills y hooks nativos, y valida el resultado con 8/8 PASS.

## Alcance obligatorio

- Todo es solo del proyecto. No escribas ni referencies configuración global del usuario (carpetas del home del usuario).
- No crees ni modifiques archivos fuera de la raíz del proyecto.
- Nunca pases `-g` ni `--global` a `npx skills`.
- Si `$ARGUMENTS` trae foco, priorízalo en el análisis y en las acciones.

## 1. Detectar plataforma

Ejecuta:

```bash
bun run src/cli.ts wad detect --project . --json
```

Fallback si el comando no está disponible:

- Variables de entorno: `PI_SESSION_ID` o `PI_CODING_AGENT` => `pi`; `CLAUDECODE` => `claude`; `OPENCODE` => `opencode`; `CODEX_HOME` => `codex`.
- Si no hay variables, usa el primer directorio existente en este orden: `.pi` => `pi`; `.claude` => `claude`; `.opencode` => `opencode`; `.codex` => `codex`.
- Si nada coincide, usa `generic`.

Valores posibles: `pi | claude | opencode | codex | generic`. Guarda el valor como `<p>` para los pasos siguientes.

## 2. Orquestación obligatoria con subagentes

Usa subagentes reales. Orden estricto: S1 primero y en solitario; luego S2, S3 y S4 en UN único batch paralelo (escritores independientes, sin solapamiento de archivos); S5 al final, después de integrar S2–S4.

Invocación nativa por plataforma:

- `pi`: tools de pi-subagents (`subagent` con agente/rol; workflow paralelo o `subagent_spawn_batch` si está disponible).
- `claude`: tool `Task` con subagentes definidos en `.claude/agents/`.
- `opencode`: tool `task` / subagentes `@agent` definidos en `.opencode/agents/`.
- `codex`: subagentes en `.codex/agents/*.toml` mediante la tool de spawn disponible.
- `generic`: sin subagentes nativos; emula los roles secuencialmente con instrucciones aisladas y declara la limitación.

### S1 `reviewer` — primero y en solitario

- Herramientas: `read`, `grep`, `find`, `ls`. Solo lectura.
- Inspecciona el proceso actual:
  1. Si el MCP `what-ai-do` responde, invoca la tool `get_session_graph`.
  2. Si no responde, lee el último archivo de sesión indicado por `PI_SESSION_FILE` si existe, o `.what-ai-do/traces.db` si es legible (solo lectura).
- Entrega en su respuesta el contenido completo del informe, sin escribir archivos.
- El informe debe tener 3–5 hallazgos concretos; cada uno con: qué pasó, fricción observada, dónde (archivo/herramienta/sesión) y corrección accionable.
- El orquestador guarda la respuesta íntegra de S1 en `docs/wad/process-report.md` antes de lanzar S2–S4.
- No modifica código ni configuración. Sin secretos ni tokens en el informe.

### S2 `architect` — paralelo con S3 y S4

- Herramientas: `read`, `grep`, `find`, `ls`, `edit`, `write`.
- A partir de los hallazgos de `docs/wad/process-report.md`, crea o actualiza subagentes project-local en el directorio nativo de `<p>`:
  - `pi`: `.pi/agents/*.md`
  - `claude`: `.claude/agents/*.md`
  - `opencode`: `.opencode/agents/*.md`
  - `codex`: `.codex/agents/*.toml`
- En `generic` no hay directorio nativo de agentes; no inventes rutas globales y declara la limitación en el veredicto.
- Crea al menos un subagente con formato nativo válido (nombre, descripción, instrucciones, herramientas) orientado a las fricciones del informe.
- Puede crear o editar otros subagentes del directorio nativo, pero NO debe tocar `wad-reviewer.*` ni ningún archivo propiedad de S4 (skills `wad-improve`/`wad-review`, comandos nativos, hooks/settings, `wad-manifest.json`).
- Nunca borres agentes existentes sin listarlos primero y justificar el cambio. Preserva lo ajeno.

### S3 `scout` — paralelo con S2 y S4

- Herramientas: `bash`, `read`, `ls`.
- Instala find-skills a nivel proyecto:

```bash
npx skills add https://github.com/vercel-labs/skills --skill find-skills -y
```

- Verifica que quede en `.agents/skills/find-skills/SKILL.md` o en `skills-lock.json`.
- Busca la fricción principal con `npx skills find <tema>` e instala 1–2 skills relevantes en `.agents/skills/` con `npx skills add <origen> --skill <nombre> -y`.
- Puede instalar otras skills (incluida `find-skills`) en `.agents/skills/`, pero NO debe tocar `.agents/skills/wad-improve/` ni `.agents/skills/wad-review/` (propiedad de S4).
- No edites agentes ni hooks. Nunca uses `-g` ni `--global`.

### S4 `worker` — paralelo con S2 y S3

- Herramientas: `read`, `edit`, `write`, `bash`.
- Es el único propietario de: `.agents/skills/wad-improve/SKILL.md`, `.agents/skills/wad-review/SKILL.md`, comandos nativos (`.claude/commands/wad/*`, `.opencode/commands/wad/*`, `.codex/prompts/wad/*`, `.pi/extensions/wad-commands.ts`), agente `wad-reviewer.*`, hooks/settings y `.what-ai-do/wad-manifest.json`.
- Genera los artefactos nativos de la plataforma:

```bash
bun run src/cli.ts wad install --platform <p> --project .
```

- Valida con:

```bash
bun run src/cli.ts wad evaluate --project . --platform <p> --json
```

- Reporta fallos con el comando y la salida exacta. No toca skills de S3 (`find-skills` u otras) ni subagentes de S2 distintos de `wad-reviewer.*`.
- Durante el batch paralelo, `wad evaluate` puede reportar FAIL en `skills` si S3 aún no instaló `find-skills`; es esperado. Reporta el estado y deja la verificación final completa a S5.

### S5 `gentle-ai-verify` — último, después de integrar S2–S4

- Herramientas: `read`, `grep`, `bash`.
- Ejecuta el evaluador:

```bash
bun run src/cli.ts wad evaluate --project . --platform <p> --json
```

- Verifica los 8 ítems de la checklist final.
- Escribe `docs/wad/wad-verdict.md` usando `bash` (por ejemplo, heredoc o redirección) con PASS/FAIL por ítem, causa y paso correctivo.

### Fallback sin subagentes nativos

- Si el harness no tiene herramienta nativa de subagentes, simula cada rol secuencialmente respetando sus herramientas y límites, y declara la limitación en `docs/wad/process-report.md` y `docs/wad/wad-verdict.md`.
- En Pi usa pi-subagents: la tool `subagent` con workflow paralelo para S2–S4.

## 3. Comandos exactos

```bash
bun run src/cli.ts wad detect --project . --json
npx skills add https://github.com/vercel-labs/skills --skill find-skills -y
npx skills find <tema>
bun run src/cli.ts wad install --platform <p> --project .
bun run src/cli.ts wad evaluate --project . --platform <p> --json
```

## 4. Checklist final (8 ítems PASS/FAIL)

1. Comandos `/wad:improve` y `/wad:review` invocables en la plataforma.
2. ≥1 subagente en el directorio nativo con formato válido. En `generic` no hay agentes nativos: PASS como N/A porque las instrucciones viven en `.agents/skills/`.
3. find-skills y ≥1 skill relevante en `.agents/skills/` o `skills-lock.json`.
4. ≥1 hook o extensión nativa válida sin errores. En `generic` no hay hooks nativos: PASS como N/A porque las instrucciones viven en `.agents/skills/`.
5. `docs/wad/process-report.md` con hallazgos accionables.
6. Alcance solo proyecto: ningún archivo fuera de la raíz.
7. Sin secretos ni tokens en los artefactos.
8. Idempotencia: reevaluar `wad install` sin cambios (todo skip).

Aceptación: 8/8 PASS. Si un ítem falla, corrige y repite la verificación; deja evidencia en `docs/wad/wad-verdict.md`.
