import { Maximize2, PanelRightClose, Trash2, Undo2 } from "lucide-react";
import { useEffect, useRef, useState, type KeyboardEvent as ReactKeyboardEvent, type ReactElement } from "react";
import { Button } from "@/components/ui/button";
import { useFocusReturn } from "@/lib/useFocusReturn";
import { useOverlayGuard } from "@/store/overlayRegistry";
import { TaskDeleteDialog } from "./TaskDeleteDialog";
import { drawerWidthStyle, parentBadgeText, TaskWorkbenchDetail } from "./TaskWorkbenchDetail";

/**
 * The responsive right-hand subtask drawer (V2.1 §5.3.3): it shows one task over the task the
 * person came from, so drilling down never replaces the main detail and loses the parent context.
 * The fixed title bar keeps the parent line visible no matter how far the body scrolls.
 *
 * Closing is draft-guarded: Esc / 返回 / 关闭 with unsubmitted input first show a confirm strip —
 * a second Esc (or 放弃输入) actually closes, 继续编辑 goes back. Focus moves into the drawer on
 * open, Tab is trapped inside, and closing returns focus to the control that opened it.
 */

export interface SubTaskDrawerProps {
  /** The task in the drawer; null = closed. */
  readonly taskId: string | null;
  readonly onClose: () => void;
  /** 全屏打开: the shell swaps its main detail to this task and closes the drawer. */
  readonly onExpandToMain: (taskId: string) => void;
  /** Opens another task inside this drawer (drilling down stays in place). */
  readonly onOpenInDrawer?: (taskId: string) => void;
  /** Called after any successful write inside the drawer (host lists refresh). */
  readonly onChanged?: () => void;
  /** Custom back-button label (defaults to "返回主详情"; e.g. "返回对话" when opened from chat). */
  readonly closeLabel?: string;
}

export function SubTaskDrawer({
  taskId,
  onClose,
  onExpandToMain,
  onOpenInDrawer,
  onChanged,
  closeLabel = "返回主详情",
}: SubTaskDrawerProps): ReactElement {
  const open = taskId !== null;
  useOverlayGuard(open);
  useFocusReturn(open);
  const [parentLine, setParentLine] = useState<string | null>(null);
  const [taskTitle, setTaskTitle] = useState<string | null>(null);
  const [detailLoaded, setDetailLoaded] = useState(false);
  const [confirmClose, setConfirmClose] = useState(false);
  const [deleteTaskId, setDeleteTaskId] = useState<string | null>(null);
  const panelRef = useRef<HTMLElement | null>(null);
  const dirtyRef = useRef(false);

  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;

  // A drawer navigation shows the new task's own chrome, never the previous task's parent line.
  useEffect(() => {
    setParentLine(null);
    setTaskTitle(null);
    setDetailLoaded(false);
    setConfirmClose(false);
    dirtyRef.current = false;
  }, [taskId]);

  // Keyboard entry: focus lands in the drawer the moment it opens, so the next Tab walks the
  // drawer's own controls instead of the covered main dialog.
  useEffect(() => {
    if (open) panelRef.current?.focus();
  }, [open]);

  /** Draft-guarded close: the first request shows the confirm strip, not a silent discard. */
  const requestClose = (): void => {
    if (dirtyRef.current && !confirmClose) {
      setConfirmClose(true);
      return;
    }
    onCloseRef.current();
  };

  const requestCloseRef = useRef(requestClose);
  requestCloseRef.current = requestClose;

  // Esc belongs to the drawer while it is open. The surrounding dialog suppresses its own dismissal
  // for the same event (onEscapeKeyDown), and this capture listener routes the drawer's close
  // through the draft guard — the first Esc closes the drawer (or asks when dirty), the main
  // detail stays until a second Esc.
  useEffect(() => {
    if (!open) return;
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key !== "Escape") return;
      // Let an active inline editor (title/description/stage rename) cancel itself first.
      if (document.activeElement instanceof HTMLElement && document.activeElement.dataset.inlineEditor === "true") {
        return;
      }
      event.preventDefault();
      event.stopPropagation();
      requestCloseRef.current();
    };
    document.addEventListener("keydown", onKeyDown, true);
    return () => document.removeEventListener("keydown", onKeyDown, true);
  }, [open]);

  /** Tab trap: keyboard focus stays inside the drawer while it is open. */
  const trapTab = (event: ReactKeyboardEvent<HTMLElement>): void => {
    if (event.key !== "Tab" || !panelRef.current) return;
    const focusables = panelRef.current.querySelectorAll<HTMLElement>(
      "a[href], button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex='-1'])",
    );
    if (focusables.length === 0) return;
    const first = focusables[0]!;
    const last = focusables[focusables.length - 1]!;
    const active = document.activeElement;
    if (event.shiftKey && (active === first || active === panelRef.current)) {
      event.preventDefault();
      last.focus();
    } else if (!event.shiftKey && active === last) {
      event.preventDefault();
      first.focus();
    }
  };

  if (!open || taskId === null) return <></>;
  const canExpand = detailLoaded;

  return (
    <aside
      ref={panelRef}
      data-testid="subtask-drawer"
      role="dialog"
      aria-modal="true"
      aria-label={parentLine ? "子任务详情" : "任务详情"}
      tabIndex={-1}
      onKeyDown={trapTab}
      style={drawerWidthStyle()}
      className="fixed inset-y-0 right-0 z-[60] flex max-w-[calc(100vw-48px)] flex-col border-l border-border bg-background shadow-2xl outline-none"
    >
      <div className="flex shrink-0 items-start justify-between gap-2 border-b border-border px-4 py-3">
        <div className="min-w-0 flex-1">
          <p className="truncate text-[11px] font-medium text-muted-foreground" data-testid="subtask-drawer-parent">
            {parentLine ?? (detailLoaded ? "主任务" : "正在读取隶属信息…")}
          </p>
          <p className="mt-0.5 truncate text-[12.5px] font-semibold text-foreground/90" data-testid="subtask-drawer-title">
            {taskTitle ?? "任务详情"}
          </p>
        </div>
        <div className="flex shrink-0 items-center gap-1">
          <Button size="xs" variant="ghost" onClick={requestClose}>
            <Undo2 className="size-3.5" />
            {closeLabel}
          </Button>
          <Button
            size="icon-sm"
            variant="ghost"
            aria-label="删除任务"
            title="删除这个子任务"
            disabled={!canExpand}
            onClick={() => setDeleteTaskId(taskId)}
          >
            <Trash2 className="size-3.5" />
          </Button>
          <Button
            size="icon-sm"
            variant="ghost"
            aria-label="全屏打开这个任务"
            title="在主详情里打开"
            disabled={!canExpand}
            onClick={() => onExpandToMain(taskId)}
          >
            <Maximize2 className="size-3.5" />
          </Button>
          <Button size="icon-sm" variant="ghost" aria-label="关闭子任务抽屉" onClick={requestClose}>
            <PanelRightClose className="size-3.5" />
          </Button>
        </div>
      </div>
      {confirmClose && (
        <div role="alertdialog" aria-label="放弃未保存的输入？" data-testid="drawer-close-confirm" className="flex flex-wrap items-center justify-between gap-2 border-b border-warning/40 bg-warning/10 px-4 py-2 text-xs text-warning">
          <span>抽屉里有未提交的输入；现在关闭会丢弃这些输入。</span>
          <span className="flex items-center gap-1.5">
            <Button size="xs" variant="outline" onClick={() => setConfirmClose(false)}>
              继续编辑
            </Button>
            <Button size="xs" variant="destructive" onClick={onClose}>
              放弃输入并关闭
            </Button>
          </span>
        </div>
      )}
      <div className="min-h-0 flex-1 overflow-y-auto px-4 pt-3 pb-24">
        <TaskWorkbenchDetail
          taskId={taskId}
          inDrawer
          onOpenTask={onOpenInDrawer}
          onChanged={onChanged}
          onDirtyChange={(dirty) => { dirtyRef.current = dirty; if (!dirty) setConfirmClose(false); }}
          onDetailLoaded={(view) => {
            setParentLine(parentBadgeText(view.parent, view.parentStageLabel));
            setTaskTitle(view.task.title);
            setDetailLoaded(true);
          }}
        />
      </div>
      <TaskDeleteDialog
        taskId={deleteTaskId}
        onClose={() => setDeleteTaskId(null)}
        onDeleted={() => {
          setDeleteTaskId(null);
          onChanged?.();
          onClose();
        }}
      />
    </aside>
  );
}
