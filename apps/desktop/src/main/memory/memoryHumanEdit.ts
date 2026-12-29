import { newId } from "@shared/ids";
import type { MemoryEntry, MemoryEntryKind } from "@shared/hostBridge";

/**
 * What a person did to their entries when they edited the managed zone of `MEMORY.md` and saved.
 * Pure: reads the zone as saved and the ledger, and says which entries were removed and which
 * lines were typed in. Everything is decided from the text; nothing is written here.
 */

const KIND_HEADINGS: Readonly<Record<string, MemoryEntryKind>> = {
  偏好: "preference",
  规则: "rule",
  事实: "fact",
  做法: "workflow",
  联系人: "contact",
};

/** How an entry appears on its line in the managed zone. */
export function entryLine(entry: MemoryEntry): string {
  return entry.scope === "global" ? `- ${entry.content}` : `- [${entry.scope}] ${entry.content}`;
}

export interface HumanZoneReconciliation {
  /** Active entries whose line is gone from the zone. */
  readonly retired: ReadonlyMap<string, MemoryEntry>;
  /** Entries for lines in the zone that no entry accounts for. */
  readonly added: readonly MemoryEntry[];
  /** Typed lines too long to be one entry: the save is refused rather than dropping them. */
  readonly tooLong: readonly string[];
}

export function reconcileManagedZone(
  entries: readonly MemoryEntry[],
  zoneText: string,
  maxEntryChars: number,
  now: string,
): HumanZoneReconciliation {
  const retired = new Map<string, MemoryEntry>();
  const lines = zoneText.split("\n").map((line) => line.trim());
  const present = new Set(lines);
  for (const entry of entries) {
    if (entry.status !== "active" || entry.archived) continue;
    if (!present.has(entryLine(entry))) retired.set(entry.id, { ...entry, status: "retracted", updatedAt: now, reason: "在记忆页删除" });
  }

  // The kind of a typed line is the heading it sits under; its scope is in brackets, or global.
    // Only entries still standing account for a line; one retired just now does not, or changing a
  // line's scope alone would make the entry vanish.
  const known = new Set(
    entries.filter((entry) => entry.status === "active" && !retired.has(entry.id)).map((entry) => entry.content),
  );
  const added: MemoryEntry[] = [];
  const tooLong: string[] = [];
  let kind: MemoryEntryKind = "rule";
  for (const line of lines) {
    const heading = /^##+\s*(.+)$/.exec(line)?.[1]?.trim();
    if (heading) {
      kind = KIND_HEADINGS[heading] ?? kind;
      continue;
    }
    const parsed = /^- (?:\[([^\]]+)\] )?(.+)$/.exec(line);
    const text = parsed?.[2]?.trim();
    if (!text || known.has(text)) continue;
    if (text.length > maxEntryChars) {
      tooLong.push(text);
      continue;
    }
    added.push({
      id: newId("mem"),
      kind,
      content: text,
      scope: parsed?.[1]?.trim() || "global",
      source: "explicit_user",
      status: "active",
      reason: "在记忆页手动添加",
      evidenceThreadId: "",
      evidenceCount: 1,
      createdAt: now,
      updatedAt: now,
    });
  }
  return { retired, added, tooLong };
}
