import { Folder, FolderPlus, FolderX, X } from "lucide-react";
import { useCallback, useEffect, useRef, useState, type ReactElement } from "react";
import { createPortal } from "react-dom";
import type { WorkspaceList } from "@shared/workspace";
import { Button } from "@/components/ui/button";
import { getJinnApi } from "@/lib/bridge";
import { cn } from "@/lib/cn";
import { useOverlayGuard } from "@/store/overlayRegistry";
import { useAppStore } from "@/store/useAppStore";

const PANEL_WIDTH = 340;
const PANEL_MAX_HEIGHT = 420;
const EDGE = 10;
const GAP = 8;

interface PanelPosition {
  readonly left: number;
  readonly top: number;
}

function computePosition(trigger: HTMLElement, height: number): PanelPosition {
  const rect = trigger.getBoundingClientRect();
  const width = Math.min(PANEL_WIDTH, Math.max(240, window.innerWidth - EDGE * 2));
  const left = Math.max(EDGE, Math.min(rect.left, window.innerWidth - EDGE - width));
  const spaceAbove = rect.top - EDGE - GAP;
  const opensUp = spaceAbove >= height;
  const rawTop = opensUp ? rect.top - height - GAP : rect.bottom + GAP;
  const top = Math.max(EDGE, Math.min(rawTop, window.innerHeight - EDGE - height));
  return { left, top };
}

function baseName(path: string): string {
  return path.split("/").filter(Boolean).at(-1) ?? path;
}

function uniquePaths(paths: readonly string[]): readonly string[] {
  return [...new Set(paths.filter((path) => path.trim() !== ""))];
}

const PILL = "h-7 rounded-full border-0 bg-transparent px-2 text-xs font-medium text-muted-foreground shadow-none hover:bg-accent/80 hover:text-foreground";
const SECTION_TITLE = "px-2 pt-2 pb-1 text-[11px] font-medium text-muted-foreground";
const ROW = "flex items-center gap-2 rounded-md px-2 py-1.5 hover:bg-accent/60";
const SMALL_BUTTON = "h-6 rounded-md px-2 text-[11px]";

export interface WorkspacePickerProps {
  readonly threadId: string;
  /** The directories currently bound to the conversation, in order; the first is the working one. */
  readonly workspacePaths: readonly string[];
}

/**
 * The conversation's directories as one compact control.
 *
 * Bound directories are shown by name with their full path on hover; saved workspaces and the
 * individual directories used before are offered beside them, so binding a second place — or the
 * same place again in another conversation — never needs the system folder dialog. The dialog stays
 * for a directory nobody has used yet.
 */
export function WorkspacePicker({ threadId, workspacePaths }: WorkspacePickerProps): ReactElement {
  const updateThread = useAppStore((state) => state.updateThread);
  const [open, setOpen] = useState(false);
  const [list, setList] = useState<WorkspaceList>({ workspaces: [], recent: [] });
  const [position, setPosition] = useState<PanelPosition | null>(null);
  const [name, setName] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const triggerRef = useRef<HTMLSpanElement>(null);
  const panelRef = useRef<HTMLDivElement>(null);

  useOverlayGuard(open);

  const refresh = useCallback(async (): Promise<void> => {
    const api = getJinnApi();
    if (!api) return;
    try {
      setList(await api.workspaces.list());
    } catch {
      // Keep what is shown; the next open tries again.
    }
  }, []);

  const close = useCallback((): void => {
    setOpen(false);
    setPosition(null);
  }, []);

  const show = (): void => {
    if (open) {
      close();
      return;
    }
    setName("");
    setError(null);
    setOpen(true);
    void refresh();
  };

  useEffect(() => {
    if (!open) return;
    const update = (): void => {
      const trigger = triggerRef.current;
      const panel = panelRef.current;
      if (!trigger || !panel) return;
      setPosition(computePosition(trigger, panel.offsetHeight || 320));
    };
    update();
    const observer = new ResizeObserver(update);
    if (panelRef.current) observer.observe(panelRef.current);
    window.addEventListener("resize", update);
    const outside = (event: PointerEvent): void => {
      const target = event.target as Node | null;
      if (!target) return;
      if (triggerRef.current?.contains(target) || panelRef.current?.contains(target)) return;
      close();
    };
    const onKey = (event: KeyboardEvent): void => {
      if (event.key === "Escape") close();
    };
    document.addEventListener("pointerdown", outside);
    document.addEventListener("keydown", onKey);
    return () => {
      observer.disconnect();
      window.removeEventListener("resize", update);
      document.removeEventListener("pointerdown", outside);
      document.removeEventListener("keydown", onKey);
    };
  }, [open, close]);

  const run = async (action: () => Promise<void>): Promise<void> => {
    setBusy(true);
    setError(null);
    try {
      await action();
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : "操作没有完成，请重试。");
    } finally {
      setBusy(false);
    }
  };

  const bind = (paths: readonly string[]): Promise<void> =>
    run(async () => {
      const api = getJinnApi();
      if (!api) return;
      for (const path of paths) await api.workspaces.touchRecent(path);
      await updateThread(threadId, { workspacePaths: paths });
      await refresh();
    });

  const remove = (path: string): Promise<void> =>
    run(async () => {
      await updateThread(threadId, { workspacePaths: workspacePaths.filter((entry) => entry !== path) });
    });

  const save = (): Promise<void> =>
    run(async () => {
      const api = getJinnApi();
      if (!api || workspacePaths.length === 0 || !name.trim()) return;
      await api.workspaces.save({ name, dirs: workspacePaths });
      await refresh();
      setName("");
    });

  const browse = (): Promise<void> =>
    run(async () => {
      const api = getJinnApi();
      const picked = await api?.settings.pickDirectory();
      if (!api || !picked) return;
      await api.workspaces.touchRecent(picked);
      await updateThread(threadId, { workspacePaths: uniquePaths([...workspacePaths, picked]) });
      await refresh();
    });

  const candidates = uniquePaths([
    ...list.workspaces.flatMap((workspace) => workspace.dirs),
    ...list.recent,
  ]).filter((path) => !workspacePaths.includes(path));

  const isEmpty = workspacePaths.length === 0;
  const label = isEmpty
    ? ""
    : workspacePaths.length === 1
      ? baseName(workspacePaths[0]!)
      : `${baseName(workspacePaths[0]!)} · ${workspacePaths.length}`;

  return (
    <>
      <span ref={triggerRef} className="inline-flex">
        <Button
          variant="ghost"
          size="xs"
          onClick={show}
          aria-haspopup="dialog"
          aria-expanded={open}
          aria-label={isEmpty ? "未选择工作目录" : "工作目录"}
          title={workspacePaths.length > 0 ? `工作目录：${workspacePaths.join("、")}` : "未绑定工作目录（点击选择）"}
          className={cn(
            PILL,
            isEmpty ? "w-7 justify-center px-0 text-muted-foreground/70" : "max-w-[190px]",
          )}
        >
          {isEmpty ? (
            <FolderX className="size-3.5 shrink-0 text-muted-foreground/75" />
          ) : (
            <>
              <Folder className="size-3.5 shrink-0 text-muted-foreground" />
              <span className="truncate">{label}</span>
            </>
          )}
        </Button>
      </span>

      {open &&
        createPortal(
          <div
            ref={panelRef}
            role="dialog"
            aria-label="工作目录"
            className="fixed z-50 flex flex-col overflow-hidden rounded-2xl bg-surface-raised shadow-floating ring-1 ring-border/70"
            style={{
              left: position?.left,
              top: position?.top,
              width: PANEL_WIDTH,
              maxHeight: PANEL_MAX_HEIGHT,
              visibility: position ? "visible" : "hidden",
            }}
          >
            <div className="flex items-center justify-between border-b border-border px-3 py-2">
              <span className="text-[12px] font-semibold">工作目录</span>
              <Button variant="ghost" size="icon-xs" aria-label="关闭" onClick={close}>
                <X className="size-3.5" />
              </Button>
            </div>

            <div className="min-h-0 flex-1 overflow-y-auto py-1">
              <p className={SECTION_TITLE}>当前对话</p>
              {workspacePaths.length === 0 ? (
                <p className="px-2 pb-2 text-[11px] leading-relaxed text-muted-foreground">
                  还没有选择项目上下文；仍然可以执行任务。可选已保存的工作区或添加目录作为工作上下文；文件写入权限由独立权限策略决定。
                </p>
              ) : (
                workspacePaths.map((dir, index) => (
                  <div key={dir} className={ROW}>
                    <div className="min-w-0 flex-1">
                      <div className="flex items-center gap-1.5">
                        <span className="truncate text-[12px]">{baseName(dir)}</span>
                        {index === 0 && <span className="shrink-0 rounded bg-secondary px-1 py-0.5 text-[10px] text-muted-foreground">工作目录</span>}
                      </div>
                      <div className="truncate text-[10px] text-muted-foreground" title={dir}>{dir}</div>
                    </div>
                    <Button
                      variant="ghost"
                      size="icon-xs"
                      aria-label={`移除目录 ${dir}`}
                      title="从本对话移除"
                      disabled={busy}
                      onClick={() => void remove(dir)}
                    >
                      <X className="size-3" />
                    </Button>
                  </div>
                ))
              )}

              {workspacePaths.length > 0 && (
                <div className="flex items-center gap-1.5 px-2 py-1.5">
                  <input
                    value={name}
                    onChange={(event) => setName(event.target.value)}
                    onKeyDown={(event) => {
                      if (event.key === "Enter") void save();
                    }}
                    placeholder="给这组目录起个名字"
                    aria-label="工作区名称"
                    className="h-7 min-w-0 flex-1 rounded-md border border-border bg-background px-2 text-[11px] outline-none focus-visible:ring-2 focus-visible:ring-ring"
                  />
                  <Button variant="secondary" size="xs" className={SMALL_BUTTON} disabled={busy || !name.trim()} onClick={() => void save()}>
                    保存为工作区
                  </Button>
                </div>
              )}

              {list.workspaces.length > 0 && (
                <>
                  <p className={SECTION_TITLE}>已保存的工作区</p>
                  {list.workspaces.map((workspace) => (
                    <div key={workspace.id} className={ROW}>
                      <div className="min-w-0 flex-1">
                        <div className="truncate text-[12px]">{workspace.name}</div>
                        <div className="truncate text-[10px] text-muted-foreground" title={workspace.dirs.join("\n")}>
                          {workspace.dirs.length} 个目录 · {workspace.dirs.map(baseName).join("、")}
                        </div>
                      </div>
                      <Button variant="secondary" size="xs" className={SMALL_BUTTON} disabled={busy} onClick={() => void bind(workspace.dirs)}>
                        绑定
                      </Button>
                    </div>
                  ))}
                </>
              )}

              {candidates.length > 0 && (
                <>
                  <p className={SECTION_TITLE}>目录</p>
                  {candidates.map((dir) => (
                    <div key={dir} className={ROW}>
                      <div className="min-w-0 flex-1">
                        <div className="truncate text-[12px]">{baseName(dir)}</div>
                        <div className="truncate text-[10px] text-muted-foreground" title={dir}>{dir}</div>
                      </div>
                      <Button variant="ghost" size="xs" className={SMALL_BUTTON} disabled={busy} onClick={() => void bind([...workspacePaths, dir])}>
                        添加
                      </Button>
                    </div>
                  ))}
                </>
              )}
            </div>

            <div className="border-t border-border p-2">
              <Button variant="ghost" size="xs" className="w-full justify-start text-muted-foreground" disabled={busy} onClick={() => void browse()}>
                <FolderPlus className="size-3.5" />
                浏览…添加一个没用过的目录
              </Button>
              {error && <p className="px-1 pt-1 text-[11px] text-danger">{error}</p>}
            </div>
          </div>,
          document.body,
        )}
    </>
  );
}
