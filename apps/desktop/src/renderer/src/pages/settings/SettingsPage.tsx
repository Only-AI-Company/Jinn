import { useEffect, useState, type ReactElement } from "react";
import { toast } from "sonner";
import type { ManagedExtensionInfo, ThemePreference } from "@shared/domain";
import type { McpServerInput, McpServerView } from "@shared/ipc";
import type { McpPreset } from "@shared/mcpPresets";
import { parseResourceRef } from "@shared/resourceRefs";
import { ErrorBanner } from "@/components/domains/ErrorBanner";
import { PageHeader, PageShell } from "@/components/ui/page-layout";
import { getJinnApi } from "@/lib/bridge";
import { formatExtensionDisplayName } from "@/lib/labels";
import { settingsSection } from "@/lib/settingsSections";
import { useAppStore } from "@/store/useAppStore";
import { AppearanceTab } from "./AppearanceTab";
import { BackupTab } from "./BackupTab";
import { BrowserIdentitiesTab } from "./BrowserIdentitiesTab";
import { McpServerDialog } from "./McpServerDialog";
import { McpTab } from "./McpTab";
import { PluginsTab } from "./PluginsTab";
import { ProvidersTab } from "./ProvidersTab";
import { SkillsSettingsSection } from "./SkillsSettingsSection";
import { TelemetryTab } from "./TelemetryTab";
import { useSettingsSources } from "./useSettingsSources";

function errorText(label: string, error: string | null): string | null {
  return error ? `${label}：${error}` : null;
}

export function SettingsPage(): ReactElement {
  const config = useAppStore((s) => s.config);
  const updateConfig = useAppStore((s) => s.updateConfig);
  const tab = useAppStore((s) => s.settingsTab);
  const setPage = useAppStore((s) => s.setPage);
  const resourceFocus = useAppStore((s) => s.resourceFocus);
  const openSkillDetail = useAppStore((s) => s.openSkillDetail);
  const sources = useSettingsSources();
  const { extensions, extensionConfigs, inboxSources, toolGrants, mcpServers, telemetry } = sources;
  const extensionList = extensions.state.data;
  const configList = extensionConfigs.state.data;

  const [expandedConfigId, setExpandedConfigId] = useState<string | null>(null);
  const [pkgInput, setPkgInput] = useState("");
  /** The server the dialog edits; `null` closes it. */
  const [mcpEditing, setMcpEditing] = useState<McpServerView | null | undefined>(undefined);
  /** The preset the add dialog starts from, when it was opened from a preset card. */
  const [mcpPresetId, setMcpPresetId] = useState<string | null>(null);
  const [reloading, setReloading] = useState(false);

  // A reference to an extension: expand its configuration panel here; the shared focus effect
  // scrolls to the card marked with the same `data-resource-ref`.
  useEffect(() => {
    if (!resourceFocus || extensionList.length === 0) return;
    const parsed = parseResourceRef(resourceFocus.ref);
    if (parsed?.kind !== "extension") return;
    const ext = extensionList.find((entry) => entry.id === parsed.target || entry.name === parsed.target);
    if (!ext) return;
    const section = ext.sourceKind === "mcp-server" ? "mcp" : "plugins";
    if (tab !== section) return;
    if (configList.some((panel) => panel.extensionId === ext.name)) setExpandedConfigId(ext.name);
  }, [resourceFocus, extensionList, configList, tab]);

  const adoptExtensions = async (next: readonly ManagedExtensionInfo[]): Promise<void> => {
    await sources.adoptExtensions(next);
  };

  const handleAddPackage = async (): Promise<void> => {
    const api = getJinnApi();
    if (!api || !pkgInput.trim()) return;
    try {
      const source = pkgInput.trim();
      const next = await api.settings.addPackage(source);
      await adoptExtensions(next);
      setPkgInput("");
      const added = next.find((entry) => entry.id === source);
      if (added?.errorKind === "install") {
        toast.warning(`「${added.name}」没能安装，原因标在列表里；可以移除后重试。其余扩展不受影响。`);
      } else {
        toast.success("已添加扩展并重新加载");
      }
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "添加扩展包失败");
    }
  };

  const handleSaveMcp = async (serverId: string, config: McpServerInput): Promise<readonly ManagedExtensionInfo[]> => {
    const api = getJinnApi();
    if (!api) throw new Error("应用接口不可用");
    const next = await api.settings.upsertMcpServer(serverId, config);
    await adoptExtensions(next);
    toast.success(`已保存 ${serverId}，正在检测它是否应答`);
    return next;
  };

  const handleSaveMcpSecret = async (name: string, value: string): Promise<void> => {
    const api = getJinnApi();
    if (!api) throw new Error("应用接口不可用");
    await api.settings.saveMcpSecret(name, value);
  };

  const handleReload = async (successMessage: string): Promise<void> => {
    setReloading(true);
    try {
      const api = getJinnApi();
      if (!api) return;
      const next = await api.settings.reloadExtensions();
      await adoptExtensions(next);
      toast.success(successMessage);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "热重载失败，请重试；已有扩展配置未丢失。");
    } finally {
      setReloading(false);
    }
  };

  const handleToggleExtension = async (ext: ManagedExtensionInfo, checked: boolean): Promise<void> => {
    const api = getJinnApi();
    if (!api) return;
    const label = formatExtensionDisplayName(ext);
    try {
      const next = await api.settings.toggleExtension(ext.id, checked);
      await adoptExtensions(next);
      toast.success(checked ? `已启用 ${label}` : `已停用 ${label}`);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : `切换 ${label} 失败，请重试；已有配置未改动。`);
    }
  };

  const handleInstallExtension = async (ext: ManagedExtensionInfo): Promise<void> => {
    const api = getJinnApi();
    if (!api) return;
    const label = formatExtensionDisplayName(ext);
    try {
      const next = await api.settings.toggleExtension(ext.id, true);
      await adoptExtensions(next);
      toast.success(`已安装 ${label}，正在加载`);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : `安装 ${label} 失败，请重试；已有配置未改动。`);
    }
  };

  const handleRemoveExtension = (ext: ManagedExtensionInfo): void => {
    const api = getJinnApi();
    if (!api) return;
    const label = formatExtensionDisplayName(ext);
    const removal = ext.sourceKind === "mcp-server" ? api.settings.removeMcpServer(ext.name) : api.settings.removePackage(ext.id);
    removal
      .then((next) => {
        if (!next) return;
        void adoptExtensions(next);
        toast.success(ext.sourceKind === "mcp-server" ? `已移除 ${label}` : `已把 ${label} 移出配置`);
      })
      .catch((err: unknown) => {
        toast.error(err instanceof Error ? err.message : `移除 ${label} 失败`);
      });
  };

  const handleRevokeGrant = (toolName: string): void => {
    void getJinnApi()
      ?.approvals.revokeToolGrant(toolName)
      .then((next) => {
        if (next) toolGrants.adopt(next);
        toast.success(`已撤销 ${toolName} 的长期放行，下次调用将重新询问。`);
      })
      .catch((err: unknown) => {
        toast.error(err instanceof Error ? err.message : `撤销 ${toolName} 放行失败，请重试。`);
      });
  };

  const openMcpDialog = (server: McpServerView | null, presetId: string | null): void => {
    setMcpPresetId(presetId);
    setMcpEditing(server);
  };

  const closeMcpDialog = (): void => {
    setMcpEditing(undefined);
    setMcpPresetId(null);
  };

  const section = settingsSection(tab);
  const pluginErrors = [
    errorText("读取扩展列表失败", extensions.state.error),
    errorText("读取扩展配置面板失败", extensionConfigs.state.error),
    errorText("读取收件箱来源失败", inboxSources.state.error),
  ].filter((entry): entry is string => entry !== null);
  const mcpErrors = [
    errorText("读取扩展与服务列表失败", extensions.state.error),
    errorText("读取 MCP 服务配置失败", mcpServers.state.error),
    errorText("读取长期放行工具失败", toolGrants.state.error),
  ].filter((entry): entry is string => entry !== null);
  const pluginLoading = extensions.state.loading && !extensions.state.loaded;
  const mcpLoading = (extensions.state.loading && !extensions.state.loaded) || (mcpServers.state.loading && !mcpServers.state.loaded);

  const retryPlugins = (): void => {
    void extensions.reload();
    void extensionConfigs.reload();
    void inboxSources.reload();
  };
  const retryMcp = (): void => {
    void extensions.reload();
    void mcpServers.reload();
    void toolGrants.reload();
  };

  return (
    <PageShell width={tab === "models" ? "wide" : "standard"}>
      <PageHeader title={section.title} description={section.description} />

        {tab === "models" && <ProvidersTab />}

        {tab === "skills" && (
          <>
            {extensions.state.error && (
              <ErrorBanner
                whatHappened={extensions.state.stale ? `刷新扩展信息失败，技能归属可能显示上次结果：${extensions.state.error}` : `读取扩展信息失败：${extensions.state.error}`}
                whatToDo="点击重试单独重读扩展列表；技能列表由自己的读取源继续显示，不受这次失败影响。"
                whatIsSafe="技能文件与扩展配置都没有改动。"
                onRetry={() => void extensions.reload()}
              />
            )}
            <SkillsSettingsSection extensions={extensionList} />
          </>
        )}

        {tab === "plugins" && (
          <>
            {pluginErrors.length > 0 && (
              <ErrorBanner
                whatHappened={pluginErrors.length === 1 ? `读取插件信息失败：${pluginErrors[0]}` : `有 ${pluginErrors.length} 项插件读取失败：${pluginErrors.join("；")}`}
                whatToDo="请点击重试分别重读扩展列表、配置面板和收件箱来源；读取失败的分区不会伪装成空列表。"
                whatIsSafe="已安装的扩展包、配置与本地密钥均未改动。"
                onRetry={retryPlugins}
              />
            )}
            {pluginLoading ? (
              <div className="py-12 text-center text-xs text-muted-foreground">正在加载插件状态…</div>
            ) : pluginErrors.length > 0 && (!extensions.state.loaded || !extensionConfigs.state.loaded || !inboxSources.state.loaded) ? null : (
              <PluginsTab
                extensions={extensionList}
                extensionConfigs={configList}
                expandedConfigId={expandedConfigId}
                inboxSources={inboxSources.state.data}
                pkgInput={pkgInput}
                reloading={reloading}
                onExpandedConfigIdChange={setExpandedConfigId}
                onPkgInputChange={setPkgInput}
                onReload={() => void handleReload("已完成插件、扩展与技能热重载")}
                onAddPackage={() => void handleAddPackage()}
                onToggleExtension={(ext, checked) => void handleToggleExtension(ext, checked)}
                onInstallExtension={(ext) => void handleInstallExtension(ext)}
                onRemoveExtension={handleRemoveExtension}
                onGoToInbox={() => setPage("inbox")}
                onConfigUpdated={() => sources.reloadAssets()}
                onOpenSkill={(path) => openSkillDetail(path)}
                onExtensionsChanged={adoptExtensions}
              />
            )}
          </>
        )}

        {tab === "mcp" && (
          <>
            {mcpErrors.length > 0 && (
              <ErrorBanner
                whatHappened={mcpErrors.length === 1 ? `读取 MCP 服务信息失败：${mcpErrors[0]}` : `有 ${mcpErrors.length} 项 MCP 读取失败：${mcpErrors.join("；")}`}
                whatToDo="请点击重试重读对应来源；配置读取失败时不会显示成「没有服务」。"
                whatIsSafe="已添加的服务、放行规则与钥匙串密钥均未改动。"
                onRetry={retryMcp}
              />
            )}
            {mcpLoading ? (
              <div className="py-12 text-center text-xs text-muted-foreground">正在加载 MCP 服务状态…</div>
            ) : mcpErrors.length > 0 && (!extensions.state.loaded || !mcpServers.state.loaded || !toolGrants.state.loaded) ? null : (
              <McpTab
                extensions={extensionList}
                mcpServers={mcpServers.state.data}
                toolGrants={toolGrants.state.data}
                toolMetadata={sources.toolMetadata.state.data}
                toolMetadataError={sources.toolMetadata.state.error}
                reloading={reloading}
                onAdd={() => openMcpDialog(null, null)}
                onAddPreset={(preset: McpPreset) => openMcpDialog(null, preset.id)}
                onEdit={(server) => openMcpDialog(server, null)}
                onRecheck={() => void handleReload("已重新检测 MCP 服务是否应答")}
                onToggleExtension={(ext, checked) => void handleToggleExtension(ext, checked)}
                onRemoveExtension={handleRemoveExtension}
                onRevokeGrant={handleRevokeGrant}
              />
            )}
          </>
        )}

        {tab === "browser" && <BrowserIdentitiesTab />}

        {tab === "appearance" && config && (
          <AppearanceTab
            theme={config.theme}
            onThemeChange={(next) => void updateConfig({ theme: next as ThemePreference })}
          />
        )}

        {tab === "telemetry" && (
          <TelemetryTab
            telemetry={telemetry.state.data}
            loading={telemetry.state.loading}
            error={telemetry.state.error}
            stale={telemetry.state.stale}
            onRetry={() => void telemetry.reload()}
            inboxSources={inboxSources.state.data}
            mcpServers={mcpServers.state.data}
          />
        )}

        {tab === "backup" && <BackupTab />}

      <McpServerDialog
        open={mcpEditing !== undefined}
        existing={mcpEditing ?? null}
        initialPresetId={mcpPresetId}
        onClose={closeMcpDialog}
        onSaveSecret={handleSaveMcpSecret}
        onSave={handleSaveMcp}
      />
    </PageShell>
  );
}
