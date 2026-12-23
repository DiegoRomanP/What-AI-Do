import { existsSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { atomicWriteFile, type InfraAction, type PlanApplyContext } from "./fs";

export const BUNDLED_SKILLS = ["wad-improve", "wad-review", "wad-doctor"] as const;

export function installSkillDir<P extends string>(
  ctx: PlanApplyContext,
  provider: P,
  skillsDir: string,
): InfraAction<P> {
  const primaryTarget = join(skillsDir, "wad-improve", "SKILL.md");

  if (ctx.remove) {
    let removedAny = false;
    for (const skillName of BUNDLED_SKILLS) {
      const targetDir = join(skillsDir, skillName);
      if (!existsSync(targetDir)) continue;
      removedAny = true;
      if (!ctx.dryRun) {
        rmSync(targetDir, { recursive: true, force: true });
      }
    }
    if (!removedAny) {
      return {
        provider,
        target: primaryTarget,
        kind: "skill",
        operation: "skip",
        summary: `Skills not present under ${skillsDir}`,
      };
    }
    return {
      provider,
      target: primaryTarget,
      kind: "skill",
      operation: "remove",
      summary: `Removed WAD skills from ${skillsDir}`,
    };
  }

  let installedAny = false;
  let updatedAny = false;
  let createdAny = false;
  const installedNames: string[] = [];

  for (const skillName of BUNDLED_SKILLS) {
    const srcSkill = join(ctx.packageRoot, "skills", skillName, "SKILL.md");
    if (!existsSync(srcSkill)) continue;
    installedAny = true;
    installedNames.push(skillName);
    const targetFile = join(skillsDir, skillName, "SKILL.md");
    const content = readFileSync(srcSkill, "utf8");
    const existed = existsSync(targetFile);
    if (existed) {
      try {
        if (readFileSync(targetFile, "utf8") === content) continue;
      } catch {
      }
      updatedAny = true;
    } else {
      createdAny = true;
    }
    if (!ctx.dryRun) {
      atomicWriteFile(targetFile, content, existed);
    }
  }

  if (!installedAny) {
    return {
      provider,
      target: primaryTarget,
      kind: "skill",
      operation: "skip",
      summary: `Source skills not found under ${join(ctx.packageRoot, "skills")}`,
    };
  }

  if (!createdAny && !updatedAny) {
    return {
      provider,
      target: primaryTarget,
      kind: "skill",
      operation: "skip",
      summary: `Skills (${installedNames.join(", ")}) already up to date under ${skillsDir}`,
    };
  }

  return {
    provider,
    target: primaryTarget,
    kind: "skill",
    operation: createdAny ? "create" : "update",
    summary: `Install skills (${installedNames.join(", ")}) to ${skillsDir}`,
  };
}
