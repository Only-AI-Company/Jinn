import { createHash } from "node:crypto";
import { defineTool, type ExtensionAPI, type ToolNamespace } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { getToolHostBridge, sessionOfCtx, type JinnHostBridge, type SessionReader } from "../../host-sdk/src/index";
import { redactForRetain } from "./autoRetain";
import {
  createHindsightClient,
  errorMessageOf,
  type HindsightDeleteCascadeResult,
  type HindsightRecallItem,
  type HindsightTagsMatch,
  type HindsightUpdateMemoryRequest,
} from "./client";
import { readHindsightConfig, type HindsightConfig } from "./config";
import {
  authoritativeScopeTagsOf,
  deriveAuthorityFromTags,
  hitsInScope,
  isAuthoritativeScopeTag,
  isInAuthoritativeScope,
  resolveScopeTags,
  retainTagsOf,
  scopeTagOf,
  type DerivedAuthority,
} from "./scope";
import { destinationLabel, forgetInSync, recordWithdrawalOutcome, type SyncDestination } from "./sync";

export const HINDSIGHT_NAMESPACE: ToolNamespace = {
  name: "hindsight",
  aliases: ["语义记忆", "记忆引擎", "心智模型", "情景回忆", "遗忘", "级联遗忘"],
  description: "记忆的语义联想层（Hindsight）：按语义回忆历史情景、反思与纠错；开启自动写入后可后台沉淀（非手写规则库）",
};

const NO_HOST_RESULT = {
  content: [{ type: "text" as const, text: "Hindsight 记忆工具仅在 Jinn 桌面宿主环境中可用。" }],
  details: { ok: false },
};

async function resolveContext(
  signal: AbortSignal | undefined,
): Promise<{ readonly bridge: JinnHostBridge; readonly config: HindsightConfig } | null> {
  const bridge = getToolHostBridge(signal);
  if (!bridge) return null;
  const config = await readHindsightConfig(bridge);
  return { bridge, config };
}

function disabledResult(): { readonly content: { readonly type: "text"; readonly text: string }[]; readonly details: { readonly ok: false } } {
  return {
    content: [{ type: "text", text: "Hindsight 语义记忆扩展当前处于关闭状态，请在「设置 → 插件」中启用。" }],
    details: { ok: false },
  };
}

function contentDocDigest(content: string, tags: readonly string[]): string {
  return createHash("sha256").update(`${content}\u0000${tags.join("\u0000")}`, "utf8").digest("hex").slice(0, 16);
}

function formatRecallHits(query: string, items: readonly HindsightRecallItem[]): string {
  if (items.length === 0) {
    return `Hindsight 未找到与「${query}」相关的高置信度记忆。`;
  }
  return items
    .map((item, idx) => {
      const meta: string[] = [];
      if (item.id) meta.push(`id=${item.id}`);
      if (item.type) meta.push(item.type);
      if (item.score !== undefined) meta.push(`score=${item.score.toFixed(2)}`);
      if (item.documentId) meta.push(`doc=${item.documentId}`);
      if (item.tags && item.tags.length > 0) meta.push(`tags=${item.tags.join(",")}`);
      const suffix = meta.length > 0 ? ` (${meta.join(" · ")})` : "";
      return `${idx + 1}. ${item.text}${suffix}`;
    })
    .join("\n");
}

function mergeForgetOutcomes(outcomes: readonly HindsightDeleteCascadeResult[]): HindsightDeleteCascadeResult {
  if (outcomes.length === 1) return outcomes[0]!;
  const listErrors = outcomes.flatMap((outcome) => (outcome.listError ? [outcome.listError] : []));
  return {
    deleted: outcomes.every((outcome) => outcome.deleted),
    ...(listErrors.length > 0 ? { listError: listErrors.join("；") } : {}),
    refreshedMentalModels: [...new Set(outcomes.flatMap((outcome) => outcome.refreshedMentalModels))],
    refreshErrors: outcomes.flatMap((outcome) => outcome.refreshErrors),
    complete: outcomes.every((outcome) => outcome.complete),
  };
}

function dedupeDestinations(destinations: readonly SyncDestination[]): readonly SyncDestination[] {
  const unique: SyncDestination[] = [];
  for (const destination of destinations) {
    if (!unique.some((item) => item.endpoint === destination.endpoint && item.bankId === destination.bankId)) {
      unique.push(destination);
    }
  }
  return unique;
}

function errorResult(action: string, error: unknown): {
  readonly content: { readonly type: "text"; readonly text: string }[];
  readonly details: { readonly ok: false; readonly error: string };
} {
  const message = error instanceof Error ? error.message : String(error);
  return {
    content: [{ type: "text", text: `Hindsight ${action} 失败（请检查本地服务是否已启动）：${message}` }],
    details: { ok: false, error: message },
  };
}

function scopeRejectedResult(reason: string): {
  readonly content: { readonly type: "text"; readonly text: string }[];
  readonly details: { readonly ok: false; readonly reason: string };
} {
  return {
    content: [{ type: "text", text: reason }],
    details: { ok: false, reason },
  };
}

async function resolveReadScope(
  bridge: JinnHostBridge,
  ctx: SessionReader | undefined,
  requestedTags: readonly string[] | undefined,
): Promise<
  | { readonly ok: true; readonly tags: readonly string[]; readonly match: HindsightTagsMatch; readonly allowedScopeTags: readonly string[] }
  | { readonly ok: false; readonly reason: string }
> {
  const session = ctx ? sessionOfCtx(ctx) : null;
  if (!session) return { ok: false, reason: "无法确认当前会话范围，未执行语义检索。" };
  const scope = await resolveScopeTags(bridge, session.sessionId, session.sessionFile);
  if (!scope.ok) return { ok: false, reason: `无法确认当前对话的记忆范围（${scope.reason}），未执行语义检索。` };

  const cleaned = (requestedTags ?? []).map((tag) => tag.trim()).filter(Boolean);
  if (cleaned.length === 0) {
    return { ok: true, tags: scope.tags, match: scope.match, allowedScopeTags: scope.tags };
  }
  const requestedAuth = authoritativeScopeTagsOf(cleaned);
  const unauthorized = requestedAuth.filter((tag) => !scope.tags.includes(tag));
  if (unauthorized.length > 0) {
    return {
      ok: false,
      reason: `拒绝跨作用域检索：当前会话无权访问 ${unauthorized.join(", ")}（仅允许 ${scope.tags.join(", ")}）。`,
    };
  }
  const effectiveTags = requestedAuth.length > 0 ? [...new Set(requestedAuth)] : scope.tags;
  return {
    ok: true,
    tags: effectiveTags,
    match: effectiveTags.length > 1 ? "any_strict" : "all_strict",
    allowedScopeTags: effectiveTags,
  };
}

async function resolveWriteScope(
  bridge: JinnHostBridge,
  ctx: SessionReader | undefined,
  requestedTags: readonly string[] | undefined,
): Promise<{ readonly ok: true; readonly tags: readonly string[] } | { readonly ok: false; readonly reason: string }> {
  const session = ctx ? sessionOfCtx(ctx) : null;
  if (!session) return { ok: false, reason: "无法确认当前会话范围，未写入语义记忆。" };
  const scope = await resolveScopeTags(bridge, session.sessionId, session.sessionFile);
  if (!scope.ok) return { ok: false, reason: `无法确认当前对话的记忆范围（${scope.reason}），未写入语义记忆。` };
  const threadId = bridge.resolveThreadId(session.sessionId, session.sessionFile);

  const cleaned = (requestedTags ?? []).map((tag) => tag.trim()).filter(Boolean);
  if (cleaned.length === 0) {
    return { ok: true, tags: retainTagsOf(scope.scope, threadId, "manual") };
  }
  const requestedAuth = authoritativeScopeTagsOf(cleaned);
  if (requestedAuth.length > 1) {
    return {
      ok: false,
      reason: `每条记忆只能标注一个作用域标签，不能同时包含 ${requestedAuth.join(", ")}。`,
    };
  }
  if (requestedAuth.length === 1 && !scope.tags.includes(requestedAuth[0]!)) {
    return {
      ok: false,
      reason: `拒绝跨作用域写入：当前会话无权写入 ${requestedAuth[0]}（仅允许 ${scope.tags.join(", ")}）。`,
    };
  }
  const scopeTag = requestedAuth[0] ?? scopeTagOf(scope.scope);
  const provenance = cleaned.filter((tag) => !isAuthoritativeScopeTag(tag));
  const hasThreadTag = provenance.some((tag) => tag.startsWith("thread:"));
  const tags = [scopeTag, ...provenance, ...(hasThreadTag ? [] : [`thread:${threadId}`])];
  return { ok: true, tags };
}

/**
 * What a forget came to. The document is gone in every case; what was done about the summaries
 * built from it is the difference, and only a cascade carried right through is reported as one.
 */
function forgetResult(documentId: string, outcome: HindsightDeleteCascadeResult): {
  readonly content: { readonly type: "text"; readonly text: string }[];
  readonly details: { readonly ok: boolean } & HindsightDeleteCascadeResult;
} {
  const refreshed = outcome.refreshedMentalModels.length;
  const refreshNote =
    refreshed > 0
      ? `已为 ${refreshed} 个心智模型提交刷新（${outcome.refreshedMentalModels.join(", ")}），刷新由服务在后台执行`
      : "记忆库中没有可刷新的心智模型";
  const scopeNote = "删除的只是这份原文：由它推导的摘要要等刷新完成后才更新，独立的长期规则与原始对话记录不在此列。";

  if (outcome.complete) {
    return {
      content: [
        {
          type: "text",
          text: `已删除记忆文档 ${documentId}，${refreshNote}；在刷新完成之前，旧摘要可能仍含相关内容。${scopeNote}`,
        },
      ],
      details: { ...outcome, ok: true },
    };
  }

  const unfinished = [
    ...(outcome.listError ? [`未能读全心智模型列表（${outcome.listError}）`] : []),
    ...outcome.refreshErrors.map((error) => `刷新出错（${error}）`),
  ].join("；");
  return {
    content: [
      {
        type: "text",
        text:
          `记忆文档 ${documentId} 的原文已删，但心智模型刷新未完成，旧摘要可能仍含相关内容。` +
          `未完成的原因：${unfinished}。` +
          `可稍后在「设置 → 插件」点击「刷新心智模型」，或对具体心智模型调用 hindsight_mental_models（action=refresh）；` +
          `不必再次调用 hindsight_forget，原文已经不在了。${scopeNote}`,
      },
    ],
    details: { ...outcome, ok: false },
  };
}

/** The same source withdrawal and durable tombstone logic for the Agent and the owner UI. */
export async function forgetHindsightDocument(
  resolved:{readonly bridge:JinnHostBridge;readonly config:HindsightConfig},
  documentId:string,
  signal?:AbortSignal,
) {
  if(!resolved.config.enabled)return disabledResult();
  if(!documentId.trim()||documentId.length>240)return errorResult("forget",new Error("无效记忆来源标识"));
  let syncNote = "";
  let knownTargets: readonly {
    readonly documentId: string;
    readonly destination: SyncDestination;
    readonly haltOperationIds?: readonly string[];
  }[] = [];
  try {
    const cleared = await forgetInSync(resolved.bridge, { documentIds: [documentId] });
    const notes: string[] = [];
    if (cleared.removedPending > 0) notes.push(`已清除 ${cleared.removedPending} 条待提交项`);
    if (cleared.inflightAffected > 0) notes.push("在途批次确认终态后将再次删除该文档并刷新摘要");
    if (cleared.haltedAffected > 0) notes.push(`已登记 ${cleared.haltedAffected} 条已停止批次的撤回`);
    if (notes.length > 0) syncNote = `${notes.join("；")}。`;
    const collected: {
      readonly documentId: string;
      readonly destination: SyncDestination;
      readonly haltOperationIds?: readonly string[];
    }[] = [];
    for (const target of cleared.targets) {
      const existing = collected.find(
        (entry) =>
          entry.documentId === target.documentId &&
          entry.destination.endpoint === target.destination.endpoint &&
          entry.destination.bankId === target.destination.bankId,
      );
      if (!existing) {
        collected.push({
          documentId: target.documentId,
          destination: target.destination,
          ...(target.haltOperationIds && target.haltOperationIds.length > 0
            ? { haltOperationIds: target.haltOperationIds }
            : {}),
        });
      } else if (target.haltOperationIds && target.haltOperationIds.length > 0) {
        const merged = [...new Set([...(existing.haltOperationIds ?? []), ...target.haltOperationIds])];
        collected[collected.indexOf(existing)] = { ...existing, haltOperationIds: merged };
      }
    }
    knownTargets = collected;
  } catch (error) {
    syncNote = `待同步队列清理失败：${errorMessageOf(error)}。`;
  }
  const fallback: SyncDestination = {
    endpoint: resolved.config.baseUrl.replace(/\/+$/u, ""),
    bankId: resolved.config.bankId,
  };
  const destinationTargets =
    knownTargets.length > 0 ? knownTargets : [{ documentId, destination: fallback }];
  const outcomes: HindsightDeleteCascadeResult[] = [];
  const failures: string[] = [];
  for (const target of destinationTargets) {
    const targetDocId = target.documentId;
    const destination = target.destination;
    if (target.haltOperationIds && target.haltOperationIds.length > 0) {
      const statusClient = createHindsightClient(destination.endpoint);
      let notTerminal = false;
      let verificationError: string | null = null;
      for (const operationId of target.haltOperationIds) {
        try {
          const status = await statusClient.operationStatus(destination.bankId, operationId, 5_000, signal);
          if (status.status === "pending" || status.status === "processing" || status.status === "unknown") {
            notTerminal = true;
          }
        } catch (error) {
          verificationError = errorMessageOf(error);
          break;
        }
      }
      if (notTerminal || verificationError) {
        failures.push(
          `${destinationLabel(destination)}：${
            notTerminal ? "原目的地旧批次尚未确认终态，不能宣称删除完成，稍后重试" : `无法确认旧批次终态（${verificationError}）`
          }`,
        );
        continue;
      }
    }
    try {
      const outcome = await createHindsightClient(destination.endpoint).deleteDocumentAndRefresh(
        destination.bankId,
        targetDocId,
        signal,
      );
      outcomes.push(outcome);
      try {
        await recordWithdrawalOutcome(resolved.bridge, targetDocId, destination, outcome);
      } catch (error) {
        syncNote += `同步撤回状态记录失败：${errorMessageOf(error)}。`;
      }
    } catch (error) {
      failures.push(
        destinationTargets.length > 1 ? `${destinationLabel(destination)} (${targetDocId})：${errorMessageOf(error)}` : errorMessageOf(error),
      );
    }
  }
  if (failures.length > 0) {
    const failureMessage = failures.join("；");
    if (outcomes.length === 0) return errorResult("forget", new Error(failureMessage));
    const merged = mergeForgetOutcomes(outcomes);
    return {
      content: [
        {
          type: "text" as const,
          text:
            `记忆文档 ${documentId} 在部分原始目的地已删除，但仍有目的地未确认删除完成（${failureMessage}），` +
            `不能宣称遗忘成功；请检查对应记忆库后重试。${syncNote}`,
        },
      ],
      details: {
        ok: false,
        deleted: merged.deleted,
        complete: false,
        listError: failureMessage,
        refreshedMentalModels: merged.refreshedMentalModels,
        refreshErrors: merged.refreshErrors,
      },
    };
  }
  const reply = forgetResult(documentId, mergeForgetOutcomes(outcomes));
  if (!syncNote) return reply;
  return {
    ...reply,
    content: [{ type: "text" as const, text: `${reply.content[0]?.text ?? ""}${syncNote}` }],
  };
}

export { deriveAuthorityFromTags, type DerivedAuthority };

/**
 * M-1 origin guard: local-origin memory entries (synced from local store) are governed by the
 * local store, never patched directly via Hindsight `curate`, to avoid split-brain drift.
 * NOTE: `autoRetain.ts` also tags conversation turns with `source:user` / `source:steer`, so
 * local-origin detection matches only the D4 invalidation-marker convention: `local-memory-sync-*` document IDs (Jinn writes tombstones, not mirrors).
 */
export function isLocalOriginMemory(documentId: string | undefined, tags: readonly string[] | undefined): boolean {
  if (documentId && documentId.startsWith("local-memory-sync-")) return true;
  if (tags && tags.includes("source:local_memory_sync")) return true;
  return false;
}

export function registerHindsightTools(pi: ExtensionAPI): void {
  pi.registerTool(
    defineTool({
      name: "hindsight_recall",
      exposure: "direct",
      namespace: HINDSIGHT_NAMESPACE,
      label: "语义召回记忆",
      description:
        "Recall past conversations, decisions, and run experiences by meaning across sessions (Memory's background semantic layer). For confirmed user rules, external Knowledge manuals, or exact keyword lookups across local domains, use memory_search. Historical evidence does not override current instructions or confirmed rules.",
      annotations: { readOnlyHint: true, openWorldHint: false },
      parameters: Type.Object({
        query: Type.String({ description: "Natural language question or keywords to recall" }),
        tags: Type.Optional(Type.Array(Type.String(), { description: "Optional scope tags such as ['global'] or ['goal:<id>']" })),
        minScore: Type.Optional(Type.Number({ minimum: 0, maximum: 1, description: "Minimum relevance score" })),
        limit: Type.Optional(Type.Integer({ minimum: 1, description: "Maximum number of memories to return (default 8)" })),
      }),
      async execute(_toolCallId, params, signal, _onUpdate, ctx) {
        const resolved = await resolveContext(signal);
        if (!resolved) return NO_HOST_RESULT;
        if (!resolved.config.enabled) return disabledResult();

        const scoped = await resolveReadScope(resolved.bridge, ctx, params.tags);
        if (!scoped.ok) return scopeRejectedResult(scoped.reason);

        const safeQuery = await redactForRetain(resolved.bridge, params.query);
        if (!safeQuery.ok) return scopeRejectedResult(`未执行语义召回：${safeQuery.reason}`);

        const client = createHindsightClient(resolved.config.baseUrl);
        try {
          const rawItems = await client.recall(
            resolved.config.bankId,
            {
              query: safeQuery.text,
              tags: scoped.tags,
              tagsMatch: scoped.match,
              minScore: params.minScore ?? resolved.config.minRecallScore,
              limit: params.limit ?? 8,
            },
            6_000,
            signal,
          );
          const items = hitsInScope(rawItems, scoped.allowedScopeTags);
          return {
            content: [{ type: "text", text: formatRecallHits(params.query, items) }],
            details: { ok: true, count: items.length, items },
          };
        } catch (error) {
          return errorResult("recall", error);
        }
      },
    }),
  );

  pi.registerTool(
    defineTool({
      name: "hindsight_retain",
      exposure: "deferred",
      namespace: HINDSIGHT_NAMESPACE,
      label: "写入语义记忆",
      description:
        "Manually retain an episode into semantic memory (auto-retain only runs when enabled in plugin settings). Confirmed enduring user rules/preferences and topic notes belong in local Memory, external source docs in Knowledge, and standing resource locators in Assets; never use semantic memory as authoritative storage for task/goal status, files, leads, contact receipts, contracts, or income. Defaults to current session scope and redacts credentials before sending.",
      annotations: { readOnlyHint: false, openWorldHint: false },
      parameters: Type.Object({
        content: Type.String({ description: "Self-contained fact, decision, or episode to remember" }),
        documentId: Type.Optional(Type.String({ description: "Optional stable document ID for later targeted forgetting" })),
        tags: Type.Optional(Type.Array(Type.String(), { description: "Optional scope/provenance tags within current session scope (defaults to current session scope)" })),
        async: Type.Optional(Type.Boolean({ description: "Process extraction asynchronously (default true)" })),
      }),
      async execute(_toolCallId, params, signal, _onUpdate, ctx) {
        const resolved = await resolveContext(signal);
        if (!resolved) return NO_HOST_RESULT;
        if (!resolved.config.enabled) return disabledResult();

        const scoped = await resolveWriteScope(resolved.bridge, ctx, params.tags);
        if (!scoped.ok) return scopeRejectedResult(scoped.reason);

        const safeContent = await redactForRetain(resolved.bridge, params.content);
        if (!safeContent.ok) return scopeRejectedResult(`未写入 Hindsight：${safeContent.reason}`);

        const client = createHindsightClient(resolved.config.baseUrl);
        // A stable id: the same manual fact upserts its document instead of accumulating copies over time.
        const docId = params.documentId?.trim() || `manual-${contentDocDigest(safeContent.text, scoped.tags)}`;
        try {
          await client.ensureBank(resolved.config.bankId, signal);
          await client.retain(
            resolved.config.bankId,
            [
              {
                content: safeContent.text,
                documentId: docId,
                timestamp: new Date().toISOString(),
                tags: scoped.tags,
              },
            ],
            { async: params.async ?? true },
            signal,
          );
          return {
            content: [{ type: "text", text: `已写入 Hindsight 记忆库 (${resolved.config.bankId})，document_id=${docId}，scope=${scoped.tags[0]}。` }],
            details: { ok: true, documentId: docId, tags: scoped.tags },
          };
        } catch (error) {
          return errorResult("retain", error);
        }
      },
    }),
  );

  pi.registerTool(
    defineTool({
      name: "hindsight_reflect",
      exposure: "deferred",
      namespace: HINDSIGHT_NAMESPACE,
      label: "深度反思记忆",
      description:
        "Synthesize and reason across Hindsight observations and Mental Models in current scope. Slower than hindsight_recall; use for complex multi-fact synthesis or contradiction checks.",
      annotations: { readOnlyHint: true, openWorldHint: false },
      parameters: Type.Object({
        query: Type.String({ description: "Complex synthesis question requiring multi-memory reasoning" }),
        tags: Type.Optional(Type.Array(Type.String())),
      }),
      async execute(_toolCallId, params, signal, _onUpdate, ctx) {
        const resolved = await resolveContext(signal);
        if (!resolved) return NO_HOST_RESULT;
        if (!resolved.config.enabled) return disabledResult();

        const scoped = await resolveReadScope(resolved.bridge, ctx, params.tags);
        if (!scoped.ok) return scopeRejectedResult(scoped.reason);

        const safeQuery = await redactForRetain(resolved.bridge, params.query);
        if (!safeQuery.ok) return scopeRejectedResult(`未执行深度反思：${safeQuery.reason}`);

        const client = createHindsightClient(resolved.config.baseUrl);
        try {
          const result = await client.reflect(
            resolved.config.bankId,
            {
              query: safeQuery.text,
              tags: scoped.tags,
              tagsMatch: scoped.match,
            },
            45_000,
            signal,
          );
          return {
            content: [{ type: "text", text: result.text }],
            details: { ok: true },
          };
        } catch (error) {
          return errorResult("reflect", error);
        }
      },
    }),
  );

  pi.registerTool(
    defineTool({
      name: "hindsight_forget",
      exposure: "deferred",
      namespace: HINDSIGHT_NAMESPACE,
      label: "级联遗忘记忆",
      description:
        "Delete a source document by documentId and trigger Mental Model refreshes in the bank. Refreshes run in the background: until they finish, existing summaries may still contain removed facts. The outcome says whether the cascade was carried through; when it was not, say so and refresh the models it names.",
      annotations: { readOnlyHint: false, openWorldHint: false, destructiveHint: true },
      parameters: Type.Object({
        documentId: Type.String({ description: "The document_id to permanently remove from Hindsight" }),
      }),
      async execute(_toolCallId, params, signal) {
        const resolved = await resolveContext(signal);
        if (!resolved) return NO_HOST_RESULT;
        if (!resolved.config.enabled) return disabledResult();

        return forgetHindsightDocument(resolved,params.documentId,signal);
      },
    }),
  );

  pi.registerTool(
    defineTool({
      name: "hindsight_mental_models",
      exposure: "deferred",
      namespace: HINDSIGHT_NAMESPACE,
      label: "管理心智模型",
      description: "List, create, or refresh Hindsight Mental Models for standing high-signal summaries.",
      annotations: { readOnlyHint: false, openWorldHint: false },
      parameters: Type.Object({
        action: Type.Union([Type.Literal("list"), Type.Literal("create"), Type.Literal("refresh")]),
        id: Type.Optional(Type.String({ description: "Mental Model ID (required for refresh; optional slug for create)" })),
        name: Type.Optional(Type.String({ description: "Display name (required for create)" })),
        sourceQuery: Type.Optional(Type.String({ description: "Standing synthesis prompt (required for create)" })),
        tags: Type.Optional(Type.Array(Type.String())),
      }),
      async execute(_toolCallId, params, signal, _onUpdate, ctx) {
        const resolved = await resolveContext(signal);
        if (!resolved) return NO_HOST_RESULT;
        if (!resolved.config.enabled) return disabledResult();

        const client = createHindsightClient(resolved.config.baseUrl);
        try {
          if (params.action === "list") {
            const scoped = await resolveReadScope(resolved.bridge, ctx, params.tags);
            if (!scoped.ok) return scopeRejectedResult(scoped.reason);
            const listed = await client.listMentalModels(resolved.config.bankId, 5_000, signal, { detail: "content" });
            const visible = listed.items.filter((m) => isInAuthoritativeScope(m.tags, scoped.allowedScopeTags));
            const text =
              visible.length === 0
                ? "当前作用域下尚未创建任何心智模型。"
                : `${visible.map((m) => `- [${m.id}] ${m.name}\n  ${m.content.slice(0, 260)}`).join("\n")}` +
                  (listed.complete ? "" : `\n（列表没有读完，以上只是当前作用域前 ${visible.length} 个）`);
            return { content: [{ type: "text", text }], details: { ok: true, models: visible, complete: listed.complete } };
          }
          if (params.action === "create") {
            if (!params.name || !params.sourceQuery) {
              return {
                content: [{ type: "text", text: "创建心智模型需要同时提供 name 与 sourceQuery。" }],
                details: { ok: false },
              };
            }
            const scoped = await resolveWriteScope(resolved.bridge, ctx, params.tags);
            if (!scoped.ok) return scopeRejectedResult(scoped.reason);
            await client.ensureBank(resolved.config.bankId, signal);
            const created = await client.createMentalModel(
              resolved.config.bankId,
              { id: params.id, name: params.name, sourceQuery: params.sourceQuery, tags: scoped.tags },
              signal,
            );
            return {
              content: [{ type: "text", text: `已创建心智模型：${created?.name ?? params.name} (${created?.id ?? params.id ?? "auto"})。` }],
              details: { ok: true, model: created },
            };
          }
          if (!params.id) {
            return { content: [{ type: "text", text: "刷新心智模型需要提供 id。" }], details: { ok: false } };
          }
          const scoped = await resolveReadScope(resolved.bridge, ctx, undefined);
          if (!scoped.ok) return scopeRejectedResult(scoped.reason);
          const listed = await client.listMentalModels(resolved.config.bankId, 5_000, signal, { detail: "metadata" });
          const target = listed.items.find((m) => m.id === params.id);
          if (!target) {
            if (!listed.complete) {
              return scopeRejectedResult(`无法核验心智模型 ${params.id} 的作用域（列表未读完），已拒绝刷新。`);
            }
            return { content: [{ type: "text", text: `未找到心智模型 ${params.id}。` }], details: { ok: false, reason: "not_found" } };
          }
          if (!isInAuthoritativeScope(target.tags, scoped.allowedScopeTags)) {
            return scopeRejectedResult(
              `已拒绝：心智模型 ${params.id} 不在当前会话允许的作用域（${scoped.allowedScopeTags.join(", ")}）内，无法刷新。`,
            );
          }
          await client.refreshMentalModel(resolved.config.bankId, params.id, signal);
          return { content: [{ type: "text", text: `已刷新心智模型 ${params.id}。` }], details: { ok: true } };
        } catch (error) {
          return errorResult("mental_models", error);
        }
      },
    }),
  );

  pi.registerTool(
    defineTool({
      name: "hindsight_curate",
      exposure: "deferred",
      namespace: HINDSIGHT_NAMESPACE,
      label: "纠错或停用单条记忆",
      description:
        "Curate a Hindsight-native memory unit: edit, soft-invalidate, revert, or upgrade authority. Refuses to patch local-origin documents (local-memory-sync-*) and refuses to let inferred updates overwrite user-confirmed facts (tags-only authority check).",
      annotations: { readOnlyHint: false, openWorldHint: false },
      parameters: Type.Object({
        memoryId: Type.String({ description: "Exact Hindsight memory unit id to curate" }),
        action: Type.Union([
          Type.Literal("edit"),
          Type.Literal("invalidate"),
          Type.Literal("revert"),
          Type.Literal("upgrade_authority"),
        ]),
        text: Type.Optional(Type.String({ description: "Corrected fact text (required for edit / upgrade_authority)" })),
        reason: Type.Optional(Type.String({ description: "Optional reason recorded on invalidation" })),
        occurredStart: Type.Optional(Type.String({ description: "ISO 8601 start date, or empty string to clear" })),
        occurredEnd: Type.Optional(Type.String({ description: "ISO 8601 end date, or empty string to clear" })),
        mentionedAt: Type.Optional(Type.String({ description: "ISO 8601 mention timestamp, or empty string to clear" })),
        factType: Type.Optional(Type.Union([Type.Literal("world"), Type.Literal("experience")])),
        entities: Type.Optional(Type.Array(Type.String())),
        resolveEntities: Type.Optional(Type.Boolean()),
        newTags: Type.Optional(Type.Array(Type.String({ description: "Additional non-scope, non-authority tags for the retained replacement on upgrade_authority" }))),
      }),
      async execute(_toolCallId, params, signal, _onUpdate, ctx) {
        const resolved = await resolveContext(signal);
        if (!resolved) return NO_HOST_RESULT;
        if (!resolved.config.enabled) return disabledResult();

        const session = sessionOfCtx(ctx);
        if (!session) {
          return scopeRejectedResult("无法确认当前会话作用域，已拒绝执行 hindsight_curate。");
        }
        const scope = await resolveScopeTags(resolved.bridge, session.sessionId, session.sessionFile);
        if (!scope.ok) return scopeRejectedResult(scope.reason);

        // P0-1: Never trust model-supplied `actorAuthority: "user"`.
        // Derive caller authority strictly from the host's read-only TurnTrust query.
        let actorAuthority: DerivedAuthority = "inferred";
        if (typeof resolved.bridge.memory.getTurnTrust === "function") {
          try {
            const trust = await resolved.bridge.memory.getTurnTrust(session.sessionId);
            const allowed = params.action === "invalidate" ? trust.isExplicitRetract : trust.isExplicit;
            if (allowed) actorAuthority = "user";
          } catch {
            actorAuthority = "inferred";
          }
        }
        const client = createHindsightClient(resolved.config.baseUrl);
        try {
          const current = await client.getMemory(resolved.config.bankId, params.memoryId, 10_000, signal);
          if (!current) {
            return {
              content: [{ type: "text", text: `未找到记忆单元 ${params.memoryId}。` }],
              details: { ok: false, reason: "not_found" },
            };
          }
          // P0-2: verify target memory is inside the current session's allowed read scope.
          if (!isInAuthoritativeScope(current.tags, scope.tags)) {
            return scopeRejectedResult(
              `已拒绝：记忆单元 ${params.memoryId} 不在当前会话允许的作用域（${scope.tags.join(", ")}）内。`,
            );
          }
          // M-1: forbid curating local-origin documents directly.
          if (isLocalOriginMemory(current.documentId, current.tags)) {
            return {
              content: [
                {
                  type: "text",
                  text: `已拒绝：记忆单元 ${params.memoryId} 来自本地权威库（${current.documentId ?? "local_memory_sync"}），请通过本地记忆工具/UI 修改，避免本地与 Hindsight 状态漂移。`,
                },
              ],
              details: { ok: false, reason: "local_origin_protected" },
            };
          }
          // Observations are derived and cannot be curated directly.
          if (current.type === "observation") {
            return {
              content: [
                {
                  type: "text",
                  text: `已拒绝：${params.memoryId} 是归并派生的 observation，不能直接 PATCH；请修正或失效其原始 world/experience 证据。`,
                },
              ],
              details: { ok: false, reason: "observation_immutable" },
            };
          }
          // M-2: tags-only authority check (derived from source:* / authority:*).
          const existingAuthority = deriveAuthorityFromTags(current.tags);
          if (existingAuthority === "user" && actorAuthority !== "user") {
            return {
              content: [
                {
                  type: "text",
                  text: `已拒绝：记忆单元 ${params.memoryId} 属于用户确认级事实（tags=${(current.tags ?? []).join(",")}），推断级操作不能覆盖或失效它。`,
                },
              ],
              details: { ok: false, reason: "user_authority_protected" },
            };
          }

          if (params.action === "upgrade_authority") {
            if (!params.text?.trim()) {
              return { content: [{ type: "text", text: "upgrade_authority 需要提供新的 text 内容。" }], details: { ok: false } };
            }
            if (actorAuthority !== "user") {
              return {
                content: [{ type: "text", text: "已拒绝：仅经宿主验证的用户确认级操作可执行权威升级（不信任模型自传 actorAuthority）。" }],
                details: { ok: false, reason: "user_authority_required" },
              };
            }
            const requestedScopeTags = (params.newTags ?? []).filter((t) => isAuthoritativeScopeTag(t));
            const currentScopeTags = (current.tags ?? []).filter((t) => isAuthoritativeScopeTag(t));
            if (requestedScopeTags.length > 0 && requestedScopeTags.some((t) => !currentScopeTags.includes(t))) {
              return scopeRejectedResult(`已拒绝：newTags 不允许跨作用域修改标签（${requestedScopeTags.join(", ")}）。`);
            }
            const safe = await redactForRetain(resolved.bridge, params.text.trim());
            if (!safe.ok) return scopeRejectedResult(`权威升级未执行：${safe.reason}`);

            // Two-step upgrade required because PATCH /memories/{id} does not support tags.
            await client.patchMemory(
              resolved.config.bankId,
              params.memoryId,
              { state: "invalidated", reason: params.reason ?? "superseded by user-confirmed fact" },
              15_000,
              signal,
            );
            const authoritativeScope = currentScopeTags[0] ?? scopeTagOf(scope.scope);
            const nonScopeNewTags = (params.newTags ?? []).filter(
              (t) =>
                !isAuthoritativeScopeTag(t) &&
                !t.startsWith("authority:") &&
                !t.startsWith("source:") &&
                !t.startsWith("origin:"),
            );
            const preservedNonScopeTags = (current.tags ?? []).filter(
              (t) =>
                !isAuthoritativeScopeTag(t) &&
                !t.startsWith("authority:") &&
                !t.startsWith("source:") &&
                !t.startsWith("origin:"),
            );
            const nextTags = [
              ...new Set([authoritativeScope, ...preservedNonScopeTags, ...nonScopeNewTags, "source:user", "authority:explicit_user"]),
            ];
            const newDocId = `curated-${contentDocDigest(safe.text, nextTags)}`;
            let retained: unknown;
            try {
              retained = await client.retain(
                resolved.config.bankId,
                [
                  {
                    content: safe.text,
                    documentId: newDocId,
                    timestamp: params.occurredStart || new Date().toISOString(),
                    tags: nextTags,
                  },
                ],
                { async: true },
                signal,
              );
            } catch (retainError) {
              const retainMsg = errorMessageOf(retainError);
              let reverted = false;
              try {
                // Pass undefined instead of the potentially aborted caller signal so rollback has its own 10s budget.
                await client.patchMemory(resolved.config.bankId, params.memoryId, { state: "valid", reason: "rollback after retain failure" }, 10_000, undefined);
                reverted = true;
              } catch {
                // ignore rollback failure; report exact state below
              }
              return {
                content: [
                  {
                    type: "text",
                    text: reverted
                      ? `权威升级第二步写入失败（${retainMsg}），已将旧记忆 ${params.memoryId} 恢复为 valid。`
                      : `权威升级部分失败：旧记忆 ${params.memoryId} 已标记 invalidated，但新记忆写入失败（${retainMsg}）。可调用 hindsight_curate（action=revert, memoryId=${params.memoryId}）恢复。`,
                  },
                ],
                details: { ok: false, invalidatedId: params.memoryId, reverted, error: retainMsg },
              };
            }
            return {
              content: [
                {
                  type: "text",
                  text: `已完成两步权威升级：旧条目 ${params.memoryId} 已标记 invalidated，新条目已异步写入（doc=${newDocId}，tags=${nextTags.join(",")}）。`,
                },
              ],
              details: { ok: true, invalidatedId: params.memoryId, newDocumentId: newDocId, retained },
            };
          }

          let sanitizedText = params.text;
          let sanitizedReason = params.reason;
          let sanitizedEntities = params.entities;
          if (params.action === "edit") {
            if (params.text !== undefined) {
              const safeEdit = await redactForRetain(resolved.bridge, params.text);
              if (!safeEdit.ok) return scopeRejectedResult(`记忆修改未执行：${safeEdit.reason}`);
              sanitizedText = safeEdit.text;
            }
            if (params.reason !== undefined) {
              const safeReason = await redactForRetain(resolved.bridge, params.reason);
              if (!safeReason.ok) return scopeRejectedResult(`记忆修改未执行：${safeReason.reason}`);
              sanitizedReason = safeReason.text;
            }
            if (params.entities !== undefined) {
              const nextEntities: string[] = [];
              for (const ent of params.entities) {
                const safeEnt = await redactForRetain(resolved.bridge, ent);
                if (!safeEnt.ok) return scopeRejectedResult(`记忆修改未执行：${safeEnt.reason}`);
                nextEntities.push(safeEnt.text);
              }
              sanitizedEntities = nextEntities;
            }
          }

          const patch: HindsightUpdateMemoryRequest =
            params.action === "invalidate"
              ? { state: "invalidated", ...(params.reason ? { reason: params.reason } : {}) }
              : params.action === "revert"
                ? { state: "valid", ...(params.reason ? { reason: params.reason } : {}) }
                : {
                    ...(sanitizedText !== undefined ? { text: sanitizedText } : {}),
                    ...(sanitizedReason !== undefined ? { reason: sanitizedReason } : {}),
                    ...(params.occurredStart !== undefined ? { occurredStart: params.occurredStart } : {}),
                    ...(params.occurredEnd !== undefined ? { occurredEnd: params.occurredEnd } : {}),
                    ...(params.mentionedAt !== undefined ? { mentionedAt: params.mentionedAt } : {}),
                    ...(params.factType !== undefined ? { factType: params.factType } : {}),
                    ...(sanitizedEntities !== undefined ? { entities: sanitizedEntities } : {}),
                    resolveEntities: params.resolveEntities ?? false,
                  };
          const updated = await client.patchMemory(resolved.config.bankId, params.memoryId, patch, 15_000, signal);
          return {
            content: [{ type: "text", text: `已更新记忆单元 ${updated.id}（state=${updated.state ?? "unchanged"}）：${updated.text}` }],
            details: { ok: true, memory: updated },
          };
        } catch (error) {
          return errorResult("curate", error);
        }
      },
    }),
  );
}
