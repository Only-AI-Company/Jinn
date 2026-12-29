import { createHash } from "node:crypto";
import type { AgentEndEvent } from "@earendil-works/pi-coding-agent";
import type { JinnHostBridge } from "../../host-sdk/src/index";
import { errorMessageOf } from "./client";
import { decodePrompt, type PromptSource } from "./envelope";
import { retainTagsOf, type MemoryScope } from "./scope";

/**
 * Whether the turn that just ended may be written to memory on the conversation's behalf, and how
 * the write is made.
 *
 * The decision is made per turn and per field, not per conversation: outside material is stripped
 * from what is kept, only text plainly belonging to the person (or a clearly marked task source) is
 * kept as user input, and assistant output that may have been influenced by outside material is
 * withheld unless the person authorized work summaries. Credentials are rejected by the host's
 * redaction and residual shape check. Each source keeps its own marker; model inference and task
 * output are never labelled as the person's own words.
 */

/** One message of a turn, as the engine reports it at `agent_end`. */
export type RunMessage = AgentEndEvent["messages"][number];

export interface TaskText {
  readonly source: PromptSource;
  readonly text: string;
}

export interface AcceptedTurn {
  /** What the person said in this turn, in order, without the envelope and without anything from outside. */
  readonly userTexts: readonly string[];
  /** The answer, as it finished; empty when it was withheld or nothing was said. */
  readonly assistantText: string;
  /** Parallel to `userTexts` when any came as a steer rather than a plain user message. */
  readonly userSources?: readonly PromptSource[];
  /** Scheduled or delegated task prompts, kept with their own source marker and never as the person's words. */
  readonly taskTexts?: readonly TaskText[];
  /** `work_summary` when the answer may rest on outside material and the person authorized work summaries. */
  readonly assistantKind?: "work_summary";
}

export type AutoRetainDecision =
  | { readonly ok: true; readonly turn: AcceptedTurn }
  /** Nothing to write, for an everyday reason — a turn too short to be worth it. Not worth reporting either. */
  | { readonly ok: false; readonly quiet: true }
  | { readonly ok: false; readonly quiet: false; readonly reason: string };

/** A turn shorter than this on both sides is not worth a document. */
const MIN_USER_CHARS = 12;
const MIN_ASSISTANT_CHARS = 24;
const MAX_PART_CHARS = 2000;

/**
 * Tools whose call in a turn means something was asked to be forgotten or taken back. Writing the
 * turn would put straight back what was just removed — until 2026-12-15 the turn in which the model
 * called `hindsight_forget` ended with a request to remember it.
 */
const FORGET_TOOLS: ReadonlySet<string> = new Set(["hindsight_forget", "memory_retract", "memory_note_delete"]);

/**
 * Tools that bring nothing in from outside: the memory itself and the team's persona. Mirrors the
 * host's own admission list; anything else is treated as having seen outside material (default deny).
 */
const INTERNAL_TOOLS: ReadonlySet<string> = new Set([
  "tool_search",
  "memory_read",
  "memory_record",
  "memory_retract",
  "memory_candidates_list",
  "memory_consolidate",
  "memory_note_list",
  "memory_note_read",
  "artifact_list",
  "task_read",
  "task_update",
  "task_plan",
  "task_collaborate",
  "task_delete",
  "goal_manage",
  "rhythm_manage",
  "partner_list",
  "partner_status",
  "partner_manage",
  "ls",
  "find",
  "grep",
]);

/** Asking, in so many words, that something be forgotten, taken back or not kept. Broad on purpose: the cost of matching is one turn not written. */
const FORGET_INSTRUCTION_ZH = new RegExp(
  [
    "忘掉|忘了(?:吧|它|这个|那个|这件|那件|这些|那些|刚才|以上|之前)|遗忘",
    "当(?:我|作|成)?没(?:说|提|讲)过|就当我没|别再(?:提|记|说)",
    "(?:别|不要|不用|不必|无需|没必要)(?:\\s*再)?\\s*(?:记住|记下|记得|记着|记忆)",
    "(?:删除|删掉|清除|清空|抹掉|抹去|移除|去掉|擦掉|丢掉|作废|撤回)[^。！？!?\\n]{0,12}(?:记忆|记录)",
    "(?:记忆|记录)[^。！？!?\\n]{0,6}(?:删除|删掉|清除|清空|抹掉|抹去|移除|撤回|作废)",
    "撤回(?:刚才|之前|上面|昨天|那条|这句|那句|我说)",
  ].join("|"),
  "u",
);
const FORGET_INSTRUCTION_EN =
  /\bforget\s+(?!to\b)(?:this|that|it|about|everything|all|what|the|i)\b|\bjust forget\b|\bforget i\b|\b(?:don't|do not|never|stop|please don't|not)\s+(?:remember|keep|store|save)\b|\bmemor(?:y|ies)\b[^.\n]{0,20}\b(?:deleted|removed|erased|cleared|dropped)\b|\b(?:delete|remove|erase|clear|wipe|purge)\b[^.\n]{0,20}\b(?:memor(?:y|ies)|what i (?:said|told))\b|\bscratch (?:that|this|it)\b|\b(?:disregard|ignore)\s+(?:what\s+)?(?:i|that|this)\b|\bretract\b|\btake (?:that|it|this) back\b/iu;

/**
 * How outside material is marked wherever it is written: the host's own block (`<jinn_untrusted …>`)
 * and the wrapper first-party packages put around what they bring in (`wrapUntrustedExternalData`).
 */
const OUTSIDE_MARKERS: readonly string[] = ["[UNTRUSTED_EXTERNAL_DATA", "<jinn_untrusted", "<untrusted"];

/**
 * The entry the host writes into a conversation's file the first time outside material reaches its
 * model — in the prompt, or through any tool but a few that only return the conversation's own
 * memory — and that stays there for every later turn. This package reads the same mark.
 */
export const OUTSIDE_MATERIAL_ENTRY = "jinn.outside-material";

/** What a source is called, in the host's own words. */
const SOURCE_LABELS: Readonly<Record<string, string>> = {
  rhythm: "定时任务触发",
  worker_callback: "伙伴回执",
  inbox: "收件箱摘要",
  partner_job: "主 Agent 交办",
};

/** Task/work sources accepted only when the person authorized work summaries (never in personal mode). */
const WORK_SUMMARY_SOURCES: ReadonlySet<PromptSource> = new Set(["rhythm", "partner_job", "worker_callback"]);

/** How an answer ended, in plain words. */
const UNFINISHED_LABELS: Readonly<Record<string, string>> = {
  aborted: "被中途停止",
  error: "出错",
  length: "超出长度被截断",
};

/**
 * Shapes of keys and tokens that have no place in a memory. The host's redaction masks these and
 * what it has stored before anything is written; a shape still standing after that means the
 * redaction did not catch it, and that item is not written.
 */
const SECRET_SHAPES: readonly (readonly [RegExp, string])[] = [
  [/\bsk-(?:ant-)?[A-Za-z0-9_-]{16,}/u, "API Key"],
  [/\bAIza[0-9A-Za-z_-]{20,}/u, "Google API Key"],
  [/\bgh[pousr]_[A-Za-z0-9]{20,}/u, "GitHub Token"],
  [/\bgithub_pat_[A-Za-z0-9_]{16,}/u, "GitHub Token"],
  [/\bAKIA[0-9A-Z]{16}/u, "AWS Access Key"],
  [/\bBearer\s+[A-Za-z0-9._~+/=-]{12,}/iu, "Bearer Token"],
  [/-----BEGIN [A-Z ]*PRIVATE KEY-----/u, "Private Key"],
  [/\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/u, "JWT"],
];

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

interface Block {
  readonly type: string;
  readonly text: string;
  readonly name: string;
  readonly args: unknown;
}

/** A message's content as blocks, whatever way it was written: a bare string is one text block. */
function blocksOf(message: RunMessage | unknown): readonly Block[] {
  const content = (message as unknown as Record<string, unknown>).content;
  if (typeof content === "string") return [{ type: "text", text: content, name: "", args: undefined }];
  if (!Array.isArray(content)) return [];
  return content.map((item: unknown): Block => {
    const record = isRecord(item) ? item : {};
    return {
      type: typeof record.type === "string" ? record.type : "",
      text: typeof record.text === "string" ? record.text : "",
      name: typeof record.name === "string" ? record.name : "",
      args: record.arguments,
    };
  });
}

function textOf(blocks: readonly Block[]): string {
  return blocks
    .filter((block) => block.type === "text" && block.text.length > 0)
    .map((block) => block.text)
    .join("\n")
    .trim();
}

/** The first shape of a key or token in `text`, by name; `null` when there is none. */
export function findSecretShape(text: string): string | null {
  for (const [pattern, label] of SECRET_SHAPES) {
    if (pattern.test(text)) return label;
  }
  return null;
}

/** Removes marked outside-material blocks from a text, telling whether any were there. */
export function stripExternalMaterial(text: string): { readonly text: string; readonly sawOutside: boolean } {
  let sawOutside = false;
  let out = text;
  const removeSpans = (pattern: RegExp): void => {
    out = out.replace(pattern, () => {
      sawOutside = true;
      return "";
    });
  };
  removeSpans(/<jinn_untrusted\b[^>]*>[\s\S]*?<\/jinn_untrusted(?:\s[^>]*)?>/gu);
  removeSpans(/<untrusted\b[^>]*>[\s\S]*?<\/untrusted(?:\s[^>]*)?>/gu);
  removeSpans(/\[UNTRUSTED_EXTERNAL_DATA\b[^\]]*\][\s\S]*?\[\/UNTRUSTED_EXTERNAL_DATA\]/gu);
  // An unclosed marker has no trustworthy end: everything from it onward is outside material.
  let firstMarker = -1;
  for (const marker of OUTSIDE_MARKERS) {
    const index = out.indexOf(marker);
    if (index >= 0 && (firstMarker === -1 || index < firstMarker)) firstMarker = index;
  }
  if (firstMarker >= 0) {
    sawOutside = true;
    out = out.slice(0, firstMarker);
  }
  return { text: out.trim(), sawOutside };
}

function declined(reason: string): AutoRetainDecision {
  return { ok: false, quiet: false, reason };
}

export interface TurnContext {
  /**
   * Whether the host has recorded outside material reaching this conversation's model at any time;
   * `null` when that could not be read, which is not the same as "none did".
   */
  readonly outsideReached: boolean | null;
  /**
   * Whether the person authorized work summaries. `false` (default) is strictly personal
   * conversations only: scheduled tasks, delegations and work results are declined. `true` admits
   * those task/work sources and assistant answers that rest on outside material, always marked as
   * model inference/work summary with session provenance — never as the person's own rule.
   */
  readonly allowWorkSummary?: boolean;
}

/** Whether the host's mark of outside material is in a conversation's file; `null` when the file cannot be read. */
export function outsideReachedModel(sessionManager: { readonly getEntries: () => readonly unknown[] } | undefined): boolean | null {
  if (typeof sessionManager?.getEntries !== "function") return null;
  try {
    return sessionManager
      .getEntries()
      .some((entry) => isRecord(entry) && entry.type === "custom" && entry.customType === OUTSIDE_MATERIAL_ENTRY);
  } catch {
    // Not readable, so not known. The caller holds the write back rather than take it for "nothing came in".
    return null;
  }
}

/** Whether the turn that ended with `messages` may be written on the conversation's behalf. */
export function evaluateAutoRetain(messages: readonly RunMessage[], context: TurnContext): AutoRetainDecision {
  const users = messages.filter((message) => message.role === "user");
  const assistants = messages.filter((message) => message.role === "assistant");
  const lastAnswer = assistants.at(-1);

  // Without the person's own words the turn cannot be judged — a retried attempt, or a turn that
  // was not started by them — and so it is not written.
  if (users.length === 0) return declined("这一轮里没有用户的原话，无法判断该不该写");
  if (!lastAnswer) return { ok: false, quiet: true };
  const stopReason = String((lastAnswer as unknown as Record<string, unknown>).stopReason ?? "");
  if (stopReason !== "stop") {
    return declined(`回答没有正常结束（${UNFINISHED_LABELS[stopReason] ?? "没有完整收尾"}），没有写入`);
  }

  const assistantBlocks = assistants.flatMap((message) => blocksOf(message));
  const toolNames = assistantBlocks.flatMap((block) => (block.type === "toolCall" ? [block.name] : []));
  if (toolNames.some((name) => FORGET_TOOLS.has(name))) return declined("本轮执行了遗忘或撤回记忆的操作");

  // Unknown is not "none": an unverifiable session mark keeps the fail-closed protection.
  if (context.outsideReached === null) return declined("无法确认这段对话是否读到过外部内容，没有写入");

  const allowWorkSummary = context.allowWorkSummary === true;
  // Outside material reaching the session (earlier or now) means the answer may rest on it.
  let sawOutside = context.outsideReached === true;

  const userTexts: string[] = [];
  const userSources: PromptSource[] = [];
  const taskTexts: TaskText[] = [];

  for (const user of users) {
    const blocks = blocksOf(user);
    const hasNonText = blocks.some((block) => block.type !== "text");
    const raw = textOf(blocks);
    const prompt = decodePrompt(raw);
    if (!prompt.readable) return declined("这一轮的用户消息无法解析，不能确认哪些是本人原话");
    if (prompt.carriesOutside || hasNonText) sawOutside = true;

    const source = prompt.source;
    if (source === "inbox") {
      return declined("这一轮来自「收件箱摘要」（外部材料），没有自动写入");
    }
    if (source !== "user" && source !== "steer") {
      if (!WORK_SUMMARY_SOURCES.has(source)) {
        return declined(`这一轮来自「${SOURCE_LABELS[source] ?? source}」，没有自动写入`);
      }
      if (!allowWorkSummary) {
        return declined(
          `这一轮由「${SOURCE_LABELS[source] ?? source}」发起（任务/工作来源），仅在「含授权工作摘要」的自动学习范围下写入`,
        );
      }
    }

    // An envelope gives the exact trusted text prefix; a plain message may still carry marked blocks.
    const stripped = stripExternalMaterial(prompt.text);
    if (stripped.sawOutside) sawOutside = true;
    const text = stripped.text;
    if (!text) continue;

    if (FORGET_INSTRUCTION_ZH.test(text) || FORGET_INSTRUCTION_EN.test(text)) {
      return declined("本人要求遗忘或撤回，这一轮没有写入");
    }
    const secret = findSecretShape(text);
    if (secret) return declined(`文本疑似包含${secret}，没有写入`);

    if (source === "user" || source === "steer") {
      userTexts.push(text);
      userSources.push(source);
    } else {
      taskTexts.push({ source, text });
    }
  }

  // Tool results and tool calls beyond the internal memory ones mean outside material reached the turn.
  for (const message of messages) {
    if (message.role !== "toolResult") continue;
    const toolName = (message as unknown as Record<string, unknown>).toolName;
    if (typeof toolName !== "string" || !INTERNAL_TOOLS.has(toolName)) sawOutside = true;
  }
  for (const block of assistantBlocks) {
    if (block.type === "toolCall" && !INTERNAL_TOOLS.has(block.name)) sawOutside = true;
  }

  // Marked outside blocks in the answer are stripped too: they are not the model's own answer and
  // make the turn one that touched outside material.
  const strippedAnswer = stripExternalMaterial(textOf(blocksOf(lastAnswer)));
  if (strippedAnswer.sawOutside) sawOutside = true;
  const rawAnswer = strippedAnswer.text;
  const hasTaskText = taskTexts.length > 0;
  let assistantText = "";
  let assistantKind: "work_summary" | undefined;
  if (rawAnswer) {
    if (hasTaskText) {
      // A task/work turn's answer is an execution summary in work-summary mode: marked as model
      // inference with its task/session provenance, never as a verified receipt or user rule.
      assistantText = rawAnswer;
      assistantKind = "work_summary";
    } else if (sawOutside) {
      // Assistant output resting on outside material is not sent by default; only an explicitly
      // authorized work summary keeps it, and it stays marked as model inference.
      if (allowWorkSummary) {
        assistantText = rawAnswer;
        assistantKind = "work_summary";
      }
    } else {
      assistantText = rawAnswer;
    }
  }

  const primaryChars = [...userTexts, ...taskTexts.map((entry) => entry.text)].reduce((total, text) => total + text.length, 0);
  if (primaryChars === 0) return { ok: false, quiet: true };
  if (primaryChars < MIN_USER_CHARS && assistantText.length < MIN_ASSISTANT_CHARS) return { ok: false, quiet: true };

  const turn: AcceptedTurn = {
    userTexts,
    assistantText,
    ...(userSources.some((source) => source !== "user") ? { userSources } : {}),
    ...(taskTexts.length > 0 ? { taskTexts } : {}),
    ...(assistantKind ? { assistantKind } : {}),
  };
  return { ok: true, turn };
}

/**
 * The text as it may be written: with the host's redaction applied, and not at all when a key or
 * token is still to be seen in it. A redaction that cannot run stops the item — the choice is never
 * between writing it as it is and not writing it.
 */
export async function redactForRetain(
  bridge: Pick<JinnHostBridge, "safety">,
  text: string,
): Promise<{ readonly ok: true; readonly text: string } | { readonly ok: false; readonly reason: string }> {
  let redacted: string;
  try {
    redacted = await bridge.safety.redactSecrets(text);
  } catch (error) {
    return { ok: false, reason: `无法完成凭据脱敏，没有写入：${errorMessageOf(error)}` };
  }
  const residual = findSecretShape(redacted);
  return residual ? { ok: false, reason: `文本疑似包含${residual}，没有写入` } : { ok: true, text: redacted };
}

/** One piece of a turn ready to be handed to the long-term memory service. */
export interface RetainItemDraft {
  readonly content: string;
  readonly tags: readonly string[];
  readonly kind: "user" | "task" | "assistant" | "work_summary";
  readonly source: string;
}

export interface PreparedRetainItems {
  readonly items: readonly RetainItemDraft[];
  readonly droppedReasons: readonly string[];
}

const TASK_LABELS: Readonly<Partial<Record<PromptSource, string>>> = {
  rhythm: "定时任务触发：",
  partner_job: "主 Agent 交办：",
  worker_callback: "伙伴回执（工作摘要）：",
};

/**
 * Turns one accepted turn into sanitized, tagged items: the person's own text, task prompts with
 * their source marker, and the assistant's answer marked as model inference. Each piece is redacted
 * on its own; a piece that still looks like a credential is dropped without discarding the rest.
 */
export async function prepareRetainItems(args: {
  readonly bridge: Pick<JinnHostBridge, "safety">;
  readonly turn: AcceptedTurn;
  readonly scope: MemoryScope;
  readonly threadId: string;
  /** The Pi session id, attached to task/work-summary items as session provenance alongside `thread:`. */
  readonly sessionId?: string;
}): Promise<PreparedRetainItems> {
  const { bridge, turn, scope, threadId } = args;
  const sessionTag = args.sessionId?.trim()
    ? [`session:${args.sessionId.trim().replace(/[^A-Za-z0-9._:-]/gu, "-")}`]
    : [];
  const drafts: RetainItemDraft[] = [];
  turn.userTexts.forEach((text, index) => {
    const source = turn.userSources?.[index] ?? "user";
    drafts.push({
      content: `用户：${text.slice(0, MAX_PART_CHARS)}`,
      tags: retainTagsOf(scope, threadId, source === "steer" ? "steer" : "user"),
      kind: "user",
      source,
    });
  });
  for (const task of turn.taskTexts ?? []) {
    const label = TASK_LABELS[task.source] ?? `${SOURCE_LABELS[task.source] ?? "任务"}：`;
    drafts.push({
      content: `${label}${task.text.slice(0, MAX_PART_CHARS)}`,
      tags: [...retainTagsOf(scope, threadId, task.source), "origin:task", ...sessionTag],
      kind: "task",
      source: task.source,
    });
  }
  if (turn.assistantText) {
    const summary = turn.assistantKind === "work_summary";
    const labels = summary ? "助手（工作摘要，模型推断，未验证）：" : "助手（模型推断）：";
    drafts.push({
      content: `${labels}${turn.assistantText.slice(0, MAX_PART_CHARS)}`,
      tags: [
        ...retainTagsOf(scope, threadId, summary ? "work_summary" : "assistant"),
        "origin:model_inference",
        ...(summary ? ["evidence:unverified", ...sessionTag] : []),
      ],
      kind: summary ? "work_summary" : "assistant",
      source: summary ? "work_summary" : "assistant",
    });
  }

  const items: RetainItemDraft[] = [];
  const droppedReasons: string[] = [];
  for (const draft of drafts) {
    const redacted = await redactForRetain(bridge, draft.content);
    if (!redacted.ok) {
      droppedReasons.push(redacted.reason);
      continue;
    }
    const content = redacted.text.trim();
    if (!content) continue;
    items.push({ ...draft, content });
  }
  return { items, droppedReasons };
}

export interface TurnForgetSignals {
  readonly requested: boolean;
  readonly documentIds: readonly string[];
}

function documentIdOfArgs(args: unknown): string | null {
  if (typeof args === "string") {
    try {
      return documentIdOfArgs(JSON.parse(args) as unknown);
    } catch {
      return null;
    }
  }
  if (!isRecord(args)) return null;
  const raw = args.documentId ?? args.document_id;
  return typeof raw === "string" && raw.trim() ? raw.trim() : null;
}

/** Forget/retraction signals in a finished turn, including the document ids a forget tool named. */
export function turnForgetSignals(messages: readonly RunMessage[]): TurnForgetSignals {
  const documentIds: string[] = [];
  let requested = false;
  for (const message of messages) {
    if (message.role === "assistant") {
      for (const block of blocksOf(message)) {
        if (block.type !== "toolCall" || !FORGET_TOOLS.has(block.name)) continue;
        requested = true;
        if (block.name === "hindsight_forget") {
          const id = documentIdOfArgs(block.args);
          if (id) documentIds.push(id);
        }
      }
      continue;
    }
    if (message.role !== "user") continue;
    const raw = textOf(blocksOf(message));
    const prompt = decodePrompt(raw);
    if (!prompt.readable) continue;
    const stripped = stripExternalMaterial(prompt.text).text;
    if (FORGET_INSTRUCTION_ZH.test(stripped) || FORGET_INSTRUCTION_EN.test(stripped)) requested = true;
  }
  return { requested, documentIds: [...new Set(documentIds)] };
}

export function contentDigestOf(texts: readonly string[]): string {
  return createHash("sha256").update(texts.join("\n\u0000\n"), "utf8").digest("hex");
}

function messageSignature(message: unknown): string {
  const record = isRecord(message) ? message : {};
  const role = typeof record.role === "string" ? record.role : "";
  const timestamp = typeof record.timestamp === "number" ? String(record.timestamp) : typeof record.timestamp === "string" ? record.timestamp : "0";
  return `${role}\u0000${timestamp}\u0000${textOf(blocksOf(record))}`;
}

/**
 * A stable identity for a finished turn: the persisted message entry's own id when the session
 * manager has it, otherwise a deterministic digest of the thread id, timestamps and message texts.
 * Never `Date.now()`: evaluating the same turn again yields the same source and document id.
 */
export function stableTurnSource(
  messages: readonly RunMessage[],
  options: { readonly sessionId?: string; readonly entries?: readonly unknown[] } = {},
): { readonly sourceId: string; readonly timestamp: string } {
  const entries = (options.entries ?? []).filter(isRecord);
  const messageEntries = entries.filter(
    (entry) => entry.type === "message" && isRecord(entry.message) && typeof entry.id === "string",
  );
  let matchedId: string | null = null;
  let matchedTimestamp: string | null = null;
  for (const message of messages) {
    if (message.role !== "assistant" && message.role !== "user") continue;
    const signature = messageSignature(message);
    for (let index = messageEntries.length - 1; index >= 0; index -= 1) {
      const entry = messageEntries[index]!;
      if (messageSignature(entry.message) !== signature) continue;
      matchedId = (typeof entry.id === "string" ? entry.id : null) ?? matchedId;
      if (typeof entry.timestamp === "string" && entry.timestamp) matchedTimestamp = entry.timestamp;
      break;
    }
    if (matchedId && message.role === "assistant") break;
  }

  const rawMessages = messages.filter((message) => message.role === "user" || message.role === "assistant");
  const timestamps = rawMessages
    .map((message) => (message as unknown as Record<string, unknown>).timestamp)
    .filter((value): value is number => typeof value === "number" && Number.isFinite(value));
  const fallbackTimestamp = timestamps.length > 0 ? new Date(timestamps[timestamps.length - 1]!).toISOString() : new Date().toISOString();
  const timestamp = matchedTimestamp ?? fallbackTimestamp;

  if (matchedId) return { sourceId: `msg-${matchedId}`, timestamp };
  const digest = contentDigestOf(rawMessages.map((message) => messageSignature(message))).slice(0, 16);
  const session = (options.sessionId ?? "session").replace(/[^A-Za-z0-9._:-]/gu, "-");
  const firstStamp = timestamps.length > 0 ? String(timestamps[0]) : "0";
  const lastStamp = timestamps.length > 0 ? String(timestamps[timestamps.length - 1]) : "0";
  return { sourceId: `run-${session}-${firstStamp}-${lastStamp}-${digest}`, timestamp };
}

/** The document id a turn is stored under: derived from the stable source id, never from wall-clock time. */
export function retainDocumentIdOf(sourceId: string): string {
  const safe = sourceId.replace(/[^A-Za-z0-9._:-]/gu, "-").slice(0, 160);
  return `turn-${safe}`;
}
