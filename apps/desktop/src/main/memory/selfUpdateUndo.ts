import type { SelfUpdateView } from "@shared/hostBridge";
import type { PersonaService } from "./personaService";

/** A kept version of the memory, as undo walks them. */
export interface UndoableVersion {
  readonly versionId: string;
  /** The version that was newest when this one was written. */
  readonly previousVersionId: string | null;
  /** The version whose content this one follows; for a restore, the one before the version restored. */
  readonly priorContentVersionId: string | null;
}

/** What a change to the memory can do, as undo needs it. */
export interface UndoableMemory {
  view(): { readonly versions: readonly UndoableVersion[] };
  restore(versionId: string, reason: string): unknown;
}

const NO_VERSION_LEFT = "撤销没有成功：这次改动之前的版本已经不在保留的范围里，记忆和人设都没有改动。可以到「记忆」页从历史版本里挑一个恢复。";

/**
 * Puts back what a change replaced, by the card of it, and says how the card now stands. Null when
 * there is no way back.
 *
 * Only a change that is still the last thing to have shaped the memory can be undone this way: an
 * earlier one is put back whole, which would take every later change with it. That is refused, with
 * the memory page as the way to content as it was then.
 *
 * A restore counts for what it stepped back to: after B is undone on top of A, A can be undone too.
 */
export async function undoSelfUpdate(
  memory: UndoableMemory,
  persona: Pick<PersonaService, "undo">,
  update: SelfUpdateView,
): Promise<SelfUpdateView | null> {
  if (!update.previousVersionId) return null;
  if (update.target === "boss_persona") return persona.undo(update);
  if (!isLastChange(memory.view().versions, update.previousVersionId)) {
    throw new Error("这条不是最近的一次记忆改动，撤销它会把后面的改动一起抹掉，所以没有执行。现有记忆没有改动；想回到那时的内容，可以到「记忆」页的历史版本里恢复。");
  }
  return (await memory.restore(update.previousVersionId, `撤销：${update.reason}`)) ? { ...update, status: "undone", previousVersionId: null } : null;
}

/**
 * The newest version was written either straight after the card's change (its `previousVersionId` is
 * the card's earlier version) or by a restore over later changes — and a restore's
 * `priorContentVersionId` is the version before the one it stepped back to, which is the card's.
 */
function isLastChange(versions: readonly UndoableVersion[], previousVersionId: string): boolean {
  const newest = versions[0];
  return newest?.previousVersionId === previousVersionId || newest?.priorContentVersionId === previousVersionId;
}

export { NO_VERSION_LEFT };
