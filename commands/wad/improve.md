---
description: Mejora el proceso del agente actual con subagentes, skills y hooks a nivel de proyecto.
---

# /wad:improve

Trabaja desde la raíz del proyecto actual y resuelve todas las rutas relativas a ella.

1. Lee y sigue literalmente la skill `.agents/skills/wad-improve/SKILL.md`.
2. Detecta la plataforma, inspecciona el proceso con subagentes y ejecuta la orquestación completa (S1; luego S2–S4 en paralelo; S5 al final).
3. Alcance solo proyecto: no escribas ni referencies configuración global del usuario y no uses archivos fuera de la raíz.
4. Nunca pases `-g` ni `--global` a `npx skills`.
5. Verifica la checklist final de 8 ítems y busca 8/8 PASS; documenta el veredicto en `docs/wad/wad-verdict.md`.

Foco opcional:

Mejora enfocada en: $ARGUMENTS

Si el foco está vacío, ignóralo y usa el proceso completo. Al terminar, reporta archivos creados, comandos ejecutados, resultado de la checklist y riesgos abiertos.
