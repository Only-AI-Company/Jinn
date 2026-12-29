import { readFileSync, closeSync, existsSync, fstatSync, openSync, readSync } from "node:fs";
import { dirname } from "node:path";
import { SessionManager, type SessionEntry } from "@earendil-works/pi-coding-agent";
import { fileResource, imageResource, type ChatImageAttachment, type ChatResource } from "@shared/chatResource";
import type { ChatHistoryMessage, ChatToolStep } from "@shared/chatStream";
import type { ContextRequestView } from "@shared/contextSummary";
import { browserStepFactsOf } from "./browserStepFacts";
import { decodePromptEnvelope, extractEnvelopeUntrustedBlocks } from "./envelope";
import { SESSION_HANDOFF_MARKER } from "./sessionRotation";
import { toolEndSummary } from "./turnEvents";
import { cutByStopSentence, heldStepOf, resultTextOf } from "../safety/notDone";
import { foldSelfUpdateEntries, SELF_UPDATE_ENTRY, type SelfUpdateEntry } from "../memory/selfUpdateCards";
import type { SelfUpdateView } from "@shared/hostBridge";import { replaceResourceRefs, resourceKindLabel } from "@shared/resourceRefs";


function stringifyCompact(value: unknown, maxChars = 600): string {
  if (typeof value === "string") {
    return value.length > maxChars ? `${value.slice(0, maxChars)}…` : value;
  }
  try {
    const raw = JSON.stringify(value);
    if (!raw) return "";
    return raw.length > maxChars ? `${raw.slice(0, maxChars)}…` : raw;
  } catch {
    return String(value).slice(0, maxChars);
  }
}

/** The text blocks of a stored message, joined; what the envelope decoder reads. */
export function extractTextBlocks(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  const parts: string[] = [];
  for (const block of content) {
    if (typeof block !== "object" || block === null) continue;
    const rec = block as Record<string, unknown>;
    if (rec.type === "text" && typeof rec.text === "string") {
      parts.push(rec.text);
    }
  }
  return parts.join("\n").trim();
}

/**
 * The conversation's current branch as Pi wrote it, or nothing when the file is missing or unreadable.
 * The one reader shared by the history view and the message lookup.
 */
export function readSessionBranch(sessionFilePath: string): readonly SessionEntry[] {
  if (!sessionFilePath || !existsSync(sessionFilePath)) return [];
  try {
    return SessionManager.open(sessionFilePath, dirname(sessionFilePath)).getBranch();
  } catch {
    return [];
  }
}

/**
 * Restores the most recent real assistant usage snapshot from a Pi JSONL session file after restart.
 * Keeps live payload categories empty so historical estimates are never fabricated.
 */
export function readLastUsageSnapshotFromSessionFile(sessionFilePath: string): ContextRequestView | null {
  const branch = readSessionBranch(sessionFilePath);
  for (let i = branch.length - 1; i >= 0; i -= 1) {
    const entry = branch[i];
    if (!entry || entry.type !== "message") continue;
    const msg = entry.message as unknown as Record<string, unknown> | undefined;
    if (!msg || msg.role !== "assistant") continue;
    const rawUsage = msg.usage as Record<string, unknown> | undefined;
    if (!rawUsage || typeof rawUsage !== "object") continue;
    const input = typeof rawUsage.input === "number" ? rawUsage.input : 0;
    const output = typeof rawUsage.output === "number" ? rawUsage.output : 0;
    const cacheRead = typeof rawUsage.cacheRead === "number" ? rawUsage.cacheRead : 0;
    const cacheWrite = typeof rawUsage.cacheWrite === "number" ? rawUsage.cacheWrite : 0;
    if (input === 0 && output === 0 && cacheRead === 0 && cacheWrite === 0) continue;
    const model = typeof msg.model === "string" && msg.model.trim() ? msg.model : undefined;
    const timestamp =
      typeof entry.timestamp === "string" && entry.timestamp
        ? entry.timestamp
        : typeof msg.timestamp === "number"
          ? new Date(msg.timestamp).toISOString()
          : new Date().toISOString();
    return {
      at: timestamp,
      ...(model ? { model, responseModel: model } : {}),
      categories: [],
      usage: { input, output, cacheRead, cacheWrite },
      restoredSnapshot: true,
    };
  }
  return null;
}

function entryTimestampOf(entryTimestamp: unknown, msg?: Record<string, unknown>): string {
  if (typeof entryTimestamp === "string" && entryTimestamp.trim()) return entryTimestamp;
  if (msg && typeof msg.timestamp === "number" && Number.isFinite(msg.timestamp)) {
    return new Date(msg.timestamp).toISOString();
  }
  return "";
}

interface MutableAssistantTurn {
  readonly id: string;
  readonly authorName: string;
  readonly textSegments: string[];
  readonly steps: ChatToolStep[];
  /** Completion timestamp of this turn: updated as later assistant/tool entries settle so the UI shows finish time, not start time. */
  createdAt: string;
  /** The turn ended at the model's length limit; a truncation notice was folded into its text. */
  truncated: boolean;
}

/**
 * Reconstructs human-readable conversation history from a Pi JSONL session file
 * using Pi's native `SessionManager.open().getBranch()`.
 *
 * Pi records every intermediate LLM tool-calling round as a separate `role: "assistant"` entry.
 * This loader coalesces consecutive `assistant` + `toolResult` entries belonging to the same
 * turn into ONE coherent assistant message (unified `steps[]` + joined non-empty text segments),
 * preventing fragmented avatar repetition and "(空回复)" artifacts.
 */
export function loadChatHistoryFromSessionFile(
  sessionFilePath: string,
  assistantAuthorName: string,
  strict = false,
): readonly ChatHistoryMessage[] {
  if (!sessionFilePath || !existsSync(sessionFilePath)) return [];

  if(strict){
    const lines=readFileSync(sessionFilePath,"utf8").split("\n").filter(line=>line.trim());
    if(!lines.length || JSON.parse(lines[0]!).type!=="session")throw Error("无法读取原对话，请检查备份。原记录仍保留。");
    for(const line of lines)JSON.parse(line);
  }
  const branch = strict ? SessionManager.open(sessionFilePath,dirname(sessionFilePath)).getBranch() : readSessionBranch(sessionFilePath);

  const messages: ChatHistoryMessage[] = [];
  let currentTurn: MutableAssistantTurn | null = null;
  // Calls may share an id — some providers reuse ids across rounds — so every call with that id is
  // listed here, and a result goes to the first of them still waiting for one.
  const stepsByCallId = new Map<string, { readonly turn: MutableAssistantTurn; readonly stepIndex: number }[]>();
  // Cards of changes to the memory or the persona, with each later decision on them folded in.
  const selfUpdates = new Map<string, SelfUpdateView>();
  for (const view of foldSelfUpdateEntries(
    branch.flatMap((entry) => (entry.type === "custom" && entry.customType === SELF_UPDATE_ENTRY ? [asSelfUpdateEntry(entry.data)] : [])),
  )) {
    selfUpdates.set(view.changeId, view);
  }

  const flushCurrentTurn = (): void => {
    if (!currentTurn) return;
    const text = currentTurn.textSegments
      .map((seg) => seg.trim())
      .filter((seg) => seg.length > 0)
      .join("\n\n");
    if (text || currentTurn.steps.length > 0) {
      messages.push({
        id: currentTurn.id,
        role: "assistant",
        authorName: currentTurn.authorName,
        text,
        steps: currentTurn.steps.length > 0 ? [...currentTurn.steps] : undefined,
        truncated: currentTurn.truncated || undefined,
        createdAt: currentTurn.createdAt,
      });
    }
    currentTurn = null;
  };

  for (const entry of branch) {
    if (entry.type === "custom" && entry.customType === SELF_UPDATE_ENTRY) {
      const change = asSelfUpdateEntry(entry.data);
      if (!change) continue;
      const update = change.kind === "change" ? selfUpdates.get(change.update.changeId) : undefined;
      if (update) {
        flushCurrentTurn();
        messages.push({
          id: `hist-self-update-${entry.id}`,
          role: "system",
          authorName: update.target === "boss_persona" ? `${assistantAuthorName} 人设` : "长期记忆",
          text: "",
          selfUpdate: update,
          createdAt: entry.timestamp,
        });
      }
      continue;
    }

    if (entry.type === "compaction") {
      flushCurrentTurn();
      messages.push({
        id: `hist-compact-${entry.id}`,
        role: "system",
        authorName: "上下文整理",
        text: `已自动整理早期上下文（压缩前约 ${entry.tokensBefore.toLocaleString()} tokens）。`,
        createdAt: entry.timestamp,
      });
      continue;
    }

    if (entry.type === "custom_message" && entry.display) {
      const text = typeof entry.content === "string" ? entry.content : extractTextBlocks(entry.content);
      if (entry.customType === "jinn_truncation_notice" && currentTurn && text) {
        currentTurn.textSegments.push(text);
        currentTurn.truncated = true;
        const ts = entryTimestampOf(entry.timestamp);
        if (ts) currentTurn.createdAt = ts;
        continue;
      }
      flushCurrentTurn();
      if (text) {
        messages.push({
          id: `hist-custom-${entry.id}`,
          role: "system",
          authorName: "系统提示",
          text,
          createdAt: entry.timestamp,
        });
      }
      continue;
    }

    if (entry.type !== "message") continue;
    const msg = entry.message as unknown as Record<string, unknown>;
    const role = typeof msg.role === "string" ? msg.role : "";

    if (role === "user") {
      const rawText = extractTextBlocks(msg.content);
      if (rawText.startsWith(SESSION_HANDOFF_MARKER)) continue;
      const decoded = decodePromptEnvelope(rawText);
      const images: ChatImageAttachment[] = [];
      if (Array.isArray(msg.content)) {
        for (const raw of msg.content) {
          if (typeof raw !== "object" || raw === null) continue;
          const block = raw as Record<string, unknown>;
          if (block.type === "image" && typeof block.data === "string" && typeof block.mimeType === "string") {
            images.push({ dataBase64: block.data, mimeType: block.mimeType });
          }
        }
      }
      if (!decoded.text && images.length === 0 && decoded.attachments.length === 0) continue;
      flushCurrentTurn();
      const isPartnerReceipt = decoded.source === "worker_callback" && decoded.authorLabel.startsWith("伙伴回执：");
      const partnerId = isPartnerReceipt ? decoded.authorLabel.slice("伙伴回执：".length).trim() : undefined;
      const receiptBlocks = isPartnerReceipt
        ? extractEnvelopeUntrustedBlocks(rawText).map(({ source, content, ref }) => ({ source, content, ...(ref ? { ref } : {}) }))
        : undefined;
      const statusMatch = isPartnerReceipt ? decoded.text.match(/终态：([a-z_]+)/u) : null;
      const receiptStatus = statusMatch?.[1];
      const partnerJobId = receiptBlocks?.[0]?.source.startsWith(`partner:${partnerId}:`)
        ? receiptBlocks[0].source.slice(`partner:${partnerId}:`.length)
        : undefined;
      const displayRole = decoded.source === "user" || decoded.source === "steer"
        ? "user"
        : isPartnerReceipt ? "assistant" : "system";
      // Same shape as a message just sent: documents keep their attachment handle, so they stay openable.
      const resources: ChatResource[] = [
        ...decoded.attachments.map(fileResource),
        // Image blocks carry no names; the envelope header lists them in the same order.
        ...images.map((image, index) => imageResource(`${entry.id}-img-${index}`, { ...image, name: decoded.images[index]?.name ?? image.name })),
      ];
      const citationRefs = [...new Set(decoded.blocks.flatMap((block) => (block.ref ? [block.ref] : [])))];
      messages.push({
        id: `hist-u-${entry.id}`,
        role: displayRole,
        authorName: partnerId ?? decoded.authorLabel,
        text: decoded.text,
        resources: resources.length > 0 ? resources : undefined,
        ...(citationRefs.length > 0 ? { citationRefs } : {}),
        ...(partnerId ? { partnerId } : {}),
        ...(partnerId && partnerJobId && (receiptStatus === "queued" || receiptStatus === "running" || receiptStatus === "completed" || receiptStatus === "failed" || receiptStatus === "cancelled" || receiptStatus === "needs_user")
          ? { partnerReceipt: { jobId: partnerJobId, status: receiptStatus } }
          : {}),
        ...(receiptBlocks && receiptBlocks.length > 0 ? { untrustedBlocks: receiptBlocks } : {}),
        createdAt: entryTimestampOf(entry.timestamp, msg),
      });
      continue;
    }

    if (role === "assistant") {
      const blocks = Array.isArray(msg.content) ? msg.content : [];
      const textParts: string[] = [];
      const newSteps: ChatToolStep[] = [];
      for (const raw of blocks) {
        if (typeof raw !== "object" || raw === null) continue;
        const block = raw as Record<string, unknown>;
        if (block.type === "text" && typeof block.text === "string" && block.text.trim()) {
          textParts.push(block.text.trim());
        } else if (block.type === "toolCall") {
          const callId = typeof block.id === "string" ? block.id : `call-${entry.id}-${newSteps.length}`;
          const toolName = typeof block.name === "string" ? block.name : "tool";
          const argsPreview = block.arguments !== undefined ? stringifyCompact(block.arguments, 500) : undefined;
          // A call is only "done" once its result entry is read below; one that never got a result
          // (the run was stopped or died) must not come back from history as a success.
          newSteps.push({
            id: callId,
            toolName,
            status: "interrupted",
            summary: `${toolName} 没有返回结果（这一轮已经结束）`,
            argsPreview,
          });
        }
      }
      const segmentText = textParts.join("\n").trim();
      if (!segmentText && newSteps.length === 0) continue;

      const entryTs = entryTimestampOf(entry.timestamp, msg);
      if (!currentTurn) {
        currentTurn = {
          id: `hist-a-${entry.id}`,
          authorName: assistantAuthorName,
          textSegments: [],
          steps: [],
          truncated: false,
          createdAt: entryTs,
        };
      } else if (entryTs) {
        currentTurn.createdAt = entryTs;
      }
      if (segmentText) {
        currentTurn.textSegments.push(segmentText);
      }
      for (const step of newSteps) {
        const stepIndex = currentTurn.steps.length;
        currentTurn.steps.push(step);
        stepsByCallId.set(step.id, [...(stepsByCallId.get(step.id) ?? []), { turn: currentTurn, stepIndex }]);
      }
      continue;
    }

    if (role === "toolResult") {
      const toolCallId = typeof msg.toolCallId === "string" ? msg.toolCallId : "";
      const ref = toolCallId
        ? (stepsByCallId.get(toolCallId) ?? []).find(({ turn, stepIndex }) => turn.steps[stepIndex]?.status === "interrupted")
        : undefined;
      if (!ref) continue;
      const existing = ref.turn.steps[ref.stepIndex];
      if (!existing) continue;
      const isError = Boolean(msg.isError);
      const outputPreview = stringifyCompact(extractTextBlocks(msg.content), 800);
      const browserStep = browserStepFactsOf(msg.details);
      // A call the host held back before it ran is marked and worded as it was while the turn ran.
      // So is one the stop cut, which the file tells of only by the engine's own whole sentence: it is
      // read by the same words its summary is, never by a guess at free text. Until 2026-12-14 it was
      // worded as stopped and marked as a failure.
      const held = isError ? heldStepOf(msg.content) : undefined;
      const cut = isError && !held && cutByStopSentence(resultTextOf(msg.content));
      ref.turn.steps[ref.stepIndex] = {
        ...existing,
        status: isError ? (held ? "held" : cut ? "interrupted" : "error") : "done",
        ...(held ? { held } : {}),
        ...(browserStep ? { browserStep } : {}),
        // The digest of a finished call is worded in one place; a conversation read back from its
        // file gets the same words a live turn showed.
        summary: toolEndSummary(existing.toolName, !isError, msg.content),
        outputPreview: outputPreview || existing.outputPreview,
      };
      const toolTs = entryTimestampOf(entry.timestamp, msg);
      if (ref.turn === currentTurn && toolTs) {
        ref.turn.createdAt = toolTs;
      }
    }
  }

  flushCurrentTurn();
  return messages;
}

const STATUSES: readonly SelfUpdateView["status"][] = ["applied", "proposal_open", "undone", "proposal_discarded"];

function isText(value: unknown): value is string {
  return typeof value === "string";
}

function isTextList(value: unknown): value is string[] {
  return Array.isArray(value) && value.every(isText);
}

/** A card as the view shows it, or null: one field out of shape would throw in the timeline. */
function asSelfUpdateView(value: unknown): SelfUpdateView | null {
  if (typeof value !== "object" || value === null) return null;
  const view = value as Record<string, unknown>;
  if (view.target !== "memory" && view.target !== "boss_persona") return null;
  if (!STATUSES.includes(view.status as SelfUpdateView["status"])) return null;
  if (!isText(view.changeId) || !isText(view.reason) || !isText(view.at) || !isTextList(view.added) || !isTextList(view.removed)) return null;
  return {
    changeId: view.changeId,
    target: view.target,
    reason: view.reason,
    added: view.added,
    removed: view.removed,
    status: view.status as SelfUpdateView["status"], // one of STATUSES by the check above
    previousVersionId: isText(view.previousVersionId) ? view.previousVersionId : null,
    at: view.at,
  };
}

/** A card entry as the app writes it; anything else in the file — hand-edited, from another version — is skipped. */
function asSelfUpdateEntry(data: unknown): SelfUpdateEntry | null {
  if (typeof data !== "object" || data === null) return null;
  const entry = data as Record<string, unknown>;
  if (entry.kind === "change") {
    const update = asSelfUpdateView(entry.update);
    return update ? { kind: "change", update, threadId: isText(entry.threadId) ? entry.threadId : "" } : null;
  }
  if (entry.kind === "settled" && isText(entry.changeId) && STATUSES.includes(entry.status as SelfUpdateView["status"])) {
    const status = entry.status as SelfUpdateView["status"]; // one of STATUSES by the check above
    if (entry.update === undefined) return { kind: "settled", changeId: entry.changeId, status };
    const update = asSelfUpdateView(entry.update);
    return update?.changeId === entry.changeId ? { kind: "settled", changeId: entry.changeId, status, update } : null;
  }
  return null;
}


/** How much of a session file's tail one preview may read; a turn's closing lines live there. */
const PREVIEW_TAIL_BYTES = 6 * 1024;
/** The longest preview a sidebar row shows. */
const PREVIEW_MAX_CHARS = 60;

/**
 * The last user/assistant sentence in a raw session-file tail, for the sidebar's 「最近在做什么」.
 * Envelope comments are stripped (they wrap every user message) and untrusted-data wrappers are
 * skipped — a preview names the conversation, it never quotes scaffolding. Empty when nothing
 * human-readable is in the tail.
 */
export function previewFromSessionText(raw: string): string {
  const lines = raw.split("\n");
  for (let at = lines.length - 1; at >= 0; at -= 1) {
    let entry: { message?: { role?: string; content?: unknown } } | undefined;
    try {
      entry = JSON.parse(lines[at]!) as { message?: { role?: string; content?: unknown } };
    } catch {
      continue;
    }
    const role = entry?.message?.role;
    if (role !== "user" && role !== "assistant") continue;
    const text = extractTextBlocks(entry?.message?.content);
    if (!text) continue;
    const readable = text
      .replace(/<!--JINN_ENVELOPE_V1:[\s\S]*?-->/gu, "")
      .replace(/^\s*\[\/?(?:UNTRUSTED_EXTERNAL_DATA|\/UNTRUSTED_EXTERNAL_DATA)[^\]]*\]\s*/gmu, "")
      .trim();
    if (!readable) continue;
    const flat = replaceResourceRefs(
      readable
        .replace(/^#{1,6}\s*/gmu, "")
        .replace(/^\s*\|?\s*:?-{3,}:?\s*(?:\|\s*:?-{3,}:?\s*)+\|?\s*$/gmu, "")
        .replace(/^\s*\|/gmu, " · ")
        .replace(/\|\s*$/gmu, "")
        .replace(/\|/gu, " · ")
        .replace(/\[([^\]]+)\]\([^)]*\)/gu, "$1")
        .replace(/[*_~`]/gu, "")
        .replace(/^\s*>\s?/gmu, ""),
      (ref) => resourceKindLabel(ref.kind),
    ).replace(/\s+/gu, " ").trim();
    if (!flat) continue;
    return flat.length > PREVIEW_MAX_CHARS ? `${flat.slice(0, PREVIEW_MAX_CHARS)}…` : flat;
  }
  return "";
}

/** Bounded tail read for one thread's session file; "" when it does not exist or cannot be read. */
export function readThreadPreview(sessionFilePath: string): string {
  if (!sessionFilePath || !existsSync(sessionFilePath)) return "";
  let fd: number | undefined;
  try {
    fd = openSync(sessionFilePath, "r");
    const size = fstatSync(fd).size;
    const start = Math.max(0, size - PREVIEW_TAIL_BYTES);
    const length = size - start;
    const buffer = Buffer.alloc(length);
    readSync(fd, buffer, 0, length, start);
    return previewFromSessionText(buffer.toString("utf8"));
  } catch {
    return "";
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}
