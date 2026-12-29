import { Ban, Inbox, Layers, Target } from "lucide-react";
import { useCallback, useEffect, useRef, useState, type ReactElement } from "react";
import type { GoalRecord } from "@shared/domain";
import { Button } from "@/components/ui/button";
import { getJinnApi } from "@/lib/bridge";
import { cn } from "@/lib/cn";
import { ipcErrorMessage } from "@/lib/ipcError";
import { useDomainRevision } from "@/lib/useDomainRevision";
import { PartnerLivePanel } from "./PartnerLivePanel";
import type { TaskWorkbenchScope } from "./model";

/**
 * Unified left filter rail: every item across 快捷筛选, 目标范围, and 协作者实态 shares the
 * EXACT same full-width nav-row geometry, radius, hover, and active raised surface.
 */

export interface WorkbenchRailProps {
  readonly goalId: string | null;
  readonly scope: TaskWorkbenchScope;
  readonly onScopeChange: (patch: Partial<TaskWorkbenchScope>) => void;
  readonly className?: string;
}

export function railItemClass(active: boolean): string {
  return cn(
    "flex h-8 w-full items-center gap-2 rounded-lg px-2.5 text-left text-xs transition-colors outline-none focus-visible:ring-2 focus-visible:ring-ring",
    active
      ? "bg-background font-medium text-foreground shadow-2xs"
      : "text-muted-foreground hover:bg-background/55 hover:text-foreground",
  );
}

function useGoals(): { readonly goals: readonly GoalRecord[]; readonly loaded: boolean; readonly error: string | null; readonly reload: () => Promise<void> } {
  const [goals, setGoals] = useState<readonly GoalRecord[]>([]);
  const [loaded, setLoaded] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const reading = useRef(0);
  const load = useCallback(async (quiet = false): Promise<void> => {
    const api = getJinnApi();
    const mine = ++reading.current;
    if (!api) {
      setLoaded(true);
      setError("桌面服务暂不可用。");
      return;
    }
    if (!quiet) setLoaded(false);
    try {
      const rows = await api.goals.listGoals();
      if (mine !== reading.current) return;
      setGoals(rows);
      setLoaded(true);
      setError(null);
    } catch (cause) {
      if (mine === reading.current) {
        setLoaded(true);
        setError(`目标列表读取失败：${ipcErrorMessage(cause)}`);
      }
    }
  }, []);
  useEffect(() => {
    void load();
  }, [load]);
  useDomainRevision(["goals"], () => load(true));
  return { goals, loaded, error, reload: () => load(true) };
}

export function WorkbenchRail({ goalId, scope, onScopeChange, className }: WorkbenchRailProps): ReactElement {
  const { goals, loaded, error, reload } = useGoals();
  return (
    <aside
      data-testid="workbench-rail"
      className={cn("flex w-44 shrink-0 flex-col gap-4 self-start rounded-2xl bg-surface-recessed/55 p-2.5 xl:w-48", className)}
    >
      <div className="space-y-1">
        <div className="px-2.5 pb-0.5 text-[11px] font-medium text-muted-foreground">快捷筛选</div>
        <ul className="space-y-0.5">
          <li>
            <button
              type="button"
              aria-pressed={scope.needsMe}
              onClick={() => onScopeChange({ needsMe: !scope.needsMe, cancelled: false })}
              className={railItemClass(scope.needsMe)}
            >
              <Inbox className={cn("size-3.5 shrink-0", scope.needsMe ? "text-warning" : "text-muted-foreground")} aria-hidden="true" />
              <span className="min-w-0 flex-1 truncate">待我处理</span>
            </button>
          </li>
          <li>
            <button
              type="button"
              aria-pressed={scope.cancelled}
              onClick={() => onScopeChange({ cancelled: !scope.cancelled, needsMe: false })}
              className={railItemClass(scope.cancelled)}
            >
              <Ban className="size-3.5 shrink-0 text-muted-foreground" aria-hidden="true" />
              <span className="min-w-0 flex-1 truncate">已取消</span>
            </button>
          </li>
        </ul>
      </div>

      <div className="space-y-1">
        <div className="px-2.5 pb-0.5 text-[11px] font-medium text-muted-foreground">目标范围</div>
        {error && (
          <div role="alert" className="rounded-lg bg-warning/10 p-2 text-[10.5px] leading-relaxed text-warning">
            <p>{error}（目标本身没有改动；下面的查询不受影响。）</p>
            <Button size="xs" variant="ghost" className="mt-1 px-1" onClick={() => void reload()}>
              重试读取目标
            </Button>
          </div>
        )}
        {!error && !loaded && <p className="px-2.5 py-1 text-[11px] text-muted-foreground">正在读取目标…</p>}
        <ul className="space-y-0.5">
          <li>
            <button
              type="button"
              aria-pressed={goalId === null}
              onClick={() => onScopeChange({ goalId: null })}
              className={railItemClass(goalId === null)}
            >
              <Layers className="size-3.5 shrink-0 text-muted-foreground" aria-hidden="true" />
              <span className="min-w-0 flex-1 truncate">全部目标</span>
            </button>
          </li>
          {goals.map((goal) => (
            <li key={goal.id}>
              <button
                type="button"
                aria-pressed={goalId === goal.id}
                title={goal.title}
                onClick={() => onScopeChange({ goalId: goal.id })}
                className={railItemClass(goalId === goal.id)}
              >
                <Target className="size-3.5 shrink-0 text-muted-foreground" aria-hidden="true" />
                <span className="min-w-0 flex-1 truncate">{goal.title}</span>
              </button>
            </li>
          ))}
        </ul>
      </div>

      <PartnerLivePanel
        selectedPartnerId={scope.partnerId}
        onSelect={(partnerId) => onScopeChange({ partnerId })}
      />
    </aside>
  );
}
