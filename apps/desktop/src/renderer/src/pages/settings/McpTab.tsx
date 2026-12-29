import { Plus, RefreshCw } from "lucide-react";
import { useId, useState, type ReactElement } from "react";
import type { ApprovedToolGrant, ManagedExtensionInfo } from "@shared/domain";
import type { McpServerView } from "@shared/ipc";
import type { HostToolMetadata } from "@shared/hostBridge";
import { MCP_PRESETS, mcpExtensionId, type McpPreset } from "@shared/mcpPresets";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { SearchInput } from "@/components/ui/search-input";
import { formatDateTime } from "@/lib/datetime";
import { useAppStore } from "@/store/useAppStore";
import { ExtensionIconTile } from "./ExtensionIconTile";
import { McpServerCard } from "./McpServerCard";
import { McpServerDetailView } from "./McpServerDetailView";
import { matchesListQuery, mcpAddressOf, mcpServerSearchTexts } from "./extensionFilters";

interface McpTabProps {
  readonly extensions: readonly ManagedExtensionInfo[];
  readonly mcpServers: readonly McpServerView[];
  readonly toolGrants: readonly ApprovedToolGrant[];
  readonly toolMetadata?: readonly HostToolMetadata[];
  readonly toolMetadataError?: string | null;
  readonly reloading: boolean;
  readonly onAdd: () => void;
  readonly onAddPreset: (preset: McpPreset) => void;
  readonly onEdit: (server: McpServerView) => void;
  readonly onRecheck: () => void;
  readonly onToggleExtension: (ext: ManagedExtensionInfo, checked: boolean) => void;
  readonly onRemoveExtension: (ext: ManagedExtensionInfo) => void;
  readonly onRevokeGrant: (toolName: string) => void;
}

const LIST_CLASS = "flex flex-col gap-1.5 rounded-2xl bg-surface-recessed/70 p-2";
const ROW_CLASS = "flex items-center gap-3 rounded-xl px-3 py-2.5 transition-colors hover:bg-background/80 motion-reduce:transition-none";
const EMPTY_CLASS = "rounded-2xl bg-surface-recessed/65 px-4 py-8 text-center text-xs leading-relaxed text-muted-foreground";

/**
 * MCP servers, read in the order a person looks for them: the servers that are configured and
 * whether they answer, then the ready-made services not added yet — and last, the tools that were
 * allowed once and for all. This is configuration, not installation; plugins have their own section.
 */
export function McpTab({
  extensions,
  mcpServers,
  toolGrants,
  toolMetadata = [],
  toolMetadataError = null,
  reloading,
  onAdd,
  onAddPreset,
  onEdit,
  onRecheck,
  onToggleExtension,
  onRemoveExtension,
  onRevokeGrant,
}: McpTabProps): ReactElement {
  const config = useAppStore((s) => s.config);
  const updateConfig = useAppStore((s) => s.updateConfig);
  const [query, setQuery] = useState("");
  const [detailId, setDetailId] = useState<string | null>(null);
  const addedHeadingId = useId();
  const presetsHeadingId = useId();
  const grantsHeadingId = useId();

  const servers = extensions.filter((ext) => ext.sourceKind === "mcp-server");
  const serverFor = (ext: ManagedExtensionInfo): McpServerView | undefined =>
    mcpServers.find((server) => mcpExtensionId(server.id) === ext.id);
  const configuredIds = new Set(mcpServers.map((server) => server.id));
  const availablePresets = MCP_PRESETS.filter((preset) => !configuredIds.has(preset.id));
  // One search for both lists: a name, an address or a command finds the service wherever it is listed.
  const visibleServers = servers.filter((ext) => matchesListQuery(query, mcpServerSearchTexts(ext.name, serverFor(ext)?.config)));
  const visiblePresets = availablePresets.filter((preset) =>
    matchesListQuery(query, [preset.name, preset.summary, preset.note, mcpAddressOf(preset)]),
  );
  const showLoadoutNotice =
    !config?.mcpLoadoutNoticeAcknowledgedAt && mcpServers.some((server) => !server.config.exposure);

  const detailExt = detailId ? servers.find((ext) => ext.id === detailId) : undefined;
  if (detailExt) {
    const detailServer = serverFor(detailExt);
    const serverId = detailServer?.id ?? detailExt.id.replace(/^mcp:/u, "");
    return (
      <McpServerDetailView
        ext={detailExt}
        server={detailServer}
        tools={toolMetadata.filter((tool) => tool.extensionId === mcpExtensionId(serverId))}
        toolMetadataError={toolMetadataError}
        reloading={reloading}
        onBack={() => setDetailId(null)}
        onEdit={onEdit}
        onToggle={(checked) => onToggleExtension(detailExt, checked)}
        onRecheck={onRecheck}
        onRemove={() => {
          setDetailId(null);
          onRemoveExtension(detailExt);
        }}
      />
    );
  }

  return (
    <>
      {showLoadoutNotice && (
        <div className="flex items-start justify-between gap-3 rounded-2xl bg-surface-recessed/75 p-4 text-xs">
          <p className="leading-relaxed text-muted-foreground">
            已有 MCP 服务默认采用「按需搜索」加载以节省上下文 token（模型需要时会自动检索调用）；如需每轮直接可见，可在对应服务的「编辑」里切回「直接声明」。
          </p>
          <Button
            size="xs"
            variant="ghost"
            className="shrink-0 rounded-full bg-background/85 px-3 hover:bg-background"
            onClick={() => void updateConfig({ mcpLoadoutNoticeAcknowledgedAt: new Date().toISOString() })}
          >
            知道了
          </Button>
        </div>
      )}

      <div className="flex flex-wrap items-center gap-2">
        <SearchInput
          wrapperClassName="min-w-48"
          value={query}
          onChange={(event) => setQuery(event.target.value)}
          onClear={() => setQuery("")}
          placeholder="搜索服务名称、地址或说明…"
          aria-label="搜索 MCP 服务"
        />
        <Button
          size="sm"
          variant="surface"
          shape="pill"
          className="h-8.5"
          disabled={reloading}
          onClick={onRecheck}
        >
          <RefreshCw className="size-3.5 text-muted-foreground" />
          重新检测服务
        </Button>
        <Button size="sm" variant="default" className="h-8.5 rounded-full px-3.5 text-xs" onClick={onAdd}>
          <Plus className="size-3.5" />
          添加 MCP 服务
        </Button>
      </div>

      <section aria-labelledby={addedHeadingId} className="space-y-2">
        <h2 id={addedHeadingId} className="text-[13px] font-semibold">
          已添加的服务（{servers.length}）
        </h2>
        {servers.length > 0 && (
          <p className="text-[11px] leading-relaxed text-muted-foreground">
            启停变更从下次组装起生效；移除会从配置里删掉这个服务，钥匙串里的密钥保留不动。审批策略在「编辑」里切换，默认常规放行。
          </p>
        )}
        {servers.length === 0 ? (
          <p className={EMPTY_CLASS}>
            还没有添加 MCP 服务：填入启动命令或服务地址即可，保存后会立即检测它是否应答；也可以从下方「可添加的常用服务」一键配置。
          </p>
        ) : visibleServers.length === 0 ? (
          <p className={EMPTY_CLASS}>没有匹配「{query.trim()}」的服务；换个词，或清空搜索看全部。</p>
        ) : (
          <ul className={LIST_CLASS}>
            {visibleServers.map((ext) => (
              <McpServerCard
                key={ext.id}
                ext={ext}
                server={serverFor(ext)}
                onEdit={onEdit}
                onToggle={(checked) => onToggleExtension(ext, checked)}
                onRemove={() => onRemoveExtension(ext)}
                onOpenDetail={() => setDetailId(ext.id)}
              />
            ))}
          </ul>
        )}
      </section>

      <section aria-labelledby={presetsHeadingId} className="space-y-2">
        <h2 id={presetsHeadingId} className="text-[13px] font-semibold">
          可添加的常用服务（{availablePresets.length}）
        </h2>
        <p className="text-[11px] leading-relaxed text-muted-foreground">内置了现成配置，选一个只需再填该服务的 API Key。</p>
        {availablePresets.length === 0 ? (
          <p className={EMPTY_CLASS}>常用服务都已添加；也可以在上方添加自定义服务。</p>
        ) : visiblePresets.length === 0 ? (
          <p className={EMPTY_CLASS}>没有匹配「{query.trim()}」的常用服务；换个词，或清空搜索看全部。</p>
        ) : (
          <ul className={LIST_CLASS}>
            {visiblePresets.map((preset) => (
              <li key={preset.id} className={ROW_CLASS}>
                {/* Neutral: a preset is only offered here; the tile turns accent once it is the person's own server. */}
                <ExtensionIconTile sourceKind="mcp-server" transport={preset.transport} tone="neutral" />
                <div className="min-w-0 flex-1 space-y-0.5">
                  <div className="flex flex-wrap items-center gap-x-1.5 gap-y-1">
                    <span className="text-[13px] font-medium text-foreground">{preset.name}</span>
                    <Badge variant="neutral">{preset.transport === "remote" ? "远程地址" : "本地命令"}</Badge>
                    <Badge variant="accent">可添加</Badge>
                  </div>
                  <div className="truncate text-[11px] text-muted-foreground" title={preset.summary}>
                    {preset.summary}
                  </div>
                  <div className="text-[11px] leading-relaxed text-muted-foreground">{preset.note}</div>
                </div>
                <Button size="sm" variant="default" aria-label={`添加 ${preset.name}`} onClick={() => onAddPreset(preset)}>
                  <Plus className="size-3.5" />
                  添加
                </Button>
              </li>
            ))}
          </ul>
        )}
      </section>

      <section aria-labelledby={grantsHeadingId} className="space-y-2">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div>
            <h2 id={grantsHeadingId} className="text-[13px] font-semibold">
              已放行工具（总是允许）
            </h2>
            <p className="text-[11px] leading-relaxed text-muted-foreground">
              针对单个工具的例外放行，绑定当前服务命令/地址签名；服务定义变更时会自动失效并重新询问。常规放行的服务不需要它。
            </p>
          </div>
          <Badge variant="neutral">{toolGrants.length} 项</Badge>
        </div>
        {toolGrants.length === 0 ? (
          <p className={EMPTY_CLASS}>
            暂无长期放行的外部工具。常规放行服务里的普通调用不会打扰你；发送、删除、支付等不可逆动作仍会先请你拍板。
          </p>
        ) : (
          <ul className={LIST_CLASS}>
            {toolGrants.map((grant) => (
              <li key={grant.toolName} className={ROW_CLASS}>
                <div className="min-w-0 flex-1">
                  <div className="truncate font-mono text-xs font-medium" title={grant.toolName}>
                    {grant.toolName}
                  </div>
                  <div className="text-[11px] text-muted-foreground">
                    服务：{grant.serverName} · 签名 {grant.serverSignature.slice(0, 8)} · 授权于{" "}
                    {formatDateTime(grant.grantedAt)}
                  </div>
                </div>
                <Button size="xs" variant="ghost" className="rounded-full bg-background/85 px-3 hover:bg-background" onClick={() => onRevokeGrant(grant.toolName)}>
                  撤销放行
                </Button>
              </li>
            ))}
          </ul>
        )}
      </section>
    </>
  );
}
