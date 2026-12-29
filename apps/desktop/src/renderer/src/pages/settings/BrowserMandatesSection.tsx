import { ShieldCheck } from "lucide-react";
import { useEffect, useState, type ReactElement } from "react";
import { toast } from "sonner";
import type { BrowserMandate } from "@shared/browserMandate";
import { Button } from "@/components/ui/button";
import { getJinnApi } from "@/lib/bridge";

const CATEGORY_LABELS: Readonly<Record<string, string>> = {
  send: "发送",
  authorize: "登录",
  upload: "交给页面本任务的文件",
  scripts: "运行页面脚本",
};

const categoryText = (categories: readonly string[]): string =>
  categories.map((category) => CATEGORY_LABELS[category] ?? category).join("、");

function expiryText(iso: string): string {
  const time = Date.parse(iso);
  return Number.isFinite(time)
    ? new Date(time).toLocaleString("zh-CN", { month: "numeric", day: "numeric", hour: "2-digit", minute: "2-digit" })
    : "";
}

/**
 * The whole-task delegations still in force, and the place to take one back. A mandate is given in
 * the conversation, but ending it must not require finding that conversation again: the same list is
 * read here, and a site taken back is asked about again from the next step.
 */
export function BrowserMandatesSection(): ReactElement {
  const [mandates, setMandates] = useState<readonly BrowserMandate[]>([]);
  const [loaded, setLoaded] = useState(false);
  const [failed, setFailed] = useState(false);
  const [revoking, setRevoking] = useState<string | null>(null);

  useEffect(() => {
    let current = true;
    const api = getJinnApi();
    void Promise.resolve(api ? api.browser.listMandates() : [])
      .then((list) => {
        if (current) setMandates(list);
      })
      .catch(() => {
        if (current) setFailed(true);
      })
      .finally(() => {
        if (current) setLoaded(true);
      });
    return () => {
      current = false;
    };
  }, []);

  const revoke = async (mandate: BrowserMandate, site: string): Promise<void> => {
    const api = getJinnApi();
    if (!api) return;
    const key = `${mandate.scopeId}\u0000${mandate.profileId}\u0000${site}`;
    setRevoking(key);
    try {
      setMandates(await api.browser.revokeMandate(mandate.threadId, site, mandate.scopeId, mandate.profileId));
      toast.success(`已撤回 ${site} 的任务授权`);
    } catch {
      toast.error("没能撤回这次授权。清单没有改变，可以再试一次。");
    } finally {
      setRevoking(null);
    }
  };

  return (
    <div className="space-y-3" data-testid="browser-mandates">
      <div>
        <h2 className="text-[14px] font-semibold">任务授权（{mandates.length}）</h2>
        <p className="text-[11px] text-muted-foreground">
          正式任务授权在同一任务内有效；普通运行授权在运行结束后失效。钱、删除、公开发布、分享仍逐次确认。
        </p>
      </div>

      {!loaded && !failed && <div className="text-xs text-muted-foreground">正在读取…</div>}
      {failed && (
        <div className="rounded-xl border border-destructive/40 bg-destructive/10 p-3 text-xs text-destructive">
          没能读出任务授权清单。切到别的页面再回来会重新读取；已保存的授权不受影响。
        </div>
      )}
      {loaded && !failed && mandates.length === 0 && (
        <div className="rounded-2xl bg-surface-recessed/65 px-4 py-6 text-center text-xs text-muted-foreground">
          还没有。只有在对话里明确说「这件事交给你」并确认过之后，才会出现任务授权。
        </div>
      )}
      {mandates.length > 0 && (
        <ul className="divide-y divide-border/70 rounded-2xl bg-surface-recessed/70">
          {mandates.map((mandate, index) => (
            <li
              key={`${mandate.threadId}\u0000${mandate.profileId}\u0000${mandate.createdAt}\u0000${index}`}
              className="space-y-2 px-4 py-3"
            >
              <div className="flex flex-wrap items-center gap-2 text-[12px]">
                <ShieldCheck className="size-3.5 text-primary" />
                <span className="font-medium">{categoryText(mandate.categories)}</span>
                <span className="text-muted-foreground">{mandate.scopeId.startsWith("task:") ? "任务 · " + mandate.scopeId.split(":")[1] : "本次运行"} · {mandate.profileId} · 最迟 {expiryText(mandate.expiresAt)}</span>
              </div>
              <div className="flex flex-wrap items-center gap-1.5">
                {mandate.sites.map((site) => {
                  const key = `${mandate.scopeId}\u0000${mandate.profileId}\u0000${site}`;
                  return (
                    <span
                      key={site}
                      className="inline-flex items-center gap-1 rounded-full border border-border bg-background px-2 py-0.5 text-[11px]"
                    >
                      {site}
                      <Button
                        size="xs"
                        variant="ghost"
                        disabled={revoking !== null}
                        onClick={() => void revoke(mandate, site)}
                      >
                        {revoking === key ? "撤回中…" : "撤回"}
                      </Button>
                    </span>
                  );
                })}
              </div>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
