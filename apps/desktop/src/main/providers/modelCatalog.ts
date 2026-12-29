import { getSupportedThinkingLevels, isModelType, type AnyModel } from "@earendil-works/pi-ai";
import type { ModelRuntime } from "@earendil-works/pi-coding-agent";
import type { ModelSelection, ThreadRecord } from "@shared/domain";
import type { ModelSummary } from "@shared/ipc";
import type { ConfigStore } from "../storage/configStore";
import type { ProviderManager } from "./providerManager";

const LOOPBACK_BASE_URL = /^https?:\/\/(127\.0\.0\.1|localhost|\[::1\])(?::|\/|$)/i;

/**
 * The one fact that decides whether a model may be offered as a conversation model: pi-ai's own
 * word on the catalog entry (`type`; entries without it are chat models). Image / classifier models
 * carry their type in metadata — no id-pattern guessing.
 */
export function isChatConversationModel(model: AnyModel): boolean {
  return isModelType(model, "chat");
}

/** Every chat model the runtime knows, with the facts the picker shows. Unknown windows stay empty — never synthesized. */
export async function listModelCatalog(providerManager: ProviderManager): Promise<readonly ModelSummary[]> {
  const runtime = await providerManager.ensureRuntime();
  const enabledRefs = await providerManager.listEnabledModels();
  const enabledSet = new Set(enabledRefs.map((ref) => `${ref.providerId}/${ref.modelId}`));
  const disabledProviders = new Set(await providerManager.listDisabledProviders());
  const providerNames = new Map(runtime.getProviders().map((p) => [p.id, p.name]));
  return runtime.getModels()
    .filter(isChatConversationModel)
    .map((model) => ({
    provider: model.provider,
    providerName: providerNames.get(model.provider) ?? model.provider,
    modelId: model.id,
    name: model.name,
    contextWindow: model.contextWindow > 0 ? model.contextWindow : undefined,
    maxTokens: model.maxTokens > 0 ? model.maxTokens : undefined,
    hasAuth: runtime.hasConfiguredAuth(model.provider),
    enabled: enabledSet.has(`${model.provider}/${model.id}`),
    providerEnabled: !disabledProviders.has(model.provider),
    isLoopback: LOOPBACK_BASE_URL.test(model.baseUrl ?? ""),
    // Pi's own word on what the model supports — including its opt-in rule for xhigh/max — so the
    // picker never offers a level the engine would clamp. A model without reasoning gets none.
    ...(model.reasoning ? { thinkingLevels: getSupportedThinkingLevels(model) } : {}),
  }));
}

/**
 * Which model a thread's next turn runs on, by precedence: the model chosen in the composer for this
 * message → the partner's own model → the app-wide active model → the first enabled model that has auth.
 */
export async function resolveModelSelection(
  configStore: ConfigStore,
  providerManager: ProviderManager,
  thread: ThreadRecord,
  explicit?: ModelSelection,
): Promise<ModelSelection | null> {
  if (explicit) return explicit;
  const partner = configStore.getPartner(thread.partnerId);
  // provider:"acp" addresses the ACP session, not a Pi model — it never selects here.
  if (partner?.model && partner.model.provider !== "acp") return partner.model;
  const configured = configStore.getConfig().activeModel;
  if (configured) return configured;

  const runtime = await providerManager.ensureRuntime();
  const enabled = await providerManager.listEnabledModels();
  for (const ref of enabled) {
    if (runtime.getModel(ref.providerId, ref.modelId) && runtime.hasConfiguredAuth(ref.providerId)) {
      return { provider: ref.providerId, modelId: ref.modelId };
    }
  }
  return null;
}

/**
 * The model a thread's new turn runs on. Each way this can fail is said in full to the user — no
 * model selected, the selected model gone, the provider without credentials — and the draft is
 * always described as kept, because nothing has been sent at that point.
 */
export async function resolveTurnModel(
  configStore: ConfigStore,
  providerManager: ProviderManager,
  thread: ThreadRecord,
  explicit?: ModelSelection,
): Promise<NonNullable<ReturnType<ModelRuntime["getModel"]>>> {
  const selection = await resolveModelSelection(configStore, providerManager, thread, explicit);
  if (!selection) {
    throw new Error(
      "尚未选择模型。请先在输入栏模型选择器或「设置 → 模型服务」中启用并选择一个模型；你的输入已保留。",
    );
  }
  const runtime = await providerManager.ensureRuntime();
  const model = runtime.getModel(selection.provider, selection.modelId);
  if (!model) {
    throw new Error(`模型 ${selection.provider}/${selection.modelId} 不可用。请切换其他模型；你的输入已保留。`);
  }
  if (!isChatConversationModel(model)) {
    throw new Error(
      `模型 ${selection.provider}/${selection.modelId} 是生图模型，不能作为对话模型。请在模型选择器另选对话模型，生图请使用生图工具（即将上线）；你的输入已保留。`,
    );
  }
  if (!runtime.hasConfiguredAuth(selection.provider)) {
    const vaultStatus = providerManager.getVaultStatus();
    const hint =
      vaultStatus.status === "vault_locked"
        ? "当前凭据库尚未解锁，请前往「设置 → 模型服务」点击「系统授权解锁」；"
        : `尚未为 ${selection.provider} 配置 API Key 或订阅登录，请前往「设置 → 模型服务」配置；`;
    throw new Error(`${hint}你的输入已保留。`);
  }
  return model;
}
