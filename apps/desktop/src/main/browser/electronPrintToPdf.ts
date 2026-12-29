import type { PrintToPDFOptions } from "electron";

/**
 * Electron's debugger has no `Page.printToPDF`: the page is printed through `webContents.printToPDF()` instead.
 * CDP states paper size and margins as bare inch numbers; Electron takes them as named fields.
 */
export function toElectronPrintOptions(params: Readonly<Record<string, unknown>>): PrintToPDFOptions {
  const number = (key: string): number | undefined => {
    const value = params[key];
    return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : undefined;
  };
  const text = (key: string): string | undefined => (typeof params[key] === "string" ? String(params[key]) : undefined);
  const flag = (key: string): boolean | undefined => (typeof params[key] === "boolean" ? Boolean(params[key]) : undefined);
  const width = number("paperWidth");
  const height = number("paperHeight");
  const margins = { top: number("marginTop"), bottom: number("marginBottom"), left: number("marginLeft"), right: number("marginRight") };
  return {
    landscape: flag("landscape"),
    displayHeaderFooter: flag("displayHeaderFooter"),
    headerTemplate: text("headerTemplate"),
    footerTemplate: text("footerTemplate"),
    printBackground: flag("printBackground"),
    scale: number("scale"),
    pageRanges: text("pageRanges"),
    preferCSSPageSize: flag("preferCSSPageSize"),
    generateTaggedPDF: flag("generateTaggedPDF"),
    generateDocumentOutline: flag("generateDocumentOutline"),
    // Whatever was not given keeps the values CDP documents (Letter, 0.4in on every side).
    ...(width === undefined && height === undefined ? {} : { pageSize: { width: width ?? 8.5, height: height ?? 11 } }),
    ...(Object.values(margins).every((value) => value === undefined)
      ? {}
      : { margins: { top: margins.top ?? 0.4, bottom: margins.bottom ?? 0.4, left: margins.left ?? 0.4, right: margins.right ?? 0.4 } }),
  };
}

const READ_CHUNK_BYTES = 1024 * 1024;

/**
 * Byte streams made by the relay itself (the PDF of a page). A CDP client drains such a stream with `IO.read`
 * until `eof`, then releases it with `IO.close`; Electron's debugger has no `IO` domain, so the bytes stay here.
 */
export class RelayByteStreams {
  private readonly streams = new Map<string, { readonly data: Buffer; offset: number }>();
  private seq = 0;

  put(data: Buffer): string {
    const handle = `jinn-stream-${++this.seq}`;
    this.streams.set(handle, { data, offset: 0 });
    return handle;
  }

  read(handle: unknown): Record<string, unknown> {
    const stream = this.streams.get(String(handle ?? ""));
    if (!stream) throw new Error(`No such stream: ${String(handle)}`);
    const end = Math.min(stream.data.length, stream.offset + READ_CHUNK_BYTES);
    const chunk = stream.data.subarray(stream.offset, end);
    stream.offset = end;
    return { data: chunk.toString("base64"), base64Encoded: true, eof: end >= stream.data.length };
  }

  close(handle: unknown): void {
    this.streams.delete(String(handle ?? ""));
  }

  dispose(): void {
    this.streams.clear();
  }
}
