import { AlertTriangle, CloudDownload, KeyRound, Plus, RefreshCw, Search, Wifi } from "lucide-react";
import { useEffect, useMemo, useState, type ReactElement } from "react";
import { toast } from "sonner";
import type { ProviderAuthMode, ProviderDetail } from "@shared/providers";
import { formatResourceRef } from "@shared/resourceRefs";
import { ProviderIcon } from "@/components/domains/provider-icons";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { DeleteButton } from "@/components/ui/delete-button";
import { Input } from "@/components/ui/input";
import { PasswordInput } from "@/components/ui/password-input";
import { Switch } from "@/components/ui/switch";
import { getJinnApi } from "@/lib/bridge";
import { formatDateTime } from "@/lib/datetime";
import { ProviderModelRow } from "./ProviderModelRow";
import { ProviderOAuthCard } from "./ProviderOAuthCard";

interface ProviderDetailViewProps {
  readonly detail: ProviderDetail;
  readonly enabledModels: ReadonlySet<string>;
  readonly isDefaultModelProvider: boolean;
  readonly onToggleProviderEnabled: (enabled: boolean) => Promise<void>;
  readonly onChanged: () => Promise<void>;
  readonly onDeleted: () => Promise<void>;
  readonly onToggleModel: (providerId: string, modelId: string, enabled: boolean) => Promise<void>;
}

function catalogSourceLabel(source: ProviderDetail["modelCatalog"]["source"]): string {
  switch (source) {
    case "fetched":
      return "远端拉取";
    case "manual":
      return "手动录入";
    case "dependency":
      return "内置基线";
  }
}

export function ProviderDetailView({
  detail,
  enabledModels,
  isDefaultModelProvider,
  onToggleProviderEnabled,
  onChanged,
  onDeleted,
  onToggleModel,
}: ProviderDetailViewProps): ReactElement {
  const [apiKeyDraft, setApiKeyDraft] = useState("");
  const [savingKey, setSavingKey] = useState(false);
  const [testing, setTesting] = useState(false);
  const [syncing, setSyncing] = useState(false);
  const [togglingProvider, setTogglingProvider] = useState(false);
  const [bulkBusy, setBulkBusy] = useState(false);
  const [modelQuery, setModelQuery] = useState("");

  const [editName, setEditName] = useState(detail.name);
  const [editBaseUrl, setEditBaseUrl] = useState(detail.baseUrl ?? "");
  const [editAuthMode, setEditAuthMode] = useState<ProviderAuthMode>(detail.authMode);
  const [savingMeta, setSavingMeta] = useState(false);

  const [showAddModel, setShowAddModel] = useState(false);
  const [newModelId, setNewModelId] = useState("");
  const [newModelName, setNewModelName] = useState("");
  const [newModelSeesImages, setNewModelSeesImages] = useState(false);

  useEffect(() => {
    setEditName(detail.name);
    setEditBaseUrl(detail.baseUrl ?? "");
    setEditAuthMode(detail.authMode);
  }, [detail.authMode, detail.baseUrl, detail.name]);

  const manualIds = useMemo(
    () => new Set(detail.modelCatalog.manualModelIds ?? []),
    [detail.modelCatalog.manualModelIds],
  );

  const enabledCount = useMemo(
    () => detail.models.filter((m) => enabledModels.has(`${detail.id}/${m.id}`)).length,
    [detail.id, detail.models, enabledModels],
  );

  const filteredModels = useMemo(() => {
    const q = modelQuery.trim().toLowerCase();
    const matched = detail.models.filter((m) =>
      !q ? true : `${m.name} ${m.id}`.toLowerCase().includes(q),
    );
    return [...matched].sort((a, b) => {
      const aOn = enabledModels.has(`${detail.id}/${a.id}`) ? 0 : 1;
      const bOn = enabledModels.has(`${detail.id}/${b.id}`) ? 0 : 1;
      return aOn - bOn || a.id.localeCompare(b.id);
    });
  }, [detail.id, detail.models, enabledModels, modelQuery]);

  const isDisabled = detail.hasApiKey && detail.enabled === false;

  const handleToggleProvider = async (enabled: boolean): Promise<void> => {
    if (togglingProvider) return;
    setTogglingProvider(true);
    try {
      await onToggleProviderEnabled(enabled);
    } finally {
      setTogglingProvider(false);
    }
  };

  const handleSaveKey = async (): Promise<void> => {
    const api = getJinnApi();
    if (!api || !apiKeyDraft.trim() || savingKey) return;
    setSavingKey(true);
    try {
      await api.providers.setKey(detail.id, apiKeyDraft.trim());
      setApiKeyDraft("");
      toast.success("API 密钥已加密写入 macOS 钥匙串");
      await onChanged();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "保存密钥失败，已有配置未受影响");
    } finally {
      setSavingKey(false);
    }
  };

  const handleClearKey = async (): Promise<void> => {
    const api = getJinnApi();
    if (!api) return;
    try {
      await api.providers.clearKey(detail.id);
      toast.success("已清除该服务商的本地密钥");
      await onChanged();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "清除密钥失败");
    }
  };

  const handleTest = async (): Promise<void> => {
    const api = getJinnApi();
    if (!api || testing) return;
    setTesting(true);
    try {
      const res = await api.providers.test(detail.id);
      if (res.ok) toast.success(res.message);
      else toast.error(res.message);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "连接测试失败");
    } finally {
      setTesting(false);
    }
  };

  // Strictly local to this provider: refreshes only its upstream model catalog without touching
  // the global gateway icon cache or any other provider's local overrides.
  const handleSyncModels = async (): Promise<void> => {
    const api = getJinnApi();
    if (!api || syncing) return;
    setSyncing(true);
    try {
      const res = await api.providers.refreshModels(detail.id);
      if (res.notice) toast.warning(res.notice);
      else toast.success(`已同步 ${res.modelCount} 个模型（新增 ${res.added}，移除 ${res.removed}）`);
      await onChanged();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "同步该服务商模型目录失败，原缓存未受影响");
    } finally {
      setSyncing(false);
    }
  };

  const handleSaveMeta = async (): Promise<void> => {
    const api = getJinnApi();
    if (!api || detail.readonly || !editName.trim() || savingMeta) return;
    setSavingMeta(true);
    try {
      await api.providers.update(detail.id, {
        name: editName.trim(),
        api: detail.api,
        authMode: editAuthMode,
        baseUrl: editBaseUrl.trim() || undefined,
      });
      toast.success("服务商连接信息已更新");
      await onChanged();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "保存连接信息失败");
    } finally {
      setSavingMeta(false);
    }
  };

  const handleAddModel = async (): Promise<void> => {
    const api = getJinnApi();
    const id = newModelId.trim();
    if (!api || !id) return;
    try {
      await api.providers.addModel(detail.id, {
        id,
        name: newModelName.trim() || id,
        input: newModelSeesImages ? ["text", "image"] : undefined,
      });
      setNewModelId("");
      setNewModelName("");
      setNewModelSeesImages(false);
      setShowAddModel(false);
      toast.success(`已添加并启用模型「${id}」`);
      await onChanged();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "添加模型失败");
    }
  };

  const handleDeleteModel = async (modelId: string): Promise<void> => {
    try {
      await getJinnApi()?.providers.deleteModel(detail.id, modelId);
      await onChanged();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "移除模型失败");
    }
  };

  const handleSetAcceptsImage = async (modelId: string, acceptsImage: boolean): Promise<void> => {
    try {
      await getJinnApi()?.providers.setModelAcceptsImage(detail.id, modelId, acceptsImage);
      await onChanged();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "设置没有保存，刷新页面后再看");
    }
  };

  const handleBulkToggle = async (enabled: boolean): Promise<void> => {
    if (bulkBusy || filteredModels.length === 0) return;
    setBulkBusy(true);
    try {
      for (const m of filteredModels) {
        await onToggleModel(detail.id, m.id, enabled);
      }
      toast.success(`已${enabled ? "启用" : "停用"} ${filteredModels.length} 个模型`);
    } finally {
      setBulkBusy(false);
    }
  };

  return (
    <div
      data-resource-ref={formatResourceRef({ kind: "provider", target: detail.id })}
      className="space-y-4"
    >
      {/* Provider Header */}
      <div className="flex flex-wrap items-center justify-between gap-3 rounded-2xl bg-surface-recessed/70 p-4">
        <div className="flex min-w-0 items-center gap-2.5">
          <ProviderIcon provider={detail} />
          <div className="min-w-0 space-y-1">
            <div className="flex flex-wrap items-center gap-2">
              <h2 className="truncate text-[16px] font-semibold tracking-tight">{detail.name}</h2>
              <Badge variant="neutral">{detail.id}</Badge>
              <Badge variant="neutral">{detail.api}</Badge>
              <Badge variant={detail.source === "user" ? "accent" : "neutral"}>
                {detail.source === "user" ? "自定义" : "内置"}
              </Badge>
              {isDefaultModelProvider && <Badge variant="accent">当前默认模型</Badge>}
            </div>
            {detail.baseUrl && (
              <div className="truncate font-mono text-[11px] text-muted-foreground">{detail.baseUrl}</div>
            )}
          </div>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          {detail.hasApiKey && (
            <label className="flex items-center gap-2 rounded-full bg-background/85 px-3 py-1.5 text-xs">
              <span className="text-muted-foreground">{detail.enabled !== false ? "已启用" : "已停用"}</span>
              <Switch
                checked={detail.enabled !== false}
                disabled={togglingProvider}
                aria-label={`启用服务商 ${detail.name}`}
                onCheckedChange={(checked) => void handleToggleProvider(checked)}
              />
            </label>
          )}
          <Button size="sm" variant="secondary" disabled={testing} onClick={() => void handleTest()}>
            <Wifi className="size-3.5" />
            {testing ? "测试中..." : "测试连接"}
          </Button>
          {!detail.readonly && (
            <DeleteButton
              size="sm"
              label={`删除 ${detail.name}`}
              onConfirm={() => {
                void getJinnApi()
                  ?.providers.delete(detail.id)
                  .then(async () => {
                    toast.success(`已删除自定义服务商「${detail.name}」`);
                    await onDeleted();
                  });
              }}
            />
          )}
        </div>
      </div>

      {/* Explicit Disabled / Session-Binding Notice */}
      {isDisabled && (
        <div
          className={
            isDefaultModelProvider
              ? "flex flex-wrap items-center justify-between gap-3 rounded-xl border border-warning/45 bg-warning/10 p-3.5 text-xs"
              : "flex flex-wrap items-center justify-between gap-3 rounded-xl border border-border bg-surface-recessed/55 p-3.5 text-xs"
          }
        >
          <div className="flex items-start gap-2">
            <AlertTriangle
              className={`mt-0.5 size-4 shrink-0 ${isDefaultModelProvider ? "text-warning" : "text-muted-foreground"}`}
            />
            <div className="space-y-0.5">
              <div className="font-medium text-foreground">
                {isDefaultModelProvider
                  ? "当前全局默认模型属于此服务商，但该服务商已停用"
                  : "该服务商已停用（仅展示过滤）"}
              </div>
              <p className="text-muted-foreground">
                {isDefaultModelProvider
                  ? "模型选择器不会再列出它；你可以一键重新启用，或在顶部全局区切换默认模型。原有密钥与历史会话均完好保留。"
                  : "模型选择器不再列出此服务商的模型；已保存的密钥、模型勾选与进行中的会话均保持不变。"}
              </p>
            </div>
          </div>
          <Button
            size="sm"
            variant={isDefaultModelProvider ? "default" : "secondary"}
            disabled={togglingProvider}
            onClick={() => void handleToggleProvider(true)}
          >
            重新启用
          </Button>
        </div>
      )}

      {/* Section 1: Internal Local Configuration (Writable & Persisted Locally) */}
      <div className="space-y-4 rounded-2xl bg-surface-recessed/70 p-5">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-2 text-[13px] font-semibold">
            <KeyRound className="size-4 text-primary" />
            <span>本地凭据与连接</span>
            <Badge variant="neutral">内部配置 · 本机保存</Badge>
          </div>
          <Badge variant={detail.hasApiKey ? "success" : "warning"}>
            {detail.authMode === "none"
              ? "免密钥本地服务"
              : detail.authType === "oauth"
                ? "已 OAuth 订阅登录"
                : detail.hasApiKey
                  ? "已配置密钥"
                  : "未配置凭据"}
          </Badge>
        </div>

        {detail.oauth && (
          <ProviderOAuthCard
            providerId={detail.id}
            oauth={detail.oauth}
            signedInViaOAuth={detail.authType === "oauth"}
            onAuthChanged={onChanged}
          />
        )}

        {detail.authMode !== "none" && detail.supportsApiKey && (
          <div className="space-y-2">
            {detail.oauth && (
              <div className="text-[11px] text-muted-foreground">或使用 API Key 鉴权（会替换当前凭据）：</div>
            )}
            <div className="flex flex-wrap items-center gap-2">
              <div className="min-w-[220px] flex-1">
                <PasswordInput
                  value={apiKeyDraft}
                  onChange={setApiKeyDraft}
                  placeholder={detail.hasApiKey ? "输入新密钥以覆盖现有钥匙串凭据" : "粘贴 API Key（绝不明文写入磁盘）"}
                />
              </div>
              <Button size="sm" variant="default" disabled={!apiKeyDraft.trim() || savingKey} onClick={() => void handleSaveKey()}>
                {savingKey ? "保存中..." : "保存密钥"}
              </Button>
              {detail.hasApiKey && detail.authType !== "oauth" && (
                <DeleteButton size="sm" label="清除密钥" onConfirm={() => void handleClearKey()} />
              )}
            </div>
          </div>
        )}

        {!detail.readonly && (
          <div className="grid gap-3 border-t border-border pt-3 md:grid-cols-[1fr_1.4fr_auto]">
            <Input size="sm" value={editName} onChange={(e) => setEditName(e.target.value)} placeholder="服务商名称" />
            <Input size="sm" value={editBaseUrl} onChange={(e) => setEditBaseUrl(e.target.value)} placeholder="API Base URL" />
            <Button size="sm" variant="secondary" disabled={savingMeta} onClick={() => void handleSaveMeta()}>
              {savingMeta ? "保存中..." : "保存连接信息"}
            </Button>
          </div>
        )}
      </div>

      {/* Section 2: Upstream Model Catalog (External Read-Only Snapshot) + Local Model Overrides */}
      <div className="space-y-3 rounded-2xl bg-surface-recessed/70 p-5">
        <div className="flex flex-wrap items-start justify-between gap-2">
          <div className="space-y-1">
            <div className="flex flex-wrap items-center gap-2 text-[13px] font-semibold">
              <CloudDownload className="size-4 text-primary" />
              <span>模型目录与开关（已启用 {enabledCount} / 共 {detail.models.length}）</span>
              <Badge variant="neutral">外部目录：{catalogSourceLabel(detail.modelCatalog.source)}</Badge>
            </div>
            <div className="text-[11px] text-muted-foreground">
              {detail.modelCatalog.fetchedAt
                ? `上游快照时间：${formatDateTime(detail.modelCatalog.fetchedAt)} · 同步仅更新该服务商目录，不覆盖本地模型开关`
                : "同步仅更新该服务商的上游模型目录，不会覆盖你的本地开关与手动录入模型"}
            </div>
          </div>
          <div className="flex flex-wrap items-center gap-1.5">
            {detail.modelCatalog.refreshable && (
              <Button size="sm" variant="secondary" disabled={syncing} onClick={() => void handleSyncModels()}>
                <RefreshCw className={`size-3.5 ${syncing ? "animate-spin" : ""}`} />
                {syncing ? "同步目录中..." : "同步该商目录"}
              </Button>
            )}
            <Button size="sm" variant="secondary" onClick={() => setShowAddModel((v) => !v)}>
              <Plus className="size-3.5" />
              手动添加模型
            </Button>
          </div>
        </div>

        {detail.modelCatalog.lastRefreshError && (
          <div className="rounded-xl border border-warning/40 bg-warning/10 px-3 py-2 text-[11px] text-foreground">
            上次同步上游目录未成功：{detail.modelCatalog.lastRefreshError}（当前仍保留上次可用缓存）
          </div>
        )}

        {showAddModel && (
          <div className="grid gap-2 rounded-lg border border-border bg-background/85 p-3 md:grid-cols-[1fr_1fr_auto_auto]">
            <Input
              size="sm"
              value={newModelId}
              onChange={(e) => setNewModelId(e.target.value)}
              placeholder="模型 ID（必填，如 ep-xxx / deepseek-chat）"
            />
            <Input
              size="sm"
              value={newModelName}
              onChange={(e) => setNewModelName(e.target.value)}
              placeholder="显示名称（选填）"
            />
            <span className="flex items-center gap-1.5 text-xs text-muted-foreground" title="这个模型能不能看图；打开后对话里可以给它发图片">
              <Switch checked={newModelSeesImages} aria-label="新模型能看图" onCheckedChange={setNewModelSeesImages} />
              能看图
            </span>
            <Button size="sm" variant="default" disabled={!newModelId.trim()} onClick={() => void handleAddModel()}>
              添加并启用
            </Button>
          </div>
        )}

        <div className="flex flex-wrap items-center gap-2">
          <div className="relative min-w-[200px] flex-1">
            <Search className="pointer-events-none absolute top-2 left-2.5 size-3.5 text-muted-foreground" />
            <Input
              size="sm"
              value={modelQuery}
              onChange={(e) => setModelQuery(e.target.value)}
              placeholder="按模型 ID 或名称筛选..."
              className="pl-8"
            />
          </div>
          <Button size="sm" variant="ghost" disabled={bulkBusy || filteredModels.length === 0} onClick={() => void handleBulkToggle(true)}>
            启用当前筛选
          </Button>
          <Button size="sm" variant="ghost" disabled={bulkBusy || filteredModels.length === 0} onClick={() => void handleBulkToggle(false)}>
            全部停用
          </Button>
        </div>

        {filteredModels.length === 0 ? (
          <p className="rounded-xl bg-background/80 py-8 text-center text-xs text-muted-foreground">
            {detail.models.length === 0
              ? "暂无模型；请点击「同步该商目录」拉取远端列表，或点击「手动添加模型」录入模型 ID。"
              : "没有匹配当前关键词的模型。"}
          </p>
        ) : (
          <div className="max-h-[420px] divide-y divide-border/70 overflow-y-auto rounded-xl bg-background/85">
            {filteredModels.map((model) => (
              <ProviderModelRow
                key={model.id}
                providerId={detail.id}
                model={model}
                enabled={enabledModels.has(`${detail.id}/${model.id}`)}
                canDelete={!detail.readonly || manualIds.has(model.id)}
                canSayImages={detail.source === "user"}
                onToggleEnabled={(modelId, enabled) => void onToggleModel(detail.id, modelId, enabled)}
                onSetAcceptsImage={handleSetAcceptsImage}
                onDelete={handleDeleteModel}
              />
            ))}
          </div>
        )}
      </div>
    </div>
  );
}
