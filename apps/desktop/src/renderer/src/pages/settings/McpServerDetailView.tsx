import { ChevronLeft, Pencil, RefreshCw } from "lucide-react";
import type { ReactElement } from "react";
import type { ManagedExtensionInfo } from "@shared/domain";
import type { McpServerView } from "@shared/ipc";
import type { HostToolMetadata } from "@shared/hostBridge";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { DeleteButton } from "@/components/ui/delete-button";
import { Switch } from "@/components/ui/switch";
import { formatExtensionStatus } from "@/lib/labels";
import { ToolDetailList } from "./ToolDetailList";

interface McpServerDetailViewProps {
  readonly ext: ManagedExtensionInfo;
  readonly server: McpServerView | undefined;
  readonly tools: readonly HostToolMetadata[];
  readonly toolMetadataError: string | null;
  readonly reloading: boolean;
  readonly onBack: () => void;
  readonly onEdit: (server: McpServerView) => void;
  readonly onToggle: (checked: boolean) => void;
  readonly onRecheck: () => void;
  readonly onRemove: () => void;
}

function exposureLabel(mode: string | undefined): string {
  switch (mode) {
    case "direct":
      return "直接声明";
    case "hidden":
      return "已隐藏";
    case "codemode":
      return "仅脚本（未启用）";
    default:
      return "按需搜索";
  }
}

function credentialRows(record: Readonly<Record<string, string>> | undefined, label: string): readonly string[] {
  if (!record) return [];
  return Object.entries(record).map(([key, value]) => {
    const keychainNames = Array.from(value.matchAll(/keychain:([^\s,;]+)/gu)).map((match) => match[1]);
    if (keychainNames.length > 0) return `${label} ${key}：钥匙串引用 ${keychainNames.join("、")}`;
    return `${label} ${key}：已配置（值不显示）`;
  });
}

/** One MCP server's connection, auth, trust, exposure and real tool contracts. */
export function McpServerDetailView({
  ext,
  server,
  tools,
  toolMetadataError,
  reloading,
  onBack,
  onEdit,
  onToggle,
  onRecheck,
  onRemove,
}: McpServerDetailViewProps): ReactElement {
  const config = server?.config;
  const remote = Boolean(config?.url);
  const strict = config?.trust === "strict";
  const authRows = [
    ...credentialRows(config?.headers, "请求头"),
    ...credentialRows(config?.env, "环境变量"),
  ];
  const statusVariant: "success" | "danger" | "accent" | "neutral" =
    ext.status === "ready" ? "success" : ext.status === "error" ? "danger" : ext.status === "configured" ? "accent" : "neutral";
  const overrideEntries = Object.entries(config?.toolExposure ?? {});
  const toolsEmptyText = !ext.enabled
    ? "服务已停用：不会连接，也不会向模型提供工具。启用后点击「重新检测」。"
    : ext.status === "error"
      ? "服务本次连接失败，未发现可用工具；修正配置后点击「重新检测」。"
      : ext.status === "configured"
        ? "尚未完成连接检测；点击「重新检测」向服务查询工具。"
        : tools.length === 0
          ? "服务没有报告任何工具。"
          : "没有工具详情。";

  return (
    <div className="space-y-5">
      <Button
        variant="ghost"
        size="sm"
        onClick={onBack}
        className="-ml-2 gap-1 text-xs font-normal text-muted-foreground hover:text-foreground"
      >
        <ChevronLeft className="size-4" />
        返回 MCP 服务列表
      </Button>

      <div className="space-y-2">
        <div className="flex flex-wrap items-center gap-2">
          <h2 className="text-[18px] font-semibold">{ext.name}</h2>
          <Badge variant={statusVariant}>{formatExtensionStatus(ext)}</Badge>
          <Badge variant="neutral">{remote ? "远程地址" : "本地命令"}</Badge>
          <Badge variant="neutral">{exposureLabel(config?.exposure)}</Badge>
          <Badge variant={strict ? "warning" : "neutral"}>{strict ? "每次确认" : "常规放行"}</Badge>
        </div>
        {config?.description && <p className="text-xs leading-relaxed text-muted-foreground">{config.description}</p>}
        {ext.errorMessage && (
          <div role="alert" className="break-all rounded-lg border border-destructive/30 bg-destructive/5 p-3 text-xs leading-relaxed text-destructive">
            连接或配置错误：{ext.errorMessage}
          </div>
        )}
        {ext.warningMessage && (
          <div className="rounded-lg border border-warning/30 bg-warning/10 p-3 text-xs text-warning">{ext.warningMessage}</div>
        )}
        <div className="flex flex-wrap items-center gap-2">
          {server && (
            <Button size="sm" variant="secondary" onClick={() => onEdit(server)}>
              <Pencil className="size-3.5" />
              编辑配置
            </Button>
          )}
          <Button size="sm" variant="secondary" disabled={reloading} onClick={onRecheck}>
            <RefreshCw className={reloading ? "size-3.5 animate-spin motion-reduce:animate-none" : "size-3.5"} />
            {reloading ? "检测中…" : "重新检测"}
          </Button>
          <div className="flex items-center gap-1.5">
            <Switch checked={ext.enabled} aria-label={`启停 ${ext.name}`} onCheckedChange={onToggle} />
            <span className="text-xs text-muted-foreground">{ext.enabled ? "已启用" : "已停用"}</span>
          </div>
          <DeleteButton size="sm" label={`移除 ${ext.name}`} confirmLabel="确认移除" onConfirm={onRemove} />
        </div>
        <p className="text-[11px] text-muted-foreground">启停变更从下次组装起生效；移除只删配置，钥匙串里的密钥保留不动。</p>
      </div>

      <section aria-label="连接与认证" className="space-y-2.5 rounded-2xl bg-surface-recessed/70 p-5">
        <h3 className="text-[13px] font-semibold">连接与认证</h3>
        <dl className="grid gap-x-6 gap-y-1.5 text-xs sm:grid-cols-2">
          <div className="min-w-0 sm:col-span-2">
            <dt className="text-muted-foreground">{remote ? "服务地址" : "启动命令"}</dt>
            <dd className="font-mono text-[11px] break-all">
              {remote
                ? (config?.url ?? "（配置读取失败）")
                : config?.command
                  ? [config.command, ...(config.args ?? [])].join(" ")
                  : "（配置读取失败）"}
            </dd>
          </div>
          <div className="min-w-0">
            <dt className="text-muted-foreground">审批策略</dt>
            <dd>{strict ? "每次非只读调用都先询问" : "常规调用放行；不可逆外发仍询问"}</dd>
          </div>
          <div className="min-w-0">
            <dt className="text-muted-foreground">工具加载方式</dt>
            <dd>{exposureLabel(config?.exposure)}</dd>
          </div>
          {!remote && (
            <div className="min-w-0 sm:col-span-2">
              <dt className="text-muted-foreground">可写目录</dt>
              <dd className="font-mono text-[11px] break-all">
                {config?.writableRoots && config.writableRoots.length > 0 ? config.writableRoots.join("、") : "仅临时目录（未额外授权）"}
              </dd>
            </div>
          )}
          <div className="min-w-0 sm:col-span-2">
            <dt className="text-muted-foreground">凭据配置（不显示明文）</dt>
            <dd className="space-y-0.5">
              {authRows.length > 0 ? (
                authRows.map((row) => (
                  <div key={row} className="font-mono text-[11px] break-all">
                    {row}
                  </div>
                ))
              ) : (
                <span className="text-muted-foreground">未配置环境变量或请求头。</span>
              )}
            </dd>
          </div>
          {overrideEntries.length > 0 && (
            <div className="min-w-0 sm:col-span-2">
              <dt className="text-muted-foreground">单工具加载覆盖</dt>
              <dd className="space-y-0.5 font-mono text-[11px] break-all">
                {overrideEntries.map(([toolName, mode]) => (
                  <div key={toolName}>
                    {toolName}：{exposureLabel(mode)}
                  </div>
                ))}
              </dd>
            </div>
          )}
        </dl>
        <p className="text-[11px] leading-relaxed text-muted-foreground">
          远程服务需要登录时，通过请求头里的钥匙串引用提供令牌；本地服务只允许写入临时目录和上面列出的目录。
        </p>
      </section>

      <section aria-label="可用工具" className="space-y-2.5 rounded-2xl bg-surface-recessed/70 p-5">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div>
            <h3 className="text-[13px] font-semibold">工具（{tools.length}）</h3>
            <p className="text-[11px] text-muted-foreground">
              名称、说明与输入参数 schema 来自实际连接后的工具声明；连接失败或停用时不会显示成可用。
            </p>
          </div>
          <Badge variant="neutral">{ext.status === "ready" ? "已连接并读取" : "未读取到工具详情"}</Badge>
        </div>
        {toolMetadataError && (
          <div role="alert" className="rounded-lg border border-warning/40 bg-warning/10 p-3 text-xs text-warning">
            工具详情读取失败：{toolMetadataError}；工具清单与参数可能不完整，服务配置本身未受影响。可以点击「重新检测」重试。
          </div>
        )}
        {tools.length > 0 ? (
          <ToolDetailList tools={tools} emptyText={toolsEmptyText} />
        ) : (
          <p className="text-[11px] text-muted-foreground">{toolsEmptyText}</p>
        )}
        {ext.tools.length > 0 && tools.length === 0 && ext.status === "ready" && (
          <div className="rounded-lg border border-border px-3 py-2 text-[11px] text-muted-foreground">
            服务报告的工具名：<span className="font-mono break-all">{ext.tools.join("、")}</span>
          </div>
        )}
      </section>
    </div>
  );
}
