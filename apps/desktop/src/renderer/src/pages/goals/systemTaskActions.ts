import { toast } from "sonner";
import type { RhythmRecord } from "@shared/domain";
import { sourceIdFromInboxSyncKey } from "@shared/sourceSchedule";
import { getJinnApi } from "@/lib/bridge";
import { useAppStore } from "@/store/useAppStore";

/** The source a system task belongs to, even when its action JSON is damaged. */
export function systemTaskSourceId(rhythm: RhythmRecord): string | null {
  return rhythm.action?.sourceId ?? sourceIdFromInboxSyncKey(rhythm.dedupeKey);
}

/** Opens the source card behind a system task, in the inbox. */
export async function openSystemTaskSource(sourceId: string): Promise<void> {
  const sources = await getJinnApi()
    ?.inbox.listSources()
    .catch(() => []);
  const source = sources?.find((item) => item.id === sourceId);
  await useAppStore
    .getState()
    .focusResource(source?.extensionRef ?? `extension:${source?.extensionId ?? sourceId}`, "inbox");
}

/** Deletes through the source plan entry when the row names a source; otherwise the raw row goes. */
export function deleteSystemTask(
  rhythm: RhythmRecord,
  reload: () => Promise<void>,
  fallback: (rhythm: RhythmRecord) => void,
): void {
  const sourceId = systemTaskSourceId(rhythm);
  if (!sourceId) {
    fallback(rhythm);
    return;
  }
  void getJinnApi()
    ?.inbox.clearSourceSchedule(sourceId)
    .then(async () => {
      toast.success(`已删除系统任务「${rhythm.title}」；来源同步设置已移除。`);
      await reload();
    })
    .catch((err: unknown) => toast.error(err instanceof Error ? err.message : "删除失败，系统任务保持不变。"));
}

/** Rebuilds a damaged plan from its source key, in the off state, so the card can set it again. */
export async function repairSystemTask(rhythm: RhythmRecord, reload: () => Promise<void>): Promise<void> {
  const sourceId = systemTaskSourceId(rhythm);
  if (!sourceId) {
    toast.error("无法识别这条系统任务所属的来源；可以删除它。");
    return;
  }
  try {
    await getJinnApi()?.inbox.setSourceSchedule(sourceId, { enabled: false, intervalMinutes: 15 });
    toast.success("已修复为关闭状态；到收件箱的来源卡片设置间隔并开启。");
    await reload();
  } catch (err) {
    toast.error(err instanceof Error ? err.message : "修复失败，系统任务保持不变。");
  }
}
