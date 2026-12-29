import { join } from "node:path";
import type { Provider } from "@earendil-works/pi-ai";
import { ModelRuntime } from "@earendil-works/pi-coding-agent";
import type {
  ApiType,
  ModelConfig,
  ModelInput,
  ModelRef,
  ProviderCatalogStatus,
  ProviderDetail,
  ProviderInput,
  ProviderListItem,
  ProviderOAuthMeta,
  ProviderRefreshResult,
  ProviderTestResult,
  VaultStatusView,
} from "@shared/providers";
import type { CredentialVault } from "../storage/credentialVault";
import type { VaultCredentialStore } from "../storage/vaultCredentialStore";
import type { IncidentSink } from "../lifecycle/incidentBundle";
import {
  fetchRemoteModels,
  mergeRemoteModels,
  modelFetchReason,
  resolveProviderCatalogBaseUrl,
} from "./catalogSync";
import { EnabledModelsStore } from "./enabledModelsStore";
import { ProviderModelCatalogStore, type StoredModelCatalog } from "./modelCatalogStore";
import {
  buildBuiltinCatalogOverlayProvider,
  buildCustomProvider,
  modelToConfig,
  type ModelTracingResolver,
} from "./providerModelAdapter";
import { type StoredProvider, UserProviderStore } from "./userProviderStore";

/**
 * Single model-agnostic Provider Manager wrapping Pi 1.8.0's `ModelRuntime`.
 *
 * Directly reuses existing userData stores with zero synthetic limit poisoning:
 *   - `userData/jinn/vault/provider-store.enc` (`VaultCredentialStore`)
 *   - `userData/providers.json` (`UserProviderStore`)
 *   - `userData/enabled-models.json` (`EnabledModelsStore`)
 *   - `userData/provider-model-catalog.json` (`ProviderModelCatalogStore`)
 */
export class ProviderManager {
  private runtime: ModelRuntime | null = null;
  private ensuringRuntime: Promise<ModelRuntime> | null = null;
  private readonly userStore: UserProviderStore;
  private readonly enabledStore: EnabledModelsStore;
  private readonly catalogStore: ProviderModelCatalogStore;
  private readonly builtinProviders = new Map<string, Provider>();
  private readonly lastErrors = new Map<string, string>();
  /** Pi's own models file, kept inside Jinn's data directory. */
  private readonly modelsPath: string;
  /** Maps a Pi session id to its Jinn thread (and active tier) for loopback gateway tracing headers. */
  private modelTracingResolver: ModelTracingResolver | undefined;
  private incidentSink: IncidentSink | undefined;
  private readonly tracingResolver: ModelTracingResolver = (sessionId) => this.modelTracingResolver?.(sessionId);

  constructor(
    userDataDir: string,
    private readonly vault: CredentialVault,
    private readonly credentials: VaultCredentialStore,
  ) {
    this.modelsPath = join(userDataDir, "pi-models.json");
    this.userStore = new UserProviderStore(userDataDir);
    this.enabledStore = new EnabledModelsStore(userDataDir);
    this.catalogStore = new ProviderModelCatalogStore(userDataDir);
  }

  /** Wired by the host once the session map exists; providers built earlier pick it up lazily. */
  setModelTracingResolver(resolver: ModelTracingResolver | undefined): void {
    this.modelTracingResolver = resolver;
  }

  /** Wires an optional runtime tripwire sink to surface model runtime refresh failures instead of swallowing them. */
  setIncidentSink(sink: IncidentSink | undefined): void {
    this.incidentSink = sink;
  }

  private async refreshRuntimeBestEffort(
    runtime: ModelRuntime,
    context: string,
    options: Parameters<ModelRuntime["refresh"]>[0] = { allowNetwork: false },
  ): Promise<void> {
    try {
      await runtime.refresh(options);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      console.warn(`[Jinn Providers] runtime.refresh failed during ${context}: ${message}`);
      this.incidentSink?.({
        kind: "silent_or_uncaught_error",
        severity: "warn",
        source: `providerManager.${context}`,
        summary: `模型运行时刷新失败（${context}）：${message}`,
        dedupeKey: `provider_refresh:${context}`,
        error,
      });
    }
  }

  async ensureRuntime(): Promise<ModelRuntime> {
    if (this.runtime) return this.runtime;
    if (this.ensuringRuntime) return this.ensuringRuntime;
    this.ensuringRuntime = this.initRuntime().finally(() => {
      this.ensuringRuntime = null;
    });
    return this.ensuringRuntime;
  }

  private async initRuntime(): Promise<ModelRuntime> {
    const runtime = await ModelRuntime.create({
      credentials: this.credentials,
      // Inside Jinn's data directory. Left to its default, the runtime read its models from
      // `~/.pi/agent/models.json` — the Pi command line's file — and wrote a cache next to it.
      modelsPath: this.modelsPath,
      refreshOnCreate: false,
      allowModelNetwork: false,
    });
    for (const provider of runtime.getProviders()) {
      this.builtinProviders.set(provider.id, provider);
      const cached = this.catalogStore.get(provider.id);
      if (cached && cached.models.length > 0) {
        runtime.registerNativeProvider(buildBuiltinCatalogOverlayProvider(provider, cached, this.tracingResolver));
      }
    }
    for (const stored of this.userStore.list()) {
      try {
        runtime.registerNativeProvider(buildCustomProvider(stored, this.tracingResolver));
      } catch {
        // Isolate malformed custom provider without blocking startup
      }
    }
    await this.refreshRuntimeBestEffort(runtime, "initRuntime");
    this.runtime = runtime;
    return runtime;
  }

  getVaultStatus(): VaultStatusView {
    return { status: this.vault.status, failureReason: this.vault.failureReason, recoveryAction: this.vault.recoveryAction };
  }

  async retryVaultUnlock(allowUserInteraction = true): Promise<VaultStatusView> {
    // `CredentialVault.initialize` itself refuses to overwrite when encrypted files already exist.
    await this.vault.initialize({ createIfMissing: true, allowUserInteraction });
    if (this.vault.status === "ready" && this.runtime) {
      await this.refreshRuntimeBestEffort(this.runtime, "retryVaultUnlock");
    }
    return this.getVaultStatus();
  }

  async listEnabledModels(): Promise<readonly ModelRef[]> { return this.enabledStore.list(); }
  async enableModel(ref: ModelRef): Promise<readonly ModelRef[]> { await this.enabledStore.enable(ref); return this.enabledStore.list(); }
  async disableModel(ref: ModelRef): Promise<readonly ModelRef[]> { await this.enabledStore.disable(ref); return this.enabledStore.list(); }
  /** The providers switched off for the model picker; every other provider is on. */
  async listDisabledProviders(): Promise<readonly string[]> { return this.enabledStore.listDisabledProviders(); }

  /**
   * Switches a provider off for the model picker or back on, built-in or custom alike. It is a
   * picker filter only: the provider stays registered, keeps its key and models, and a model picked
   * before its provider was switched off keeps running until another is chosen.
   */
  async setProviderEnabled(providerId: string, enabled: boolean): Promise<void> {
    const runtime = await this.ensureRuntime();
    if (!runtime.getProvider(providerId)) throw new Error(`未找到服务商：${providerId}`);
    await this.enabledStore.setProviderEnabled(providerId, enabled);
  }

  async listProviders(): Promise<readonly ProviderListItem[]> {
    const runtime = await this.ensureRuntime();
    const creds = await this.credentials.list().catch(() => []);
    const credMap = new Map(creds.map((c) => [c.providerId, c.type]));
    const enabled = this.enabledStore.list();
    const enabledCounts = new Map<string, number>();
    for (const ref of enabled) {
      enabledCounts.set(ref.providerId, (enabledCounts.get(ref.providerId) ?? 0) + 1);
    }
    const disabledProviders = new Set(this.enabledStore.listDisabledProviders());
    const userMap = new Map(this.userStore.list().map((p) => [p.id, p]));

    return runtime
      .getProviders()
      .map((provider): ProviderListItem => {
        const stored = userMap.get(provider.id);
        const isUser = Boolean(stored) && !this.builtinProviders.has(provider.id);
        const api = this.resolveProviderApi(provider, stored);
        const authMode = stored?.authMode ?? "api-key";
        const credType = credMap.get(provider.id);
        const supportsApiKey = Boolean(provider.auth?.apiKey);
        const oauth = this.extractOAuthMeta(provider);
        const hasApiKey =
          authMode === "none" || Boolean(credType) || runtime.hasConfiguredAuth(provider.id);
        return {
          id: provider.id,
          name: stored?.name ?? provider.name,
          source: isUser ? "user" : "builtin",
          api,
          baseUrl: stored?.baseUrl ?? provider.baseUrl,
          authMode,
          supportsApiKey,
          ...(oauth ? { oauth } : {}),
          hasApiKey,
          authType: authMode === "none" ? "none" : credType,
          modelCount: provider.getModels().length,
          enabledModelCount: enabledCounts.get(provider.id) ?? 0,
          modelCatalog: this.buildCatalogStatus(provider.id, api, stored?.baseUrl ?? provider.baseUrl),
          enabled: !disabledProviders.has(provider.id),
        };
      })
      .sort((a, b) => Number(b.source === "user") - Number(a.source === "user") || a.name.localeCompare(b.name));
  }

  async getProviderDetail(providerId: string): Promise<ProviderDetail | null> {
    const runtime = await this.ensureRuntime();
    const provider = runtime.getProvider(providerId);
    if (!provider) return null;
    const stored = this.userStore.get(providerId);
    const isBuiltin = this.builtinProviders.has(providerId);
    const api = this.resolveProviderApi(provider, stored);
    const authMode = stored?.authMode ?? "api-key";
    const cred = await this.credentials.read(providerId).catch(() => undefined);
    const supportsApiKey = Boolean(provider.auth?.apiKey);
    const oauth = this.extractOAuthMeta(provider);
    const hasApiKey =
      authMode === "none" || Boolean(cred) || runtime.hasConfiguredAuth(providerId);

    return {
      id: provider.id,
      name: stored?.name ?? provider.name,
      source: isBuiltin ? "builtin" : "user",
      readonly: isBuiltin,
      api,
      baseUrl: stored?.baseUrl ?? provider.baseUrl,
      authMode,
      supportsApiKey,
      ...(oauth ? { oauth } : {}),
      hasApiKey,
      authType: authMode === "none" ? "none" : cred?.type,
      models: provider.getModels().map(modelToConfig),
      modelCatalog: this.buildCatalogStatus(providerId, api, stored?.baseUrl ?? provider.baseUrl),
      enabled: !this.enabledStore.listDisabledProviders().includes(providerId),
    };
  }

  async createCustomProvider(input: ProviderInput): Promise<ProviderDetail> {
    const runtime = await this.ensureRuntime();
    if (this.builtinProviders.has(input.id.trim())) {
      throw new Error(`标识 "${input.id}" 已被内置服务商占用，请换一个唯一标识。`);
    }
    const created = await this.userStore.create(input);
    runtime.registerNativeProvider(buildCustomProvider(created, this.tracingResolver));
    await this.refreshRuntimeBestEffort(runtime, "createCustomProvider");
    const detail = await this.getProviderDetail(created.id);
    if (!detail) throw new Error("创建服务商后未能读取详情");
    return detail;
  }

  async updateCustomProvider(id: string, patch: Partial<Omit<ProviderInput, "id">>): Promise<ProviderDetail> {
    const runtime = await this.ensureRuntime();
    const updated = await this.userStore.update(id, patch);
    runtime.registerNativeProvider(buildCustomProvider(updated, this.tracingResolver));
    await this.refreshRuntimeBestEffort(runtime, "updateCustomProvider");
    const detail = await this.getProviderDetail(id);
    if (!detail) throw new Error("更新服务商后未能读取详情");
    return detail;
  }

  async deleteCustomProvider(id: string): Promise<void> {
    const runtime = await this.ensureRuntime();
    if (this.builtinProviders.has(id)) {
      throw new Error("内置服务商不可删除，可清除密钥或停用其模型。");
    }
    await this.userStore.delete(id);
    await this.catalogStore.delete(id).catch(() => undefined);
    await this.enabledStore.removeProvider(id);
    await this.credentials.delete(id).catch(() => undefined);
    runtime.unregisterProvider(id);
    await this.refreshRuntimeBestEffort(runtime, "deleteCustomProvider");
  }

  async setProviderApiKey(providerId: string, apiKey: string): Promise<void> {
    const runtime = await this.ensureRuntime();
    const trimmed = apiKey.trim();
    if (!trimmed) throw new Error("API 密钥不能为空。");
    await this.credentials.modify(providerId, async () => ({ type: "api_key", key: trimmed }));
    await this.refreshRuntimeBestEffort(runtime, "setProviderApiKey");
  }

  async clearProviderApiKey(providerId: string): Promise<void> {
    const runtime = await this.ensureRuntime();
    await this.credentials.delete(providerId);
    await runtime.removeRuntimeApiKey(providerId).catch((error: unknown) => {
      console.warn(`[Jinn Providers] removeRuntimeApiKey failed for ${providerId}: ${error instanceof Error ? error.message : String(error)}`);
    });
    await this.refreshRuntimeBestEffort(runtime, "clearProviderApiKey");
  }

  async logoutProvider(providerId: string): Promise<void> {
    const runtime = await this.ensureRuntime();
    await runtime.logout(providerId);
    await this.refreshRuntimeBestEffort(runtime, "logoutProvider");
  }

  async settleCredentialWrites(): Promise<void> {
    if (!this.runtime) return;
    await this.runtime.settleCredentialWrites();
  }

  async addModel(providerId: string, input: ModelInput): Promise<ProviderDetail> {
    const runtime = await this.ensureRuntime();
    const cleanId = input.id.trim();
    if (!cleanId) throw new Error("请填写模型 ID。");
    const newModel: ModelConfig = {
      id: cleanId,
      name: input.name?.trim() || cleanId,
      reasoning: input.reasoning,
      input: input.input,
      contextWindow: input.contextWindow,
      maxTokens: input.maxTokens,
      cost: input.cost,
    };

    if (this.builtinProviders.has(providerId)) {
      const baseline = this.builtinProviders.get(providerId)!;
      const prev = this.catalogStore.get(providerId);
      const currentModels = prev?.models ?? baseline.getModels().map(modelToConfig);
      if (currentModels.some((m) => m.id === cleanId)) {
        throw new Error(`模型 "${cleanId}" 已存在。`);
      }
      const nextCatalog: StoredModelCatalog = {
        fetchedAt: prev?.fetchedAt ?? new Date().toISOString(),
        catalogSource: prev?.catalogSource ?? "manual",
        models: [...currentModels, newModel],
        manualModelIds: [...new Set([...(prev?.manualModelIds ?? []), cleanId])],
        modelTransports: prev?.modelTransports,
        manualCostOverrideModelIds: prev?.manualCostOverrideModelIds,
      };
      await this.catalogStore.set(providerId, nextCatalog);
      runtime.registerNativeProvider(buildBuiltinCatalogOverlayProvider(baseline, nextCatalog, this.tracingResolver));
    } else {
      await this.userStore.addModel(providerId, newModel);
      const updated = this.userStore.get(providerId);
      if (updated) runtime.registerNativeProvider(buildCustomProvider(updated, this.tracingResolver));
    }

    await this.enabledStore.enable({ providerId, modelId: cleanId });
    await this.refreshRuntimeBestEffort(runtime, "addModel");
    const detail = await this.getProviderDetail(providerId);
    if (!detail) throw new Error("添加模型后未能读取服务商详情");
    return detail;
  }

  /**
   * Says for a model whether it takes images, where its service did not say. A model nobody said so
   * for is never handed an image (see `imagesAcceptedBy`).
   */
  async setModelAcceptsImage(providerId: string, modelId: string, acceptsImage: boolean): Promise<ProviderDetail> {
    const input: ModelConfig["input"] = acceptsImage ? ["text", "image"] : ["text"];
    const runtime = await this.ensureRuntime();
    const baseline = this.builtinProviders.get(providerId);
    if (baseline) {
      const prev = this.catalogStore.get(providerId);
      const seedModels: ModelConfig[] =
        prev?.models ?? runtime.getModels(providerId).map(modelToConfig);
      const nextModels = seedModels.some((m) => m.id === modelId)
        ? seedModels.map((m) => (m.id === modelId ? { ...m, input } : m))
        : [...seedModels, { id: modelId, name: modelId, input }];
      const nextCatalog: StoredModelCatalog = {
        ...prev,
        fetchedAt: prev?.fetchedAt ?? new Date().toISOString(),
        catalogSource: prev?.catalogSource ?? "manual",
        models: nextModels,
      };
      await this.catalogStore.set(providerId, nextCatalog);
      runtime.registerNativeProvider(buildBuiltinCatalogOverlayProvider(baseline, nextCatalog, this.tracingResolver));
    } else {
      await this.userStore.setModelAcceptsImage(providerId, modelId, acceptsImage);
      const updated = this.userStore.get(providerId);
      if (updated) runtime.registerNativeProvider(buildCustomProvider(updated, this.tracingResolver));
    }
    await this.refreshRuntimeBestEffort(runtime, "setModelAcceptsImage");
    const detail = await this.getProviderDetail(providerId);
    if (!detail) throw new Error("设置后未能读取服务商详情；这次设置是否生效不确定，刷新页面后再看。");
    return detail;
  }

  async deleteModel(providerId: string, modelId: string): Promise<ProviderDetail> {
    const runtime = await this.ensureRuntime();
    if (this.builtinProviders.has(providerId)) {
      const baseline = this.builtinProviders.get(providerId)!;
      const prev = this.catalogStore.get(providerId);
      if (prev) {
        const nextCatalog: StoredModelCatalog = {
          ...prev,
          models: prev.models.filter((m) => m.id !== modelId),
          manualModelIds: (prev.manualModelIds ?? []).filter((id) => id !== modelId),
        };
        await this.catalogStore.set(providerId, nextCatalog);
        runtime.registerNativeProvider(buildBuiltinCatalogOverlayProvider(baseline, nextCatalog, this.tracingResolver));
      }
    } else {
      await this.userStore.deleteModel(providerId, modelId);
      const updated = this.userStore.get(providerId);
      if (updated) runtime.registerNativeProvider(buildCustomProvider(updated, this.tracingResolver));
    }
    await this.enabledStore.disable({ providerId, modelId });
    await this.refreshRuntimeBestEffort(runtime, "deleteModel");
    const detail = await this.getProviderDetail(providerId);
    if (!detail) throw new Error("删除模型后未能读取服务商详情");
    return detail;
  }

  async refreshProviderModels(providerId: string): Promise<ProviderRefreshResult> {
    const runtime = await this.ensureRuntime();
    const provider = runtime.getProvider(providerId);
    if (!provider) throw new Error(`未找到服务商：${providerId}`);
    const stored = this.userStore.get(providerId);
    const baseline = this.builtinProviders.get(providerId);
    const api = this.resolveProviderApi(provider, stored);
    const resolvedAuth = await runtime.getAuth(providerId).catch(() => undefined);
    const credential = await this.credentials.read(providerId).catch(() => undefined);
    const isOAuth = resolvedAuth?.source === "OAuth" || credential?.type === "oauth";
    const accountId =
      credential && "accountId" in credential && typeof credential.accountId === "string"
        ? credential.accountId
        : undefined;
    const baseUrl = resolveProviderCatalogBaseUrl(
      providerId,
      stored?.baseUrl ?? provider.baseUrl,
      baseline?.getModels() ?? [],
      resolvedAuth?.auth.baseUrl,
      { isOAuth },
    );
    const reason = modelFetchReason(providerId, api, baseUrl);
    if (reason) {
      if (isOAuth && baseline) {
        return this.refreshViaPiCatalogOrBaseline(providerId, runtime, reason);
      }
      throw new Error(reason);
    }

    try {
      const remote = await fetchRemoteModels({
        providerId,
        api,
        baseUrl: baseUrl!,
        providerHeaders: provider.headers,
        resolvedAuth,
        isOAuth,
        accountId,
      });
      const prevModels = provider.getModels().map(modelToConfig);
      const baselineModels = baseline ? baseline.getModels().map(modelToConfig) : [];
      const merged = mergeRemoteModels(prevModels, baselineModels, remote);
      const prevCatalog = this.catalogStore.get(providerId);
      const manualIds = prevCatalog?.manualModelIds ?? [];
      const mergedIds = new Set(merged.map((m) => m.id));
      for (const manualId of manualIds) {
        if (!mergedIds.has(manualId)) {
          const prevManual = prevModels.find((m) => m.id === manualId);
          if (prevManual) merged.push(prevManual);
        }
      }

      const transports: Record<string, { api: ApiType; baseUrl: string }> = {};
      for (const item of remote) {
        if (item.transport) transports[item.id] = item.transport;
      }

      const fetchedAt = new Date().toISOString();
      // A sync that brings back nothing is a response we could not read as a model list — it is
      // never the truth about a service that has models. For a built-in one the honest full list
      // is its baseline: restore it at once and say so via the notice. A custom service has no
      // baseline to fall back to, so everything it has is kept and the sync fails outright.
      if (merged.length === 0) {
        return await this.restoreProviderBaseline(providerId, runtime, "同步没有返回任何可用模型（远端响应里读不出模型列表）");
      }
      const catalog: StoredModelCatalog = {
        fetchedAt,
        catalogSource: "fetched",
        models: merged,
        ...(manualIds.length > 0 ? { manualModelIds: manualIds } : {}),
        ...(Object.keys(transports).length > 0 ? { modelTransports: transports } : {}),
      };

      await this.catalogStore.set(providerId, catalog);
      if (baseline) {
        runtime.registerNativeProvider(buildBuiltinCatalogOverlayProvider(baseline, catalog, this.tracingResolver));
      } else {
        await this.userStore.replaceModels(providerId, merged);
        const nextStored = this.userStore.get(providerId);
        if (nextStored) runtime.registerNativeProvider(buildCustomProvider(nextStored, this.tracingResolver));
      }
      await this.refreshRuntimeBestEffort(runtime, "refreshProviderModels");
      this.lastErrors.delete(providerId);

      const prevSet = new Set(prevModels.map((m) => m.id));
      const nextSet = new Set(merged.map((m) => m.id));
      const added = merged.filter((m) => !prevSet.has(m.id)).length;
      const removed = prevModels.filter((m) => !nextSet.has(m.id)).length;
      return {
        providerId,
        modelCount: merged.length,
        added,
        updated: Math.max(0, merged.length - added),
        removed,
        fetchedAt,
      };
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (isOAuth && baseline) {
        return this.refreshViaPiCatalogOrBaseline(
          providerId,
          runtime,
          `该订阅直连在线目录失败（${message}）`,
        );
      }
      this.lastErrors.set(providerId, message);
      throw new Error(message);
    }
  }

  async testProviderConnection(providerId: string): Promise<ProviderTestResult> {
    const runtime = await this.ensureRuntime();
    const provider = runtime.getProvider(providerId);
    if (!provider) return { ok: false, message: `未找到服务商 ${providerId}` };
    const stored = this.userStore.get(providerId);
    const cred = await this.credentials.read(providerId).catch(() => undefined);
    if (stored?.authMode !== "none" && !runtime.hasConfiguredAuth(providerId)) {
      if (!provider.auth?.apiKey && provider.auth?.oauth) {
        return { ok: false, message: "尚未完成 OAuth 订阅登录；请先点击「订阅登录」后再测试连接。" };
      }
      return { ok: false, message: "尚未配置 API 密钥或订阅登录；请先完成凭据配置后再测试连接。" };
    }
    try {
      const api = this.resolveProviderApi(provider, stored);
      const resolvedAuth = await runtime.getAuth(providerId);
      if (stored?.authMode !== "none" && !resolvedAuth) {
        return { ok: false, message: "凭据未能通过校验，请重新登录或重新保存密钥。" };
      }
      if (cred?.type === "oauth") {
        return { ok: true, message: "OAuth 订阅凭据已通过校验，可直接启用模型并在对话中使用。" };
      }
      const baseUrl = resolveProviderCatalogBaseUrl(
        providerId,
        stored?.baseUrl ?? provider.baseUrl,
        this.builtinProviders.get(providerId)?.getModels() ?? [],
        resolvedAuth?.auth.baseUrl,
      );
      if (baseUrl && !modelFetchReason(providerId, api, baseUrl)) {
        const models = await fetchRemoteModels({
          providerId,
          api,
          baseUrl,
          providerHeaders: provider.headers,
          resolvedAuth,
        });
        return { ok: true, message: `连接成功，已验证服务商响应并发现 ${models.length} 个模型。` };
      }
      return { ok: true, message: "凭据已配置且格式有效。" };
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      return {
        ok: false,
        message: `连接测试未通过：${msg}。请检查网络代理、授权状态或密钥权限；已有配置未受影响。`,
      };
    }
  }

  /**
   * Restores a built-in service to its baseline model list — what a subscription credential or an
   * unreadable listing leaves as the service's honest full set. Manually added models survive (a
   * manual catalog stacks on top of the baseline); a service with no baseline has nothing to
   * restore to, so the sync refuses and keeps what it has.
   */
  private async restoreProviderBaseline(
    providerId: string,
    runtime: ModelRuntime,
    reasonPhrase: string,
  ): Promise<ProviderRefreshResult> {
    const baseline = this.builtinProviders.get(providerId);
    const prevModels = runtime.getProvider(providerId)?.getModels().map(modelToConfig) ?? [];
    if (!baseline || baseline.getModels().length === 0) {
      throw new Error(
        `${reasonPhrase}。已保留现有 ${prevModels.length} 个模型与全部配置，未写入任何更改；该服务的模型请手动添加。`,
      );
    }
    const prevCatalog = this.catalogStore.get(providerId);
    const manualIds = prevCatalog?.manualModelIds ?? [];
    const manualModels = manualIds
      .map((id) => prevModels.find((m) => m.id === id))
      .filter((m): m is ModelConfig => Boolean(m));
    const fetchedAt = new Date().toISOString();
    if (manualModels.length > 0) {
      const catalog: StoredModelCatalog = {
        fetchedAt,
        catalogSource: "manual",
        models: manualModels,
        manualModelIds: manualIds.filter((id) => manualModels.some((m) => m.id === id)),
      };
      await this.catalogStore.set(providerId, catalog);
      runtime.registerNativeProvider(buildBuiltinCatalogOverlayProvider(baseline, catalog, this.tracingResolver));
    } else {
      await this.catalogStore.delete(providerId).catch(() => undefined);
      runtime.registerNativeProvider(baseline);
    }
    await this.refreshRuntimeBestEffort(runtime, "restoreProviderBaseline");
    // The restore is only done when every restored model is actually usable: switched on, in the
    // picker, with no further step. A list that comes back but stays unselected is "0 models" to
    // the person looking at it.
    const restoredIds = [...baseline.getModels().map((m) => m.id), ...manualModels.map((m) => m.id)];
    await this.enabledStore.enableProvider(providerId, restoredIds);
    return {
      providerId,
      modelCount: baseline.getModels().length,
      added: 0,
      updated: 0,
      removed: Math.max(0, prevModels.length - manualModels.length),
      fetchedAt,
      notice: `${reasonPhrase}；已恢复内置的 ${baseline.getModels().length} 个模型并全部启用${manualModels.length > 0 ? `（你的 ${manualModels.length} 个手动模型也保留）` : ""}，不需要的可以在列表里关掉。`,
    };
  }

  /**
   * When an OAuth subscription's direct `/models` endpoint is unavailable or rejects OAuth tokens,
   * ask Pi's native remote catalog refresh (`allowNetwork: true`) to update the built-in provider
   * before restoring its baseline + manual models. Offline failures silently keep the built-in set.
   */
  private async refreshViaPiCatalogOrBaseline(
    providerId: string,
    runtime: ModelRuntime,
    reasonPhrase: string,
  ): Promise<ProviderRefreshResult> {
    const baseline = this.builtinProviders.get(providerId);
    if (baseline) {
      runtime.registerNativeProvider(baseline);
      await this.refreshRuntimeBestEffort(runtime, "refreshViaPiCatalogOrBaseline", {
        providers: [providerId],
        allowNetwork: true,
        force: true,
      });
    }
    return this.restoreProviderBaseline(providerId, runtime, reasonPhrase);
  }

  /**
   * A subscription login just landed: try fetching the live subscription model catalog first, and
   * fall back to the built-in baseline if direct online listing is unavailable. If no models are
   * enabled yet for this provider, switch them on so the service is immediately usable.
   */
  async onSubscriptionLogin(providerId: string): Promise<void> {
    try {
      const runtime = await this.ensureRuntime();
      if (!runtime.getProvider(providerId)) return;
      try {
        await this.refreshProviderModels(providerId);
        const alreadyEnabled = this.enabledStore
          .list()
          .some((ref) => ref.providerId === providerId);
        if (!alreadyEnabled) {
          const ids = runtime.getProvider(providerId)?.getModels().map((m) => m.id) ?? [];
          if (ids.length > 0) {
            await this.enabledStore.enableProvider(providerId, ids);
          }
        }
      } catch {
        await this.restoreProviderBaseline(providerId, runtime, "该订阅未开放在线模型列表");
      }
    } catch {
      // The login itself succeeded; restoring its model list is best-effort.
    }
  }

  private extractOAuthMeta(provider: Provider): ProviderOAuthMeta | undefined {
    const oauth = provider.auth?.oauth;
    if (!oauth) return undefined;
    return {
      name: oauth.name,
      isSubscription: oauth.isSubscription === true,
      ...(oauth.loginLabel ? { loginLabel: oauth.loginLabel } : {}),
    };
  }

  private resolveProviderApi(provider: Provider, stored?: StoredProvider): ApiType {
    if (stored) return stored.api;
    const first = provider.getModels()[0]?.api;
    return (first as ApiType | undefined) ?? "openai-completions";
  }

  private buildCatalogStatus(
    providerId: string,
    api: ApiType,
    providerBaseUrl: string | undefined,
  ): ProviderCatalogStatus {
    const baseline = this.builtinProviders.get(providerId);
    const catalog = this.catalogStore.get(providerId);
    const baseUrl = resolveProviderCatalogBaseUrl(
      providerId,
      providerBaseUrl,
      baseline?.getModels() ?? [],
    );
    const refreshReason = modelFetchReason(providerId, api, baseUrl);
    const lastError = this.lastErrors.get(providerId);
    return {
      source: catalog?.catalogSource === "fetched" ? "fetched" : baseline ? "dependency" : "manual",
      ...(catalog?.fetchedAt ? { fetchedAt: catalog.fetchedAt } : {}),
      refreshable: !refreshReason,
      ...(refreshReason ? { refreshReason } : {}),
      ...(lastError ? { lastRefreshError: lastError } : {}),
      ...(catalog?.manualModelIds ? { manualModelIds: catalog.manualModelIds } : {}),
    };
  }
}
