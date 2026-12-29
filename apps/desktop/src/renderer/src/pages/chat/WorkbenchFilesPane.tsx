import { useCallback, useEffect, useMemo, useRef, useState, type ReactElement } from "react";
import { ChevronDown, ChevronRight, FileCode2, Folder, FolderOpen, FolderPlus, Quote, RefreshCw } from "lucide-react";
import { toast } from "sonner";
import type { WorkspaceDirEntry } from "@shared/workspaceFiles";
import { Button } from "@/components/ui/button";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { getJinnApi } from "@/lib/bridge";
import { cn } from "@/lib/cn";
import { useAppStore } from "@/store/useAppStore";

interface WorkbenchFilesPaneProps {
  readonly workspacePaths: readonly string[];
  readonly activeThreadId: string | null;
}

export function WorkbenchFilesPane({ workspacePaths, activeThreadId }: WorkbenchFilesPaneProps): ReactElement {
  const openResourcePreview = useAppStore((s) => s.openResourcePreview);
  const setDraft = useAppStore((s) => s.setDraft);
  const updateThread = useAppStore((s) => s.updateThread);

  const rootsKey = workspacePaths.map((p) => p.trim()).filter(Boolean).join("\0");
  const roots = useMemo(() => (rootsKey ? rootsKey.split("\0") : []), [rootsKey]);
  const [selectedRoot, setSelectedRoot] = useState<string>(roots[0] ?? "");
  const [currentDir, setCurrentDir] = useState<string>(roots[0] ?? "");
  const [entries, setEntries] = useState<readonly WorkspaceDirEntry[]>([]);
  const [includeHidden, setIncludeHidden] = useState(false);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const prevThreadRef = useRef<string | null>(activeThreadId);
  const requestSeqRef = useRef(0);

  // Only reset drill-down when the active thread changes or the selected root is removed (25).
  useEffect(() => {
    const threadChanged = prevThreadRef.current !== activeThreadId;
    prevThreadRef.current = activeThreadId;
    if (threadChanged) {
      const nextRoot = roots[0] ?? "";
      setSelectedRoot(nextRoot);
      setCurrentDir(nextRoot);
      return;
    }
    setSelectedRoot((prev) => {
      if (prev && roots.includes(prev)) return prev;
      const nextRoot = roots[0] ?? "";
      setCurrentDir(nextRoot);
      return nextRoot;
    });
  }, [activeThreadId, roots]);

  const loadDir = useCallback(
    async (targetDir: string, showHidden: boolean): Promise<void> => {
      const seq = ++requestSeqRef.current;
      const api = getJinnApi();
      if (!targetDir) {
        setEntries([]);
        setError(null);
        setLoading(false);
        return;
      }
      if (!api || typeof api.resources.listDir !== "function") {
        setError("桌面端正在加载目录浏览接口，请稍后或重启应用重试。");
        setLoading(false);
        return;
      }
      setLoading(true);
      setError(null);
      try {
        const res = await api.resources.listDir(targetDir, { includeHidden: showHidden });
        if (seq !== requestSeqRef.current) return;
        setEntries(res.entries);
        if (res.dirPath && res.dirPath !== targetDir) {
          setCurrentDir(res.dirPath);
        }
      } catch (err) {
        if (seq !== requestSeqRef.current) return;
        setError(err instanceof Error ? err.message : "读取目录失败");
      } finally {
        if (seq === requestSeqRef.current) setLoading(false);
      }
    },
    [],
  );

  useEffect(() => {
    void loadDir(currentDir || selectedRoot, includeHidden);
  }, [currentDir, selectedRoot, includeHidden, loadDir]);

  const bindDirectory = async (): Promise<void> => {
    const api = getJinnApi();
    if (!api || !activeThreadId) return;
    const picked = await api.settings.pickDirectory();
    if (!picked) return;
    const nextPaths = [...new Set([...roots, picked])];
    await updateThread(activeThreadId, { workspacePaths: nextPaths });
    setSelectedRoot(picked);
    setCurrentDir(picked);
  };

  const quoteFile = (filePath: string): void => {
    if (!activeThreadId) return;
    const existing = useAppStore.getState().draftsByThread[activeThreadId] ?? "";
    const chip = `{{file:${filePath}}}`;
    setDraft(activeThreadId, existing.trim() ? `${existing.trimEnd()} ${chip}` : chip);
    toast.success("已将文件引用插入主输入框");
  };

  const canGoUp =
    Boolean(currentDir && selectedRoot) &&
    currentDir !== selectedRoot &&
    currentDir.startsWith(selectedRoot.endsWith("/") ? selectedRoot : `${selectedRoot}/`);

  const parentDir = canGoUp ? currentDir.slice(0, currentDir.lastIndexOf("/")) || selectedRoot : null;

  if (!selectedRoot) {
    return (
      <div className="flex min-h-0 flex-1 flex-col items-center justify-center gap-3 p-6 text-center">
        <p className="text-xs text-muted-foreground">当前对话尚未绑定工作目录，绑定后即可浏览文件夹与预览文件。</p>
        {activeThreadId && (
          <Button size="sm" variant="secondary" onClick={() => void bindDirectory()}>
            <FolderPlus className="size-3.5" />
            选择工作目录
          </Button>
        )}
      </div>
    );
  }

  return (
    <div className="flex min-h-0 flex-1 flex-col p-3">
      <div className="mb-2 flex flex-wrap items-center justify-between gap-1.5">
        <div className="flex min-w-0 flex-1 items-center gap-1.5">
          {roots.length > 1 ? (
            <Select
              value={selectedRoot}
              onValueChange={(value) => {
                setSelectedRoot(value);
                setCurrentDir(value);
              }}
            >
              <SelectTrigger size="sm" aria-label="切换工作目录" className="h-7 max-w-[200px] truncate rounded-md px-2 font-mono text-[11px]">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                {roots.map((r) => (
                  <SelectItem key={r} value={r} className="font-mono text-xs">
                    {r.split("/").filter(Boolean).pop() ?? r}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          ) : (
            <span className="truncate font-mono text-[11px] text-muted-foreground" title={currentDir}>
              {currentDir}
            </span>
          )}
        </div>
        <div className="flex items-center gap-1">
          <Button
            size="xs"
            variant={includeHidden ? "secondary" : "ghost"}
            className="h-6 px-2 text-[11px]"
            onClick={() => setIncludeHidden((v) => !v)}
          >
            隐藏项
          </Button>
          <Button
            size="xs"
            variant="ghost"
            disabled={loading}
            onClick={() => void loadDir(currentDir, includeHidden)}
            className="h-6 px-2 text-[11px]"
          >
            <RefreshCw className={cn("size-3", loading && "animate-spin")} />
            刷新
          </Button>
        </div>
      </div>

      {error ? (
        <div className="flex min-h-0 flex-1 flex-col items-center justify-center gap-2 rounded-lg border border-destructive/30 bg-destructive/5 p-5 text-center">
          <p className="text-xs text-destructive">{error}</p>
          <Button size="sm" variant="secondary" onClick={() => void loadDir(currentDir, includeHidden)}>
            重试
          </Button>
        </div>
      ) : (
        <div className="min-h-0 flex-1 overflow-y-auto rounded-lg border border-border bg-surface-recessed/50 p-1.5">
          {canGoUp && parentDir && (
            <button
              type="button"
              onClick={() => setCurrentDir(parentDir)}
              className="flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-left text-xs text-muted-foreground hover:bg-accent/60 hover:text-foreground"
            >
              <FolderOpen className="size-3.5 shrink-0 text-primary/80" />
              <span className="truncate">..（返回上一级）</span>
            </button>
          )}
          {entries.length === 0 && !loading ? (
            <p className="py-8 text-center text-xs text-muted-foreground">此目录为空</p>
          ) : (
            entries.map((entry) => {
              const isDir = entry.kind === "directory";
              return (
                <div
                  key={entry.path}
                  className="group flex items-center justify-between gap-1 rounded-md px-2 py-1 hover:bg-accent/60"
                >
                  <button
                    type="button"
                    onClick={() => {
                      if (isDir) setCurrentDir(entry.path);
                      else openResourcePreview(`file:${entry.path}`);
                    }}
                    className="flex min-w-0 flex-1 items-center gap-2 text-left text-xs"
                  >
                    {isDir ? (
                      <>
                        <ChevronRight className="size-3 shrink-0 text-muted-foreground" />
                        <Folder className="size-3.5 shrink-0 text-primary" />
                      </>
                    ) : (
                      <>
                        <ChevronDown className="size-3 shrink-0 opacity-0" />
                        <FileCode2 className="size-3.5 shrink-0 text-muted-foreground" />
                      </>
                    )}
                    <span className={cn("truncate", isDir && "font-medium")}>{entry.name}</span>
                  </button>
                  {!isDir && activeThreadId && (
                    <button
                      type="button"
                      title="引用此文件到主输入框"
                      onClick={(e) => {
                        e.stopPropagation();
                        quoteFile(entry.path);
                      }}
                      className="rounded p-1 text-muted-foreground opacity-0 transition-opacity group-hover:opacity-100 hover:bg-background hover:text-foreground"
                    >
                      <Quote className="size-3" />
                    </button>
                  )}
                </div>
              );
            })
          )}
        </div>
      )}
    </div>
  );
}
