import { randomUUID } from "node:crypto";
import { existsSync, unlinkSync } from "node:fs";
import { join } from "node:path";
import { newId } from "@shared/ids";
import { contentText, type Api, type Model } from "@earendil-works/pi-ai";
import { completeIndependent, type IndependentInferenceService } from "./independentInference";
import type { ModelSelection, ThreadRecord } from "@shared/domain";
import type { SideChatAskInput, SideChatCard, SideChatTurn } from "@shared/sideChat";
import { canonicalizeToolPath, isPathInsideWorkspaces } from "../safety/pathPolicy";
import { readJsonFileSyncOrDefault, writeJsonFileSync } from "../storage/atomicJsonStore";
import type { ConfigStore } from "../storage/configStore";
import type { JinnPaths } from "../storage/paths";
import type { ThreadService } from "../domain/threadService";
import type { PiSessionHost } from "./sessionHost";

interface SideChatStoreFile {
  readonly schemaVersion: 1;
  readonly cards: readonly SideChatCard[];
}

const EMPTY_STORE: SideChatStoreFile = { schemaVersion: 1, cards: [] };

const SIDE_SYSTEM_PROMPT =
  "你是用户的轻量旁白助手。基于用户选中的原文片段和局部语境，直接、清晰、简洁地解释、拆解或回答问题；不啰嗦、不虚构。";

function safeThreadFileStem(threadId: string): string {
  return threadId.replace(/[^a-zA-Z0-9._-]/gu, "_");
}

/**
 * Companion `.side.json` path sitting right next to the thread's Pi `.jsonl` session file.
 * Falls back to `<sessionsDir>/<threadId>.side.json` before a `.jsonl` path is bound.
 */
export function resolveSideChatFilePath(
  sessionsDir: string,
  threadId: string,
  piSessionPath?: string | null,
): string {
  if (piSessionPath && piSessionPath.trim() !== "") {
    const companion = piSessionPath.replace(/\.jsonl$/iu, ".side.json");
    if (companion !== piSessionPath) return companion;
    return `${piSessionPath}.side.json`;
  }
  return join(sessionsDir, `${safeThreadFileStem(threadId)}.side.json`);
}

function sanitizeTurn(raw: unknown): SideChatTurn | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const obj = raw as Record<string, unknown>;
  if ((obj.role !== "user" && obj.role !== "assistant") || typeof obj.text !== "string") return null;
  return {
    id: typeof obj.id === "string" && obj.id ? obj.id : randomUUID(),
    role: obj.role,
    text: obj.text,
    createdAt: typeof obj.createdAt === "string" && obj.createdAt ? obj.createdAt : new Date().toISOString(),
  };
}

function sanitizeStore(raw: unknown): SideChatStoreFile {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return EMPTY_STORE;
  const obj = raw as Record<string, unknown>;
  if (!Array.isArray(obj.cards)) return EMPTY_STORE;
  const cards: SideChatCard[] = [];
  for (const item of obj.cards) {
    if (!item || typeof item !== "object" || Array.isArray(item)) continue;
    const rec = item as Record<string, unknown>;
    if (typeof rec.id !== "string" || typeof rec.quote !== "string") continue;
    const turns = Array.isArray(rec.turns)
      ? rec.turns.map(sanitizeTurn).filter((t): t is SideChatTurn => t !== null)
      : [];
    const now = new Date().toISOString();
    cards.push({
      id: rec.id,
      quote: rec.quote,
      ...(typeof rec.contextSnippet === "string" && rec.contextSnippet ? { contextSnippet: rec.contextSnippet } : {}),
      turns,
      createdAt: typeof rec.createdAt === "string" && rec.createdAt ? rec.createdAt : now,
      updatedAt: typeof rec.updatedAt === "string" && rec.updatedAt ? rec.updatedAt : now,
    });
  }
  return { schemaVersion: 1, cards };
}

function unlinkSafeInsideSessions(sessionsDir: string, filePath: string): void {
  const canonicalSessions = canonicalizeToolPath(sessionsDir);
  const canonicalTarget = canonicalizeToolPath(filePath);
  if (isPathInsideWorkspaces(canonicalTarget, [canonicalSessions]) && existsSync(canonicalTarget)) {
    try {
      unlinkSync(canonicalTarget);
    } catch {
      // Best-effort cleanup
    }
  }
}

export function deleteSideChatFileForThread(paths: JinnPaths, thread: ThreadRecord): void {
  const primary = resolveSideChatFilePath(paths.sessionsDir, thread.id, thread.piSessionPath);
  unlinkSafeInsideSessions(paths.sessionsDir, primary);
  const fallback = resolveSideChatFilePath(paths.sessionsDir, thread.id, null);
  if (fallback !== primary) unlinkSafeInsideSessions(paths.sessionsDir, fallback);
}

export interface SideChatServiceDeps {
  readonly paths: JinnPaths;
  readonly threads: ThreadService;
  readonly configStore: ConfigStore;
  readonly sessionHost: PiSessionHost;
  readonly inference?: IndependentInferenceService;
}

const MAX_DELETED_CARD_KEYS = 500;

export class SideChatService {
  private readonly writeChains = new Map<string, Promise<unknown>>();
  private readonly clearGenerations = new Map<string, number>();
  private readonly deletedCardKeys = new Set<string>();

  constructor(private readonly deps: SideChatServiceDeps) {}

  private rememberDeletedCard(threadId: string, cardId: string): void {
    const key = `${threadId}:${cardId}`;
    this.deletedCardKeys.delete(key);
    this.deletedCardKeys.add(key);
    while (this.deletedCardKeys.size > MAX_DELETED_CARD_KEYS) {
      const oldest = this.deletedCardKeys.values().next().value;
      if (oldest === undefined) break;
      this.deletedCardKeys.delete(oldest);
    }
  }

  private pruneDeletedCardsForThread(threadId: string): void {
    const prefix = `${threadId}:`;
    for (const key of this.deletedCardKeys) {
      if (key.startsWith(prefix)) this.deletedCardKeys.delete(key);
    }
  }

  private serialize<T>(threadId: string, work: () => Promise<T>): Promise<T> {
    const prev = this.writeChains.get(threadId) ?? Promise.resolve();
    const next = prev.catch(() => undefined).then(work);
    const tracked = next.finally(() => {
      if (this.writeChains.get(threadId) === tracked) {
        this.writeChains.delete(threadId);
      }
    });
    this.writeChains.set(threadId, tracked);
    return next;
  }

  private async targetFile(threadId: string): Promise<string> {
    const thread = await this.deps.threads.get(threadId);
    const primary = resolveSideChatFilePath(this.deps.paths.sessionsDir, threadId, thread?.piSessionPath);
    if (existsSync(primary)) return primary;
    const fallback = resolveSideChatFilePath(this.deps.paths.sessionsDir, threadId, null);
    if (fallback !== primary && existsSync(fallback)) return fallback;
    return primary;
  }

  async count(threadId: string): Promise<number> {
    const file = await this.targetFile(threadId);
    if (!existsSync(file)) return 0;
    return readJsonFileSyncOrDefault<SideChatStoreFile>(file, EMPTY_STORE, sanitizeStore).cards.length;
  }

  async list(threadId: string): Promise<readonly SideChatCard[]> {
    const file = await this.targetFile(threadId);
    if (!existsSync(file)) return [];
    return readJsonFileSyncOrDefault<SideChatStoreFile>(file, EMPTY_STORE, sanitizeStore).cards;
  }

  async removeCard(threadId: string, cardId: string): Promise<readonly SideChatCard[]> {
    this.rememberDeletedCard(threadId, cardId);
    return this.serialize(threadId, async () => {
      const file = await this.targetFile(threadId);
      if (!existsSync(file)) return [];
      const store = readJsonFileSyncOrDefault<SideChatStoreFile>(file, EMPTY_STORE, sanitizeStore);
      const next = store.cards.filter((card) => card.id !== cardId);
      if (next.length === 0) {
        unlinkSafeInsideSessions(this.deps.paths.sessionsDir, file);
      } else {
        writeJsonFileSync(file, { schemaVersion: 1, cards: next });
      }
      return next;
    });
  }

  async clear(threadId: string): Promise<void> {
    this.clearGenerations.set(threadId, (this.clearGenerations.get(threadId) ?? 0) + 1);
    this.pruneDeletedCardsForThread(threadId);
    await this.serialize(threadId, async () => {
      const thread = await this.deps.threads.get(threadId);
      const primary = resolveSideChatFilePath(this.deps.paths.sessionsDir, threadId, thread?.piSessionPath);
      unlinkSafeInsideSessions(this.deps.paths.sessionsDir, primary);
      const fallback = resolveSideChatFilePath(this.deps.paths.sessionsDir, threadId, null);
      if (fallback !== primary) unlinkSafeInsideSessions(this.deps.paths.sessionsDir, fallback);
    });
  }

  private async resolveModel(requested?: ModelSelection): Promise<Model<Api>> {
    const runtime = await this.deps.sessionHost.ensureModelRuntime();
    const config = this.deps.configStore.getConfig();
    const pick =
      requested ??
      config.modelPolicy?.reasoning?.primary ??
      config.modelPolicy?.fast?.primary ??
      config.activeModel;
    if (pick) {
      const found = runtime.getModel(pick.provider, pick.modelId);
      if (found) return found;
      // Never silently switch to another provider when the requested/active model is unavailable (06).
      throw new Error(
        `旁白模型 ${pick.provider}/${pick.modelId} 当前不可用或未配置密钥；请重新选择可用模型后再试，已保留你的输入。`,
      );
    }
    const available = await runtime.getAvailable();
    if (available.length > 0) return available[0]!;
    throw new Error("尚未配置可用模型；请先在设置中配置模型服务与密钥后再使用旁白解释。");
  }

  async ask(input: SideChatAskInput): Promise<SideChatCard> {
    const question = input.question.trim();
    const quote = input.quote.trim().slice(0, 2000);
    if (!question || !quote) {
      throw new Error("旁白问题与选中片段不能为空。");
    }
    const startedClearGen = this.clearGenerations.get(input.threadId) ?? 0;
    const file = await this.targetFile(input.threadId);
    const snapshot = existsSync(file)
      ? readJsonFileSyncOrDefault<SideChatStoreFile>(file, EMPTY_STORE, sanitizeStore).cards
      : [];
    const target = input.cardId ? snapshot.find((c) => c.id === input.cardId) : undefined;
    const contextSnippet = (target?.contextSnippet ?? input.contextSnippet ?? "").trim().slice(0, 1500);

    const priorTurns = (target?.turns ?? []).slice(-8);
    const historyBlock =
      priorTurns.length > 0
        ? `\n\n【本卡片已有对话】\n${priorTurns.map((t) => `${t.role === "user" ? "用户" : "助手"}：${t.text}`).join("\n")}`
        : "";
    const promptBody = [
      `【选中片段】\n${quote}`,
      contextSnippet ? `\n\n【所在消息局部语境】\n${contextSnippet}` : "",
      historyBlock,
      `\n\n【当前问题】\n${question}`,
    ].join("");

    const model = await this.resolveModel(input.model);
    const runtime = await this.deps.sessionHost.ensureModelRuntime();
    const cardSessionKey = `jinn-side-${input.threadId}-${target?.id ?? randomUUID().slice(0, 8)}`;
    const inferenceInput = {
      model,
      systemPrompt: SIDE_SYSTEM_PROMPT,
      text: promptBody,
      headers: { "x-opencode-session": cardSessionKey },
    };
    const thread = this.deps.inference ? await this.deps.threads.get(input.threadId) : null;
    if (this.deps.inference && !thread) throw new Error("旁白对应的对话不存在。");
    const reply = this.deps.inference && thread
      ? await this.deps.inference.complete(runtime, inferenceInput, {
        threadId: thread.id, partnerId: thread.partnerId, goalId: thread.goalId,
        triggerSource: "user", purpose: "独立旁白分析",
      })
      : await completeIndependent(runtime, inferenceInput);
    const answerText = contentText(reply.content).trim();

    const now = new Date().toISOString();
    const userTurn: SideChatTurn = { id: randomUUID(), role: "user", text: question, createdAt: now };
    const assistantTurn: SideChatTurn = { id: randomUUID(), role: "assistant", text: answerText, createdAt: now };

    // Serialize the read-merge-write per thread and re-read latest disk state so concurrent asks
    // never clobber each other and deletions/clears/thread-removals never resurrect (22).
    return this.serialize(input.threadId, async () => {
      const fallbackCard: SideChatCard = target
        ? { ...target, turns: [...target.turns, userTurn, assistantTurn], updatedAt: now }
        : {
            id: newId("side"),
            quote,
            ...(contextSnippet ? { contextSnippet } : {}),
            turns: [userTurn, assistantTurn],
            createdAt: now,
            updatedAt: now,
          };

      if ((this.clearGenerations.get(input.threadId) ?? 0) !== startedClearGen) {
        return fallbackCard;
      }
      const liveThread = await this.deps.threads.get(input.threadId);
      if (!liveThread) {
        return fallbackCard;
      }
      if (input.cardId && this.deletedCardKeys.has(`${input.threadId}:${input.cardId}`)) {
        return fallbackCard;
      }

      const latestFile = await this.targetFile(input.threadId);
      const latestCards = existsSync(latestFile)
        ? readJsonFileSyncOrDefault<SideChatStoreFile>(latestFile, EMPTY_STORE, sanitizeStore).cards
        : [];
      if (input.cardId) {
        const liveTarget = latestCards.find((c) => c.id === input.cardId);
        if (!liveTarget) {
          return fallbackCard;
        }
        const mergedCard: SideChatCard = {
          ...liveTarget,
          turns: [...liveTarget.turns, userTurn, assistantTurn],
          updatedAt: now,
        };
        const nextCards = latestCards.map((c) => (c.id === liveTarget.id ? mergedCard : c));
        writeJsonFileSync(latestFile, { schemaVersion: 1, cards: nextCards });
        return mergedCard;
      }

      writeJsonFileSync(latestFile, { schemaVersion: 1, cards: [...latestCards, fallbackCard] });
      return fallbackCard;
    });
  }
}
