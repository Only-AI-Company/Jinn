import type { MemoryEntry, MemoryEntryKind } from "@shared/hostBridge";

/**
 * How memory entries are judged against each other: pure functions over the ledger, used by
 * `MemoryService` to decide what conflicts, what is ripe, and what moves out of the main view.
 * No vectors and no model call: the same input always gives the same verdict.
 */

const KIND_LABELS: Readonly<Record<string, string>> = {
  rule: "规则",
  preference: "偏好",
  workflow: "做法",
  fact: "事实",
  contact: "联系人",
};

/** Higher number means higher retention priority in MEMORY.md; lowest priority archives first. */
const RETENTION_PRIORITY: Readonly<Record<string, number>> = {
  contact: 0,
  fact: 1,
  workflow: 2,
  preference: 3,
  rule: 4,
};

const KNOWN_KIND_ORDER: readonly string[] = Object.keys(KIND_LABELS);

function kindLabelOf(kind: string): string {
  return KIND_LABELS[kind] ?? kind;
}

function retentionPriorityOf(kind: string): number {
  return RETENTION_PRIORITY[kind] ?? 1;
}

function orderedKindsOf(entries: readonly MemoryEntry[]): readonly string[] {
  const extra: string[] = [];
  for (const entry of entries) {
    if (!KNOWN_KIND_ORDER.includes(entry.kind) && !extra.includes(entry.kind)) {
      extra.push(entry.kind);
    }
  }
  return [...KNOWN_KIND_ORDER, ...extra];
}

function updatedTimestampMs(iso: string): number {
  const parsed = Date.parse(iso);
  return Number.isFinite(parsed) ? parsed : 0;
}

/** Lower-case, without punctuation or spaces: the shape two statements share when they say the same thing. */
function normalize(text: string): string {
  return text.toLowerCase().replace(/[\s\p{P}\p{S}]+/gu, "");
}

/**
 * Whether two statements of one kind and scope say the same thing. Deliberately narrow: the same
 * text, or one containing the other. Whether a new rule contradicts an old one is not something
 * this can tell — "回复用中文" and "回复要简短" open the same way and are both worth keeping — so
 * replacing an entry is named explicitly (`supersedesId`), never guessed from a resemblance.
 */
export function sameSubject(a: string, b: string): boolean {
  const left = normalize(a);
  const right = normalize(b);
  return left === right || (left.length >= 6 && right.length >= 6 && (left.includes(right) || right.includes(left)));
}

export function conflictsWith(entry: MemoryEntry, others: readonly MemoryEntry[]): MemoryEntry | undefined {
  return others.find(
    (other) =>
      other.id !== entry.id &&
      other.kind === entry.kind &&
      other.scope === entry.scope &&
      (other.status === "active" || other.status === "candidate") &&
      sameSubject(other.content, entry.content),
  );
}

/**
 * The candidates old enough to be taken in: observed in at least two runs, and saying nothing
 * that an active entry already says. Something that came in with outside material is never taken
 * in this way — reading a page twice must not make its text a rule — only the person can adopt it.
 */
export function promotable(candidates: readonly MemoryEntry[], active: readonly MemoryEntry[]): readonly MemoryEntry[] {
  return candidates.filter(
    (candidate) => candidate.source === "inferred" && (candidate.kind === "fact" || candidate.kind === "preference") &&
      candidate.evidenceCount >= 2 && !conflictsWith(candidate, active),
  );
}

/** Rendered `MEMORY.md` managed zone: grouped by kind, one line per active entry. */
export function renderActive(active: readonly MemoryEntry[]): string {
  const lines: string[] = [];
  const visible = active.filter((entry) => !entry.archived);
  for (const kind of orderedKindsOf(visible)) {
    const ofKind = visible.filter((entry) => entry.kind === kind);
    if (ofKind.length === 0) continue;
    lines.push(`## ${kindLabelOf(kind)}`);
    for (const entry of ofKind) lines.push(entry.scope === "global" ? `- ${entry.content}` : `- [${entry.scope}] ${entry.content}`);
    lines.push("");
  }
  return lines.join("\n").trim();
}

/**
 * Where the system keeps what moved out of the main view. A dotfile: the notes folder is the person's,
 * and a note is listed, read and edited by its file name — a file the system rewrites on every save
 * must not be reachable as one.
 */
export const ARCHIVE_FILE_NAME = ".archive.md";
const ARCHIVE_TITLE = "# 记忆归档";
const ARCHIVE_LEAD = "从 MEMORY.md 移出的低频或长篇条目，按需读取。";

/** Whether a file is the system's archive by its opening, so an older copy can be told from a note. */
export function isSystemArchive(content: string): boolean {
  return content.startsWith(`${ARCHIVE_TITLE}\n\n${ARCHIVE_LEAD}`);
}

/**
 * The archive, rebuilt from the entries every time. When an earlier version's archive was kept
 * whole (`memoryArchiveUpgrade.ts`), it says where, so that what the person had written in that
 * one is still found.
 */
export function renderArchive(archived: readonly MemoryEntry[], preserved: string | null = null): string {
  const lines = [ARCHIVE_TITLE, "", ARCHIVE_LEAD];
  if (preserved !== null) lines.push("", `升级前的那份归档原样保留在同目录的 \`${preserved}\`，当时写在里面的内容都在。`);
  lines.push("");
  for (const kind of orderedKindsOf(archived)) {
    const ofKind = archived.filter((entry) => entry.kind === kind);
    if (ofKind.length === 0) continue;
    lines.push(`## ${kindLabelOf(kind)}`);
    for (const entry of ofKind) lines.push(`- ${entry.content}`);
    lines.push("");
  }
  return `${lines.join("\n").trim()}\n`;
}

/**
 * What moves to the archive when the main view is over its budget: lowest retention priority first
 * (`contact` < `fact` < `workflow` < `preference` < `rule`), then fewest confirmations, then oldest
 * update, then longest text as a deterministic tie-breaker. Never empties the view.
 */
export function toArchive(active: readonly MemoryEntry[], fits: (kept: readonly MemoryEntry[]) => boolean): readonly MemoryEntry[] {
  const ordered = [...active].sort(
    (a, b) =>
      retentionPriorityOf(a.kind) - retentionPriorityOf(b.kind) ||
      a.evidenceCount - b.evidenceCount ||
      updatedTimestampMs(a.updatedAt) - updatedTimestampMs(b.updatedAt) ||
      b.content.length - a.content.length,
  );
  const kept = [...active];
  const moved: MemoryEntry[] = [];
  while (kept.length > 1 && !fits(kept)) {
    const next = ordered.shift();
    if (!next) break;
    kept.splice(kept.indexOf(next), 1);
    moved.push(next);
  }
  return moved;
}
