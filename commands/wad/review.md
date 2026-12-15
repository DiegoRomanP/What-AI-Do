---
description: Revisa en solo lectura el proceso del agente actual y propone una única mejora concreta.
---

# /wad:review

Trabaja desde la raíz del proyecto actual y resuelve todas las rutas relativas a ella.

1. Lee y sigue literalmente la skill `.agents/skills/wad-review/SKILL.md`.
2. Detecta la plataforma y lanza exactamente un subagente `reviewer` en modo solo lectura.
3. No crees, edites ni borres archivos; no ejecutes instalaciones ni comandos que modifiquen el proyecto o configuración global.
4. Inspecciona la traza actual y responde con exactamente UNA mejora accionable usando: Qué, Por qué, Dónde y Acción sugerida.

Foco opcional:

Mejora enfocada en: $ARGUMENTS

Si el foco está vacío, ignóralo. No apliques la mejora: solo propónla.
