import { Copy, ExternalLink, FileCode2, FolderOpen, RotateCcw } from "lucide-react";
import { useEffect, useState, type ReactElement } from "react";
import { toast } from "sonner";
import type { ResourcePreviewData } from "@shared/resourceIpc";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogBody,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { MarkdownContent } from "@/components/ui/markdown-content";
import { getJinnApi } from "@/lib/bridge";
import { useOverlayGuard } from "@/store/overlayRegistry";
import { useAppStore } from "@/store/useAppStore";

type LoadState =
  | { readonly status: "loading" }
  | { readonly status: "error"; readonly message: string }
  | { readonly status: "ready"; readonly data: ResourcePreviewData };

function stripIpcPrefix(error: unknown): string {
  const raw = error instanceof Error ? error.message : String(error);
  return raw.replace(/^Error invoking remote method '[^']*':\s*(?:Error:\s*)?/, "");
}

/**
 * In-app viewer for `file:`, `artifact:`, and `blob:` references so clicking a file opens
 * inside Jinn (text, code, Markdown, or image) instead of launching Xcode or another external editor.
 * External app and Finder remain one click away in the footer.
 */
export function ResourceRefPreviewDialog(): ReactElement {
  const ref = useAppStore((s) => s.previewingResourceRef);
  const close = useAppStore((s) => s.closeResourcePreview);
  const openResourceRef = useAppStore((s) => s.openResourceRef);
  const revealResourceRef = useAppStore((s) => s.revealResourceRef);
  const cwd = useAppStore(
    (s) => s.threads.find((thread) => thread.id === s.activeThreadId)?.workspacePath ?? null,
  );

  const [state, setState] = useState<LoadState>({ status: "loading" });
  const [attempt, setAttempt] = useState(0);
  const [rawMarkdown, setRawMarkdown] = useState(false);

  const open = ref !== null;
  useOverlayGuard(open);

  useEffect(() => {
    if (!ref) return;
    let cancelled = false;
    setRawMarkdown(false);
    setState({ status: "loading" });
    getJinnApi()
      ?.resources.preview(ref, { cwd })
      .then((data) => {
        if (!cancelled) setState({ status: "ready", data });
      })
      .catch((error: unknown) => {
        if (!cancelled) setState({ status: "error", message: stripIpcPrefix(error) });
      });
    return () => {
      cancelled = true;
    };
  }, [ref, cwd, attempt]);

  const data = state.status === "ready" ? state.data : null;
  const isMarkdown = data?.kind === "text" && data.language === "markdown";

  const handleCopy = (): void => {
    if (data?.kind !== "text") return;
    void navigator.clipboard.writeText(data.text).then(
      () =>
        toast.success(
          data.truncated
            ? `已复制前 ${data.text.length.toLocaleString()} 字（全文约 ${data.totalChars.toLocaleString()} 字）`
            : "已复制到剪贴板",
        ),
      () => toast.error("复制失败：系统未允许访问剪贴板。可以直接选中文本手动复制。"),
    );
  };

  const title = data?.name ?? ref ?? "文件预览";
  const subtitle =
    data?.kind === "text"
      ? `${data.path}${data.truncated ? ` · 已截断显示前 ${data.text.length.toLocaleString()} 字` : ""}`
      : data?.path ?? "";

  return (
    <Dialog open={open} onOpenChange={(next) => !next && close()}>
      <DialogContent className="flex max-h-[85dvh] flex-col overflow-hidden sm:max-w-4xl">
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2 truncate pr-8">
            <FileCode2 className="size-4 shrink-0 text-muted-foreground" />
            <span className="truncate">{title}</span>
          </DialogTitle>
          {subtitle && <DialogDescription className="truncate font-mono text-[11px]">{subtitle}</DialogDescription>}
        </DialogHeader>

        <DialogBody className="flex-1 overflow-auto">
          {state.status === "loading" ? (
            <p className="py-12 text-center text-xs text-muted-foreground">正在读取文件…</p>
          ) : state.status === "error" ? (
            <div className="flex flex-col items-center gap-3 py-10 text-center">
              <p className="max-w-md text-xs text-destructive">{state.message}</p>
              <Button size="sm" variant="secondary" onClick={() => setAttempt((n) => n + 1)}>
                <RotateCcw className="size-3" />
                重试
              </Button>
            </div>
          ) : state.data.kind === "image" ? (
            <div className="flex items-center justify-center py-2">
              <img
                src={state.data.dataUrl}
                alt={state.data.name}
                className="max-h-[66dvh] max-w-full rounded-lg border border-border object-contain"
              />
            </div>
          ) : state.data.kind === "external_only" ? (
            <div className="flex flex-col items-center gap-3 py-10 text-center">
              <p className="max-w-md text-xs text-muted-foreground">{state.data.reason}</p>
              {ref && (
                <div className="flex items-center gap-2">
                  {!state.data.path.startsWith("http") && (
                    <Button size="sm" variant="outline" onClick={() => void revealResourceRef(ref)}>
                      <FolderOpen className="size-3.5" />
                      在 Finder 中显示
                    </Button>
                  )}
                  <Button size="sm" variant="default" onClick={() => void openResourceRef(ref, { external: true })}>
                    <ExternalLink className="size-3.5" />
                    用外部应用打开
                  </Button>
                </div>
              )}
            </div>
          ) : isMarkdown && !rawMarkdown ? (
            <div className="rounded-lg border border-border bg-card p-4">
              <MarkdownContent content={state.data.text} />
            </div>
          ) : (
            <pre className="overflow-x-auto rounded-lg border border-border bg-surface-recessed p-3.5 font-mono text-[12px] leading-relaxed text-foreground">
              {state.data.text}
            </pre>
          )}
        </DialogBody>

        <DialogFooter className="border-t border-border pt-3">
          {isMarkdown && (
            <Button size="sm" variant="ghost" onClick={() => setRawMarkdown((v) => !v)}>
              {rawMarkdown ? "渲染视图" : "查看源码"}
            </Button>
          )}
          {data?.kind === "text" && (
            <Button size="sm" variant="ghost" onClick={handleCopy}>
              <Copy className="size-3.5" />
              {data.truncated ? "复制已显示部分" : "复制内容"}
            </Button>
          )}
          {ref && data && !data.path.startsWith("http") && (
            <Button size="sm" variant="ghost" onClick={() => void revealResourceRef(ref)}>
              <FolderOpen className="size-3.5" />
              在 Finder 中显示
            </Button>
          )}
          {ref && (
            <Button size="sm" variant="outline" onClick={() => void openResourceRef(ref, { external: true })}>
              <ExternalLink className="size-3.5" />
              用外部应用打开
            </Button>
          )}
          <Button size="sm" variant="default" onClick={close}>
            关闭
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
