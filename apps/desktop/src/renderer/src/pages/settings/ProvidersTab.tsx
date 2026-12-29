import { AlertTriangle, Globe, LockOpen, Plus, RefreshCw } from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState, type ReactElement } from "react";
import { toast } from "sonner";
import type { ProviderIconCacheStatus } from "@shared/providerIconCatalog";
import type { ProviderDetail, ProviderListItem, VaultStatusView } from "@shared/providers";
import { formatResourceRef, parseResourceRef } from "@shared/resourceRefs";
import { ProviderIcon, ProviderIconModelSelectPill } from "@/components/domains/provider-icons";
import { getProviderIconApi, providerIconsChanged } from "@/components/domains/provider-icons/api";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { SearchInput } from "@/components/ui/search-input";
import { Switch } from "@/components/ui/switch";
import { getJinnApi } from "@/lib/bridge";
import { cn } from "@/lib/cn";
import { formatDateTime } from "@/lib/datetime";
import { useAppStore } from "@/store/useAppStore";
import { ModelPolicySection } from "./ModelPolicySection";
import { ProviderCreateModal } from "./ProviderCreateModal";
import { ProviderDetailView } from "./ProviderDetailView";
import { isMyProvider, partitionProviders, resolveInitialProviderId } from "./providerOrdering";

export { isMyProvider };

export function ProvidersTab(): ReactElement {
  const config = useAppStore((s) => s.config);
  const models = useAppStore((s) => s.models);
  const updateConfig = useAppStore((s) => s.updateConfig);
  const refreshModels = useAppStore((s) => s.refreshModels);
  const resourceFocus = useAppStore((s) => s.resourceFocus);

  const [providers, setProviders] = useState<readonly ProviderListItem[]>([]);
  const [enabledModels, setEnabledModels] = useState<ReadonlySet<string>>(new Set());
  const [vaultStatus, setVaultStatus] = useState<VaultStatusView | null>(null);
  const [unlocking, setUnlocking] = useState(false);

  // Global icon catalog sync state (decoupled from per-provider model sync)
  const [iconStatus, setIconStatus] = useState<ProviderIconCacheStatus | null>(null);
  const [syncingIcons, setSyncingIcons] = useState(false);

  // Left-pane filter & master-detail selection (ephemeral UI state)
  const [searchQuery, setSearchQuery] = useState("");
  const [onlyEnabled, setOnlyEnabled] = useState(false);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [detail, setDetail] = useState<ProviderDetail | null>(null);
  const [detailLoading, setDetailLoading] = useState(false);

  const [createOpen, setCreateOpen] = useState(false);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState("");
  const detailReqSeq = useRef(0);

  const activeModelProviderId = config?.activeModel?.provider ?? null;

  const focusedProviderId = useMemo(() => {
    if (!resourceFocus) return null;
    const parsed = parseResourceRef(resourceFocus.ref);
    if (parsed?.kind === "provider") return parsed.target;
    if (parsed?.kind === "model") {
      const separator = parsed.target.indexOf("/");
      if (separator > 0) return parsed.target.slice(0, separator);
    }
    return null;
  }, [resourceFocus]);

  const reload = useCallback(async (): Promise<readonly ProviderListItem[]> => {
    const api = getJinnApi();
    if (!api) return [];
    setLoadError("");
    try {
      const iconApi = getProviderIconApi();
      const [list, enabled, vault, icons] = await Promise.all([
        api.providers.list(),
        api.providers.listEnabled(),
        api.providers.vaultStatus(),
        iconApi?.status().catch(() => null) ?? Promise.resolve(null),
      ]);
      setProviders(list);
      setEnabledModels(new Set(enabled.map((item) => `${item.providerId}/${item.modelId}`)));
      setVaultStatus(vault);
      if (icons) setIconStatus(icons);
      return list;
    } catch (err) {
      setLoadError(err instanceof Error ? err.message : "读取模型服务商失败，原配置不受影响。");
      return [];
    } finally {
      setLoading(false);
    }
  }, []);

  const loadDetail = useCallback(async (id: string): Promise<void> => {
    const api = getJinnApi();
    if (!api) return;
    const seq = ++detailReqSeq.current;
    setDetailLoading(true);
    try {
      const next = await api.providers.detail(id);
      if (seq === detailReqSeq.current) setDetail(next);
    } catch (err) {
      if (seq === detailReqSeq.current) {
        toast.error(err instanceof Error ? err.message : "读取服务商详情失败");
      }
    } finally {
      if (seq === detailReqSeq.current) setDetailLoading(false);
    }
  }, []);

  useEffect(() => {
    void reload();
  }, [reload]);

  // Honor explicit deep-link focus immediately.
  useEffect(() => {
    if (focusedProviderId) setSelectedId(focusedProviderId);
  }, [focusedProviderId]);

  // Pick a deterministic initial provider once the list loads, and recover only if the selected
  // provider was deleted (never jump away on toggle or filter changes).
  useEffect(() => {
    if (providers.length === 0) return;
    setSelectedId((curr) => {
      if (curr && providers.some((p) => p.id === curr)) return curr;
      return resolveInitialProviderId(providers, {
        focusedProviderId,
        activeModelProviderId,
      });
    });
  }, [activeModelProviderId, focusedProviderId, providers]);

  useEffect(() => {
    if (selectedId) void loadDetail(selectedId);
    else setDetail(null);
  }, [loadDetail, selectedId]);

  const handleUnlockVault = async (): Promise<void> => {
    const api = getJinnApi();
    if (!api || unlocking) return;
    setUnlocking(true);
    try {
      const status = await api.providers.retryVaultUnlock();
      setVaultStatus(status);
      if (status.status === "ready") {
        toast.success("凭据库已解锁，所有已保存密钥已恢复");
        await reload();
        if (selectedId) await loadDetail(selectedId);
        await refreshModels();
      } else {
        toast.error(status.failureReason ?? "凭据库仍处于锁定状态");
      }
    } finally {
      setUnlocking(false);
    }
  };

  const handleSyncGlobalIcons = async (): Promise<void> => {
    const iconApi = getProviderIconApi();
    if (!iconApi || syncingIcons) return;
    setSyncingIcons(true);
    try {
      const result = await iconApi.sync();
      setIconStatus(result.status);
      providerIconsChanged();
      if (result.status.lastError) {
        toast.warning(`网关图标同步未完全成功：${result.status.lastError}`);
      } else {
        const missed = result.failedIcons > 0 ? `，${result.failedIcons} 个未取到` : "";
        toast.success(`已缓存 ${result.status.cachedIconCount} 个网关图标（新增 ${result.downloadedIcons}${missed}）`);
      }
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "同步全局网关图标失败，已有缓存不受影响");
    } finally {
      setSyncingIcons(false);
    }
  };

  const handleToggleModel = useCallback(
    async (providerId: string, modelId: string, enabled: boolean): Promise<void> => {
      const api = getJinnApi();
      if (!api) return;
      const nextList = enabled
        ? await api.providers.enableModel({ providerId, modelId })
        : await api.providers.disableModel({ providerId, modelId });
      setEnabledModels(new Set(nextList.map((item) => `${item.providerId}/${item.modelId}`)));
      setProviders((curr) =>
        curr.map((p) => {
          if (p.id !== providerId) return p;
          const count = nextList.filter((item) => item.providerId === providerId).length;
          return { ...p, enabledModelCount: count };
        }),
      );
      await refreshModels();
    },
    [refreshModels],
  );

  // Display filter only: preserves keys, models, active conversations, AND keeps selectedId stable.
  const handleToggleProvider = useCallback(
    async (provider: Pick<ProviderListItem, "id" | "name">, enabled: boolean): Promise<void> => {
      const api = getJinnApi();
      if (!api) return;
      try {
        await api.providers.setProviderEnabled(provider.id, enabled);
      } catch (err) {
        toast.error(
          `没能${enabled ? "启用" : "停用"}「${provider.name}」：${err instanceof Error ? err.message : "原因未知"}。可以重试；密钥、模型与目录都没有改动。`,
        );
        return;
      }
      await reload();
      if (selectedId === provider.id) {
        await loadDetail(provider.id);
      }
      await refreshModels();
      toast.success(
        enabled
          ? `已启用「${provider.name}」，模型选择器重新列出它`
          : `已停用「${provider.name}」：模型选择器不再列出它，密钥与模型配置都保留着`,
      );
    },
    [loadDetail, refreshModels, reload, selectedId],
  );

  const partitioned = useMemo(
    () => partitionProviders(providers, { query: searchQuery, onlyEnabled }),
    [onlyEnabled, providers, searchQuery],
  );

  const hasIconApi = Boolean(getProviderIconApi());

  return (
    <div className="space-y-4">
      {vaultStatus && vaultStatus.status === "vault_locked" && (
        <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-warning/45 bg-warning/10 p-4">
          <div className="flex items-start gap-2.5">
            <AlertTriangle className="mt-0.5 size-4 shrink-0 text-warning" />
            <div className="space-y-0.5 text-xs">
              <div className="font-semibold">本机密钥库尚未解锁</div>
              <p className="text-muted-foreground">
                {vaultStatus.failureReason ?? "需要系统钥匙串授权才能读取已保存的 API Key。原加密数据完好保留。"}
              </p>
            </div>
          </div>
          <Button size="sm" variant="default" disabled={unlocking} onClick={() => void handleUnlockVault()}>
            <LockOpen className="size-3.5" />
            {unlocking ? "正在解锁..." : "系统授权解锁"}
          </Button>
        </div>
      )}

      {loadError && (
        <div className="rounded-xl border border-destructive/40 bg-destructive/10 p-3 text-xs text-destructive">
          {loadError}
        </div>
      )}

      {/* TOP: Global Control Area (Cross-Provider Settings & Shared Cache) */}
      <section
        aria-label="全局模型控制"
        className="space-y-3 rounded-2xl bg-surface-recessed/70 p-4"
      >
        <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border/60 pb-3">
          <div className="flex flex-wrap items-center gap-2">
            <Globe className="size-4 text-primary" />
            <h2 className="text-[13px] font-semibold tracking-tight">全局控制</h2>
            <Badge variant="neutral">跨供应商生效</Badge>
            {iconStatus && iconStatus.cachedIconCount > 0 && (
              <span className="text-[11px] text-muted-foreground">
                已缓存 {iconStatus.cachedIconCount} 个网关图标
                {iconStatus.syncedAt ? ` · ${formatDateTime(iconStatus.syncedAt)}` : ""}
              </span>
            )}
          </div>
          <div className="flex flex-wrap items-center gap-2">
            {hasIconApi && (
              <Button
                size="sm"
                variant="secondary"
                disabled={syncingIcons}
                onClick={() => void handleSyncGlobalIcons()}
              >
                <RefreshCw className={`size-3.5 ${syncingIcons ? "animate-spin" : ""}`} />
                {syncingIcons ? "同步图标中..." : "同步全局图标"}
              </Button>
            )}
            <Button size="sm" variant="default" className="h-8 rounded-full px-3.5 text-xs" onClick={() => setCreateOpen(true)}>
              <Plus className="size-3.5" />
              添加自定义服务商
            </Button>
          </div>
        </div>

        {/* Active Default Model Bar */}
        <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl bg-background/85 px-3.5 py-2.5">
          <div className="space-y-0.5">
            <div className="text-[13px] font-medium tracking-tight">当前对话默认模型</div>
            <p className="text-[11px] text-muted-foreground">
              新对话默认使用它；对话里随时可以换成别的已启用模型。
            </p>
          </div>
          <ProviderIconModelSelectPill
            models={models}
            value={config?.activeModel ?? null}
            onChange={(model) => {
              void updateConfig({ activeModel: model });
              toast.success(`已切换默认模型为 ${model.provider}/${model.modelId}`);
            }}
          />
        </div>

        {/* Four-tier global routing policy */}
        <ModelPolicySection
          config={config?.modelPolicy ?? null}
          models={models}
          onSave={async (modelPolicy) => {
            await updateConfig({ modelPolicy });
            toast.success("主脑分档配置已保存");
          }}
        />
      </section>

      {/* BOTTOM: Master-Detail Split Pane (Left: Provider List, Right: Selected Provider Detail) */}
      <div className="grid items-start gap-4 lg:grid-cols-[310px_minmax(0,1fr)]">
        {/* LEFT PANE: Provider List (Enabled Pinned Top) */}
        <aside
          aria-label="供应商列表"
          className="flex flex-col gap-3 rounded-2xl bg-surface-recessed/70 p-3 lg:sticky lg:top-0 lg:max-h-[calc(100vh-180px)]"
        >
          <div className="space-y-2">
            <SearchInput
              size="sm"
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
              onClear={() => setSearchQuery("")}
              placeholder="搜索供应商名称或 ID..."
              aria-label="搜索供应商"
            />
            <div className="flex items-center justify-between px-1 text-[11px] text-muted-foreground">
              <span>共 {partitioned.totalMatched} 个服务商</span>
              <label className="flex cursor-pointer items-center gap-1.5 select-none">
                <span>仅看已启用</span>
                <Switch
                  checked={onlyEnabled}
                  aria-label="仅看已启用供应商"
                  onCheckedChange={setOnlyEnabled}
                />
              </label>
            </div>
          </div>

          {loading ? (
            <div className="rounded-xl bg-background/70 p-6 text-center text-xs text-muted-foreground">
              正在读取本机服务商配置...
            </div>
          ) : partitioned.totalMatched === 0 ? (
            <div className="rounded-xl bg-background/70 p-6 text-center text-xs text-muted-foreground">
              {onlyEnabled ? "当前没有已启用的服务商。" : "没有匹配当前关键词的服务商。"}
            </div>
          ) : (
            <div className="min-h-0 flex-1 space-y-3 overflow-y-auto pr-0.5">
              {partitioned.enabled.length > 0 && (
                <ProviderListGroup
                  title={`已启用（${partitioned.enabled.length}）`}
                  providers={partitioned.enabled}
                  selectedId={selectedId}
                  onSelect={setSelectedId}
                  onToggleEnabled={(provider, enabled) => void handleToggleProvider(provider, enabled)}
                />
              )}

              {!onlyEnabled && partitioned.disabled.length > 0 && (
                <ProviderListGroup
                  title={`已停用（${partitioned.disabled.length}）`}
                  providers={partitioned.disabled}
                  selectedId={selectedId}
                  onSelect={setSelectedId}
                  onToggleEnabled={(provider, enabled) => void handleToggleProvider(provider, enabled)}
                />
              )}

              {!onlyEnabled && partitioned.unconfigured.length > 0 && (
                <ProviderListGroup
                  title={`未配置目录（${partitioned.unconfigured.length}）`}
                  providers={partitioned.unconfigured}
                  selectedId={selectedId}
                  onSelect={setSelectedId}
                  onToggleEnabled={(provider, enabled) => void handleToggleProvider(provider, enabled)}
                />
              )}
            </div>
          )}
        </aside>

        {/* RIGHT PANE: Selected Provider Local Detail */}
        <section aria-label="供应商详情" className="min-w-0">
          {!selectedId ? (
            <div className="rounded-2xl bg-surface-recessed/70 p-10 text-center text-xs text-muted-foreground">
              从左侧选择一个服务商，即可查看和管理它的本地凭据、连接配置与模型开关。
            </div>
          ) : !detail || (detailLoading && detail.id !== selectedId) ? (
            <div className="rounded-2xl bg-surface-recessed/70 p-10 text-center text-xs text-muted-foreground">
              正在读取服务商详情...
            </div>
          ) : (
            <ProviderDetailView
              key={detail.id}
              detail={detail}
              enabledModels={enabledModels}
              isDefaultModelProvider={activeModelProviderId === detail.id}
              onToggleProviderEnabled={(enabled) => handleToggleProvider(detail, enabled)}
              onChanged={async () => {
                await reload();
                await loadDetail(detail.id);
                await refreshModels();
              }}
              onDeleted={async () => {
                setSelectedId(null);
                setDetail(null);
                await reload();
                await refreshModels();
              }}
              onToggleModel={handleToggleModel}
            />
          )}
        </section>
      </div>

      <ProviderCreateModal
        open={createOpen}
        onClose={() => setCreateOpen(false)}
        onCreated={async (id, notice) => {
          toast.success(notice);
          await reload();
          await refreshModels();
          setSelectedId(id);
        }}
      />
    </div>
  );
}

function ProviderListGroup({
  title,
  providers,
  selectedId,
  onSelect,
  onToggleEnabled,
}: {
  readonly title: string;
  readonly providers: readonly ProviderListItem[];
  readonly selectedId: string | null;
  readonly onSelect: (id: string) => void;
  readonly onToggleEnabled: (provider: ProviderListItem, enabled: boolean) => void;
}): ReactElement {
  return (
    <div className="space-y-1">
      <div className="px-2 text-[11px] font-medium text-muted-foreground">{title}</div>
      <div className="flex flex-col gap-1">
        {providers.map((provider) => {
          const isSelected = provider.id === selectedId;
          const isDisabled = provider.hasApiKey && provider.enabled === false;
          return (
            <div
              key={provider.id}
              className={cn("relative rounded-xl", isDisabled && !isSelected && "opacity-65")}
            >
              <Button
                variant="ghost"
                size="row"
                data-resource-ref={formatResourceRef({ kind: "provider", target: provider.id })}
                aria-current={isSelected ? "true" : undefined}
                onClick={() => onSelect(provider.id)}
                className={cn(
                  "w-full justify-start rounded-xl px-2.5 py-2 text-left transition-colors",
                  isSelected
                    ? "bg-background text-foreground shadow-xs ring-1 ring-border"
                    : "hover:bg-background/70",
                )}
              >
                <div className={cn("min-w-0 flex-1 space-y-0.5", provider.hasApiKey && "pr-10")}>
                  <div className="flex items-center gap-1.5">
                    <ProviderIcon provider={provider} />
                    <span className="truncate text-[13px] font-medium text-foreground">{provider.name}</span>
                    {provider.source === "user" && <Badge variant="accent">自定义</Badge>}
                    {!provider.hasApiKey && provider.oauth && (
                      <Badge variant="neutral">{provider.oauth.isSubscription ? "订阅" : "OAuth"}</Badge>
                    )}
                  </div>
                  <div className="truncate text-[11px] text-muted-foreground">
                    {provider.hasApiKey
                      ? `已启用 ${provider.enabledModelCount} / ${provider.modelCount} 模型`
                      : `${provider.id} · ${provider.modelCount} 个模型`}
                  </div>
                </div>
              </Button>
              {provider.hasApiKey && (
                <Switch
                  className="absolute top-1/2 right-2.5 -translate-y-1/2"
                  checked={provider.enabled !== false}
                  aria-label={`启用服务商 ${provider.name}`}
                  onCheckedChange={(checked) => onToggleEnabled(provider, checked)}
                />
              )}
            </div>
          );
        })}
      </div>
    </div>
  );
}
