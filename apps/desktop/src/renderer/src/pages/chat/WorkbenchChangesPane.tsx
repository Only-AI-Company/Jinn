import { Eye, FileDiff, Quote, RefreshCw } from "lucide-react";
import { useCallback, useEffect, useState, type ReactElement } from "react";
import { toast } from "sonner";
import type { GitChangedFileSummary, GitWorkspaceDiffResult } from "@shared/workspaceFiles";
import { Button } from "@/components/ui/button";
import { getJinnApi } from "@/lib/bridge";
import { cn } from "@/lib/cn";
import { useAppStore } from "@/store/useAppStore";

interface WorkbenchChangesPaneProps {
  readonly workspacePath: string | null;
}

export function WorkbenchChangesPane({ workspacePath }: WorkbenchChangesPaneProps): ReactElement {
  const openResourcePreview = useAppStore((s) => s.openResourcePreview);
  const activeThreadId = useAppStore((s) => s.activeThreadId);
  const setDraft = useAppStore((s) => s.setDraft);

  const [result, setResult] = useState<GitWorkspaceDiffResult | null>(null);
  const [selectedPath, setSelectedPath] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);

  const loadGitDiff = useCallback(async (): Promise<void> => {
    const api = getJinnApi();
    if (!api || !workspacePath) return;
    setLoading(true);
    try {
      const res = await api.settings.getGitDiff(workspacePath);
      setResult(res);
      setSelectedPath((prev) =>
        prev && res.files.some((f) => f.path === prev) ? prev : (res.files[0]?.path ?? null),
      );
    } catch (err) {
      setResult({
        ok: false,
        branchLine: "",
        summaryText: "",
        files: [],
        error: err instanceof Error ? err.message : "读取 Git 变更失败。",
      });
    } finally {
      setLoading(false);
    }
  }, [workspacePath]);

  useEffect(() => {
    void loadGitDiff();
  }, [loadGitDiff]);

  const selectedFile: GitChangedFileSummary | null =
    result?.files.find((f) => f.path === selectedPath) ?? result?.files[0] ?? null;

  const quoteFile = (relPath: string): void => {
    if (!activeThreadId || !workspacePath) return;
    const full = `${workspacePath.replace(/\/+$/u, "")}/${relPath}`;
    const existing = useAppStore.getState().draftsByThread[activeThreadId] ?? "";
    const chip = `{{file:${full}}}`;
    setDraft(activeThreadId, existing.trim() ? `${existing.trimEnd()} ${chip}` : chip);
    toast.success("已将文件引用插入主输入框");
  };

  return (
    <div className="flex min-h-0 flex-1 flex-col gap-2 p-3">
      <div className="flex items-center justify-between gap-2">
        <div className="min-w-0 flex-1">
          <div className="truncate font-mono text-[11px] text-muted-foreground">
            {workspacePath ?? "未绑定工作区目录"}
          </div>
          {result?.ok && (
            <div className="mt-0.5 truncate text-[11px] text-foreground/80">
              {result.branchLine ? `${result.branchLine} · ` : ""}
              {result.summaryText}
            </div>
          )}
        </div>
        <Button size="xs" variant="ghost" disabled={!workspacePath || loading} onClick={() => void loadGitDiff()}>
          <RefreshCw className={cn("size-3", loading && "animate-spin")} />
          刷新
        </Button>
      </div>

      {!workspacePath ? (
        <p className="py-8 text-center text-xs text-muted-foreground">
          请先在对话输入栏选择工作区目录，即可查看变更文件列表与逐行 Diff。
        </p>
      ) : result && !result.ok ? (
        <div className="flex min-h-0 flex-1 flex-col items-center justify-center gap-2 rounded-lg border border-destructive/30 bg-destructive/5 p-6 text-center">
          <p className="text-xs text-destructive">读取 Git 变更失败：{result.error || "非有效 Git 仓库"}</p>
          <Button size="sm" variant="secondary" disabled={loading} onClick={() => void loadGitDiff()}>
            <RefreshCw className="size-3" />
            重试
          </Button>
        </div>
      ) : (
        <div className="flex min-h-0 flex-1 flex-col gap-2">
          <div className="max-h-44 overflow-y-auto rounded-lg border border-border bg-surface-recessed/50 p-1">
            {(result?.files ?? []).length === 0 ? (
              <p className="py-5 text-center text-xs text-muted-foreground">
                {loading ? "正在读取变更..." : "工作区干净，暂无未提交改动。"}
              </p>
            ) : (
              result!.files.map((file) => {
                const active = selectedFile?.path === file.path;
                return (
                  <button
                    key={file.path}
                    type="button"
                    onClick={() => setSelectedPath(file.path)}
                    className={cn(
                      "flex w-full items-center justify-between gap-2 rounded-md px-2 py-1 text-left font-mono text-[11px] transition-colors",
                      active ? "bg-accent font-medium text-foreground" : "text-muted-foreground hover:bg-accent/50 hover:text-foreground",
                    )}
                  >
                    <span className="flex min-w-0 flex-1 items-center gap-1.5">
                      <span className="w-4 shrink-0 text-[10px] font-semibold text-primary">{file.status}</span>
                      <span className="truncate">{file.path}</span>
                    </span>
                    <span className="flex shrink-0 items-center gap-1.5 tabular-nums text-[10px]">
                      <span className="text-success">+{file.additions}</span>
                      <span className="text-destructive">-{file.deletions}</span>
                    </span>
                  </button>
                );
              })
            )}
          </div>

          {selectedFile && (
            <div className="flex min-h-0 flex-1 flex-col rounded-lg border border-border bg-surface-recessed">
              <div className="flex items-center justify-between gap-2 border-b border-border px-2.5 py-1.5">
                <span className="flex min-w-0 items-center gap-1.5 font-mono text-[11px] font-medium">
                  <FileDiff className="size-3.5 shrink-0 text-primary" />
                  <span className="truncate">{selectedFile.path}</span>
                </span>
                <div className="flex shrink-0 items-center gap-1">
                  <Button
                    size="xs"
                    variant="ghost"
                    className="h-6 gap-1 px-1.5 text-[11px]"
                    onClick={() =>
                      openResourcePreview(`file:${workspacePath.replace(/\/+$/u, "")}/${selectedFile.path}`)
                    }
                  >
                    <Eye className="size-3" />
                    预览文件
                  </Button>
                  {activeThreadId && (
                    <Button
                      size="xs"
                      variant="ghost"
                      className="h-6 gap-1 px-1.5 text-[11px]"
                      onClick={() => quoteFile(selectedFile.path)}
                    >
                      <Quote className="size-3" />
                      引用
                    </Button>
                  )}
                </div>
              </div>
              <pre className="min-h-0 flex-1 overflow-auto p-2.5 font-mono text-[11px] leading-relaxed">
                {selectedFile.patch ? (
                  selectedFile.patch.split("\n").map((line, i) => (
                    <div
                      key={i}
                      className={cn(
                        "px-1",
                        line.startsWith("+") && !line.startsWith("+++") && "bg-success/15 text-success",
                        line.startsWith("-") && !line.startsWith("---") && "bg-destructive/15 text-destructive",
                        line.startsWith("@@") && "text-primary",
                      )}
                    >
                      {line}
                    </div>
                  ))
                ) : (
                  <span className="text-muted-foreground">
                    该文件暂无 unified diff（可能为新建未跟踪文件或二进制文件，可点击上方「预览文件」查看）。
                  </span>
                )}
              </pre>
            </div>
          )}
        </div>
      )}
    </div>
  );
}
