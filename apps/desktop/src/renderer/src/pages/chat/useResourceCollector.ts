import { useState } from "react";
import { fileResource, imageResource } from "@shared/chatResource";
import { toast } from "sonner";
import { getJinnApi } from "@/lib/bridge";
import { useAppStore } from "@/store/useAppStore";

const MAX_IMAGE_BYTES = 5 * 1024 * 1024;
const MAX_FILE_BYTES = 15 * 1024 * 1024;

export interface ResourceCollector {
  /** True while at least one picked file is being read or parsed. */
  readonly staging: boolean;
  /** Turns picked or pasted files into draft resources of the given thread. */
  collectFiles(threadId: string, files: FileList | readonly File[]): void;
}

function readAsBase64(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(typeof reader.result === "string" ? (reader.result.split(",")[1] ?? "") : "");
    reader.onerror = () => reject(reader.error ?? new Error("read failed"));
    reader.readAsDataURL(file);
  });
}

function ipcErrorMessage(error: unknown): string {
  const raw = error instanceof Error ? error.message : String(error);
  return raw.replace(/^Error invoking remote method '[^']*':\s*(?:Error:\s*)?/, "");
}

/**
 * File intake for the composer. A pasted image becomes a resource directly; a document is parsed by
 * the main process first (so the model can read it) and comes back as an opaque handle. Either way the
 * result lands in that thread's draft, even if the user switches threads while a large file parses.
 */
export function useResourceCollector(): ResourceCollector {
  const addDraftResource = useAppStore((s) => s.addDraftResource);
  const [pending, setPending] = useState(0);

  const collectFiles = (threadId: string, files: FileList | readonly File[]): void => {
    for (const file of Array.from(files)) {
      const isImage = file.type.startsWith("image/");
      const limit = isImage ? MAX_IMAGE_BYTES : MAX_FILE_BYTES;
      if (file.size > limit) {
        toast.error(
          isImage
            ? `图片 ${file.name} 超过 5MB，请压缩后再发；其余内容不受影响。`
            : `文件 ${file.name} 超过 15MB，建议绑定所在目录后按需读取。`,
        );
        continue;
      }
      setPending((count) => count + 1);
      void (isImage ? addImage(threadId, file) : addDocument(threadId, file))
        .catch((error: unknown) => toast.error(ipcErrorMessage(error)))
        .finally(() => setPending((count) => count - 1));
    }
  };

  const addImage = async (threadId: string, file: File): Promise<void> => {
    const dataBase64 = await readAsBase64(file);
    if (!dataBase64) throw new Error(`图片 ${file.name} 读取失败，请重试。`);
    const api = getJinnApi();
    if (!api) throw new Error("附件存储服务暂不可用，请重启应用后重试。");
    const staged = await api.chat.stageAttachment({
      fileName: file.name,
      mimeType: file.type || "image/png",
      dataBase64,
    });
    addDraftResource(threadId, imageResource(staged));
  };

  const addDocument = async (threadId: string, file: File): Promise<void> => {
    const api = getJinnApi();
    if (!api) throw new Error("附件解析服务暂不可用，请重启应用后重试。");
    const dataBase64 = await readAsBase64(file);
    if (!dataBase64) throw new Error(`文件 ${file.name} 读取失败，请重试。`);
    const staged = await api.chat.stageAttachment({
      fileName: file.name,
      mimeType: file.type || "application/octet-stream",
      dataBase64,
    });
    addDraftResource(threadId, fileResource(staged));
  };

  return { staging: pending > 0, collectFiles };
}
