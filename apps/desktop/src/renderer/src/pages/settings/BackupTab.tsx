import { Archive, RotateCcw, ShieldCheck } from "lucide-react";
import { useEffect, useState, type ReactElement } from "react";
import { toast } from "sonner";
import type {
  BackupArchiveInspection,
  BackupArchiveSummary,
  BackupExportSummary,
  BackupRestorePreparation,
  BackupRestoreStatus,
} from "@shared/ipc";
import { ErrorBanner } from "@/components/domains/ErrorBanner";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Switch } from "@/components/ui/switch";
import { getJinnApi } from "@/lib/bridge";
import { formatDateTime } from "@/lib/datetime";
import { useAppStore } from "@/store/useAppStore";

type ExportState =
  | { readonly kind: "idle" }
  | { readonly kind: "working" }
  | { readonly kind: "written"; readonly result: Extract<BackupExportSummary, { kind: "written" }> }
  | { readonly kind: "failed"; readonly reason: string };

type ArchiveExportState =
  | { readonly kind: "idle" }
  | { readonly kind: "working" }
  | { readonly kind: "written"; readonly result: BackupArchiveSummary }
  | { readonly kind: "failed"; readonly reason: string };

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** 备份 tab: readable export, restorable archive/restore, restore status and login item. */
export function BackupTab(): ReactElement {
  const [state, setState] = useState<ExportState>({ kind: "idle" });
  const [archiveState, setArchiveState] = useState<ArchiveExportState>({ kind: "idle" });
  const [inspectPath, setInspectPath] = useState<string | null>(null);
  const [inspection, setInspection] = useState<BackupArchiveInspection | null>(null);
  const [inspectBusy, setInspectBusy] = useState(false);
  const [inspectError, setInspectError] = useState<string | null>(null);
  const [confirmRestore, setConfirmRestore] = useState(false);
  const [preparing, setPreparing] = useState(false);
  const [prepared, setPrepared] = useState<BackupRestorePreparation | null>(null);
  const [status, setStatus] = useState<BackupRestoreStatus | null>(null);
  const [statusError, setStatusError] = useState<string | null>(null);
  const config = useAppStore((s) => s.config);
  const updateConfig = useAppStore((s) => s.updateConfig);

  const loadStatus = async (): Promise<void> => {
    const api = getJinnApi();
    if (!api) {
      setStatusError("桌面服务暂不可用。");
      return;
    }
    try {
      setStatus(await api.settings.getBackupRestoreStatus());
      setStatusError(null);
    } catch (error) {
      setStatusError(errorMessage(error));
    }
  };

  useEffect(() => {
    void loadStatus();
  }, []);

  const exportNow = async (): Promise<void> => {
    const api = getJinnApi();
    if (!api) {
      setState({ kind: "failed", reason: "备份没有开始：界面没有连上应用。重新打开设置再试；你的设置和数据都原样未动。" });
      return;
    }
    setState({ kind: "working" });
    const summary = await api.settings.exportBackup().catch((error: unknown) => ({
      kind: "failed" as const,
      reason: `备份没有写成（${errorMessage(error)}）。请重新打开设置再试；你的设置和数据都原样未动。`,
    }));
    setState(summary === null ? { kind: "idle" } : summary.kind === "written" ? { kind: "written", result: summary } : { kind: "failed", reason: summary.reason });
  };

  const exportArchive = async (): Promise<void> => {
    const api = getJinnApi();
    if (!api) {
      setArchiveState({ kind: "failed", reason: "界面没有连上应用，未生成可恢复备份。" });
      return;
    }
    try {
      const target = await api.settings.chooseBackupArchivePath("export");
      if (!target) return;
      setArchiveState({ kind: "working" });
      const result = await api.settings.exportBackupArchive(target);
      setArchiveState(result ? { kind: "written", result } : { kind: "idle" });
      if (result) toast.success("可恢复备份已生成。");
    } catch (error) {
      setArchiveState({ kind: "failed", reason: errorMessage(error) });
    }
  };

  const chooseAndInspect = async (): Promise<void> => {
    const api = getJinnApi();
    if (!api) {
      setInspectError("界面没有连上应用，无法检查备份。");
      return;
    }
    try {
      const path = await api.settings.chooseBackupArchivePath("restore");
      if (!path) return;
      await inspectArchive(path);
    } catch (error) {
      setInspectError(errorMessage(error));
    }
  };

  const inspectArchive = async (path: string): Promise<void> => {
    const api = getJinnApi();
    if (!api) return;
    setInspectBusy(true);
    setInspectError(null);
    setInspectPath(path);
    setPrepared(null);
    try {
      const next = await api.settings.inspectBackupArchive(path);
      setInspection(next);
    } catch (error) {
      setInspection(null);
      setInspectError(errorMessage(error));
    } finally {
      setInspectBusy(false);
    }
  };

  const prepareRestore = async (archivePath: string): Promise<void> => {
    const api = getJinnApi();
    if (!api) return;
    setPreparing(true);
    setConfirmRestore(false);
    try {
      const next = await api.settings.prepareBackupRestore(archivePath);
      setPrepared(next);
      setInspectError(null);
      await loadStatus();
      toast.success("恢复已准备好；重启 Jinn 后切换，当前数据尚未改动。");
    } catch (error) {
      setInspectError(errorMessage(error));
      toast.error(errorMessage(error));
    } finally {
      setPreparing(false);
    }
  };

  const cancelPending = async (): Promise<void> => {
    const api = getJinnApi();
    if (!api) return;
    try {
      await api.settings.cancelPendingBackupRestore();
      await loadStatus();
      setPrepared(null);
      toast.success("已取消待恢复的备份；当前数据保持原样。");
    } catch (error) {
      toast.error(errorMessage(error));
    }
  };

  const clearResult = async (): Promise<void> => {
    const api = getJinnApi();
    if (!api) return;
    try {
      await api.settings.clearBackupRestoreResult();
      await loadStatus();
    } catch (error) {
      toast.error(errorMessage(error));
    }
  };

  const pending = status?.pending ?? null;
  const lastResult = status?.lastResult ?? null;

  return (
    <div className="space-y-4">
      <section className="rounded-2xl bg-surface-recessed/70 p-5">
        <div className="flex items-start justify-between gap-4">
          <div className="space-y-1">
            <h3 className="text-[14px] font-semibold tracking-tight">登录时自动启动</h3>
            <p className="text-xs leading-relaxed text-muted-foreground">
              开启后，登录这台 Mac 时 Jinn 在后台启动，定时任务照常运行；关闭后下次登录不再自动启动。
            </p>
          </div>
          <Switch
            checked={config?.openAtLogin === true}
            disabled={!config}
            aria-label="登录时自动启动"
            onCheckedChange={(checked) => void updateConfig({ openAtLogin: checked })}
          />
        </div>
      </section>

      <section className="rounded-2xl bg-surface-recessed/70 p-5">
        <div className="flex items-start gap-3">
          <Archive className="mt-0.5 size-4 text-muted-foreground" aria-hidden />
          <div className="space-y-1">
            <h3 className="text-[14px] font-semibold tracking-tight">导出一份备份</h3>
            <p className="text-xs leading-relaxed text-muted-foreground">
              把设置、伙伴与人设、记忆与技能，以及目标和收件箱等全部记录写进一个 JSON 文件，存在你选的位置。
            </p>
            <p className="text-[11px] leading-relaxed text-muted-foreground">
              这是供人阅读和留底的导出：不包含对话记录和大文件；钥匙串里的密钥任何情况下都不导出。配置文件里手填的明文密码或令牌会被替换成占位符（导出后有多少处会写明），请不要把它发给别人。需要一键恢复时请用下方的「可恢复备份」。
            </p>
          </div>
        </div>

        <div className="mt-4" aria-live="polite">
          {state.kind === "working" ? (
            <p className="text-xs text-muted-foreground">正在整理并写入…</p>
          ) : state.kind === "written" ? (
            <div className="space-y-1 rounded-xl bg-background/85 p-3 text-xs">
              <p>
                备份已写成：{state.result.files} 个文件、{state.result.rows} 条记录
                {state.result.redactedValues > 0 ? `；${state.result.redactedValues} 处像凭据的值已替换为占位符` : ""}。
                {state.result.skipped > 0 ? `另有 ${state.result.skipped} 个文件没有收录（过大、不是文本或是指向别处的链接）。` : ""}
              </p>
              <p className="break-all font-mono text-[11px] text-muted-foreground">{state.result.path}</p>
            </div>
          ) : state.kind === "failed" ? (
            <p className="text-xs text-destructive">{state.reason}</p>
          ) : (
            <p className="text-xs text-muted-foreground">还没有导出过。</p>
          )}
        </div>

        <div className="mt-3 flex flex-wrap items-center gap-2">
          <Button type="button" size="sm" className="h-8 rounded-full px-3.5 text-xs" disabled={state.kind === "working"} onClick={() => void exportNow()}>
            {state.kind === "working" ? "正在导出…" : "选择位置并导出"}
          </Button>
          {state.kind !== "idle" && state.kind !== "working" && (
            <Button type="button" size="sm" variant="ghost" className="h-8 rounded-full px-3 text-xs" onClick={() => setState({ kind: "idle" })}>
              清除提示
            </Button>
          )}
        </div>
      </section>

      <section className="rounded-2xl bg-surface-recessed/70 p-5">
        <div className="flex items-start gap-3">
          <ShieldCheck className="mt-0.5 size-4 text-muted-foreground" aria-hidden />
          <div className="space-y-1">
            <h3 className="text-[14px] font-semibold tracking-tight">可恢复备份与恢复</h3>
            <p className="text-xs leading-relaxed text-muted-foreground">
              生成带版本清单、逐文件校验和与 SQLite 一致性快照的备份目录。恢复时会先在隔离目录解出并校验数据库、路径与空间，再等待重启时切换；切换前自动保存原状回退备份，失败会回到恢复前的数据。
            </p>
            <p className="text-[11px] leading-relaxed text-muted-foreground">
              包含设置、伙伴、记忆、技能与扩展文件、会话记录、大文件、应用与通知等 ~/.jinn 数据；不包含钥匙串/凭据库、供应商密钥与浏览器登录态，明文凭据与 MCP 明文 env/headers 会替换为占位符，恢复后需要重新绑定。
            </p>
          </div>
        </div>

        <div className="mt-4 space-y-3">
          <div className="flex flex-wrap items-center gap-2">
            <Button type="button" size="sm" className="h-8 rounded-full px-3.5 text-xs" disabled={archiveState.kind === "working"} onClick={() => void exportArchive()}>
              {archiveState.kind === "working" ? "正在生成可恢复备份…" : "导出可恢复备份"}
            </Button>
            <Button
              type="button"
              size="sm"
              variant="ghost"
              className="h-8 rounded-full bg-background/85 px-3 text-xs font-medium text-foreground/85 hover:bg-background hover:text-foreground"
              disabled={inspectBusy}
              onClick={() => void chooseAndInspect()}
            >
              {inspectBusy ? "正在检查备份…" : "选择可恢复备份并检查"}
            </Button>
          </div>

          {archiveState.kind === "written" && (
            <div className="space-y-0.5 text-xs" aria-live="polite">
              <p>
                可恢复备份已生成：{archiveState.result.files} 个文件（{Math.round(archiveState.result.bytes / 1024)} KB），数据库版本 v{archiveState.result.databaseVersion}
                {archiveState.result.redactedValues > 0 ? `，${archiveState.result.redactedValues} 处凭据占位` : ""}
                {archiveState.result.skipped > 0 ? `，跳过 ${archiveState.result.skipped} 个条目` : ""}。
              </p>
              <p className="break-all text-muted-foreground">{archiveState.result.path}</p>
            </div>
          )}
          {archiveState.kind === "failed" && <p className="text-xs text-destructive">{archiveState.reason}</p>}

          {inspectError && (
            <ErrorBanner
              whatHappened={`检查或准备恢复失败：${inspectError}`}
              whatToDo="当前数据没有被改动；请确认备份目录完整、版本不高于当前应用，然后重试或换一份备份。"
              whatIsSafe="现有数据、配置与数据库保持原状；没有执行任何切换。"
              onRetry={inspectPath ? () => void inspectArchive(inspectPath) : undefined}
            />
          )}

          {inspection && (
            <div className="space-y-2 rounded-xl bg-background/85 p-3.5 text-xs">
              <div className="flex flex-wrap items-center gap-2">
                <span className="font-medium">备份检查</span>
                <Badge variant={inspection.ok ? "success" : "danger"}>{inspection.ok ? "可以恢复" : "不能恢复"}</Badge>
                {inspection.manifest && (
                  <span className="text-muted-foreground">
                    {inspection.manifest.files.length} 个文件 · 数据库 v{inspection.manifest.database.schemaVersion} · 导出于 {formatDateTime(inspection.manifest.createdAt)}
                  </span>
                )}
              </div>
              <p className="break-all font-mono text-[11px] text-muted-foreground">{inspection.archivePath}</p>
              {inspection.issues.length > 0 && (
                <ul className="list-disc space-y-1 pl-4 text-destructive">
                  {inspection.issues.map((issue) => <li key={issue}>{issue}</li>)}
                </ul>
              )}
              {inspection.warnings.length > 0 && (
                <ul className="list-disc space-y-1 pl-4 text-warning">
                  {inspection.warnings.slice(0, 6).map((warning) => <li key={warning}>{warning}</li>)}
                </ul>
              )}
              {inspection.ok && (
                <Button type="button" size="sm" variant="default" onClick={() => setConfirmRestore(true)}>
                  恢复这份备份（需要重启）
                </Button>
              )}
            </div>
          )}

          {prepared && (
            <div className="space-y-1 rounded-lg border border-accent/40 bg-accent/10 p-3 text-xs">
              <p className="font-medium">恢复已准备好，重启 Jinn 后生效</p>
              <p>当前数据尚未改动。退出并重新打开 Jinn 时，会先把原状保存为回退备份，再切换到这份备份的数据。</p>
              <p className="break-all font-mono text-[11px] text-muted-foreground">{prepared.archivePath}</p>
              {prepared.rollbackArchivePath && (
                <p className="break-all text-[11px] text-muted-foreground">原状回退备份：{prepared.rollbackArchivePath}</p>
              )}
              {prepared.warnings.length > 0 && (
                <p className="text-[11px] text-warning">{prepared.warnings.slice(0, 2).join("；")}</p>
              )}
            </div>
          )}

          {statusError && (
            <ErrorBanner
              whatHappened={`读取备份恢复状态失败：${statusError}`}
              whatToDo="点击重试；待恢复文件与回退备份都还在磁盘上，不会被这次读取失败改动。"
              whatIsSafe="当前数据与已准备好的恢复状态均未受影响。"
              onRetry={() => void loadStatus()}
            />
          )}

          {pending && (
            <div className="space-y-2 rounded-lg border border-warning/40 bg-warning/10 p-3 text-xs">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <span className="font-medium">有 1 份备份等待重启后恢复</span>
                <Button size="xs" variant="ghost" onClick={() => void cancelPending()}>取消待恢复</Button>
              </div>
              <p>重启前不会切换当前数据；重启后应用会在打开数据库之前完成校验、切换与回退备份。</p>
              <p className="break-all font-mono text-[11px] text-muted-foreground">{pending.archivePath}</p>
              {pending.rollbackArchivePath && (
                <p className="break-all text-[11px] text-muted-foreground">原状回退备份：{pending.rollbackArchivePath}</p>
              )}
            </div>
          )}

          {lastResult && (
            <div className={`space-y-2 rounded-lg border p-3 text-xs ${lastResult.ok ? "border-success/40 bg-success/5" : "border-destructive/40 bg-destructive/5"}`}>
              <div className="flex flex-wrap items-center justify-between gap-2">
                <span className="inline-flex items-center gap-1.5 font-medium">
                  <RotateCcw className="size-3.5" />
                  {lastResult.ok ? "上次恢复已应用" : "上次恢复失败，已回到恢复前数据"}
                </span>
                <Button size="xs" variant="ghost" onClick={() => void clearResult()}>清除提示</Button>
              </div>
              {lastResult.ok ? (
                <>
                  <p>
                    应用于 {formatDateTime(lastResult.appliedAt)}，数据库版本 v{lastResult.databaseVersion ?? "?"}。
                  </p>
                  {lastResult.rollbackArchivePath && (
                    <>
                      <p className="break-all text-[11px] text-muted-foreground">原状回退备份：{lastResult.rollbackArchivePath}</p>
                      <div className="flex flex-wrap gap-2">
                        <Button
                          size="xs"
                          variant="secondary"
                          disabled={preparing}
                          onClick={() => { setInspectPath(lastResult.rollbackArchivePath); void inspectArchive(lastResult.rollbackArchivePath!); }}
                        >
                          检查并恢复原状备份
                        </Button>
                      </div>
                    </>
                  )}
                </>
              ) : (
                <p className="text-destructive">{lastResult.error ?? "恢复没有完成。"}</p>
              )}
              {lastResult.warnings.length > 0 && (
                <ul className="list-disc space-y-1 pl-4 text-[11px] text-warning">
                  {lastResult.warnings.slice(0, 5).map((warning) => <li key={warning}>{warning}</li>)}
                </ul>
              )}
            </div>
          )}
        </div>
      </section>

      <Dialog open={confirmRestore} onOpenChange={(open) => { if (!open && !preparing) setConfirmRestore(false); }}>
        <DialogContent className="max-w-lg">
          {inspection?.manifest && inspectPath && (
            <div className="flex flex-col gap-3">
              <DialogHeader>
                <DialogTitle className="text-[15px] font-semibold">确认恢复这份备份？</DialogTitle>
                <DialogDescription className="text-xs">
                  恢复将在下次启动 Jinn 时切换 ~/.jinn 数据与数据库；切换前会保存当前数据的回退备份。
                </DialogDescription>
              </DialogHeader>
              <div className="space-y-1.5 rounded-lg border border-border bg-surface-recessed p-3 text-xs">
                <p>来源：<span className="break-all font-mono text-[11px]">{inspectPath}</span></p>
                <p>包含 {inspection.manifest.files.length} 个文件与数据库快照 v{inspection.manifest.database.schemaVersion}；导出时间 {formatDateTime(inspection.manifest.createdAt)}。</p>
                <p className="text-muted-foreground">
                  将替换：{inspection.manifest.includedPaths.join("、")}。当前数据会先保存成一份可恢复的回退备份。
                </p>
                {inspection.manifest.redactedValues > 0 && (
                  <p className="text-warning">有 {inspection.manifest.redactedValues} 处凭据占位符，恢复后需要重新填写或绑定密钥。</p>
                )}
              </div>
              <DialogFooter>
                <Button size="sm" variant="ghost" disabled={preparing} onClick={() => setConfirmRestore(false)}>
                  取消
                </Button>
                <Button size="sm" variant="default" disabled={preparing} onClick={() => void prepareRestore(inspectPath)}>
                  {preparing ? "正在准备…" : "确认并准备恢复"}
                </Button>
              </DialogFooter>
            </div>
          )}
        </DialogContent>
      </Dialog>
    </div>
  );
}
