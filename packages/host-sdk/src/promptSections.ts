/** The part of Pi's `before_agent_start` event this writes to: the options the session's system prompt is built from. */
export interface PromptSectionTarget {
  readonly systemPromptOptions: { readonly sections: Record<string, string>; readonly forceSystemPrompt?: string };
}

/**
 * Puts a piece of context into the session's system prompt as a section of its own.
 *
 * The host owns the prompt as a whole. A package that returns `systemPrompt` from the hook replaces all of
 * it with whatever `event.systemPrompt` held when its handler ran, so what the model reads would depend on
 * the order extensions happen to load in. A section does not: it sits under its own name wherever it is
 * added from. An empty `text` takes the section out again.
 */
// Pi passes the same normalized sections object to each hook in a turn. A non-enumerable
// symbol survives separately bundled extensions, but is not a prompt section or persisted state.
const SECTION_EVIDENCE = Symbol.for("jinn.v2.promptSectionEvidence");
type SectionEvidence = { readonly text: string; readonly sourceIds: readonly string[] };
type EvidenceSections = Record<string, string> & { [SECTION_EVIDENCE]?: Map<string, SectionEvidence> };

export function contributePromptSection(event: PromptSectionTarget, name: string, text: string, sourceIds?: readonly string[]): void {
  const sections: EvidenceSections = event.systemPromptOptions.sections;
  sections[name] = text;
  if (!text || sourceIds === undefined) {
    sections[SECTION_EVIDENCE]?.delete(name);
    return;
  }
  if (!sections[SECTION_EVIDENCE]) {
    Object.defineProperty(sections, SECTION_EVIDENCE, { value: new Map<string, SectionEvidence>() });
  }
  sections[SECTION_EVIDENCE]?.set(name, { text, sourceIds: [...sourceIds] });
}

/** Undefined means unverified; an empty list means this section contributed no sources.
 * Never infer ids from a later read or from a section whose text another hook replaced. */
export function readPromptSectionSourceIds(event: PromptSectionTarget, name: string): readonly string[] | undefined {
  const { sections, forceSystemPrompt } = event.systemPromptOptions;
  if (forceSystemPrompt !== undefined) return undefined;
  if (!sections[name]) return [];
  const evidence = (sections as EvidenceSections)[SECTION_EVIDENCE]?.get(name);
  return evidence?.text === sections[name] ? evidence.sourceIds : undefined;
}
