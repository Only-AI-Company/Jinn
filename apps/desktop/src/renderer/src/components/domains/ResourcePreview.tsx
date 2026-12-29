import { Copy, ExternalLink, FolderOpen, RotateCcw } from "lucide-react";
import { toast } from "sonner";
import { useEffect, useState, type ReactElement } from "react";
import type { ChatResource, ChatResourceText } from "@shared/chatResource";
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
import { getJinnApi } from "@/lib/bridge";
import { useOverlayGuard } from "@/store/overlayRegistry";

export interface ResourcePreviewProps {
  /** The resource to show, or `null` to keep the preview closed. */
  readonly resource: ChatResource | null;
  readonly onClose: () => void;
}

type ResourceTextState =
  | { readonly status: "loading" }
  | { readonly status: "error"; readonly message: string }
  | { readonly status: "ready"; readonly text: ChatResourceText };

function ipcErrorMessage(error: unknown): string {
  const raw = error instanceof Error ? error.message : String(error);
  return raw.replace(/^Error invoking remote method '[^']*':\s*(?:Error:\s*)?/, "");
}

/** Reads a file resource's readable text, with loading / error / retry. An empty id means nothing to read. */
function useResourceText(attachmentId: string): { readonly state: ResourceTextState; readonly retry: () => void } {
  // A reading belongs to one attachment: another one never shows it, not even in the frame before its own begins.
  const [reading, setReading] = useState<{ readonly id: string; readonly state: ResourceTextState } | null>(null);
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    if (!attachmentId) return;
    let cancelled = false;
    setReading({ id: attachmentId, state: { status: "loading" } });
    getJinnApi()
      ?.chat.readResource(attachmentId)
      .then((text) => {
        if (!cancelled) setReading({ id: attachmentId, state: { status: "ready", text } });
      })
      .catch((error: unknown) => {
        if (!cancelled) setReading({ id: attachmentId, state: { status: "error", message: ipcErrorMessage(error) } });
      });
    return () => {
      cancelled = true;
    };
  }, [attachmentId, attempt]);

  const state: ResourceTextState =
    reading?.id === attachmentId ? reading.state : { status: "loading" };
  return { state, retry: () => setAttempt((value) => value + 1) };
}

function ResourceText({ state, onRetry }: { readonly state: ResourceTextState; readonly onRetry: () => void }): ReactElement {
  if (state.status === "loading") {
    return <p className="py-10 text-center text-xs text-muted-foreground">正在读取…</p>;
  }
  if (state.status === "error") {
    return (
      <div className="flex flex-col items-center gap-3 py-8 text-center">
        <p className="max-w-md text-xs text-destructive">{state.message}</p>
        <Button size="sm" variant="secondary" onClick={onRetry}>
          <RotateCcw className="size-3" />
          重试
        </Button>
        <p className="text-[11px] text-muted-foreground">重试只读取已上传的副本，不会改动你的原文件。</p>
      </div>
    );
  }
  const { text } = state;
  const shown = text.text.length.toLocaleString();
  const total = text.totalChars.toLocaleString();
  const lengthNote = text.truncated ? `显示前 ${shown} 字，全文 ${total} 字` : `共 ${total} 字`;
  return (
    <>
      <p className="mb-2 text-[11px] text-muted-foreground">
        {text.source === "extracted" ? `从文档里读出的文字（${lengthNote}）` : `文件内容（${lengthNote}）`}
      </p>
      <pre className="font-sans text-[12.5px] leading-relaxed break-words whitespace-pre-wrap text-foreground/90">
        {text.text}
      </pre>
    </>
  );
}

/**
 * In-app viewer for a resource: an image at full size, or the readable text of a document — plus the
 * way out to the file itself (open a copy in its default app, show it in Finder, copy the text).
 */
export function ResourcePreview({ resource, onClose }: ResourcePreviewProps): ReactElement {
  const file = resource?.kind === "file" ? resource : null;
  const image = resource?.kind === "image" ? resource : null;
  const { state, retry } = useResourceText(file?.id ?? "");
  const [imageUrl, setImageUrl] = useState<string | null>(null);
  const [imageError, setImageError] = useState<string | null>(null);
  const open = resource !== null;

  useEffect(() => {
    if (!image) { setImageUrl(null); setImageError(null); return; }
    if (image.dataUrl) { setImageUrl(image.dataUrl); setImageError(null); return; }
    let cancelled = false;
    setImageUrl(null);
    setImageError(null);
    getJinnApi()?.chat.readImageResource(image.id).then((url) => {
      if (!cancelled) setImageUrl(url);
    }).catch((error: unknown) => {
      if (!cancelled) setImageError(ipcErrorMessage(error));
    });
    return () => { cancelled = true; };
  }, [image?.id, image?.dataUrl]);

  // Overlay Guard: the native browser view must be covered whenever this dialog is up.
  useOverlayGuard(open);

  const run = (action: Promise<void> | undefined, failure: string): void => {
    void action?.catch((error: unknown) => toast.error(`${failure}${ipcErrorMessage(error)}`));
  };
  // Only what is on screen can be copied: for a long document that is the first part.
  const copyText = (): void => {
    if (state.status !== "ready") return;
    const { text } = state;
    const copied = () =>
      toast.success(
        text.truncated
          ? `已复制前 ${text.text.length.toLocaleString()} 字（全文 ${text.totalChars.toLocaleString()} 字）`
          : "已复制到剪贴板",
      );
    void navigator.clipboard.writeText(text.text).then(
      copied,
      () => toast.error("复制失败：系统未允许访问剪贴板。可以直接选中文本手动复制。"),
    );
  };

  return (
    <Dialog open={open} onOpenChange={(next) => !next && onClose()}>
      <DialogContent className="flex max-h-[85dvh] flex-col overflow-hidden sm:max-w-3xl">
        {resource && (
          <DialogHeader>
            <DialogTitle className="truncate pr-8">{resource.name}</DialogTitle>
            <DialogDescription>{resource.summary ?? resource.mimeType}</DialogDescription>
          </DialogHeader>
        )}
        <DialogBody className="flex-1">
          {resource?.kind === "image" ? (
            <div className="flex items-center justify-center py-2">
              {imageUrl || resource.dataUrl ? (
                <img src={imageUrl ?? resource.dataUrl} alt={resource.name} className="max-h-[68dvh] max-w-full rounded-lg border border-border object-contain" />
              ) : (
                <p className="py-10 text-center text-xs text-muted-foreground">{imageError ?? "正在读取图片…"}</p>
              )}
            </div>
          ) : resource ? (
            <ResourceText state={state} onRetry={retry} />
          ) : null}
        </DialogBody>
        <DialogFooter className="border-t border-border pt-3">
          {file && (
            <>
              <Button size="sm" variant="ghost" disabled={state.status !== "ready"} onClick={copyText}>
                <Copy className="size-3.5" />
                {state.status === "ready" && state.text.truncated ? "复制已显示的部分" : "复制文本"}
              </Button>
              <Button size="sm" variant="ghost" onClick={() => run(getJinnApi()?.chat.revealResource(file.id), "无法在 Finder 中显示：")}>
                <FolderOpen className="size-3.5" />
                在 Finder 中显示
              </Button>
              <Button size="sm" variant="default" onClick={() => run(getJinnApi()?.chat.openResource(file.id), "未能打开：")}>
                <ExternalLink className="size-3.5" />
                用默认应用打开
              </Button>
            </>
          )}
          <Button size="sm" variant="outline" onClick={onClose}>
            关闭
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
