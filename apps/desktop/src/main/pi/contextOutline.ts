import type { ContextOutline } from "@shared/contextSummary";

export type { ContextOutline };

/**
 * The fields of a prompt assembly the outline reads. Both Pi's normalized options (what
 * `before_agent_start` hands extensions) and synthetic test inputs satisfy this shape.
 */
export interface ContextOutlineInput {
  readonly sections?: Readonly<Record<string, string>>;
  readonly skills?: ReadonlyArray<{ readonly name: string; readonly description: string }>;
  readonly contextFiles?: ReadonlyArray<{ readonly path: string; readonly content: string }>;
  readonly selectedTools?: readonly string[];
}

/**
 * Rollout 05a: the one pure read of what a turn's prompt was assembled FROM — sections, skills,
 * context files, tools — derived from the normalized options Pi hands `before_agent_start`.
 * It holds no state and touches nothing: one call describes one assembly, and the caller owns
 * keeping at most one of these per active session (rollout 05b's bounded current-summary rule).
 * Everything here is metadata the interface may show; a prompt body never passes through.
 */
export function contextOutlineFromPromptOptions(options: ContextOutlineInput): ContextOutline {
  return {
    // Pi renders only non-empty custom sections; an empty contribution is a cleared section, not a block.
    sectionNames: Object.entries(options.sections ?? {})
      .filter(([, content]) => typeof content === "string" && content.length > 0)
      .map(([name]) => name),
    sectionSizes: Object.entries(options.sections ?? {}).filter(([, content]) => typeof content === "string" && content.length > 0).map(([name, content]) => ({name, chars: content.length})),
    skills: (options.skills ?? []).map((skill) => ({ name: skill.name, description: skill.description })),
    contextFiles: (options.contextFiles ?? []).map((file) => ({ path: file.path, chars: file.content.length })),
    toolNames: [...(options.selectedTools ?? [])],
  };
}
