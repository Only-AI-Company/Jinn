import { ShieldQuestionMark } from "lucide-react";
import { useEffect, useState, type ReactElement } from "react";
import { toast } from "sonner";
import { alwaysAskRuleText, type BrowserAlwaysAskRule } from "@shared/hostBridge";
import { Button } from "@/components/ui/button";
import { useBrowserAlwaysAskStore } from "@/store/browserAlwaysAskStore";

/** How a rule is listed: by the step it covers, as that step was shown in the conversation. */
export function alwaysAskRuleRow(rule: BrowserAlwaysAskRule): { readonly key: string; readonly text: string } {
  return { key: `${rule.site}\u0000${rule.tool}\u0000${rule.subject ?? ""}`, text: alwaysAskRuleText(rule) };
}

/**
 * The browser steps the person said to always be asked about. A rule is added from a step in the
 * conversation; here is where they are all seen, and where one is taken back.
 */
export function BrowserAlwaysAskSection(): ReactElement {
  const rules = useBrowserAlwaysAskStore((s) => s.rules);
  const load = useBrowserAlwaysAskStore((s) => s.load);
  const remove = useBrowserAlwaysAskStore((s) => s.remove);
  const [loaded, setLoaded] = useState(false);
  const [failed, setFailed] = useState(false);
  const [removingKey, setRemovingKey] = useState<string | null>(null);

  useEffect(() => {
    let current = true;
    void load()
      .catch(() => {
        if (current) setFailed(true);
      })
      .finally(() => {
        if (current) setLoaded(true);
      });
    return () => {
      current = false;
    };
  }, [load]);

  const takeBack = async (rule: BrowserAlwaysAskRule): Promise<void> => {
    const key = alwaysAskRuleRow(rule).key;
    setRemovingKey(key);
    try {
      await remove(rule);
      toast.success(`已取消：${alwaysAskRuleText(rule)}不再先问你`);
    } catch (err) {
      toast.error(err instanceof Error ? `${err.message}。这一条还在，可以重试。` : "没有取消成功，这一条还在，可以重试。");
    } finally {
      setRemovingKey(null);
    }
  };

  return (
    <div className="space-y-3" data-testid="browser-always-ask">
      <div>
        <h2 className="text-[14px] font-semibold">总是先问我的操作（{rules.length}）</h2>
        <p className="text-[11px] text-muted-foreground">
          列在这里的浏览器操作，不管助手把它叫作什么，都会先问你，也不会提供「不再问」。
          在对话里展开步骤，把鼠标放到浏览器的某一步上，点「以后这类都问我」就能加一条。
        </p>
      </div>

      {!loaded && !failed && <div className="text-xs text-muted-foreground">正在读取…</div>}
      {failed && (
        <div className="rounded-xl border border-destructive/40 bg-destructive/10 p-3 text-xs text-destructive">
          没能读出「总是先问我的操作」的清单。切到别的页面再回来会重新读取；已保存的清单不受影响。
        </div>
      )}
      {loaded && !failed && rules.length === 0 && (
        <div className="rounded-2xl bg-surface-recessed/65 px-4 py-6 text-center text-xs text-muted-foreground">
          还没有。发送、发布、购买、删除、分享、登录或授权本来就会先问你；这里管的是助手叫作「读取」或「编辑」、你也想先过目的那些。
        </div>
      )}
      {rules.length > 0 && (
        <ul className="divide-y divide-border/70 rounded-2xl bg-surface-recessed/70">
          {rules.map((rule) => {
            const row = alwaysAskRuleRow(rule);
            return (
              <li key={row.key} className="flex items-center justify-between gap-3 px-4 py-2.5">
                <div className="flex min-w-0 items-center gap-2">
                  <ShieldQuestionMark className="size-3.5 shrink-0 text-warning" />
                  <span className="truncate text-[13px]">{row.text}</span>
                </div>
                <Button size="xs" variant="ghost" disabled={removingKey !== null} onClick={() => void takeBack(rule)}>
                  取消
                </Button>
              </li>
            );
          })}
        </ul>
      )}
    </div>
  );
}
