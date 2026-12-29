import { MessageSquare, X } from "lucide-react";
import { useState, type ReactElement } from "react";
import { toast } from "sonner";
import { Textarea } from "@/components/ui/textarea";
import { getJinnApi } from "@/lib/bridge";
import type { MemoryEntry } from "@shared/hostBridge";
import { memoryEntryMeta } from "@/components/domains/SessionContextSections";
import { Button } from "@/components/ui/button";

interface MemoryEntryDetailProps {
  readonly entry: MemoryEntry;
  readonly onClose: () => void;
  readonly busy: boolean;
  readonly onChanged: () => Promise<void>;
  /** Opens the conversation the entry was written in. */
  readonly onOpenSource: (threadId: string) => void;
}

/**
 * One entry in full, expanded below its row: what it says, where it holds, why it is
 * kept, and the words it rests on. Explicit user correction and withdrawal are versioned.
 */
export function MemoryEntryDetail({ entry, onClose, onOpenSource, busy, onChanged }: MemoryEntryDetailProps): ReactElement {
  const [editing, setEditing] = useState(false);
  const [confirmWithdraw, setConfirmWithdraw] = useState(false);
  const [draft, setDraft] = useState(entry.content);
  const [saving, setSaving] = useState(false);
  const revise = async (replacement?: string): Promise<void> => {
    const api = getJinnApi();
    if (!api || saving || busy) return;
    setSaving(true);
    try {
      await api.memory.reviseFromUi({ entryId: entry.id, expectedContent: entry.content, expectedStatus: "active", replacement });
      await onChanged();
      toast.success(replacement === undefined ? "已撤回这条记忆，历史仍可查看" : "已更正记忆");
      onClose();
    } catch (err) { toast.error(err instanceof Error ? err.message : "记忆更新失败，请重试"); }
    finally { setSaving(false); }
  };
  return (
    <section
      role="region"
      aria-label="记忆详情"
      className="flex flex-col gap-3 rounded-2xl bg-surface-recessed/70 p-4"
    >
      <div className="flex items-start justify-between gap-2">
        <h4 className="min-w-0 break-words text-[13px] font-semibold">{editing ? "更正记忆" : entry.content}</h4>
        <Button variant="ghost" size="icon-xs" aria-label="关闭记忆详情" title="关闭（Esc）" onClick={onClose}>
          <X className="size-3.5" />
        </Button>
      </div>
      <p className="text-[11px] text-muted-foreground">{memoryEntryMeta(entry)}</p>

      {!editing && <dl className="flex flex-col gap-2 text-xs">
        <div className="flex flex-col gap-0.5">
          <dt className="text-[11px] text-muted-foreground">记录原因</dt>
          <dd className="break-words">{entry.reason || "没有注明"}</dd>
        </div>
        {entry.evidenceQuote && (
          <div className="flex flex-col gap-0.5">
            <dt className="text-[11px] text-muted-foreground">当时的原话</dt>
            <dd className="break-words border-l-2 border-border pl-2">{entry.evidenceQuote}</dd>
          </div>
        )}
        <div className="flex flex-col gap-0.5">
          <dt className="text-[11px] text-muted-foreground">出现次数</dt>
          <dd className="tabular-nums">出现 {entry.evidenceCount} 次</dd>
        </div>
      </dl>}

      {!editing && entry.evidenceThreadId && (
        <div>
          <Button size="sm" variant="secondary" onClick={() => onOpenSource(entry.evidenceThreadId)}>
            <MessageSquare className="size-3.5" />
            查看来源对话
          </Button>
        </div>
      )}

      {editing ? (
        <div className="space-y-2">
          <Textarea aria-label="更正记忆内容" value={draft} onChange={e => setDraft(e.target.value)} maxLength={200} rows={5} />
          <div className="flex flex-wrap gap-2">
            <Button size="sm" disabled={busy || saving || !draft.trim() || draft.trim() === entry.content} onClick={() => void revise(draft)}>保存更正</Button>
            <Button size="sm" variant="ghost" disabled={saving} onClick={() => setEditing(false)}>取消</Button>
          </div>
        </div>
      ) : confirmWithdraw ? (
        <div className="space-y-2">
          <p className="text-xs text-muted-foreground">撤回后不再作为本地生效记忆使用；历史版本仍保留。不会删除原对话或外部记忆库的数据。</p>
          <div className="flex flex-wrap gap-2">
            <Button size="sm" variant="destructive" disabled={busy || saving} onClick={() => void revise()}>确认撤回</Button>
            <Button size="sm" variant="ghost" onClick={() => setConfirmWithdraw(false)}>取消</Button>
          </div>
        </div>
      ) : (
        <div className="flex flex-wrap gap-2 border-t border-border pt-3">
          <Button size="sm" variant="secondary" disabled={busy || saving} onClick={() => setEditing(true)}>更正</Button>
          <Button size="sm" variant="ghost" disabled={busy || saving} onClick={() => setConfirmWithdraw(true)}>撤回</Button>
        </div>
      )}
    </section>
  );
}
