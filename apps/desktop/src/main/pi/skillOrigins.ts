import { createHash } from "node:crypto";
import { realpathSync } from "node:fs";
import { loadSkills, type LoadSkillsResult } from "@earendil-works/pi-coding-agent";
import { dirname, isAbsolute, relative, resolve } from "node:path";
import type { SkillDiagnosticView, SkillEntryView } from "@shared/skills";

/** Recover only Pi-diagnosed files, using the same parser and trust roots as the loader.
 * No provider gets the bare command when more than one file declares that name. */
export function distinguishSkills(base: LoadSkillsResult): LoadSkillsResult {
  const conflicts = base.diagnostics.flatMap(d => d.collision?.resourceType === "skill" ? [d.collision] : []);
  if (!conflicts.length) return base;
  const skills = [...base.skills];
  const paths = new Set(skills.map(skill => realpathSync(skill.filePath)));
  const diagnostics = base.diagnostics.filter(d => d.collision?.resourceType !== "skill");
  for (const { loserPath, name } of conflicts) {
    const recovered = loadSkills({ cwd: dirname(loserPath), agentDir: dirname(loserPath), skillPaths: [loserPath], includeDefaults: false });
    diagnostics.push(...recovered.diagnostics);
    const skill = recovered.skills.find(item => item.name === name);
    if (!skill) continue;
    const path = realpathSync(skill.filePath);
    if (paths.has(path)) continue;
    paths.add(path);
    skills.push(skill);
  }
  const names = new Set(skills.map(skill => skill.name));
  const counts = new Map<string, number>();
  for (const { name } of skills) counts.set(name, (counts.get(name) ?? 0) + 1);
  return { diagnostics, skills: skills.map(skill => {
    if (counts.get(skill.name) === 1) return skill;
    const hash = createHash("sha256").update(realpathSync(skill.filePath)).digest("hex");
    let name = skill.name + "-" + hash.slice(0, 12);
    while (names.has(name)) name += "-source";
    names.add(name);
    return { ...skill, name, description: `${skill.description} (source: ${skill.baseDir})` };
  }) };
}

/** Where a skill lives: in Jinn's own directories, or in a place another tool on this machine keeps skills. */
export type SkillOrigin = "jinn" | "global";

/** Whether the skills of other tools are offered, and how many there are on this machine. */
export interface GlobalSkillsSetting {
  readonly enabled: boolean;
  readonly available: number;
}

export interface SkillOffering {
  /** Jinn's own directories: its home, and every package that is switched on. */
  readonly jinnRoots: readonly string[];
  /** Also offer the skills other tools keep (`~/.agents/skills`, `~/.claude/skills` and the like). */
  readonly includeGlobal: boolean;
}

/** The directories a skill counts as Jinn's own when it lives in one: its home, and every package that is switched on. */
export function jinnSkillRoots(homeDir: string, packageRoots: readonly string[]): readonly string[] {
  return [homeDir, ...packageRoots];
}

function isInside(filePath: string, root: string): boolean {
  const rel = relative(resolve(root), resolve(filePath));
  return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
}

/**
 * Pi reads every skill directory it can find on the machine, including those of other agents. A skill
 * written for one of them is not something the boss here was given: it is "global" until the person says
 * otherwise.
 */
export function skillOrigin(skillPath: string, jinnRoots: readonly string[]): SkillOrigin {
  return jinnRoots.some((root) => isInside(skillPath, root)) ? "jinn" : "global";
}

/** Off unless the person switched it on: the setting is absent from every configuration written before it existed. */
export function includeGlobalSkills(settings: { readonly includeGlobalSkills?: boolean }): boolean {
  return settings.includeGlobalSkills === true;
}

/** The skills a session is offered under `offering`. */
export function offeredSkills<T extends { readonly filePath: string }>(skills: readonly T[], offering: SkillOffering): T[] {
  if (offering.includeGlobal) return [...skills];
  return skills.filter((skill) => skillOrigin(skill.filePath, offering.jinnRoots) === "jinn");
}

/** A worker's configured defaultSkills narrows what Pi's loader offers it; empty inherits everything. */
export function restrictDefaultSkills<T extends { readonly name: string }>(
  skills: readonly T[],
  defaultSkills: readonly string[] | undefined,
): T[] {
  if (!defaultSkills || defaultSkills.length === 0) return [...skills];
  const allowed = new Set(defaultSkills);
  return skills.filter((skill) => allowed.has(skill.name));
}

/** A skill as the page lists it: Pi's native discovery facts projected without unrelated host state. */
export interface DiscoveredSkillInfo {
  readonly name: string;
  readonly source: string;
  readonly path: string;
  readonly description: string;
  /** `jinn` for Jinn's own skills and those of its packages; `global` for a directory another tool keeps. */
  readonly origin: SkillOrigin;
  /** Other skills on this machine with the same name. Only the first one found is offered; these are not. */
  readonly hides?: readonly string[];
  readonly baseDir?: string;
  readonly sourceInfo?: {
    readonly source: string;
    readonly scope: "user" | "project" | "temporary";
    readonly origin: "package" | "top-level";
    readonly baseDir?: string;
    readonly path: string;
  };
  readonly disableModelInvocation?: boolean;
  /** Whether the model prompt receives this skill under the current origin/global/disable rules. */
  readonly offeredToModel?: boolean;
  /** Package that owns this skill, bound by real path; name is display only. */
  readonly ownerExtensionId?: string | null;
  readonly ownerName?: string | null;
  readonly diagnostics?: readonly SkillDiagnosticView[];
  readonly collision?: {
    readonly name: string;
    readonly winnerPath: string;
    readonly loserPath: string;
    readonly winnerSource?: string;
    readonly loserSource?: string;
  } | null;
}

/**
 * Names the collisions Pi's loader reported on the skill that won each: a same-named skill found
 * later is silently left out of what the boss is offered, which is otherwise invisible.
 */
export function withSkillCollisions<T extends { readonly name: string; readonly path: string }>(
  skills: readonly T[],
  diagnostics: readonly { readonly type?: string; readonly collision?: { readonly name?: string; readonly winnerPath?: string; readonly loserPath?: string } }[],
 ): (T & { readonly hides?: readonly string[] })[] {
  const hiddenByWinner = new Map<string, string[]>();
  for (const diagnostic of diagnostics) {
    if (diagnostic.type !== "collision" || !diagnostic.collision?.winnerPath || !diagnostic.collision.loserPath) continue;
    hiddenByWinner.set(diagnostic.collision.winnerPath, [...(hiddenByWinner.get(diagnostic.collision.winnerPath) ?? []), diagnostic.collision.loserPath]);
  }
  return skills.map((skill) => {
    const hides = hiddenByWinner.get(skill.path);
    return hides ? { ...skill, hides } : skill;
  });
}

/** Projects Pi loader diagnostics into the safe display shape (no unrelated host state). */
export function projectSkillDiagnostics(
  diagnostics: readonly {
    readonly type?: string;
    readonly message?: string;
    readonly path?: string;
    readonly collision?: {
      readonly name?: string;
      readonly winnerPath?: string;
      readonly loserPath?: string;
      readonly winnerSource?: string;
      readonly loserSource?: string;
    };
  }[],
): SkillDiagnosticView[] {
  return diagnostics.map((diag) => ({
    type: diag.type === "error" ? "error" : diag.type === "collision" ? "collision" : "warning",
    message: diag.message ?? "",
    ...(diag.path ? { path: diag.path } : {}),
    ...(diag.collision?.name && diag.collision.winnerPath && diag.collision.loserPath
      ? {
          collision: {
            name: diag.collision.name,
            winnerPath: diag.collision.winnerPath,
            loserPath: diag.collision.loserPath,
            ...(diag.collision.winnerSource ? { winnerSource: diag.collision.winnerSource } : {}),
            ...(diag.collision.loserSource ? { loserSource: diag.collision.loserSource } : {}),
          },
        }
      : {}),
  }));
}

/**
 * The skills a session is offered under `offering`, and how many there are on this machine that belong
 * to other tools — which is what the page needs to say whether its switch has anything to switch on.
 */
export function describeOfferedSkills<T extends SkillFacts>(
  skills: readonly T[],
  offering: SkillOffering,
  diagnostics: readonly {
    readonly type?: string;
    readonly message?: string;
    readonly path?: string;
    readonly collision?: {
      readonly name?: string;
      readonly winnerPath?: string;
      readonly loserPath?: string;
      readonly winnerSource?: string;
      readonly loserSource?: string;
    };
  }[] = [],
): { readonly skills: readonly DiscoveredSkillInfo[]; readonly ofOtherTools: number } {
  const describe = (skill: SkillFacts): DiscoveredSkillInfo => {
    const origin = skillOrigin(skill.filePath, offering.jinnRoots);
    const sourceInfo = skill.sourceInfo;
    const baseDir = skill.baseDir ?? dirname(skill.filePath);
    const disableModelInvocation = skill.disableModelInvocation === true;
    const relatedDiagnostics: SkillDiagnosticView[] = projectSkillDiagnostics(diagnostics).filter(
      (diag) => diag.path === skill.filePath || diag.collision?.winnerPath === skill.filePath,
    );
    const collisionDiag = diagnostics.find((diag) => diag.type === "collision" && diag.collision?.winnerPath === skill.filePath)?.collision;
    return {
      name: skill.name,
      source: sourceInfo.source,
      path: skill.filePath,
      description: skill.description,
      origin,
      baseDir,
      sourceInfo: {
        source: sourceInfo.source,
        scope: sourceInfo.scope ?? "user",
        origin: sourceInfo.origin ?? "top-level",
        ...(sourceInfo.baseDir ? { baseDir: sourceInfo.baseDir } : {}),
        path: sourceInfo.path ?? skill.filePath,
      },
      disableModelInvocation,
      offeredToModel: !disableModelInvocation,
      diagnostics: relatedDiagnostics,
      collision: collisionDiag?.name && collisionDiag.winnerPath && collisionDiag.loserPath
        ? {
            name: collisionDiag.name,
            winnerPath: collisionDiag.winnerPath,
            loserPath: collisionDiag.loserPath,
            ...(collisionDiag.winnerSource ? { winnerSource: collisionDiag.winnerSource } : {}),
            ...(collisionDiag.loserSource ? { loserSource: collisionDiag.loserSource } : {}),
          }
        : null,
    };
  };
  return {
    skills: offeredSkills(skills, offering).map(describe),
    ofOtherTools: skills.filter((skill) => skillOrigin(skill.filePath, offering.jinnRoots) === "global").length,
  };
}

/** What a skill is, as Pi's loader reports it. */
interface SkillFacts {
  readonly name: string;
  readonly description: string;
  readonly filePath: string;
  readonly baseDir?: string;
  readonly disableModelInvocation?: boolean;
  readonly sourceInfo: {
    readonly source: string;
    readonly scope?: "user" | "project" | "temporary";
    readonly origin?: "package" | "top-level";
    readonly baseDir?: string;
    readonly path?: string;
  };
}
