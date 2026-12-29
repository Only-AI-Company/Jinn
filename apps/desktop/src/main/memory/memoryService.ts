import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { newId } from "@shared/ids";
import type { JinnHostBridge, MemoryChangeReceipt, MemoryEntry, MemoryEntryKind, MemoryMainView, MemoryVersion } from "@shared/hostBridge";
import type { TurnTrustRegistry } from "../pi/turnTrust";
import { DEFAULT_MEMORY_MD, estimateApproxTokens } from "../storage/configDefaults";
import { writeTextFileAtomic } from "../storage/atomicJsonStore";
import { reconcileManagedZone } from "./memoryHumanEdit";
import { preserveLegacyArchive } from "./memoryArchiveUpgrade";
import {
  ARCHIVE_FILE_NAME,
  conflictsWith,
  promotable,
  renderActive,
  renderArchive,
  toArchive,
} from "./memoryConsolidator";
import { handwrittenZone, managedZone, MANAGED_END, MANAGED_START, MemoryStore, type MemoryLedger } from "./memoryStore";

/**
 * The only writer of the memory. Everything the model, the interface or a consolidation does to
 * memory goes through here, one change at a time, each leaving a kept version and a receipt.
 *
 * Admission has three ways in. A run the person started, with nothing untrusted in it, may add an
 * active entry. A run carrying untrusted material may not, unless the person's own words ask for
 * a rule: what the model asks for then is kept as a candidate. Anything merely inferred is a
 * candidate too, and one becomes active when it has been seen again or the person adopts it.
 */

const MAX_ENTRY_CHARS = 1000;
const MEMORY_TOKEN_BUDGET = 2500;
const KINDS: readonly MemoryEntryKind[] = ["preference", "rule", "fact", "workflow", "contact"];

export interface RecordMemoryInput {
  readonly sessionId: string;
  readonly threadId: string;
  readonly kind: MemoryEntryKind;
  readonly content: string;
  readonly scope?: string;
  readonly reason?: string;
  readonly quote?: string;
  /** The active entry this one replaces. Named, not guessed: the old one is kept as superseded. */
  readonly supersedesId?: string;
}

export class MemoryService {
  private readonly store: MemoryStore;
  private readonly paths: { readonly mainMemoryFile: string; readonly memoryDir: string };
  /** One change at a time: a second call waits for the first to finish writing. */
  private writing: Promise<unknown> = Promise.resolve();
  private readonly listeners = new Set<(receipt: MemoryChangeReceipt) => void>();
  private readonly syncListeners = new Set<(receipt: MemoryChangeReceipt) => void>();
  /** The copy of an earlier version's archive that was kept whole, once there is one. */
  private preservedArchive: string | null = null;
  /**
   * Set by an authorized external long-term learning engine (through the generic host bridge):
   * ordinary observations are then learned there, not duplicated as local candidates. Explicit
   * user memories, retractions, versions and existing candidates still work as before.
   */
  private ordinaryLearningDelegated = false;

  constructor(
    paths: { readonly mainMemoryFile: string; readonly memoryDir: string },
    private readonly trust: TurnTrustRegistry,
  ) {
    this.paths = paths;
    this.store = new MemoryStore(paths);
  }

  /** Called after each change that was applied, with its receipt. */
  onChanged(listener: (receipt: MemoryChangeReceipt) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  /**
   * Called after each applied memory change or UI-side retraction/undo, for authorized external
   * memory engines to keep stale rules cleaned up or invalidated without host-vendor coupling.
   */
  onSyncChanged(listener: (receipt: MemoryChangeReceipt) => void): () => void {
    this.syncListeners.add(listener);
    return () => this.syncListeners.delete(listener);
  }

  /** Notifies external sync listeners when entries were removed outside record/retract/reviseFromUi. */
  notifyExternalInvalidation(input: {
    readonly threadId?: string;
    readonly reason: string;
    readonly retracted: readonly MemoryEntry[];
  }): void {
    if (input.retracted.length === 0) return;
    this.notifySync({
      changeId: newId("chg"),
      threadId: input.threadId ?? "",
      target: "memory",
      mode: "applied",
      reason: input.reason,
      added: [],
      superseded: [],
      retracted: input.retracted,
      previousVersionId: this.store.currentVersionId(),
    });
  }

  /** Whether ordinary observation candidates are delegated to an external learning engine. */
  setOrdinaryLearningDelegated(delegated: boolean): void {
    this.ordinaryLearningDelegated = delegated;
  }

  isOrdinaryLearningDelegated(): boolean {
    return this.ordinaryLearningDelegated;
  }

  view(): MemoryMainView {
    const content = this.store.readMemoryMd();
    const ledger = this.store.readLedger();
    return {
      content,
      handwrittenContent: handwrittenZone(content),
      approxTokens: estimateApproxTokens(content),
      versions: this.store.listVersions(),
      candidates: ledger.entries.filter((entry) => entry.status === "candidate"),
    };
  }

  activeEntries(): readonly MemoryEntry[] {
    // Archived entries live in `.archive.md`, not in MEMORY.md — so they are never assembled into
    // a prompt (memoryConsolidator renders with `!entry.archived`). Returning them here made the
    // session detail label archived items as "已纳入本轮" (review round 3 #2).
    return this.store.readLedger().entries.filter((entry) => entry.status === "active" && entry.archived !== true);
  }

  /** One synchronous read for the prompt and its evidence. External edits or a damaged ledger
   * may make the managed text disagree with the index: keep the text, but do not claim ids. */
  readPromptMemory(): Awaited<ReturnType<JinnHostBridge["memory"]["readMainMemory"]>> {
    const raw = this.store.readMemoryMd();
    const content = raw.trim() === DEFAULT_MEMORY_MD.trim() ? "" : raw;
    const allActive = this.store.readLedger().entries.filter((entry) => entry.status === "active");
    const active = allActive.filter((entry) => entry.archived !== true);
    const verified = !this.store.isUnreadable() &&
      managedZone(content).trim() === managedZone(this.rendered(content, allActive)).trim();
    const promptEntryIds = !content.trim() ? [] : verified ? active.map((entry) => entry.id) : undefined;
    return { content, approxTokens: content ? estimateApproxTokens(content) : 0, active, promptEntryIds };
  }

  record(input: RecordMemoryInput): Promise<MemoryChangeReceipt> {
    return this.serialize(() => this.recordNow(input));
  }

  retract(input: {
    readonly sessionId: string;
    readonly threadId: string;
    readonly entryId: string;
    readonly reason: string;
  }): Promise<MemoryChangeReceipt | null> {
    return this.serialize(() => this.retractNow(input));
  }

  /** Owner's direct UI decision, with stale-content protection and a kept version.
   * This is not exposed as a model tool and never confers operation permissions. */
  reviseFromUi(input: { entryId: string; expectedContent: string; expectedStatus: "active" | "candidate"; replacement?: string }): Promise<MemoryChangeReceipt> {
    return this.serialize(() => {
      this.guard();
      const ledger = this.store.readLedger();
      const entry = ledger.entries.find(item => item.id === input.entryId);
      if (!entry || entry.content !== input.expectedContent || entry.status !== input.expectedStatus) {
        throw new Error("记忆已发生变化。请刷新后再操作。");
      }
      const now = new Date().toISOString();
      const replacement = input.replacement?.trim();
      if (input.replacement !== undefined && (entry.status !== "active" || !replacement || replacement.length > MAX_ENTRY_CHARS)) {
        throw new Error(`请填写有效的记忆内容（最多 ${MAX_ENTRY_CHARS} 字符）。`);
      }
      if (replacement === entry.content) throw new Error("内容没有变化。");
      const next: MemoryEntry | undefined = replacement ? {
        ...entry, id: newId("mem"), content: replacement,
        status: "active", source: "explicit_user", reason: "在记忆页更正", evidenceThreadId: "",
        evidenceQuote: undefined, evidenceCount: 1, evidenceRunIds: [], supersedesId: entry.id,
        archived: false, createdAt: now, updatedAt: now,
      } : undefined;
      const reason = next ? "在记忆页更正" : entry.status === "candidate" ? "不采纳观察记录" : "撤回生效记忆";
      const old: MemoryEntry = { ...entry, status: next ? "superseded" : "retracted", updatedAt: now };
      const receipt = this.apply(ledger, next ? [old, next] : [old], {
        changeId: newId("chg"), threadId: "", mode: "applied", reason,
        added: next ? [next] : [], superseded: next ? [{ oldEntry: entry, newEntry: next }] : [],
        retracted: next ? [] : [entry],
      }, true);
      this.notify(receipt);
      return receipt;
    });
  }

  /** The person takes a candidate as their own memory. */
  adopt(entryId: string, threadId: string, supersedesId?: string): Promise<MemoryChangeReceipt | null> {
    return this.serialize(() => this.adoptNow(entryId, threadId, supersedesId));
  }

  /** Promotes what has been seen enough times; one receipt per promotion. */
  consolidate(): Promise<readonly MemoryChangeReceipt[]> {
    return this.serialize(() => this.consolidateNow());
  }

  /** The person saves `MEMORY.md` as they edited it, managed zone and all: serialized & kept as a version. */
  saveHuman(content: string, reason: string): Promise<MemoryVersion> {
    return this.serialize(() => {
      this.guard();
      return this.saveHumanNow(content, reason);
    });
  }

  /** Puts a kept version back as a new version. Null when that version is no longer kept. Serialized with all other writers; deliberately skips `guard()` so a corrupted ledger can still be restored. */
  restore(versionId: string, reason: string): Promise<MemoryVersion | null> {
    return this.serialize(() => this.restoreNow(versionId, reason));
  }

  private restoreNow(versionId: string, reason: string): MemoryVersion | null {
    const applied = this.store.applyVersion(versionId);
    if (!applied) return null;
    const archivedEntries = applied.ledger.entries.filter((entry) => entry.status === "active" && entry.archived);
    writeTextFileAtomic(this.archiveFile(), renderArchive(archivedEntries, this.preservedArchive));
    return this.store.keepVersion({
      at: new Date().toISOString(),
      reason: `恢复自 ${versionId}：${reason}`,
      previousVersionId: this.store.currentVersionId(),
      // The content now is that older version's; what came before it is that version's own predecessor.
      priorContentVersionId: applied.version.priorContentVersionId,
      ledger: applied.ledger,
      memoryMd: applied.memoryMd,
    });
  }

  /** Undoes one change: the memory goes back to the version before it. */
  undo(receipt: MemoryChangeReceipt): Promise<MemoryVersion | null> {
    if (!receipt.previousVersionId) return Promise.resolve(null);
    return this.restore(receipt.previousVersionId, `撤销：${receipt.reason}`);
  }

  private serialize<T>(work: () => Promise<T> | T): Promise<T> {
    const result = this.writing.then(work, work);
    this.writing = result.catch(() => undefined);
    return result;
  }

  private recordNow(input: RecordMemoryInput): MemoryChangeReceipt {
    this.guard();
    const content = input.content.trim();
    if (!content) throw new Error("记忆内容是空的，没有记住任何东西。");
    if (content.length > MAX_ENTRY_CHARS) {
      throw new Error(
        `这条记忆有 ${content.length} 个字符，超过了 ${MAX_ENTRY_CHARS} 的上限：请拆成几条各说一件事的短记忆，或写进主题笔记。没有记住任何东西。`,
      );
    }
    if (!KINDS.includes(input.kind)) throw new Error(`记忆类型「${input.kind}」不存在，没有记住任何东西。`);

    const explicit = this.trust.isExplicit(input.sessionId);
    const runId = this.trust.runId(input.sessionId) ?? randomUUID();
    const source = explicit ? "explicit_user" : this.trust.isUntrustedRun(input.sessionId) ? "external_untrusted" : "inferred";
    const ledger = this.store.readLedger();
    const now = new Date().toISOString();
    const fresh: MemoryEntry = {
      id: newId("mem"),
      kind: input.kind,
      content,
      scope: input.scope?.trim() || "global",
      source,
      status: explicit ? "active" : "candidate",
      reason: input.reason?.trim() || (explicit ? "你要求记住" : "对话中观察到，待确认"),
      evidenceThreadId: input.threadId,
      evidenceQuote: input.quote?.trim() || undefined,
      evidenceCount: 1,
      evidenceRunIds: [runId],
      createdAt: now,
      updatedAt: now,
    };
    const changeId = newId("chg");
    const live = ledger.entries.filter((other) => other.status === "active" || other.status === "candidate");

    if (!explicit) {
      // Non-interactive runs (rhythm, inbox, worker) or owner-denied turns never mutate MEMORY.md directly
      // and are never silently dropped (`deferred_external` removed): they stay recorded as candidates.
      const dismissed = ledger.entries.find(entry => entry.status === "retracted" &&
        entry.kind === fresh.kind && entry.scope === fresh.scope && entry.content === fresh.content);
      if (dismissed) return { changeId, threadId: input.threadId, target: "memory", mode: "candidate_queued",
        reason: "这条观察已被撤回，不重复提交", added: [], superseded: [], retracted: [],
        previousVersionId: this.store.currentVersionId() };
      const seen = conflictsWith(fresh, live.filter((other) => other.status === "candidate"));
      if (seen) {
        const runs = seen.evidenceRunIds ?? [];
        const again: MemoryEntry = runs.includes(runId)
          ? { ...seen, updatedAt: now }
          : {
              ...seen,
              source: seen.source === "external_untrusted" || source === "external_untrusted" ? "external_untrusted" : "inferred",
              evidenceCount: seen.evidenceCount + 1,
              evidenceRunIds: [...runs, runId],
              evidenceThreadId: input.threadId,
              updatedAt: now,
            };
        return this.apply(ledger, [again], { changeId, threadId: input.threadId, mode: "candidate_queued", reason: again.reason, added: [again], superseded: [], retracted: [] }, false);
      }
      return this.apply(ledger, [fresh], { changeId, threadId: input.threadId, mode: "candidate_queued", reason: fresh.reason, added: [fresh], superseded: [], retracted: [] }, false);
    }

    // What it replaces is named. A stray id replaces nothing rather than failing the whole request.
    const named = input.supersedesId ? live.find((item) => item.id === input.supersedesId) : undefined;
    const conflict = named?.status === "active" ? named : undefined;
    // Asked for again with nothing named: the entry already saying it is confirmed, not duplicated.
    const existing = conflict ? undefined : conflictsWith(fresh, live.filter((other) => other.status === "active"));
    if (existing) {
      const again: MemoryEntry = { ...existing, evidenceCount: existing.evidenceCount + 1, evidenceRunIds: [...(existing.evidenceRunIds ?? []), runId], updatedAt: now };
      const receipt = this.apply(
        ledger,
        [again],
        { changeId, threadId: input.threadId, mode: "applied", reason: "这条已经记着，再确认了一次", added: [], superseded: [], retracted: [] },
        true,
      );
      this.notify(receipt);
      return receipt;
    }
    const superseded = conflict ? [{ ...conflict, status: "superseded" as const, updatedAt: now }] : [];
    const added: MemoryEntry = conflict ? { ...fresh, supersedesId: conflict.id } : fresh;
    const receipt = this.apply(
      ledger,
      [...superseded, added],
      {
        changeId,
        threadId: input.threadId,
        mode: "applied",
        reason: added.reason,
        added: [added],
        superseded: conflict ? [{ oldEntry: conflict, newEntry: added }] : [],
        retracted: [],
      },
      true,
    );
    this.notify(receipt);
    return receipt;
  }

  private retractNow(input: { sessionId: string; threadId: string; entryId: string; reason: string }): MemoryChangeReceipt | null {
    this.guard();
    // Forgetting is a change like any other: only the person's own run may do it, accepting natural
    // forgetting/deletion phrasing even after outside material entered the conversation.
    if (!this.trust.isExplicitRetract(input.sessionId)) {
      throw new Error(
        "忘掉一条记忆要你本人在这个对话里明确要求：这一轮读到了外部内容，或不是你发起的，所以什么都没删。已有记忆保持不变；需要删除时，请直接说「忘掉……」「删除这条记忆」，或到「记忆」页操作。",
      );
    }
    const ledger = this.store.readLedger();
    const entry = ledger.entries.find((item) => item.id === input.entryId);
    if (!entry || entry.status === "retracted") return null;
    const now = new Date().toISOString();
    const retracted: MemoryEntry = { ...entry, status: "retracted", updatedAt: now };
    const receipt = this.apply(
      ledger,
      [retracted],
      {
        changeId: newId("chg"),
        threadId: input.threadId,
        mode: "applied",
        reason: input.reason.trim() || "你要求忘掉",
        added: [],
        superseded: [],
        retracted: [entry],
      },
      true,
    );
    this.notify(receipt);
    return receipt;
  }

  private adoptNow(entryId: string, threadId: string, supersedesId: string | undefined): MemoryChangeReceipt | null {
    this.guard();
    const ledger = this.store.readLedger();
    const candidate = ledger.entries.find((item) => item.id === entryId);
    if (!candidate || candidate.status !== "candidate") return null;
    const now = new Date().toISOString();
    const active = ledger.entries.filter((other) => other.status === "active");
    // Only what the person named is replaced; a likeness replaces nothing.
    const conflict = supersedesId ? active.find((entry) => entry.id === supersedesId) : undefined;
    const superseded = conflict ? [{ ...conflict, status: "superseded" as const, updatedAt: now }] : [];
    const adopted: MemoryEntry = {
      ...candidate,
      status: "active",
      source: "explicit_user",
      reason: "你在记忆页采纳",
      evidenceThreadId: threadId || candidate.evidenceThreadId,
      updatedAt: now,
      ...(conflict ? { supersedesId: conflict.id } : {}),
    };
    const receipt = this.apply(
      ledger,
      [...superseded, adopted],
      {
        changeId: newId("chg"),
        threadId,
        mode: "applied",
        reason: adopted.reason,
        added: [adopted],
        superseded: conflict ? [{ oldEntry: conflict, newEntry: adopted }] : [],
        retracted: [],
      },
      true,
    );
    this.notify(receipt);
    return receipt;
  }

  private consolidateNow(): readonly MemoryChangeReceipt[] {
    this.guard();
    const receipts: MemoryChangeReceipt[] = [];
    // One at a time, each against the ledger as the promotion before it left it.
    while (true) {
      const ledger = this.store.readLedger();
      const candidate = promotable(
        ledger.entries.filter((entry) => entry.status === "candidate"),
        ledger.entries.filter((entry) => entry.status === "active"),
      )[0];
      if (!candidate) break;
      const promoted: MemoryEntry = {
        ...candidate,
        status: "active",
        reason: `在 ${candidate.evidenceCount} 次对话里都出现，已记入`,
        updatedAt: new Date().toISOString(),
      };
      receipts.push(
        this.apply(
          ledger,
          [promoted],
          {
            changeId: newId("chg"),
            threadId: candidate.evidenceThreadId,
            mode: "applied",
            reason: promoted.reason,
            added: [promoted],
            superseded: [],
            retracted: [],
          },
          true,
        ),
      );
    }
    for (const receipt of receipts) this.notify(receipt);
    return receipts;
  }

  /**
   * Writes changed entries, renders the main view (archiving what does not fit) and keeps a version.
   * A candidate change alters the ledger only: nothing in `MEMORY.md` moves until something is active.
   */
  private apply(
    ledger: MemoryLedger,
    changed: readonly MemoryEntry[],
    receipt: Omit<MemoryChangeReceipt, "target" | "previousVersionId"> & { readonly threadId: string },
    renders: boolean,
  ): MemoryChangeReceipt {
    const entries = ledger.entries.map((entry) => changed.find((next) => next.id === entry.id) ?? entry);
    for (const next of changed) if (!entries.some((entry) => entry.id === next.id)) entries.push(next);
    const nextLedger: MemoryLedger = { entries };
    if (!renders) {
      this.store.writeLedger(nextLedger.entries);
      return { ...receipt, target: "memory", previousVersionId: this.store.currentVersionId() };
    }
    const version = this.commit(nextLedger, undefined, receipt.reason);
    return { ...receipt, target: "memory", previousVersionId: version.previousVersionId };
  }

  /** Nothing is written over a ledger that could not be read; a kept version puts it right. */
  private guard(): void {
    this.store.readLedger();
    if (this.store.isUnreadable()) {
      throw new Error(
        "记忆条目文件（memory/entries.json）读不出来。为避免把原有记忆冲掉，记忆暂时不能改动；现有内容没有被动。请到「记忆」页从历史版本恢复一个，或到数据目录查看备份文件。",
      );
    }
  }

  /**
   * The person edits `MEMORY.md` and saves. Outside the managed zone their text stands as written.
   * Inside it they are editing their entries: a line removed retires its entry, a line typed in
   * becomes one. The entries and the file stay one memory, and a later write does not bring
   * back what they deleted.
   */
  private saveHumanNow(content: string, reason: string): MemoryVersion {
    const ledger = this.store.readLedger();
    const edit = reconcileManagedZone(ledger.entries, managedZone(content), MAX_ENTRY_CHARS, new Date().toISOString());
    if (edit.tooLong.length > 0) {
      throw new Error(
        `有 ${edit.tooLong.length} 行超过了一条记忆 ${MAX_ENTRY_CHARS} 个字符的上限，这次保存没有生效；文件里还是上一次保存的内容。请把长内容移到手写区或主题笔记里，条目一行只写一件事，然后再保存。`,
      );
    }
    const next: MemoryLedger = { entries: [...ledger.entries.map((entry) => edit.retired.get(entry.id) ?? entry), ...edit.added] };
    // Nothing typed in: the file is the person's as they left it, not re-rendered.
    const version = edit.added.length === 0
      ? this.commit(next, content, reason)
      : this.commit(next, undefined, reason, content);
    if (edit.retired.size > 0) {
      const retiredEntries = ledger.entries.filter((entry) => edit.retired.has(entry.id));
      this.notifyExternalInvalidation({ reason, retracted: retiredEntries });
    }
    return version;
  }

  /** Keeps the ledger and the main view as one version. `memoryMd` undefined means render it. */
  private commit(ledger: MemoryLedger, memoryMd: string | undefined, reason: string, currentText?: string): MemoryVersion {
    const previousVersionId = this.baseline();
    const active = ledger.entries.filter((entry) => entry.status === "active");
    let content = memoryMd;
    if (content === undefined) {
      const current = currentText ?? this.store.readMemoryMd();
      const unarchived = active.filter((entry) => entry.archived !== true);
      const alreadyArchived = active.filter((entry) => entry.archived === true);
      const fits = (kept: readonly MemoryEntry[]) =>
        estimateApproxTokens(this.rendered(current, [...kept, ...alreadyArchived])) <= MEMORY_TOKEN_BUDGET;
      const moving = new Set(toArchive(unarchived, fits).map((entry) => entry.id));
      const settled = ledger.entries.map((entry) =>
        entry.status === "active" ? { ...entry, archived: moving.has(entry.id) || entry.archived === true } : entry,
      );
      const settledActive = settled.filter((entry) => entry.status === "active");
      content = this.rendered(current, settledActive);
      writeTextFileAtomic(this.archiveFile(), renderArchive(settledActive.filter((entry) => entry.archived), this.preservedArchive));
      this.store.writeLedger(settled);
    } else {
      this.store.writeLedger(ledger.entries);
    }
    this.store.writeMemoryMd(content);
    return this.store.keepVersion({
      at: new Date().toISOString(),
      reason,
      previousVersionId,
      priorContentVersionId: previousVersionId,
      ledger: this.store.readLedger(),
      memoryMd: content,
    });
  }

  private rendered(current: string, active: readonly MemoryEntry[]): string {
    const handwritten = handwrittenZone(current);
    const managed = renderActive(active);
    const archived = active.filter((entry) => entry.archived).length;
    const index = archived > 0 ? `\n\n（另有 ${archived} 条已归档，见 memory/${ARCHIVE_FILE_NAME}）` : "";
    const block = managed || archived > 0 ? `${managed}${index}` : "";
    return `${MANAGED_START}\n${block}\n${MANAGED_END}\n\n${handwritten}\n`;
  }

  /**
   * The system archive, outside the notes and their names. A version before this one wrote it as
   * `archive.md`, where it was listed as a note and could replace one. That copy is kept whole
   * first (`memoryArchiveUpgrade.ts`) and only then taken out of the notes — and only when it
   * opens as the system's own: a note the person wrote under that name stays.
   */
  private archiveFile(): string {
    this.preservedArchive = preserveLegacyArchive(this.paths.memoryDir);
    return join(this.paths.memoryDir, ARCHIVE_FILE_NAME);
  }

  /** The first change on a memory that has no versions yet keeps what is there as version one. */
  private baseline(): string | null {
    const current = this.store.currentVersionId();
    if (current) return current;
    const ledger = this.store.readLedger();
    return this.store.keepVersion({
      at: new Date().toISOString(),
      reason: "开始记录版本时的内容",
      previousVersionId: null,
      priorContentVersionId: null,
      ledger,
      memoryMd: this.store.readMemoryMd(),
    }).versionId;
  }

  private notify(receipt: MemoryChangeReceipt): void {
    for (const listener of this.listeners) listener(receipt);
    this.notifySync(receipt);
  }

  private notifySync(receipt: MemoryChangeReceipt): void {
    for (const listener of this.syncListeners) {
      try {
        listener(receipt);
      } catch (error) {
        console.warn(`[Jinn Memory] sync listener failed: ${String(error)}`);
      }
    }
  }
}
