import { ChevronDown, ChevronRight, Copy } from "lucide-react";
import { useState, type ReactElement } from "react";
import { toast } from "sonner";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/cn";

export interface ToolDetailItem {
  readonly name: string;
  readonly label: string;
  readonly description: string;
  readonly inputSchema?: Readonly<Record<string, unknown>>;
  readonly inputSchemaTruncated?: boolean;
  readonly exposure?: string;
  readonly namespace?: string;
  readonly extensionId?: string | null;
  readonly annotations?: {
    readonly readOnlyHint?: boolean;
    readonly destructiveHint?: boolean;
    readonly idempotentHint?: boolean;
    readonly openWorldHint?: boolean;
  };
}

interface ToolDetailListProps {
  readonly tools: readonly ToolDetailItem[];
  readonly emptyText: string;
}

/** Real tool contracts: each registered tool can be expanded to its description, source and input schema. */
export function ToolDetailList({ tools, emptyText }: ToolDetailListProps): ReactElement {
  const [expanded, setExpanded] = useState<string | null>(null);
  if (tools.length === 0) {
    return <p className="text-[11px] text-muted-foreground">{emptyText}</p>;
  }
  const copySchema = (tool: ToolDetailItem): void => {
    if (!tool.inputSchema) return;
    void navigator.clipboard.writeText(JSON.stringify(tool.inputSchema, null, 2)).then(
      () => toast.success(`已复制 ${tool.name} 的参数 schema`),
      () => toast.error("复制失败：系统未允许访问剪贴板。可以手动选择文本复制。"),
    );
  };
  return (
    <div className="rounded-lg border border-border">
      {tools.map((tool) => {
        const open = expanded === tool.name;
        const schemaText = tool.inputSchema ? JSON.stringify(tool.inputSchema, null, 2) : null;
        return (
          <div key={tool.name} className="border-b border-border last:border-0">
            <button
              type="button"
              aria-expanded={open}
              aria-label={`查看工具详情 ${tool.name}`}
              onClick={() => setExpanded(open ? null : tool.name)}
              className="flex w-full items-start gap-2 px-3 py-2 text-left transition-colors hover:bg-list-row-hover"
            >
              {open ? (
                <ChevronDown className="mt-0.5 size-3.5 shrink-0 text-muted-foreground" />
              ) : (
                <ChevronRight className="mt-0.5 size-3.5 shrink-0 text-muted-foreground" />
              )}
              <span className="min-w-0 flex-1 space-y-0.5">
                <span className="flex flex-wrap items-center gap-1.5">
                  <span className="font-mono text-[11px] break-all text-foreground">{tool.name}</span>
                  {tool.label && tool.label !== tool.name && (
                    <span className="text-xs text-muted-foreground">{tool.label}</span>
                  )}
                  {tool.exposure && <Badge variant="neutral">{tool.exposure}</Badge>}
                </span>
                {tool.description && (
                  <span className={cn("block text-[11px] leading-relaxed text-muted-foreground", !open && "truncate")}>
                    {tool.description}
                  </span>
                )}
              </span>
            </button>
            {open && (
              <div className="space-y-2 border-t border-border bg-surface-recessed px-3 py-2.5 text-[11px]">
                <dl className="grid gap-x-4 gap-y-1 sm:grid-cols-2">
                  <div className="min-w-0">
                    <dt className="text-muted-foreground">注册名称</dt>
                    <dd className="font-mono break-all">{tool.name}</dd>
                  </div>
                  <div className="min-w-0">
                    <dt className="text-muted-foreground">来源</dt>
                    <dd className="font-mono break-all">{tool.extensionId ?? "宿主内置工具"}</dd>
                  </div>
                  {tool.namespace && (
                    <div className="min-w-0">
                      <dt className="text-muted-foreground">命名空间</dt>
                      <dd className="font-mono break-all">{tool.namespace}</dd>
                    </div>
                  )}
                  <div className="min-w-0">
                    <dt className="text-muted-foreground">向模型暴露方式</dt>
                    <dd>{tool.exposure ?? "默认（直接声明）"}</dd>
                  </div>
                  <div className="min-w-0 sm:col-span-2">
                    <dt className="text-muted-foreground">工具注解（声明值）</dt>
                    <dd>
                      {tool.annotations
                        ? [
                            tool.annotations.readOnlyHint === undefined ? null : `只读=${tool.annotations.readOnlyHint ? "是" : "否"}`,
                            tool.annotations.destructiveHint === undefined ? null : `破坏性=${tool.annotations.destructiveHint ? "是" : "否"}`,
                            tool.annotations.idempotentHint === undefined ? null : `幂等=${tool.annotations.idempotentHint ? "是" : "否"}`,
                            tool.annotations.openWorldHint === undefined ? null : `开放世界=${tool.annotations.openWorldHint ? "是" : "否"}`,
                          ]
                            .filter(Boolean)
                            .join(" · ")
                        : "未声明 annotations"}
                    </dd>
                  </div>
                </dl>
                <p className="leading-relaxed text-muted-foreground">
                  审批仍由安全策略决定：不可逆外发动作必须逐次确认并写入外发记录；注解只是工具自述，不降低红线要求。
                </p>
                {tool.description && (
                  <p className="leading-relaxed break-words text-foreground/90">{tool.description}</p>
                )}
                <div className="space-y-1">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <span className="font-medium text-muted-foreground">输入参数 schema</span>
                    {schemaText && (
                      <Button size="xs" variant="ghost" onClick={() => copySchema(tool)}>
                        <Copy className="size-3" />
                        复制 schema
                      </Button>
                    )}
                  </div>
                  {schemaText ? (
                    <pre className="max-h-64 overflow-auto rounded-md border border-border bg-background p-2 font-mono text-[11px] whitespace-pre-wrap break-words">
                      {schemaText}
                    </pre>
                  ) : tool.inputSchemaTruncated ? (
                    <p className="text-warning">
                      这个工具声明了参数 schema，但超过展示上限（32 KB），完整内容未显示。可以到工具来源处查看。
                    </p>
                  ) : (
                    <p className="text-muted-foreground">这个工具没有声明输入参数 schema。</p>
                  )}
                </div>
              </div>
            )}
          </div>
        );
      })}
    </div>
  );
}
