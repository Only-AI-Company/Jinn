import { useCallback, useEffect, useState, type ReactElement } from "react";
import { toast } from "sonner";
import type { TaskDeleteImpact } from "@shared/domain";
import { TASK_STATUS_LABELS } from "@shared/resourceLabels";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { getJinnApi } from "@/lib/bridge";
import { ipcErrorMessage } from "@/lib/ipcError";
import { ErrorBanner } from "./ErrorBanner";

export interface TaskDeleteDialogProps {
  /** The task id to inspect and confirm deleting; null = closed. */
  readonly taskId: string | null;
  readonly onClose: () => void;
  /** Called after the task is actually deleted from disk. */
  readonly onDeleted: (taskId: string) => void;
}

/**
 * Shared safe task-deletion confirmation dialog (Single Source of Truth across Workbench,
 * Detail, SubTaskDrawer, and GoalTaskList). Reads real `getTaskDeleteImpact` first, blocks
 * deletion when a live run, running partner job, or unresolved collaboration lock holds the
 * task, and supports explicit cascade deletion when the task has children.
 */
export function TaskDeleteDialog({ taskId, onClose, onDeleted }: TaskDeleteDialogProps): ReactElement {
  const [impact, setImpact] = useState<TaskDeleteImpact | null>(null);
  const [loading, setLoading] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [cascadeChildren, setCascadeChildren] = useState(false);
  const [deleting, setDeleting] = useState(false);

  const loadImpact = useCallback(async (id: string): Promise<void> => {
    const api = getJinnApi();
    if (!api) {
      setLoadError("桌面服务暂不可用。");
      return;
    }
    setLoading(true);
    setLoadError(null);
    setImpact(null);
    setCascadeChildren(false);
    try {
      const next = await api.goals.getTaskDeleteImpact(id);
      if (!next) {
        toast.info("任务已经不存在；列表已刷新。");
        onDeleted(id);
        onClose();
        return;
      }
      setImpact(next);
    } catch (cause) {
      setLoadError(ipcErrorMessage(cause) || "无法读取删除影响范围；任务保持原样。");
    } finally {
      setLoading(false);
    }
  }, [onClose, onDeleted]);

  useEffect(() => {
    if (!taskId) {
      setImpact(null);
      setLoadError(null);
      setCascadeChildren(false);
      return;
    }
    void loadImpact(taskId);
  }, [taskId, loadImpact]);

  const confirmDelete = async (): Promise<void> => {
    const api = getJinnApi();
    if (!api || !impact || deleting) return;
    setDeleting(true);
    try {
      await api.goals.removeTask(impact.task.id, {
        confirmed: true,
        cascadeChildren,
      });
      toast.success(`已删除任务「${impact.task.title}」`);
      const deletedId = impact.task.id;
      onClose();
      onDeleted(deletedId);
    } catch (cause) {
      toast.error(ipcErrorMessage(cause) || "删除失败；任务保持不变，可以重试。");
    } finally {
      setDeleting(false);
    }
  };

  const collabBlocked = Boolean(
    impact?.collaboration && (impact.collaboration.hold === "reconcile" || impact.collaboration.activeJobId !== null),
  );
  const jobBlocked = Boolean(
    impact?.linkedJob && (impact.linkedJob.status === "queued" || impact.linkedJob.status === "running"),
  );
  const blocked = Boolean(impact?.hasLiveRun || collabBlocked || jobBlocked);
  const needsCascade = Boolean(impact && impact.children.length > 0 && !cascadeChildren);

  return (
    <Dialog open={taskId !== null} onOpenChange={(open) => { if (!open && !deleting) onClose(); }}>
      <DialogContent className="max-w-lg">
        {loading && !impact ? (
          <div className="space-y-3">
            <DialogHeader>
              <DialogTitle className="text-[15px] font-semibold">正在核查删除影响…</DialogTitle>
            </DialogHeader>
            <p className="py-4 text-xs text-muted-foreground">正在检查关联子任务与进行中的执行…</p>
          </div>
        ) : loadError && !impact ? (
          <div className="space-y-3">
            <DialogHeader>
              <DialogTitle className="text-[15px] font-semibold">无法核查删除影响</DialogTitle>
            </DialogHeader>
            <ErrorBanner
              whatHappened={loadError}
              whatToDo="点击重试重新检查；或者关闭后稍后再试。"
              whatIsSafe="任务记录没有被删除。"
              onRetry={() => { if (taskId) void loadImpact(taskId); }}
            />
            <DialogFooter>
              <Button size="sm" variant="ghost" onClick={onClose}>关闭</Button>
            </DialogFooter>
          </div>
        ) : impact ? (
          <div className="flex flex-col gap-3">
            <DialogHeader>
              <DialogTitle className="text-[15px] font-semibold">删除任务「{impact.task.title}」？</DialogTitle>
              <DialogDescription className="text-xs">
                删除会从任务索引中移除这条记录；关联对话中的原始记录保留，但任务本身不可恢复。
              </DialogDescription>
            </DialogHeader>

            <div className="space-y-2 rounded-xl bg-surface-recessed/70 p-3 text-xs">
              <p>当前状态：{TASK_STATUS_LABELS[impact.task.status]} · 优先级 P{impact.task.priority}</p>

              {impact.hasLiveRun && (
                <p className="text-destructive">任务正被一次执行持有：{impact.reason ?? "请先停止执行后再删除。"}</p>
              )}

              {collabBlocked && (
                <p className="text-destructive">
                  {impact.collaboration?.hold === "reconcile"
                    ? "协作任务正在等待核对上次执行结果，核对完成前不能删除。"
                    : "协作任务仍有伙伴作业在执行中，请先停止或等待结束后再删除。"}
                </p>
              )}

              {jobBlocked && impact.linkedJob && (
                <p className="text-destructive">关联伙伴作业仍在运行中，请等待或中止后再删除。</p>
              )}

              {impact.children.length > 0 && (
                <div className="space-y-1.5 pt-0.5">
                  <p className="font-medium">包含 {impact.children.length} 个子任务：</p>
                  <ul className="list-disc pl-4 text-muted-foreground">
                    {impact.children.slice(0, 5).map((child) => (
                      <li key={child.id}>{child.title}（{TASK_STATUS_LABELS[child.status]}）</li>
                    ))}
                    {impact.children.length > 5 && <li>…另有 {impact.children.length - 5} 个</li>}
                  </ul>
                  <label className="flex cursor-pointer items-center gap-2 pt-1">
                    <Checkbox
                      checked={cascadeChildren}
                      onCheckedChange={(checked) => setCascadeChildren(checked === true)}
                      disabled={blocked || deleting}
                    />
                    <span>同时删除全部子任务</span>
                  </label>
                </div>
              )}

              {impact.reason && !impact.hasLiveRun && !collabBlocked && (
                <p className="text-warning">{impact.reason}</p>
              )}

              {impact.task.status === "done" && (
                <p className="text-warning">这是一条已完成任务：删除会移除它的验收与归档索引。</p>
              )}
            </div>

            <DialogFooter>
              <Button size="sm" variant="ghost" disabled={deleting} onClick={onClose}>
                取消
              </Button>
              <Button
                size="sm"
                variant="destructive"
                disabled={deleting || blocked || needsCascade}
                onClick={() => void confirmDelete()}
              >
                {deleting ? "正在删除…" : "确认删除"}
              </Button>
            </DialogFooter>
          </div>
        ) : null}
      </DialogContent>
    </Dialog>
  );
}
