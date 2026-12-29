/**
 * Shared provider, model catalog, enabled-models, and Keychain vault contracts.
 * 100% compatible with existing `providers.json`, `enabled-models.json`,
 * `provider-model-catalog.json`, and `jinn/vault/provider-store.enc`.
 */

export type ApiType =
  | "openai-completions"
  | "openai-responses"
  | "azure-openai-responses"
  | "openai-codex-responses"
  | "anthropic-messages"
  | "bedrock-converse-stream"
  | "google-generative-ai"
  | "google-vertex"
  | "mistral-conversations"
  | "pi-messages";

export const CUSTOM_PROVIDER_API_TYPES: readonly ApiType[] = [
  "openai-completions",
  "openai-responses",
  "anthropic-messages",
  "google-generative-ai",
  "azure-openai-responses",
  "openai-codex-responses",
  "google-vertex",
  "mistral-conversations",
];

export type ProviderAuthMode = "api-key" | "none";

export interface ModelCostConfig {
  readonly input: number;
  readonly output: number;
  readonly cacheRead?: number;
  readonly cacheWrite?: number;
}

export interface ModelConfig {
  readonly id: string;
  readonly name: string;
  readonly reasoning?: boolean;
  readonly input?: readonly ("text" | "image")[];
  readonly contextWindow?: number;
  readonly maxTokens?: number;
  readonly cost?: ModelCostConfig;
}

export interface ModelInput {
  readonly id: string;
  readonly name?: string;
  readonly reasoning?: boolean;
  readonly input?: readonly ("text" | "image")[];
  readonly contextWindow?: number;
  readonly maxTokens?: number;
  readonly cost?: ModelCostConfig;
}

export interface ModelRef {
  readonly providerId: string;
  readonly modelId: string;
}

export interface ProviderInput {
  readonly id: string;
  readonly name: string;
  readonly api: ApiType;
  readonly baseUrl?: string;
  readonly authMode?: ProviderAuthMode;
}

export interface ProviderCatalogStatus {
  readonly source: "dependency" | "fetched" | "manual";
  readonly fetchedAt?: string;
  readonly refreshable: boolean;
  readonly refreshReason?: string;
  readonly lastRefreshError?: string;
  readonly manualModelIds?: readonly string[];
}

export interface ProviderOAuthMeta {
  readonly name: string;
  readonly isSubscription: boolean;
  readonly loginLabel?: string;
}

export type ProviderOAuthStatus = "idle" | "running" | "succeeded" | "failed" | "cancelled";

export interface ProviderOAuthSelectOption {
  readonly id: string;
  readonly label: string;
  readonly description?: string;
}

export interface ProviderOAuthPromptView {
  readonly promptId: string;
  readonly type: "text" | "secret" | "select" | "manual_code";
  readonly message: string;
  readonly placeholder?: string;
  readonly options?: readonly ProviderOAuthSelectOption[];
}

export interface ProviderOAuthDeviceCodeView {
  readonly userCode: string;
  readonly verificationUri: string;
  readonly expiresInSeconds?: number;
}

export interface ProviderOAuthAuthUrlView {
  readonly url: string;
  readonly instructions?: string;
}

export interface ProviderOAuthInfoLink {
  readonly url: string;
  readonly label?: string;
}

export interface ProviderOAuthInfoView {
  readonly message: string;
  readonly links?: readonly ProviderOAuthInfoLink[];
}

export interface ProviderOAuthSessionState {
  readonly sessionId: string | null;
  readonly providerId: string;
  readonly status: ProviderOAuthStatus;
  readonly progressMessage: string | null;
  readonly info: ProviderOAuthInfoView | null;
  readonly authUrl: ProviderOAuthAuthUrlView | null;
  readonly deviceCode: ProviderOAuthDeviceCodeView | null;
  readonly prompt: ProviderOAuthPromptView | null;
  readonly error: string | null;
  readonly updatedAt: string;
}

export interface ProviderListItem {
  readonly id: string;
  readonly name: string;
  readonly source: "builtin" | "user";
  readonly api: ApiType;
  readonly baseUrl?: string;
  readonly authMode: ProviderAuthMode;
  readonly supportsApiKey: boolean;
  readonly oauth?: ProviderOAuthMeta;
  readonly hasApiKey: boolean;
  readonly authType?: "api_key" | "oauth" | "none";
  readonly modelCount: number;
  readonly enabledModelCount: number;
  readonly modelCatalog: ProviderCatalogStatus;
  /**
   * Off hides the provider from the model picker and nothing else. Read it as `enabled !== false`:
   * absent means on, so a provider from before the switch existed is never lost.
   */
  readonly enabled?: boolean;
}

export interface ProviderDetail {
  readonly id: string;
  readonly name: string;
  readonly source: "builtin" | "user";
  readonly readonly: boolean;
  readonly api: ApiType;
  readonly baseUrl?: string;
  readonly authMode: ProviderAuthMode;
  readonly supportsApiKey: boolean;
  readonly oauth?: ProviderOAuthMeta;
  readonly hasApiKey: boolean;
  readonly authType?: "api_key" | "oauth" | "none";
  readonly models: readonly ModelConfig[];
  readonly modelCatalog: ProviderCatalogStatus;
  /** As on `ProviderListItem`: off hides the provider from the model picker and nothing else; absent means on. */
  readonly enabled?: boolean;
}

export interface ProviderRefreshResult {
  readonly providerId: string;
  readonly modelCount: number;
  readonly added: number;
  readonly updated: number;
  readonly removed: number;
  readonly fetchedAt: string;
  /**
   * Present when the sync could not read an online model list and fell back instead — the built-in
   * baseline was restored. What happened, said plainly; the interface shows this instead of the
   * usual summary, because "已同步 N 个模型" would claim a listing the service never gave.
   */
  readonly notice?: string;
}

export interface ProviderTestResult {
  readonly ok: boolean;
  readonly message: string;
}

export interface VaultStatusView {
  readonly status: "ready" | "vault_locked";
  readonly failureReason: string | null;
  readonly recoveryAction: "authorize" | "retry" | "repair";
}
