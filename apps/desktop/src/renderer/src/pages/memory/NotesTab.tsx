import { FileText, Plus, Save } from "lucide-react";
import type { ReactElement } from "react";
import { formatResourceRef } from "@shared/resourceRefs";
import { Button } from "@/components/ui/button";
import { DeleteButton } from "@/components/ui/delete-button";
import { Dialog, DialogBody, DialogContent, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { FormField } from "@/components/ui/form-field";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { formatDateTime } from "@/lib/datetime";
import { useAgentName } from "@/lib/useAgentName";
import type { NoteDraft, TopicNoteSummary } from "./types";

interface NotesTabProps {
  readonly notes: readonly TopicNoteSummary[];
  readonly activeNote: NoteDraft | null;
  readonly saving: boolean;
  readonly onActiveNoteChange: (next: NoteDraft | null) => void;
  readonly onOpenNote: (topic: string) => void;
  readonly onSaveNote: () => void;
  readonly onDeleteNote: (topic: string) => void;
}

/** Topic notes tab: list, create/edit dialog and deletion. */
export function NotesTab({
  notes,
  activeNote,
  saving,
  onActiveNoteChange,
  onOpenNote,
  onSaveNote,
  onDeleteNote,
}: NotesTabProps): ReactElement {
  const agentName = useAgentName();
  return (
    <div className="flex flex-col gap-4">
      <div className="flex items-center justify-between gap-2">
        <span className="text-xs text-muted-foreground">
          较长的项目资料、SOP 或客户背景可拆入{" "}
          <code className="rounded bg-surface-recessed px-1 py-0.5 font-mono text-[11px]">~/.jinn/memory/</code>
          ，{agentName} 会按需检索阅读。
        </span>
        <Button
          size="sm"
          variant="default"
          onClick={() => onActiveNoteChange({ topic: "", content: "# 主题笔记\n\n", isNew: true })}
        >
          <Plus className="size-3.5" />
          新建笔记
        </Button>
      </div>

      <Dialog
        open={activeNote !== null}
        onOpenChange={(open) => {
          if (!open) onActiveNoteChange(null);
        }}
      >
        <DialogContent className="flex max-h-[85vh] flex-col overflow-hidden sm:max-w-2xl">
          {activeNote && (
            <>
              <DialogHeader>
                <DialogTitle className="text-[15px] font-semibold">
                  {activeNote.isNew ? "新建主题笔记" : `编辑笔记 · ${activeNote.topic}.md`}
                </DialogTitle>
              </DialogHeader>
              <DialogBody className="space-y-4">
                {activeNote.isNew && (
                  <FormField label="笔记主题名称" required>
                    <Input
                      size="sm"
                      value={activeNote.topic}
                      onChange={(e) => onActiveNoteChange({ ...activeNote, topic: e.target.value })}
                      placeholder="笔记主题名称（如：seo-playbook）"
                    />
                  </FormField>
                )}
                <FormField label="笔记正文（Markdown）">
                  <Textarea
                    rows={12}
                    value={activeNote.content}
                    onChange={(e) => onActiveNoteChange({ ...activeNote, content: e.target.value })}
                    className="font-mono text-xs"
                  />
                </FormField>
              </DialogBody>
              <DialogFooter>
                <Button size="sm" variant="ghost" onClick={() => onActiveNoteChange(null)}>
                  取消
                </Button>
                <Button
                  size="sm"
                  variant="default"
                  disabled={saving || !activeNote.topic.trim()}
                  onClick={() => void onSaveNote()}
                >
                  <Save className="size-3.5" />
                  保存笔记
                </Button>
              </DialogFooter>
            </>
          )}
        </DialogContent>
      </Dialog>

      {notes.length === 0 ? (
        <p className="rounded-2xl bg-surface-recessed/65 py-12 text-center text-xs text-muted-foreground">
          暂无主题笔记。点击「新建笔记」或在对话里记录长资料。
        </p>
      ) : (
        <div className="grid gap-3 md:grid-cols-2">
          {notes.map((note) => (
            <div
              key={note.topic}
              data-resource-ref={formatResourceRef({ kind: "note", target: note.topic })}
              className="flex flex-col justify-between gap-3 rounded-2xl bg-surface-recessed/70 p-4"
            >
              <div className="space-y-1">
                <div className="flex items-center gap-2">
                  <FileText className="size-3.5 text-muted-foreground" />
                  <span className="truncate text-[14px] font-semibold tracking-tight">{note.topic}</span>
                </div>
                <p className="line-clamp-2 text-xs leading-relaxed text-muted-foreground">{note.preview || "（空笔记）"}</p>
                <div className="text-[11px] text-muted-foreground">更新于 {formatDateTime(note.updatedAt)}</div>
              </div>
              <div className="flex items-center justify-between pt-1">
                <Button
                  size="xs"
                  variant="ghost"
                  className="h-7 rounded-full bg-background/85 px-3 text-xs font-medium text-foreground/85 hover:bg-background hover:text-foreground"
                  onClick={() => void onOpenNote(note.topic)}
                >
                  查看 / 编辑
                </Button>
                <DeleteButton size="sm" label={`删除笔记 ${note.topic}`} onConfirm={() => onDeleteNote(note.topic)} />
              </div>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}
