import { useEffect, type ReactElement } from "react";
import type { ArtifactRecord } from "@shared/domain";
import { ARTIFACT_KIND_LABELS, ARTIFACT_STATUS_LABELS } from "@shared/resourceLabels";
import { formatResourceRef } from "@shared/resourceRefs";
import { ErrorBanner } from "@/components/domains/ErrorBanner";
import { ResourceChip } from "@/components/domains/ResourceChip";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { useAppStore } from "@/store/useAppStore";
import type { PagedListState } from "./listState";

/**
 * The artifact list of the workbench page, unchanged in content: one batched resolve for every
 * row (never one round trip per chip), keyset 加载更多 with the loaded/total line, and the same
 * four states as the task side.
 */

export interface ArtifactListSectionProps {
  readonly state: PagedListState<ArtifactRecord>;
  readonly hasFilters: boolean;
  readonly onOpenArtifact: (artifactId: string) => void;
  readonly onRetry: () => Promise<void>;
  readonly onLoadMore: () => Promise<void>;
}

export function ArtifactListSection({ state, hasFilters, onOpenArtifact, onRetry, onLoadMore }: ArtifactListSectionProps): ReactElement {
  const resolveResources = useAppStore((store) => store.resolveResources);

  // One batch resolve for every row, instead of one round trip per chip as each row mounts.
  useEffect(() => {
    const refs = state.items.map((artifact) => formatResourceRef({ kind: "artifact", target: artifact.id }));
    if (refs.length > 0) void resolveResources(refs);
  }, [state.items, resolveResources]);

  return (
    <>
      {state.error && (
        <ErrorBanner
          whatHappened={`${state.stale ? "刷新失败，下面仍是上次成功读取的结果；" : ""}${state.error}`}
          whatToDo="点击重试重新读取产物；已显示的内容保留。"
          whatIsSafe="产物记录本身没有被改动。"
          onRetry={() => void onRetry()}
        />
      )}
      {state.items.length === 0 ? (
        <p className="rounded-2xl bg-surface-recessed/65 py-12 text-center text-[13px] text-muted-foreground">
          {hasFilters ? "没有匹配的产物。" : "还没有登记产物。"}
        </p>
      ) : (
        <div className="flex flex-col gap-2.5">
          {state.items.map((artifact: ArtifactRecord) => (
            <article key={artifact.id} data-resource-ref={formatResourceRef({ kind: "artifact", target: artifact.id })} className="flex flex-col gap-2 rounded-2xl bg-surface-recessed/70 p-4">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex flex-wrap items-center gap-2">
                  <ResourceChip ref={formatResourceRef({ kind: "artifact", target: artifact.id })} />
                  <Badge variant={artifact.status === "verified" ? "success" : artifact.status === "missing" ? "warning" : "neutral"}>{ARTIFACT_STATUS_LABELS[artifact.status]}</Badge>
                  <span className="text-xs text-muted-foreground">{ARTIFACT_KIND_LABELS[artifact.kind]}</span>
                  <span className="text-[11px] text-muted-foreground">来源：{artifact.producer}</span>
                </div>
                <div className="flex items-center gap-2.5">
                  <time className="text-[11px] tabular-nums text-muted-foreground">{artifact.createdAt.slice(0, 10)}</time>
                  <Button
                    size="xs"
                    variant="ghost"
                    aria-label={`查看产物 ${artifact.title}`}
                    className="h-7 rounded-full bg-background/85 px-3 text-xs font-medium text-foreground/85 hover:bg-background hover:text-foreground"
                    onClick={() => onOpenArtifact(artifact.id)}
                  >
                    详情
                  </Button>
                </div>
              </div>
              {artifact.summary && <p className="text-[13px] leading-relaxed text-foreground/85">{artifact.summary}</p>}
              <p className="font-mono text-[11px] break-all text-muted-foreground">{artifact.location}</p>
            </article>
          ))}
        </div>
      )}
      {state.loaded && state.total > state.items.length && (
        <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-muted-foreground">
          <span>已加载 {state.items.length} 条 / 共 {state.total} 条{state.hasMore ? "" : "（已全部加载）"}</span>
          {state.hasMore && (
            <Button size="xs" variant="secondary" disabled={state.loadingMore} onClick={() => void onLoadMore()}>
              {state.loadingMore ? "正在加载…" : "加载更多产物"}
            </Button>
          )}
        </div>
      )}
    </>
  );
}
