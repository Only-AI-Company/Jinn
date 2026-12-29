import { Check } from "lucide-react";
import { useState, type ReactElement } from "react";
import { toast } from "sonner";
import type { MemoryEntry, MemoryVersion } from "@shared/hostBridge";
import { Button } from "@/components/ui/button";
import { getJinnApi } from "@/lib/bridge";
import { cn } from "@/lib/cn";

export interface MemoryHistoryProps {
  readonly versions: readonly MemoryVersion[];
  readonly candidates: readonly MemoryEntry[];
  readonly busy: boolean;
  /** After anything here changed the memory: the page shows the new state. */
  readonly onChanged: () => Promise<void>;
}

function when(iso: string): string {
  const date = new Date(iso);
  return Number.isNaN(date.getTime()) ? iso : date.toLocaleString("zh-CN", { month: "numeric", day: "numeric", hour: "2-digit", minute: "2-digit" });
}

/**
 * What became of the memory and what waits: each kept version with the way back to it, and the
 * candidates the model merely observed — written in only by the person.
 */
export function MemoryHistory({ versions, candidates, busy, onChanged }: MemoryHistoryProps): ReactElement {
  const [workingId, setWorkingId] = useState<string | null>(null);
  const [reviewOpen, setReviewOpen] = useState(false);
  const [historyOpen, setHistoryOpen] = useState(false);
  const locked = busy || workingId !== null;

  const run = async (id: string, work: () => Promise<void>, failure: string): Promise<void> => {
    setWorkingId(id);
    try {
      await work();
      await onChanged();
    } catch (err) {
      toast.error(`${err instanceof Error && err.message ? err.message : failure} 现有记忆没有改动，可以再试一次。`);
    } finally {
      setWorkingId(null);
    }
  };

  return (
    <div className="flex flex-col gap-3">
      <section aria-label="学习记录" className="flex flex-col gap-2.5 rounded-2xl bg-surface-recessed/70 p-4">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div>
            <h3 className="text-[13px] font-semibold tracking-tight">学习记录</h3>
            <p className="text-xs text-muted-foreground">观察内容可暂不处理，不会因为未确认而阻塞工作。规则和流程不会仅凭重复观察生效。</p>
          </div>
          <Button size="sm" variant="ghost" className="rounded-full" aria-expanded={reviewOpen} onClick={() => setReviewOpen(v => !v)}>
            {reviewOpen ? "收起学习记录" : `查看学习记录（${candidates.length}）`}
          </Button>
        </div>
        {reviewOpen && <div className="space-y-2">
        {candidates.length === 0 ? (
          <p className="text-xs text-muted-foreground">暂无未生效的观察记录。</p>
        ) : (
          <ul className="flex flex-col gap-1.5">
            {candidates.map((entry) => (
              <li key={entry.id} className="flex items-start justify-between gap-3 rounded-xl bg-background/85 px-3.5 py-2.5 text-xs">
                <div className="min-w-0">
                  <p className="break-words text-foreground">{entry.content}</p>
                  <p className="mt-0.5 text-[11px] text-muted-foreground">
                    出现 {entry.evidenceCount} 次{entry.reason ? ` · ${entry.reason}` : ""}
                  </p>
                </div>
                <div className="flex shrink-0 flex-wrap gap-1">
                <Button
                  size="xs"
                  variant="secondary"
                  aria-label={`采纳：${entry.content}`}
                  disabled={locked}
                  onClick={() =>
                    void run(entry.id, async () => {
                      await getJinnApi()?.memory.adoptCandidate({ entryId: entry.id });
                      toast.success("已记入长期记忆");
                    }, "没能采纳这条记忆。")
                  }
                >
                  采纳
                </Button>
                <Button size="xs" variant="ghost" aria-label={`不采纳：${entry.content}`} disabled={locked}
                  onClick={() => void run(entry.id, async () => {
                    const api = getJinnApi();
                    if (!api) throw new Error("记忆服务不可用");
                    await api.memory.reviseFromUi({ entryId: entry.id, expectedContent: entry.content, expectedStatus: "candidate" });
                    toast.success("已不采纳，保留变更历史");
                  }, "未能更新观察记录。")}>不采纳</Button>
                </div>
              </li>
            ))}
          </ul>
        )}
        </div>}
      </section>

      <section aria-label="历史版本" className="flex flex-col gap-2.5 rounded-2xl bg-surface-recessed/70 p-4">
        <div className="flex items-center justify-between gap-2">
          <h3 className="text-xs font-medium text-foreground">历史版本 ({versions.length})</h3>
          <Button size="sm" variant="ghost" aria-expanded={historyOpen} onClick={() => setHistoryOpen(v => !v)}>
            {historyOpen ? "收起历史" : "查看历史"}
          </Button>
        </div>
        {historyOpen && (versions.length === 0 ? (
          <p className="text-xs text-muted-foreground">还没有历史版本。每次修改都会先留下修改前的版本。</p>
        ) : (
          <ul className="flex flex-col divide-y divide-border/60 overflow-hidden rounded-xl bg-background/85">
            {versions.map((version) => {
              const current = version.versionId === versions[0]?.versionId;
              return (
                <li key={version.versionId} className={cn("flex items-center justify-between gap-3 px-3 py-2 text-xs", current && "bg-muted/40")}>
                  <div className="flex min-w-0 items-center gap-2">
                    {current && <Check className="size-3 shrink-0 text-muted-foreground" />}
                    <span className="shrink-0 text-muted-foreground">{when(version.at)}</span>
                    <span className="truncate text-foreground" title={version.reason}>
                      {version.reason}
                    </span>
                  </div>
                  <Button
                    size="xs"
                    variant="secondary"
                    aria-label={`恢复 ${when(version.at)} 的版本`}
                    disabled={locked || current}
                    onClick={() =>
                      void run(version.versionId, async () => {
                        await getJinnApi()?.memory.restoreVersion(version.versionId);
                        toast.success("已恢复这个版本；恢复前的内容也保留在历史版本里。");
                      }, "没能恢复这个版本。")
                    }
                  >
                    恢复
                  </Button>
                </li>
              );
            })}
          </ul>
        ))}
      </section>
    </div>
  );
}
