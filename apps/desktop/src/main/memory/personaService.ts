import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { idToken, newId } from "@shared/ids";
import type { SelfUpdateView } from "@shared/hostBridge";
import type { ConfigStore } from "../storage/configStore";
import { writeJsonFileSync } from "../storage/atomicJsonStore";
import type { TurnTrustRegistry } from "../pi/turnTrust";
import { diffLines } from "./selfUpdateCards";

/**
 * Changes to a partner's prompt — the boss persona above all — with the person watching.
 *
 * A change asked for in the person's own words is written at once: the old prompt is kept as a
 * version under `partners/.history/`, the card in the conversation shows what changed and why,
 * and one click puts the previous version back. A change the model asks for in a run that is not
 * the person's own — it read a page, it was not the person who started it — is not written at
 * all: it waits as a proposal under `partners/.proposals/` until the person applies or drops it.
 */

const MAX_KEPT_VERSIONS = 20;
/** How many lines each way the card spells out; the rest are counted. */
const CARD_LINES = 6;

interface Proposal {
  readonly changeId: string;
  readonly partnerId: string;
  readonly content: string;
  readonly reason: string;
  readonly at: string;
}

export interface PersonaPromptInput {
  readonly partnerId: string;
  readonly content: string;
  readonly reason: string;
  /** The run asking for the change. Absent when the person edits in the partners page. */
  readonly sessionId?: string;
}

export class PersonaService {
  private readonly historyDir: string;
  private readonly proposalsDir: string;

  constructor(
    private readonly configStore: ConfigStore,
    private readonly trust: TurnTrustRegistry,
  ) {
    this.historyDir = join(configStore.getPaths().homeDir, "partners", ".history");
    this.proposalsDir = join(configStore.getPaths().homeDir, "partners", ".proposals");
  }

  /**
   * A prompt changed for an existing partner from a run. Without a reason the model is refused: the
   * card in the conversation has nothing to say, and the person cannot judge the change.
   */
  async changePromptFromRun(input: { partnerId: string; promptMarkdown: string; options: { sessionId?: string; reason?: string } }): Promise<SelfUpdateView | null> {
    const reason = input.options.reason?.trim();
    if (!reason) {
      throw new Error("改动人设时要写明原因（reason，一句话）：你会在对话里看到这张卡片。这次没有改动任何东西。");
    }
    return this.changePrompt({ partnerId: input.partnerId, content: input.promptMarkdown, reason, sessionId: input.options.sessionId });
  }

  /** The proposal waiting for the person, if there is one. */
  pendingProposal(changeId: string): Proposal | null {
    return this.readProposal(changeId);
  }

  async changePrompt(input: PersonaPromptInput): Promise<SelfUpdateView | null> {
    const partner = this.configStore.getPartner(input.partnerId);
    if (!partner) throw new Error(`没有 id 为「${input.partnerId}」的伙伴，人设没有改动。`);
    const before = this.configStore.readPartnerPrompt(partner);
    const content = input.content.trim();
    if (content === before.trim()) return null;
    const changeId = newId("per");
    const at = new Date().toISOString();
    // A proposal is judged by its card, so it carries every line; an applied change shows a few.
    const { added, removed } = diffLines(before, content, CARD_LINES);
    const full = diffLines(before, content, Number.MAX_SAFE_INTEGER);

    if (input.sessionId && !this.trust.isPersonsOwn(input.sessionId)) {
      this.writeProposal({ changeId, partnerId: input.partnerId, content, reason: input.reason, at });
      return { changeId, target: "boss_persona", reason: input.reason, added: full.added, removed: full.removed, status: "proposal_open", previousVersionId: null, at };
    }

    const previousVersionId = this.writePrompt(input.partnerId, before, content);
    return {
      changeId,
      target: "boss_persona",
      reason: input.reason,
      added,
      removed,
      status: "applied",
      previousVersionId,
      at,
    };
  }

  /** The person's word on a proposal: applied as a version of its own, or dropped for good. */
  async decideProposal(changeId: string, apply: boolean): Promise<SelfUpdateView | null> {
    const proposal = this.readProposal(changeId);
    if (!proposal) return null;
    const partner = this.configStore.getPartner(proposal.partnerId);
    if (!partner || !apply) {
      rmSync(this.proposalFile(changeId), { force: true });
      return { ...this.viewOf(proposal), status: "proposal_discarded", previousVersionId: null };
    }
    // What changed is read before the write: after it, the prompt already is the proposal.
    const view = this.viewOf(proposal);
    const before = this.configStore.readPartnerPrompt(partner);
    const previousVersionId = this.writePrompt(proposal.partnerId, before, proposal.content);
    rmSync(this.proposalFile(changeId), { force: true });
    return { ...view, status: "applied", previousVersionId, at: new Date().toISOString() };
  }

  /** Puts the version before a change back, as a version of its own. */
  async undo(view: SelfUpdateView): Promise<SelfUpdateView | null> {
    if (!view.previousVersionId) return null;
    const kept = this.findVersionFile(view.previousVersionId);
    if (!kept) return null;
    const partnerId = this.partnerIdOf(kept);
    const partner = partnerId ? this.configStore.getPartner(partnerId) : null;
    if (!partnerId || !partner) return null;
    // Only the latest change goes back this way: an earlier one would take every later change with it,
    // and a persona has no page of versions to recover from.
    if (existsSync(this.historyDir) && this.hasLaterVersionThan(kept)) {
      throw new Error("这条不是最近的一次人设改动，撤销它会把后面的改动一起抹掉，所以没有执行。人设没有改动；改动前的版本还留在 ~/.jinn/partners/.history/ 里。");
    }
    const before = this.configStore.readPartnerPrompt(partner);
    // A version that cannot be read puts nothing back: an empty prompt would wipe the persona.
    const restored = readVersionContent(kept);
    if (!restored) return null;
    this.writePrompt(partnerId, before, restored);
    return { ...view, added: view.removed, removed: view.added, status: "undone", previousVersionId: null, reason: `撤销：${view.reason}`, at: new Date().toISOString() };
  }

  private viewOf(proposal: Proposal): Omit<SelfUpdateView, "status" | "previousVersionId"> {
    const partner = this.configStore.getPartner(proposal.partnerId);
    // The whole diff: the card keeps showing every line of the proposal after it is applied.
    const { added, removed } = diffLines(partner ? this.configStore.readPartnerPrompt(partner) : "", proposal.content, Number.MAX_SAFE_INTEGER);
    return { changeId: proposal.changeId, target: "boss_persona", reason: proposal.reason, added, removed, at: proposal.at };
  }

  /**
   * Writes the new prompt, keeping the old one as a version — unless it was empty, for then there is
   * nothing to put back. Returns that version's id.
   */
  private writePrompt(partnerId: string, before: string, content: string): string | null {
    let versionId: string | null = null;
    if (before.trim()) {
      mkdirSync(this.historyDir, { recursive: true });
      const at = nextStamp();
      versionId = `${partnerId}-${idToken()}`;
      writeJsonFileSync(join(this.historyDir, `${versionId}.md.json`), { versionId, partnerId, at, content: before });
      this.trimVersions(partnerId);
    }
    this.configStore.upsertPartner({ id: partnerId }, content);
    return versionId;
  }

  private trimVersions(partnerId: string): void {
    // By the partner named inside each version: a prefix match would count `a-b`'s among `a`'s.
    const mine = readdirSync(this.historyDir)
      .filter((name) => this.partnerIdOf(join(this.historyDir, name)) === partnerId)
      .map((name) => ({ name, at: readVersionAt(join(this.historyDir, name)) }))
      .sort((a, b) => b.at.localeCompare(a.at));
    for (const old of mine.slice(MAX_KEPT_VERSIONS)) rmSync(join(this.historyDir, old.name), { force: true });
  }

  /** Whether the partner has a version kept after `file` was — that is, a change made since. */
  private hasLaterVersionThan(file: string): boolean {
    const partnerId = this.partnerIdOf(file);
    if (!partnerId) return false;
    const at = readVersionAt(file);
    return readdirSync(this.historyDir).some((name) => {
      const other = join(this.historyDir, name);
      return other !== file && this.partnerIdOf(other) === partnerId && readVersionAt(other) > at;
    });
  }

  private findVersionFile(versionId: string): string | null {
    // The id is of our own making; anything else names nothing. Version ids are
    // `<partnerId>-<token>` (@shared/ids) with legacy `<partnerId>-<time36>-<4 hex>` still on disk.
    if (!/^[a-z0-9][a-z0-9_-]*-[a-z0-9]{8,20}(?:-[a-f0-9]{4})?$/.test(versionId)) return null;
    const file = join(this.historyDir, `${versionId}.md.json`);
    return existsSync(file) ? file : null;
  }

  private partnerIdOf(file: string): string | null {
    try {
      return (JSON.parse(readFileSync(file, "utf8")) as { partnerId?: string }).partnerId ?? null;
    } catch {
      return null;
    }
  }

  private readProposal(changeId: string): Proposal | null {
    const file = this.proposalFile(changeId);
    if (!existsSync(file)) return null;
    try {
      return JSON.parse(readFileSync(file, "utf8")) as Proposal;
    } catch {
      return null;
    }
  }

  private writeProposal(proposal: Proposal): void {
    mkdirSync(this.proposalsDir, { recursive: true });
    writeJsonFileSync(this.proposalFile(proposal.changeId), proposal);
  }

  private proposalFile(changeId: string): string {
    // Only ids of our own making name a file (@shared/ids token; legacy 8-hex ids still on disk).
    if (!/^per-[0-9a-z]{8,64}$/.test(changeId)) throw new Error("不是有效的人设变更编号。");
    return join(this.proposalsDir, `${changeId}.json`);
  }
}

function readVersionAt(file: string): string {
  try {
    return (JSON.parse(readFileSync(file, "utf8")) as { at?: string }).at ?? "";
  } catch {
    return "";
  }
}

function readVersionContent(file: string): string | null {
  try {
    const content = (JSON.parse(readFileSync(file, "utf8")) as { content?: unknown }).content;
    return typeof content === "string" ? content : null;
  } catch {
    return null;
  }
}

let lastStampMs = 0;

/**
 * The time of a version, never the same as the one before: two changes in one millisecond would
 * otherwise tie, and a tie reads as "no later change" when an earlier card asks to be undone.
 */
function nextStamp(): string {
  lastStampMs = Math.max(Date.now(), lastStampMs + 1);
  return new Date(lastStampMs).toISOString();
}
