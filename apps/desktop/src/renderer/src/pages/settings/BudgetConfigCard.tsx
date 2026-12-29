import { Coins } from "lucide-react";
import type { ReactElement } from "react";

/**
 * Budget policy card (S1 松绑, Owner 2026-12-19): the caps and auto-pause are gone — nothing in
 * Jinn stops a run over money. Estimated spend lives in the stats grid above; this card states the
 * policy so the person knows there is no hidden ceiling and stopping is always manual.
 */
export function BudgetConfigCard(): ReactElement {
  return (
    <section className="rounded-2xl bg-surface-recessed/70 p-5">
      <div className="flex items-start gap-2.5">
        <Coins className="mt-0.5 size-4 text-muted-foreground" aria-hidden />
        <div className="space-y-1">
          <h3 className="text-[14px] font-semibold tracking-tight">花费与预算</h3>
          <p className="text-xs leading-relaxed text-muted-foreground">
            花费按模型配置的单价估算，只记录和展示，不设上限、不会自动暂停或切换任务。
          </p>
          <p className="text-xs leading-relaxed text-muted-foreground">
            任务会持续推进，直到完成、被你暂停或等待你的决定。想停止时，随时用对话里的停止按钮或暂停协作任务。
          </p>
        </div>
      </div>
    </section>
  );
}
