import { useState, type ReactElement } from "react";
import { toast } from "sonner";
import type { SelfUpdateView } from "@shared/hostBridge";
import { Button } from "@/components/ui/button";
import { getJinnApi } from "@/lib/bridge";
import { cn } from "@/lib/cn";
import { useAgentName } from "@/lib/useAgentName";

/** How many lines each way are spelled out; the rest are counted. */
const SHOWN_LINES = 4;

function targetLabel(target: SelfUpdateView["target"], agentName: string): string {
  return target === "memory" ? "长期记忆" : `${agentName} 人设`;
}

function statusLine(update: SelfUpdateView, agentName: string): string {
  switch (update.status) {
    case "applied":
      return update.target === "memory" ? "已记入长期记忆。" : `已更新 ${agentName} 人设，下次回复起生效。`;
    case "proposal_open":
      return "这次修改不是在你本人的要求下直接生效的，还没有写入。由你决定是否应用。";
    case "undone":
      return "已撤销，恢复到这次改动之前。";
    case "proposal_discarded":
      return "已丢弃，没有改动任何内容。";
  }
}

/**
 * `whole` spells out every line and wraps them: it is what a proposal is judged by, and a few
 * truncated lines are no way to decide on a prompt.
 */
function Lines({ label, lines, tone, whole = false }: { readonly label: string; readonly lines: readonly string[]; readonly tone: "added" | "removed"; readonly whole?: boolean }): ReactElement | null {
  if (lines.length === 0) return null;
  const shown = whole ? lines : lines.slice(0, SHOWN_LINES);
  const more = lines.length - shown.length;
  return (
    <div className="space-y-0.5">
      <div className={cn("text-[11px] font-medium", tone === "added" ? "text-success" : "text-destructive")}>{label}</div>
      <ul className="space-y-0.5">
        {shown.map((line, index) => (
          <li key={index} className={cn("font-mono text-[11px] text-foreground", whole ? "break-words" : "truncate")} title={line}>
            {tone === "added" ? "+ " : "− "}
            {line}
          </li>
        ))}
      </ul>
      {more > 0 && <div className="text-[11px] text-muted-foreground">…另有 {more} 行</div>}
    </div>
  );
}

/**
 * A change to the memory or the persona, in the conversation it was made in: what changed and why,
 * and the reverse action where there is one. Undone and discarded cards stay as the record.
 */
export function SelfUpdateCard({ update, threadId }: { readonly update: SelfUpdateView; readonly threadId: string }): ReactElement {
  const agentName = useAgentName();
  const [busy, setBusy] = useState(false);
  const api = getJinnApi();
  // A whole prompt replaces the old one; a proposal must be seen in full before it is applied.
  const proposal = update.status === "proposal_open";

  const run = async (work: (api: NonNullable<ReturnType<typeof getJinnApi>>) => Promise<void>, failure: string): Promise<void> => {
    if (!api) return;
    setBusy(true);
    try {
      await work(api);
    } catch (err) {
      // The service names what happened and what is safe; the card says the way back.
      toast.error(`${err instanceof Error && err.message ? err.message : failure} 这张卡片保留着，可以再试一次。`);
    } finally {
      setBusy(false);
    }
  };

  const undo = (): Promise<void> =>
    run((api) => api.memory.undoSelfUpdate({ threadId, update }), "撤销没有成功。");
  const decide = (apply: boolean): Promise<void> =>
    run((api) => api.partners.decidePersonaProposal({ threadId, changeId: update.changeId, apply }), apply ? "应用没有成功。" : "丢弃没有成功。");

  return (
    <div
      role="region"
      aria-label={`${targetLabel(update.target, agentName)}变更`}
      className="ml-9 flex flex-col gap-2.5 rounded-2xl bg-surface-recessed/75 p-3.5 text-xs ring-1 ring-border/60"
    >
      <div className="flex items-center gap-1.5">
        <span className="font-medium text-foreground">{targetLabel(update.target, agentName)}</span>
        {update.status === "proposal_open" && <span className="rounded bg-warning/15 px-1.5 py-0.5 text-[11px] text-warning">待你确认</span>}
        {update.status === "undone" && <span className="rounded bg-muted px-1.5 py-0.5 text-[11px] text-muted-foreground">已撤销</span>}
        {update.status === "proposal_discarded" && <span className="rounded bg-muted px-1.5 py-0.5 text-[11px] text-muted-foreground">已丢弃</span>}
      </div>
      <p className="text-muted-foreground">{statusLine(update, agentName)}</p>
      {update.reason && (
        <p>
          <span className="text-muted-foreground">原因：</span>
          {update.reason}
        </p>
      )}
      <Lines label="新增" lines={update.added} tone="added" whole={proposal} />
      <Lines label="移除" lines={update.removed} tone="removed" whole={proposal} />
      {update.status === "applied" && update.previousVersionId && (
        <div className="flex flex-wrap gap-2">
          <Button size="xs" variant="secondary" disabled={busy} onClick={() => void undo()}>
            撤销这次改动
          </Button>
        </div>
      )}
      {update.status === "proposal_open" && (
        <div className="flex flex-wrap gap-2">
          <Button size="xs" variant="secondary" disabled={busy} onClick={() => void decide(true)}>
            应用
          </Button>
          <Button size="xs" variant="outline" disabled={busy} onClick={() => void decide(false)}>
            丢弃
          </Button>
        </div>
      )}
    </div>
  );
}
