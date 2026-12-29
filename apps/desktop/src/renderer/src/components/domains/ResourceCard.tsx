import { FileText, X } from "lucide-react";
import { useEffect, useState, type ReactElement } from "react";
import { getJinnApi } from "@/lib/bridge";
import type { ChatResource } from "@shared/chatResource";
import { formatResourceRef } from "@shared/resourceRefs";
import { cn } from "@/lib/cn";

export interface ResourceCardProps {
  readonly resource: ChatResource;
  readonly onOpen: (resource: ChatResource) => void;
  /** Only for resources still waiting in the composer. */
  readonly onRemove?: (resource: ChatResource) => void;
  /**
   * `chip` (the default) is the small token the composer shows; `preview` shows a sent image large enough
   * to be recognised, whole rather than cropped.
   */
  readonly size?: "chip" | "preview";
}

/**
 * One attached file or image. The whole card is the click target: a sent or received resource is
 * something to open, not a decoration.
 */
export function ResourceCard({ resource, onOpen, onRemove, size = "chip" }: ResourceCardProps): ReactElement {
  const removable = onRemove !== undefined;
  const open = (): void => onOpen(resource);
  const [imageUrl, setImageUrl] = useState<string | null>(null);

  useEffect(() => {
    if (resource.kind !== "image" || resource.dataUrl) return;
    let cancelled = false;
    getJinnApi()?.chat.readImageResource(resource.id).then((url) => {
      if (!cancelled) setImageUrl(url);
    }).catch(() => {
      if (!cancelled) setImageUrl(null);
    });
    return () => { cancelled = true; };
  }, [resource.id, resource.kind]);

  return (
    <div
      className="group relative"
      data-resource-ref={
        resource.kind === "file" ? formatResourceRef({ kind: "attachment", target: resource.id }) : undefined
      }
    >
      {resource.kind === "image" ? (
        <button
          type="button"
          onClick={open}
          aria-label={`查看图片 ${resource.name}`}
          title="点击查看大图"
          className={cn(
            "block overflow-hidden rounded-lg border border-border hover:border-primary/60 focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none",
            size === "preview" && "bg-background",
          )}
        >
          <img
            src={imageUrl ?? resource.dataUrl}
            alt={resource.name}
            loading="lazy"
            decoding="async"
            // A sent image keeps its own shape inside a fixed height; the frame fits it instead of squaring it off.
            className={size === "preview" ? "block max-h-28 max-w-40 object-contain" : "h-14 w-14 object-cover"}
          />
        </button>
      ) : (
        <button
          type="button"
          onClick={open}
          aria-label={`查看文件 ${resource.name}`}
          title="点击查看内容"
          className="flex max-w-[260px] items-center gap-2 rounded-xl bg-surface-recessed/80 px-3 py-2 text-left text-xs shadow-2xs ring-1 ring-border/70 hover:bg-accent/60 focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none"
        >
          <FileText className="size-4 shrink-0 text-primary" />
          <span className="min-w-0">
            <span className="block max-w-[220px] truncate font-medium text-foreground">{resource.name}</span>
            {resource.summary && (
              <span className="block text-[10px] text-muted-foreground">{resource.summary}</span>
            )}
          </span>
        </button>
      )}
      {removable && (
        <button
          type="button"
          aria-label={`移除 ${resource.name}`}
          onClick={() => onRemove(resource)}
          className="absolute -top-1.5 -right-1.5 rounded-full bg-surface-raised p-0.5 text-foreground shadow-2xs ring-1 ring-border/80 hover:bg-accent focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none"
        >
          <X className="size-3" />
        </button>
      )}
    </div>
  );
}

export interface ResourceStripProps {
  readonly resources: readonly ChatResource[];
  readonly onOpen: (resource: ChatResource) => void;
  readonly onRemove?: (resource: ChatResource) => void;
  readonly size?: "chip" | "preview";
  /** Where the cards sit inside the surrounding column; defaults to the sent-message right edge. */
  readonly align?: "start" | "end";
}

/** A row of resources: right-aligned inside a sent message, left-aligned inside the composer. */
export function ResourceStrip({ resources, onOpen, onRemove, size, align = "end" }: ResourceStripProps): ReactElement | null {
  if (resources.length === 0) return null;
  return (
    <div className={cn("flex flex-wrap gap-2", align === "start" ? "items-center justify-start" : onRemove ? "items-center" : "max-w-[82%] justify-end")}>
      {resources.map((resource) => (
        <ResourceCard key={resource.id} resource={resource} onOpen={onOpen} onRemove={onRemove} size={size} />
      ))}
    </div>
  );
}
