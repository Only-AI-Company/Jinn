import { useCallback, useEffect, useRef, useState, type ReactElement } from "react";
import { ErrorBanner } from "@/components/domains/ErrorBanner";
import { Button } from "@/components/ui/button";
import { getJinnApi } from "@/lib/bridge";
import { cn } from "@/lib/cn";
import { ipcErrorMessage } from "@/lib/ipcError";
import { useDomainRevision } from "@/lib/useDomainRevision";

/**
 * The collaborator rail section (F4): who is really busy RIGHT NOW. The host derives this from
 * real dispatched partner jobs still queued/running — a stage's "已就绪" and a finished job
 * awaiting receipt never count as busy, and this panel adds no derivation of its own. Clicking a
 * collaborator narrows the task queries to that partner's executions.
 */

export interface PartnerLivePanelProps {
  /** The currently filtered partner id; null = all. Clicking the selected one clears. */
  readonly selectedPartnerId: string | null;
  readonly onSelect: (partnerId: string | null) => void;
}

interface LiveStatesState {
  readonly items: readonly {
    readonly partnerId: string;
    readonly displayName: string;
    readonly runningJobs: number;
  }[];
  readonly loading: boolean;
  readonly loaded: boolean;
  readonly error: string | null;
}

const EMPTY: LiveStatesState = { items: [], loading: true, loaded: false, error: null };

export function PartnerLivePanel({ selectedPartnerId, onSelect }: PartnerLivePanelProps): ReactElement {
  const [state, setState] = useState<LiveStatesState>(EMPTY);
  const reading = useRef(0);

  const load = useCallback(async (quiet = false): Promise<void> => {
    const api = getJinnApi();
    const mine = ++reading.current;
    if (!api) {
      setState((prev) => ({ ...prev, loading: false, error: "桌面服务暂不可用。" }));
      return;
    }
    if (!quiet) setState((prev) => ({ ...prev, loading: true }));
    try {
      const rows = await api.goals.listPartnerLiveStates();
      if (mine !== reading.current) return;
      setState({
        items: rows.map((row) => ({ partnerId: row.partnerId, displayName: row.displayName, runningJobs: row.runningJobs })),
        loading: false,
        loaded: true,
        error: null,
      });
    } catch (error) {
      if (mine !== reading.current) return;
      setState((prev) => ({ ...prev, loading: false, loaded: true, error: `协作者状态读取失败：${ipcErrorMessage(error)}` }));
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);
  useDomainRevision(["goals", "partners"], () => load(true));

  return (
    <div className="space-y-1" data-testid="partner-live-panel">
      <div className="px-2.5 pb-0.5 text-[11px] font-medium text-muted-foreground">协作者实态</div>
      {state.loading && !state.loaded ? (
        <p className="px-2.5 py-1 text-[11px] text-muted-foreground">正在读取…</p>
      ) : state.error && !state.loaded ? (
        <ErrorBanner
          whatHappened={state.error}
          whatToDo="点击重试重新读取。"
          whatIsSafe="任务与协作记录没有被改动。"
          onRetry={() => void load()}
        />
      ) : state.items.length === 0 ? (
        <p className="px-2.5 py-1 text-[11px] text-muted-foreground">当前没有伙伴正在执行作业。</p>
      ) : (
        <ul className="space-y-0.5">
          {state.items.map((row) => {
            const selected = selectedPartnerId === row.partnerId;
            return (
              <li key={row.partnerId}>
                <button
                  type="button"
                  aria-pressed={selected}
                  onClick={() => onSelect(selected ? null : row.partnerId)}
                  className={cn(
                    "flex h-8 w-full items-center gap-2 rounded-lg px-2.5 text-left text-xs transition-colors outline-none focus-visible:ring-2 focus-visible:ring-ring",
                    selected
                      ? "bg-background font-medium text-foreground shadow-2xs"
                      : "text-muted-foreground hover:bg-background/55 hover:text-foreground",
                  )}
                >
                  <span className="size-1.5 shrink-0 rounded-full bg-primary" aria-hidden="true" />
                  <span className="min-w-0 flex-1 truncate">{row.displayName}</span>
                  <span className="shrink-0 text-[10.5px] tabular-nums text-muted-foreground">{row.runningJobs}</span>
                </button>
              </li>
            );
          })}
        </ul>
      )}
      {state.error && state.loaded && state.items.length > 0 && (
        <p role="alert" className="text-[11px] text-warning">
          {state.error}
          <Button size="xs" variant="ghost" onClick={() => void load(true)}>重试</Button>
        </p>
      )}
    </div>
  );
}
