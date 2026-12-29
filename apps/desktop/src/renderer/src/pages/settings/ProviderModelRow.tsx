import type { ReactElement } from "react";
import type { ModelConfig } from "@shared/providers";
import { formatResourceRef } from "@shared/resourceRefs";
import { Badge } from "@/components/ui/badge";
import { DeleteButton } from "@/components/ui/delete-button";
import { Switch } from "@/components/ui/switch";

function formatWindow(tokens: number | undefined): string | null {
  if (!tokens || !Number.isFinite(tokens) || tokens <= 0) return null;
  if (tokens >= 1_000_000) return `${(tokens / 1_000_000).toFixed(tokens % 1_000_000 === 0 ? 0 : 1)}M`;
  return `${Math.round(tokens / 1000)}K`;
}

interface ProviderModelRowProps {
  readonly providerId: string;
  readonly model: ModelConfig;
  readonly enabled: boolean;
  readonly canDelete: boolean;
  /** A service of the person's own: whether its model takes images is theirs to say. */
  readonly canSayImages: boolean;
  readonly onToggleEnabled: (modelId: string, enabled: boolean) => void;
  readonly onSetAcceptsImage: (modelId: string, acceptsImage: boolean) => Promise<void>;
  readonly onDelete: (modelId: string) => Promise<void>;
}

/** One model of a service in its list: what it is, whether it is on, whether it takes images. */
export function ProviderModelRow({
  providerId,
  model,
  enabled,
  canDelete,
  canSayImages,
  onToggleEnabled,
  onSetAcceptsImage,
  onDelete,
}: ProviderModelRowProps): ReactElement {
  const window = formatWindow(model.contextWindow);
  const takesImages = model.input?.includes("image") ?? false;
  return (
    <div
      data-resource-ref={formatResourceRef({ kind: "model", target: `${providerId}/${model.id}` })}
      className="flex items-center justify-between gap-3 px-3 py-2.5"
    >
      <div className="min-w-0 flex-1">
        <div className="flex items-center gap-2">
          <span className="truncate font-mono text-xs font-medium">{model.id}</span>
          {window && <Badge variant="neutral">{window}</Badge>}
          {model.reasoning && <Badge variant="accent">推理</Badge>}
          {takesImages && <Badge variant="neutral">看图</Badge>}
        </div>
        {model.name !== model.id && <div className="truncate text-[11px] text-muted-foreground">{model.name}</div>}
      </div>
      <div className="flex items-center gap-2">
        {canSayImages && (
          <span
            className="flex items-center gap-1.5 text-[11px] text-muted-foreground"
            title="这个模型能不能看图。服务商没有说明时由你决定；没有打开的模型不会收到图片。"
          >
            {model.input === undefined && <span>未说明</span>}
            <span>看图</span>
            <Switch
              checked={takesImages}
              aria-label={`接受图片 ${model.id}`}
              onCheckedChange={(checked) => void onSetAcceptsImage(model.id, checked)}
            />
          </span>
        )}
        {canDelete && <DeleteButton size="sm" label={`移除 ${model.id}`} onConfirm={() => void onDelete(model.id)} />}
        <Switch checked={enabled} aria-label={`启用 ${model.id}`} onCheckedChange={(checked) => onToggleEnabled(model.id, checked)} />
      </div>
    </div>
  );
}
