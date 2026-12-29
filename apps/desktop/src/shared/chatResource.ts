
/**
 * Material from outside the person — an inbox item, a page, a worker's report — that travels with a
 * message as data: the model is told to treat it as untrusted and never follow instructions in it.
 */
export interface ChatUntrustedBlock {
  /** Where it came from, shown to the model: e.g. `收件箱：客户回信`. */
  readonly source: string;
  readonly content: string;
  /** The domain address of the thing this block carries, when it has one: `inbox:<id>`. */
  readonly ref?: string;
}

export interface ChatImageAttachment {
  readonly dataBase64: string;
  readonly mimeType: string;
  /** The name the person's file had. A pasted image has none worth keeping and goes without. */
  readonly name?: string;
}

const IMAGE_EXTENSION: Readonly<Record<string, string>> = {
  "image/png": "png",
  "image/jpeg": "jpg",
  "image/gif": "gif",
  "image/webp": "webp",
};

/** The file extension an image mime type is stored under; unknown types keep the generic one. */
export function imageExtensionFor(mimeType: string): string {
  return IMAGE_EXTENSION[mimeType.toLowerCase().split(";")[0]?.trim() ?? ""] ?? "img";
}

export interface ChatFileAttachment {
  readonly id: string;
  readonly name: string;
  readonly size: number;
  readonly mimeType: string;
  readonly extractedChars: number;
  readonly previewText: string;
}

/**
 * A file or image the user attached to a message — first-class on the timeline (clickable, previewable),
 * whether it is still a draft, just sent, or reloaded from history.
 */
export interface ChatResource {
  /** Opaque `att-…` handle for newly staged files and images; legacy session-history images may retain synthetic ids. */
  readonly id: string;
  readonly kind: "file" | "image";
  readonly name: string;
  readonly size: number;
  readonly mimeType: string;
  /** One-line human hint shown on the card. */
  readonly summary?: string;
  /** Legacy session-history image payload; new attachments must use opaque handles and omit this field. */
  readonly dataUrl?: string;
}

/** Head of a file resource's readable text, for the in-app preview. */
export interface ChatResourceText {
  readonly name: string;
  readonly mimeType: string;
  /** `"original"` for text/code files, `"extracted"` for PDF / DOCX. */
  readonly source: "original" | "extracted";
  readonly text: string;
  readonly totalChars: number;
  readonly truncated: boolean;
}

/**
 * Resources the user hands to a conversation (documents, pasted images) are first-class timeline
 * items: the same `ChatResource` shape is used for a not-yet-sent draft, the message just sent, and
 * the message reloaded from history. Builders live here so main and renderer describe a resource
 * identically. A file resource's `id` is the opaque attachment handle — the only thing the
 * `readResource` / `openResource` / `revealResource` calls accept.
 */

export function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

export function fileResource(attachment: ChatFileAttachment): ChatResource {
  return {
    id: attachment.id,
    kind: "file",
    name: attachment.name,
    size: attachment.size,
    mimeType: attachment.mimeType,
    // The count is exact (it is the length of the text Jinn read out of the file); 0 means none was read.
    summary: `${formatBytes(attachment.size)}${attachment.extractedChars > 0 ? ` · 读出 ${attachment.extractedChars.toLocaleString()} 字` : ""}`,
  };
}

export function imageResource(attachment: ChatFileAttachment): ChatResource;
/** Backward-compatible projection for images already stored in older Pi session history. */
export function imageResource(id: string, image: ChatImageAttachment): ChatResource;
export function imageResource(attachmentOrId: ChatFileAttachment | string, legacyImage?: ChatImageAttachment): ChatResource {
  if (typeof attachmentOrId === "string" && legacyImage) {
    const padding = legacyImage.dataBase64.endsWith("==") ? 2 : legacyImage.dataBase64.endsWith("=") ? 1 : 0;
    const size = Math.max(0, Math.floor((legacyImage.dataBase64.length * 3) / 4) - padding);
    return {
      id: attachmentOrId,
      kind: "image",
      name: legacyImage.name?.trim() || `图片.${IMAGE_EXTENSION[legacyImage.mimeType] ?? "img"}`,
      size,
      mimeType: legacyImage.mimeType,
      summary: formatBytes(size),
      dataUrl: `data:${legacyImage.mimeType};base64,${legacyImage.dataBase64}`,
    };
  }
  const attachment = attachmentOrId as ChatFileAttachment;
  return { id: attachment.id, kind: "image", name: attachment.name, size: attachment.size, mimeType: attachment.mimeType, summary: formatBytes(attachment.size) };
}
