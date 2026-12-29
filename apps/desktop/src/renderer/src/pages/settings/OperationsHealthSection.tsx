import { RefreshCw } from "lucide-react";
import { useCallback, useEffect, useRef, useState, type ReactElement } from "react";
import type { PartnerConfig } from "@shared/domain";
import type { InboxSourceStatus } from "@shared/hostBridge";
import type { McpServerView } from "@shared/mcpPresets";
import { ErrorBanner } from "@/components/domains/ErrorBanner";
import { Button } from "@/components/ui/button";
import { getJinnApi } from "@/lib/bridge";

interface OperationsHealthSectionProps {
  readonly inboxSources: readonly InboxSourceStatus[];
  readonly mcpServers: readonly McpServerView[];
}

interface PartnerHealth {
  readonly id: string;
  readonly name: string;
  readonly ok: boolean;
  readonly detail: string;
}

interface HealthState {
  readonly loading: boolean;
  readonly loaded: boolean;
  readonly error: string | null;
  readonly partners: readonly PartnerHealth[];
  readonly unreadNotifications: number;
}

const INITIAL: HealthState = { loading: true, loaded: false, error: null, partners: [], unreadNotifications: 0 };

/** Read-only operational health: each check is independent and never changes business state. */
export function OperationsHealthSection({ inboxSources, mcpServers }: OperationsHealthSectionProps): ReactElement {
  const [state, setState] = useState<HealthState>(INITIAL);
  const [recovering, setRecovering] = useState(false);
  const sequence = useRef(0);

  const load = useCallback(async (): Promise<void> => {
    const api = getJinnApi();
    if (!api) {
      setState((previous) => ({ ...previous, loading: false, error: "桌面服务暂不可用。" }));
      return;
    }
    const mine = ++sequence.current;
    setState((previous) => ({ ...previous, loading: true, error: null }));
    try {
      const [partners, notifications] = await Promise.all([api.partners.list(), api.notifications.page(1, 0)]);
      const health = await Promise.all(partners.map(async (partner: PartnerConfig): Promise<PartnerHealth> => {
        try {
          const result = await api.partners.checkHealth(partner.id);
          return { id: partner.id, name: partner.name, ok: result.ok, detail: result.detail };
        } catch (error) {
          return { id: partner.id, name: partner.name, ok: false, detail: error instanceof Error ? error.message : String(error) };
        }
      }));
      if (mine !== sequence.current) return;
      setState({ loading: false, loaded: true, error: null, partners: health, unreadNotifications: notifications.unreadCount });
    } catch (error) {
      if (mine !== sequence.current) return;
      setState((previous) => ({
        ...previous,
        loading: false,
        error: error instanceof Error ? error.message : String(error),
      }));
    }
  }, []);

  const recoverExtensions = async (): Promise<void> => {
    const api = getJinnApi();
    if (!api) {
      setState((previous) => ({ ...previous, error: "桌面服务暂不可用。" }));
      return;
    }
    setRecovering(true);
    try {
      await api.settings.reloadExtensions();
      await load();
    } catch (error) {
      setState((previous) => ({
        ...previous,
        error: error instanceof Error ? error.message : String(error),
      }));
    } finally {
      setRecovering(false);
    }
  };

  useEffect(() => {
    void load();
  }, [load]);

  const checkedCount = state.partners.length;
  const healthyPartners = state.partners.filter((partner) => partner.ok).length;
  const unhealthySources = inboxSources.filter((source) => !source.available || !source.connected || Boolean(source.errorMessage)).length;
  const enabledMcp = mcpServers.filter((server) => server.config.enabled).length;

  return (
    <section className="space-y-3 rounded-2xl border border-border/70 bg-background/60 p-4">
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div>
          <h3 className="text-[13px] font-semibold">运行健康与噪音</h3>
          <p className="mt-0.5 text-[11px] text-muted-foreground">只读汇总通道、伙伴、MCP 配置和未读提醒；刷新不会启动任务或改变业务状态。</p>
        </div>
        <div className="flex flex-wrap gap-2">
          <Button size="xs" variant="surface" onClick={() => void recoverExtensions()} disabled={state.loading || recovering}>
            <RefreshCw className={recovering ? "animate-spin" : ""} />
            一键恢复扩展
          </Button>
          <Button size="xs" variant="surface" onClick={() => void load()} disabled={state.loading || recovering}>
            <RefreshCw className={state.loading ? "animate-spin" : ""} />
          重新检测
          </Button>
        </div>
      </div>

      {state.error && (
        <ErrorBanner
          whatHappened={`运行健康读取失败：${state.error}`}
          whatToDo="点击重新检测；失败的读取不会被当成健康或空状态。"
          whatIsSafe="运行记录、任务、伙伴配置和通知都没有被修改。"
          onRetry={() => void load()}
        />
      )}
      {state.loading && !state.loaded ? (
        <p className="py-6 text-center text-xs text-muted-foreground">正在检测运行健康…</p>
      ) : !state.error && checkedCount === 0 && inboxSources.length === 0 && mcpServers.length === 0 ? (
        <p className="py-6 text-center text-xs text-muted-foreground">暂无已配置的运行通道或外部服务。</p>
      ) : !state.error ? (
        <>
          <div className="grid gap-2 sm:grid-cols-4">
            <HealthMetric label="伙伴" value={`${healthyPartners}/${checkedCount}`} detail="最近健康检测" />
            <HealthMetric label="收件箱来源异常" value={String(unhealthySources)} detail="未连接、停用或失败" />
            <HealthMetric label="MCP 已启用" value={String(enabledMcp)} detail={`共 ${mcpServers.length} 个配置`} />
            <HealthMetric label="未读提醒" value={String(state.unreadNotifications)} detail="噪音预算观察值" />
          </div>
          {state.partners.length > 0 && (
            <div className="space-y-1">
              {state.partners.map((partner) => (
                <div key={partner.id} className="flex items-center justify-between gap-3 rounded-lg bg-surface-recessed/60 px-3 py-2 text-xs">
                  <span className="truncate">{partner.name}</span>
                  <span className={partner.ok ? "text-success" : "text-warning"}>{partner.ok ? "正常" : `需检查：${partner.detail}`}</span>
                </div>
              ))}
            </div>
          )}
        </>
      ) : null}
    </section>
  );
}

function HealthMetric({ label, value, detail }: { readonly label: string; readonly value: string; readonly detail: string }): ReactElement {
  return (
    <div className="rounded-xl bg-surface-recessed/70 p-3">
      <div className="text-[11px] text-muted-foreground">{label}</div>
      <div className="mt-1 text-lg font-semibold tabular-nums">{value}</div>
      <div className="text-[10px] text-muted-foreground">{detail}</div>
    </div>
  );
}
