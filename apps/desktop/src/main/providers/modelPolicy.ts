import { getSupportedThinkingLevels } from "@earendil-works/pi-ai";
import type { AgentSession, ModelRuntime } from "@earendil-works/pi-coding-agent";
export type ThinkingLevel = AgentSession["thinkingLevel"];
import type { ChatImageAttachment } from "@shared/chatResource";
import type {
  ModelPolicyConfig,
  ModelSelection,
  ModelTier,
  ModelTierPolicy,
  ThreadRecord,
  TurnTriggerSource,
} from "@shared/domain";
import type { ConfigStore } from "../storage/configStore";
import { isChatConversationModel, resolveModelSelection } from "./modelCatalog";
import type { ProviderManager } from "./providerManager";

/** Alias kept for callers that name the configuration object directly. */
export type ModelPolicy = ModelPolicyConfig;

export const MODEL_TIERS: readonly ModelTier[] = ["fast", "reasoning", "critical", "vision"];

export const TIER_LABELS: Readonly<Record<ModelTier, string>> = {
  fast: "极速",
  reasoning: "推理",
  critical: "拍板",
  vision: "视觉",
};

export type RuntimeModel = NonNullable<ReturnType<ModelRuntime["getModel"]>>;

const FAST_MODEL_VARIANT_PATTERN = /(?:^|[-_./])(flash|mini|lite|nano|fast|haiku)(?:$|[-_./])/i;

function modelSupportsThinkingLevel(model: RuntimeModel, level: ThinkingLevel): boolean {
  // Pi's own word, not a local re-reading of the map: xhigh/max are opt-in levels the engine
  // clamps away when the model does not map them, and the picker must say the same thing.
  return (getSupportedThinkingLevels(model) as readonly string[]).includes(level);
}

/**
 * Resolves an explicit Pi `ThinkingLevel` for `(model, tier)` without letting Pi's default
 * `"medium"` silently clamp UPWARD to `"high"` on flash/fast models where `medium` is unsupported.
 * Preserves full reasoning capability for non-flash reasoning models and `critical` turns.
 *
 * A model that thinks in two steps only (`low` and `high`; glm-5.3-flash is one) thinks in full on a
 * person's own turn. Until 2026-12-18 the order fell from the missing `medium` to `low` there, which
 * is the other way of deciding for the model: the first real-model run after that change never
 * looked at the machine it was asked about, and made no relation between what it filed.
 */
export function resolveThinkingLevelForTier(
  model: RuntimeModel,
  tier: ModelTier,
  override?: ThinkingLevel | null,
): ThinkingLevel {
  if (!model.reasoning) return "off";
  if (override && modelSupportsThinkingLevel(model, override)) return override;

  const isFastVariant = FAST_MODEL_VARIANT_PATTERN.test(model.id);
  const preferenceOrder: readonly ThinkingLevel[] =
    tier === "fast"
      ? ["low", "minimal", "off", "medium", "high"]
      : tier === "vision"
        ? ["low", "medium", "minimal", "off", "high"]
        : tier === "critical"
          ? ["high", "medium", "low", "off"]
          : isFastVariant
            ? ["medium", "high", "low", "minimal", "off"]
            : ["medium", "high", "low", "off"];

  for (const level of preferenceOrder) {
    if (modelSupportsThinkingLevel(model, level)) return level;
  }
  return "low";
}

/** Stable key for one model selection inside attempted/fallback bookkeeping. */
export function modelKeyFor(provider: string, modelId: string): string {
  return `${provider}\u0000${modelId}`;
}

export function modelSelectionKey(selection: ModelSelection): string {
  return modelKeyFor(selection.provider, selection.modelId);
}

function parseSelection(value: unknown): ModelSelection | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const record = value as Record<string, unknown>;
  if (typeof record.provider !== "string" || !record.provider.trim()) return null;
  if (typeof record.modelId !== "string" || !record.modelId.trim()) return null;
  return { provider: record.provider, modelId: record.modelId };
}

function parseTierPolicy(raw: unknown): ModelTierPolicy | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const record = raw as Record<string, unknown>;
  const primary = parseSelection(record.primary);
  if (!primary) return null;
  const fallback = Array.isArray(record.fallback)
    ? record.fallback.map(parseSelection).filter((item): item is ModelSelection => item !== null)
    : [];
  const allowQualityDowngrade =
    typeof record.allowQualityDowngrade === "boolean" ? record.allowQualityDowngrade : undefined;
  return {
    primary,
    ...(fallback.length > 0 ? { fallback } : {}),
    ...(allowQualityDowngrade !== undefined ? { allowQualityDowngrade } : {}),
  };
}

/** Reads one tier's policy defensively: a damaged or empty tier counts as unconfigured. */
export function tierPolicyOf(policy: ModelPolicyConfig | undefined, tier: ModelTier): ModelTierPolicy | null {
  if (!policy || typeof policy !== "object") return null;
  return parseTierPolicy(policy[tier]);
}

/**
 * The tier whose policy names this model, when one does. Both an explicit pick and a partner-named
 * model count as the person naming a model: its tier then decides fallbacks and thinking level.
 */
function tierOfNamedModel(
  policy: ModelPolicyConfig | undefined,
  model: ModelSelection,
): ModelTier | null {
  const key = modelSelectionKey(model);
  // A model named as a primary beats one named as a fallback: primaries first across all tiers,
  // then fallbacks, so a model shared between a tier's fallback and another tier's primary lands
  // on the tier that leads with it (S1 review Nit #3).
  for (const pass of ["primary", "fallback"] as const) {
    for (const candidate of MODEL_TIERS) {
      const tierPolicy = tierPolicyOf(policy, candidate);
      if (!tierPolicy) continue;
      const names = pass === "primary"
        ? [tierPolicy.primary]
        : (tierPolicy.fallback ?? []);
      if (names.some((selection) => modelSelectionKey(selection) === key)) return candidate;
    }
  }
  return null;
}

export function hasConfiguredModelPolicy(policy: ModelPolicyConfig | undefined): boolean {
  return MODEL_TIERS.some((tier) => tierPolicyOf(policy, tier) !== null);
}

/**
 * Pure rule-based tier inference — never an extra model call.
 * D3 松绑（Owner 2026-12-19）：触发来源不再降档——定时、收件箱、伙伴回执与自主任务默认与主对话
 * 同为 reasoning 档；降档只发生在用户显式为该任务/节律指定了某个档位命名模型时（由
 * resolveTurnPlan 的 explicit 分支决定）。图片仍走 vision。
 */
export function inferModelTier(input: {
  readonly hasImages?: boolean;
}): ModelTier {
  if (input.hasImages) return "vision";
  return "reasoning";
}

/** Critical forbids silent quality downgrade by default; the other tiers allow it. */
export function defaultAllowQualityDowngrade(tier: ModelTier): boolean {
  return tier !== "critical";
}

export function tierAllowsQualityDowngrade(
  policy: ModelPolicyConfig | undefined,
  tier: ModelTier,
): boolean {
  const tierPolicy = tierPolicyOf(policy, tier);
  return tierPolicy?.allowQualityDowngrade ?? defaultAllowQualityDowngrade(tier);
}

export interface ModelCapabilityRequirements {
  readonly requireText?: boolean;
  readonly requireImage?: boolean;
  /** Current session context size (tokens) checked against each candidate's verified window. */
  readonly contextTokens?: number;
}

export type ModelCandidateRejection =
  | "model_not_found"
  | "missing_auth"
  | "image_model"
  | "missing_text_input"
  | "missing_image_input"
  | "context_window_exceeded";

export type CandidateCheckResult =
  | { readonly ok: true; readonly model: RuntimeModel }
  | { readonly ok: false; readonly reason: ModelCandidateRejection; readonly message: string };

export type CapabilityRuntime = Pick<ModelRuntime, "getModel" | "hasConfiguredAuth">;

/**
 * Capability intersection pre-check for one candidate: exists in the runtime, has configured
 * credentials, declares every required input modality, and fits the current context inside the
 * model's verified context window (unknown windows — Pi's 0 sentinel — are never rejected).
 */
export function checkModelCandidate(
  runtime: CapabilityRuntime,
  selection: ModelSelection,
  requirements: ModelCapabilityRequirements = {},
): CandidateCheckResult {
  const label = `${selection.provider}/${selection.modelId}`;
  const model = runtime.getModel(selection.provider, selection.modelId);
  if (!model) {
    return { ok: false, reason: "model_not_found", message: `模型 ${label} 不可用` };
  }
  if (!runtime.hasConfiguredAuth(selection.provider)) {
    return {
      ok: false,
      reason: "missing_auth",
      message: `尚未为 ${selection.provider} 配置 API Key 或订阅登录`,
    };
  }
  // Pi's own type metadata (`isModelType`), not an id pattern: an image-generation model must never
  // carry a conversation turn — its API rejects function calling, which every turn relies on.
  if (!isChatConversationModel(model)) {
    return { ok: false, reason: "image_model", message: `模型 ${label} 是生图模型，不能作为对话模型` };
  }
  const inputs: readonly string[] = model.input ?? [];
  if ((requirements.requireText ?? true) && !inputs.includes("text")) {
    return { ok: false, reason: "missing_text_input", message: `模型 ${label} 不支持文本输入` };
  }
  if (requirements.requireImage && !inputs.includes("image")) {
    return { ok: false, reason: "missing_image_input", message: `模型 ${label} 没有声明能看图` };
  }
  const contextTokens = requirements.contextTokens ?? 0;
  const contextWindow = model.contextWindow;
  if (contextTokens > 0 && contextWindow > 0) {
    const budget = contextWindow;
    if (contextTokens > budget) {
      return {
        ok: false,
        reason: "context_window_exceeded",
        message: `当前会话上下文约 ${contextTokens.toLocaleString()} tokens，已超过模型 ${label} 的安全上限（${budget.toLocaleString()} / ${contextWindow.toLocaleString()} tokens）`,
      };
    }
  }
  return { ok: true, model };
}

export interface ModelCandidateSkip {
  readonly selection: ModelSelection;
  readonly reason: ModelCandidateRejection;
  readonly detail: string;
}

export type ResolvedModelSource = "explicit" | "partner_override" | "policy" | "legacy" | "vision_override";

export interface ResolvedTurnModelPlan {
  readonly tier: ModelTier;
  readonly source: ResolvedModelSource;
  readonly primary: ModelSelection;
  readonly primaryModel: RuntimeModel;
  /** Capability-checked same-tier backups, in order; empty when downgrade is forbidden. */
  readonly fallbacks: readonly ModelSelection[];
  readonly allowQualityDowngrade: boolean;
  readonly skipped: readonly ModelCandidateSkip[];
}

export interface ResolveTurnPlanInput {
  readonly thread: ThreadRecord;
  readonly explicit?: ModelSelection;
  readonly images?: readonly ChatImageAttachment[];
  readonly triggerSource?: TurnTriggerSource;
  readonly contextTokens?: number;
}

function usableCandidates(
  runtime: CapabilityRuntime,
  candidates: readonly ModelSelection[],
  requirements: ModelCapabilityRequirements,
  skipped: ModelCandidateSkip[],
): readonly { readonly selection: ModelSelection; readonly model: RuntimeModel }[] {
  const seen = new Set<string>();
  const usable: { readonly selection: ModelSelection; readonly model: RuntimeModel }[] = [];
  for (const selection of candidates) {
    const key = modelSelectionKey(selection);
    if (seen.has(key)) continue;
    seen.add(key);
    const result = checkModelCandidate(runtime, selection, requirements);
    if (result.ok) {
      usable.push({ selection, model: result.model });
    } else {
      skipped.push({ selection, reason: result.reason, detail: result.message });
    }
  }
  return usable;
}

function rejectionLabel(reason: ModelCandidateRejection): string {
  switch (reason) {
    case "model_not_found":
      return "模型不存在";
    case "missing_auth":
      return "未配置凭据";
    case "image_model":
      return "生图模型";
    case "missing_text_input":
      return "不支持文本";
    case "missing_image_input":
      return "不支持图片";
    case "context_window_exceeded":
      return "上下文窗口不足";
  }
}

/**
 * Resolves which model a turn runs on plus its ordered, capability-checked same-tier fallback chain.
 *
 * Precedence:
 * 1. explicit composer/rhythm model (validated; falls to the vision chain when it cannot see images);
 * 2. a model the partner itself named on a routine trigger;
 * 3. the configured tier policy (primary + fallback, subject to `allowQualityDowngrade`);
 * 4. the existing `partner.model -> activeModel -> first enabled with auth` order.
 */
export class ModelResolver {
  constructor(
    private readonly configStore: ConfigStore,
    private readonly providerManager: ProviderManager,
  ) {}

  async resolveTurnPlan(input: ResolveTurnPlanInput): Promise<ResolvedTurnModelPlan> {
    const runtime = await this.providerManager.ensureRuntime();
    const config = this.configStore.getConfig();
    const hasImages = (input.images?.length ?? 0) > 0;
    let tier = inferModelTier({ hasImages });
    // An explicit model belongs to the tier whose policy names it (e.g. the composer picking the
    // critical tier's model makes this a critical turn); otherwise the context decides the tier.
    if (input.explicit) {
      const named = tierOfNamedModel(config.modelPolicy, input.explicit);
      if (named) tier = named;
    }
    const tierPolicy = tierPolicyOf(config.modelPolicy, tier);
    const allowDowngrade = tierPolicy?.allowQualityDowngrade ?? defaultAllowQualityDowngrade(tier);
    const requirements: ModelCapabilityRequirements = {
      requireText: true,
      requireImage: hasImages,
      ...(input.contextTokens !== undefined ? { contextTokens: input.contextTokens } : {}),
    };
    const skipped: ModelCandidateSkip[] = [];
    const fallbacksFor = (primary: ModelSelection, policy: ModelTierPolicy | null, allow: boolean): ModelSelection[] => {
      if (!allow || !policy?.fallback?.length) return [];
      const primaryKey = modelSelectionKey(primary);
      const candidates = policy.fallback.filter((item) => modelSelectionKey(item) !== primaryKey);
      return usableCandidates(runtime, candidates, requirements, skipped).map((item) => item.selection);
    };

    const explicit = input.explicit;
    if (explicit) {
      const check = checkModelCandidate(runtime, explicit, requirements);
      if (!check.ok) {
        if (hasImages && check.reason === "missing_image_input") {
          const visionPolicy = tierPolicyOf(config.modelPolicy, "vision");
          if (visionPolicy) {
            skipped.push({ selection: explicit, reason: check.reason, detail: check.message });
            const visionAllow = visionPolicy.allowQualityDowngrade ?? defaultAllowQualityDowngrade("vision");
            const chainCandidates = visionAllow
              ? [visionPolicy.primary, ...(visionPolicy.fallback ?? [])]
              : [visionPolicy.primary];
            const chain = usableCandidates(runtime, chainCandidates, requirements, skipped);
            const first = chain[0];
            if (first) {
              return {
                tier: "vision",
                source: "vision_override",
                primary: first.selection,
                primaryModel: first.model,
                fallbacks: chain.slice(1).map((item) => item.selection),
                allowQualityDowngrade: visionAllow,
                skipped: [...skipped],
              };
            }
            throw this.tierUnavailableError("vision", visionPolicy.primary, skipped, !visionAllow);
          }
        }
        // A tier that forbids downgrade refuses the turn when its (explicit) primary fails the
        // capability check — configured fallbacks are not silently promoted in its place.
        if (tierPolicy && !allowDowngrade) {
          skipped.push({ selection: explicit, reason: check.reason, detail: check.message });
          throw this.tierUnavailableError(tier, explicit, skipped, true);
        }
        throw this.explicitCapabilityError(explicit, check);
      }
      return {
        tier,
        source: "explicit",
        primary: explicit,
        primaryModel: check.model,
        fallbacks: fallbacksFor(explicit, tierPolicy, allowDowngrade),
        allowQualityDowngrade: allowDowngrade,
        skipped: [...skipped],
      };
    }

    const partner = this.configStore.getPartner(input.thread.partnerId);
    // provider:"acp" addresses the ACP session, not a Pi model — it never overrides a Pi turn.
    // A partner-named model keeps overriding autonomous triggers (rhythm/inbox/worker_callback) —
    // that is the person naming a model for that work — but never the person's own interactive turns.
    const autonomousTrigger = input.triggerSource !== undefined && input.triggerSource !== "user";
    if (autonomousTrigger && partner?.model && partner.model.provider !== "acp") {
      const partnerModel = partner.model;
      const check = checkModelCandidate(runtime, partnerModel, requirements);
      if (!check.ok) throw this.explicitCapabilityError(partnerModel, check);
      // A partner-named model is the person naming a model for that work: its own tier (when a tier
      // policy names it) decides fallbacks and thinking level — S1 review R-3, 2026-12-19.
      const partnerTier = tierOfNamedModel(config.modelPolicy, partnerModel) ?? tier;
      const partnerTierPolicy = tierPolicyOf(config.modelPolicy, partnerTier);
      const partnerAllowDowngrade = partnerTierPolicy?.allowQualityDowngrade ?? defaultAllowQualityDowngrade(partnerTier);
      return {
        tier: partnerTier,
        source: "partner_override",
        primary: partnerModel,
        primaryModel: check.model,
        fallbacks: fallbacksFor(partnerModel, partnerTierPolicy, partnerAllowDowngrade),
        allowQualityDowngrade: partnerAllowDowngrade,
        skipped: [...skipped],
      };
    }

    if (tierPolicy) {
      if (!allowDowngrade) {
        const check = checkModelCandidate(runtime, tierPolicy.primary, requirements);
        if (!check.ok) {
          skipped.push({ selection: tierPolicy.primary, reason: check.reason, detail: check.message });
          throw this.tierUnavailableError(tier, tierPolicy.primary, skipped, true);
        }
        return {
          tier,
          source: "policy",
          primary: tierPolicy.primary,
          primaryModel: check.model,
          fallbacks: [],
          allowQualityDowngrade: false,
          skipped: [...skipped],
        };
      }
      const chainCandidates = [tierPolicy.primary, ...(tierPolicy.fallback ?? [])];
      const chain = usableCandidates(runtime, chainCandidates, requirements, skipped);
      const first = chain[0];
      if (!first) throw this.tierUnavailableError(tier, tierPolicy.primary, skipped, false);
      return {
        tier,
        source: "policy",
        primary: first.selection,
        primaryModel: first.model,
        fallbacks: chain.slice(1).map((item) => item.selection),
        allowQualityDowngrade: true,
        skipped: [...skipped],
      };
    }

    const legacy = await resolveModelSelection(this.configStore, this.providerManager, input.thread, undefined);
    if (!legacy) {
      throw new Error(
        "尚未选择模型。请先在输入栏模型选择器或「设置 → 模型服务」中启用并选择一个模型；你的输入已保留。",
      );
    }
    const legacyCheck = checkModelCandidate(runtime, legacy, requirements);
    if (!legacyCheck.ok) throw this.explicitCapabilityError(legacy, legacyCheck);
    return {
      tier,
      source: "legacy",
      primary: legacy,
      primaryModel: legacyCheck.model,
      fallbacks: [],
      allowQualityDowngrade: allowDowngrade,
      skipped: [...skipped],
    };
  }

  private vaultHint(provider: string): string {
    const vaultStatus = this.providerManager.getVaultStatus();
    return vaultStatus.status === "vault_locked"
      ? "当前凭据库尚未解锁，请前往「设置 → 模型服务」点击「系统授权解锁」；"
      : `尚未为 ${provider} 配置 API Key 或订阅登录，请前往「设置 → 模型服务」配置；`;
  }

  private explicitCapabilityError(
    selection: ModelSelection,
    failure: Extract<CandidateCheckResult, { readonly ok: false }>,
  ): Error {
    switch (failure.reason) {
      case "model_not_found":
        return new Error(`${failure.message}。请切换其他模型；你的输入已保留，没有执行任何操作。`);
      case "missing_auth":
        return new Error(`${this.vaultHint(selection.provider)}你的输入已保留，没有执行任何操作。`);
      case "image_model":
        return new Error(
          `${failure.message}。请在模型选择器另选对话模型，生图请使用生图工具（即将上线）；你的输入已保留，没有执行任何操作。`,
        );
      case "missing_text_input":
        return new Error(`${failure.message}。请切换其他模型；你的输入已保留，没有执行任何操作。`);
      case "missing_image_input":
        return new Error(
          `${failure.message}，这条消息没有发出。请到「设置 → 模型服务 → 主脑分档」为 vision 档配置能看图的模型，或把图片里的内容粘贴成文字；你的输入已保留，没有执行任何操作。`,
        );
      case "context_window_exceeded":
        return new Error(
          `${failure.message}。请新开对话、精简上下文，或到「设置 → 模型服务 → 主脑分档」选择更大窗口的模型；你的输入已保留，没有执行任何操作。`,
        );
    }
  }

  private tierUnavailableError(
    tier: ModelTier,
    primary: ModelSelection,
    skipped: readonly ModelCandidateSkip[],
    downgradeForbidden: boolean,
  ): Error {
    const reasons = skipped
      .map((item) => `${item.selection.provider}/${item.selection.modelId}（${rejectionLabel(item.reason)}）`)
      .join("、");
    const primaryLabel = `${primary.provider}/${primary.modelId}`;
    if (downgradeForbidden) {
      return new Error(
        `「${TIER_LABELS[tier]}」档（${tier}）已禁止静默降级，但达标的主模型 ${primaryLabel} 当前不可用${reasons ? `（${reasons}）` : ""}。请到「设置 → 模型服务 → 主脑分档」为该档配置可用模型，或等待额度/服务恢复后再试；你的输入、草稿与任务状态完好保留，没有执行任何操作。`,
      );
    }
    return new Error(
      `「${TIER_LABELS[tier]}」档（${tier}）没有可用的模型候选${reasons ? `（${reasons}）` : ""}。请到「设置 → 模型服务 → 主脑分档」检查该档主模型和备用模型的配置、凭据与上下文窗口，或等待额度恢复后再重试；你的输入、草稿与任务状态完好保留，没有执行任何操作。`,
    );
  }
}

export const MAX_MODEL_FALLBACK_SWITCHES = 2;

export interface ModelSwitchCandidate {
  readonly selection: ModelSelection;
  readonly model: RuntimeModel;
}

export interface ModelRecoveryPolicy {
  readonly tier: ModelTier;
  readonly allowQualityDowngrade: boolean;
  readonly maxSwitches: number;
  readonly fallbackCandidates: readonly ModelSelection[];
  readonly requiresImage: boolean;
  /**
   * Next capability-checked fallback that has not been attempted yet. Returns null when the tier
   * forbids downgrade (critical without explicit opt-in), no candidate is left, or the current
   * context no longer fits any remaining candidate.
   */
  nextFallback(attemptedKeys: ReadonlySet<string>, contextTokens: number): ModelSwitchCandidate | null;
}

export function createModelRecoveryPolicy(input: {
  readonly runtime: CapabilityRuntime;
  readonly tier: ModelTier;
  readonly allowQualityDowngrade: boolean;
  readonly fallbackCandidates: readonly ModelSelection[];
  readonly requiresImage?: boolean;
  readonly maxSwitches?: number;
}): ModelRecoveryPolicy {
  const requiresImage = input.requiresImage ?? false;
  return {
    tier: input.tier,
    allowQualityDowngrade: input.allowQualityDowngrade,
    maxSwitches: input.maxSwitches ?? MAX_MODEL_FALLBACK_SWITCHES,
    fallbackCandidates: [...input.fallbackCandidates],
    requiresImage,
    nextFallback(attemptedKeys, contextTokens) {
      if (input.tier === "critical" && !input.allowQualityDowngrade) return null;
      for (const selection of input.fallbackCandidates) {
        if (attemptedKeys.has(modelSelectionKey(selection))) continue;
        const check = checkModelCandidate(input.runtime, selection, {
          requireText: true,
          requireImage: requiresImage,
          contextTokens,
        });
        if (check.ok) return { selection, model: check.model };
      }
      return null;
    },
  };
}
