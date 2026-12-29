import { createHash } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { BlobSpillResult } from "@shared/hostBridge";
import { redactLikelySecrets } from "./redaction";

export class BlobStore {
  constructor(
    private readonly blobsDir: string,
    private readonly redact: (text: string, scopeId?: string) => string = text => redactLikelySecrets(text),
  ) {}

  private currentMonthDir(): string {
    const now = new Date();
    const ym = `${now.getUTCFullYear()}-${String(now.getUTCMonth() + 1).padStart(2, "0")}`;
    const dir = join(this.blobsDir, ym);
    mkdirSync(dir, { recursive: true });
    return dir;
  }

  /** Bytes a package took from outside — an attachment, a download — kept for the person to open, not for the conversation. */
  saveBytes(label: string, bytes: Uint8Array, fileExtension?: string): BlobSpillResult {
    const safeLabel = label.replace(/[^a-zA-Z0-9_-]/g, "_").slice(0, 80) || "file";
    const safeExt = (fileExtension ?? "").replace(/[^a-zA-Z0-9]/g, "").slice(0, 10);
    const buffer = Buffer.from(bytes);
    const hash = createHash("sha256").update(buffer).digest("hex").slice(0, 12);
    const filePath = join(this.currentMonthDir(), `${safeLabel}-${hash}${safeExt ? `.${safeExt}` : ""}`);
    writeFileSync(filePath, buffer, { mode: 0o600 });
    return { blobPath: filePath, totalBytes: buffer.byteLength };
  }

  spillLargeOutput(label: string, content: string, scopeId?: string): BlobSpillResult {
    const { blobPath, totalBytes } = this.spillText(label, content, scopeId);
    return { blobPath, totalBytes };
  }

  spillText(label: string, content: string, scopeId?: string): BlobSpillResult & { readonly text: string } {
    const safeLabel = label.replace(/[^a-zA-Z0-9_-]/g, "_").slice(0, 40) || "tool";
    // Browser receipts can spill before Pi's tool_result hook sees the text.
    const text = this.redact(content, scopeId);
    const buffer = Buffer.from(text, "utf8");
    const hash = createHash("sha256").update(buffer).digest("hex").slice(0, 16);
    const filePath = join(this.currentMonthDir(), `${safeLabel}-${hash}.txt`);
    writeFileSync(filePath, buffer, { mode: 0o600 });
    return { blobPath: filePath, totalBytes: buffer.byteLength, text };
  }
}
