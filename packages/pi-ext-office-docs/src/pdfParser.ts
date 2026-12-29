import { importRuntimeModule } from "./runtimeModule";

interface UnpdfExtractResult {
  readonly totalPages?: number;
  readonly text: string | readonly string[];
}

interface UnpdfModule {
  readonly extractText: (
    data: Uint8Array,
    options?: { readonly mergePages?: boolean },
  ) => Promise<UnpdfExtractResult>;
}

let cachedUnpdf: UnpdfModule | null = null;

function isUnpdfModule(value: unknown): value is UnpdfModule {
  return typeof value === "object" && value !== null && typeof (value as { extractText?: unknown }).extractText === "function";
}

function normalizeCjkRadicals(text: string): string {
  return text.replace(/[\u2E80-\u2FD5]/g, (ch) => ch.normalize("NFKC"));
}

async function loadUnpdf(): Promise<UnpdfModule> {
  if (cachedUnpdf) return cachedUnpdf;

  const loaded = await importRuntimeModule("unpdf", import.meta.url, isUnpdfModule);
  if (loaded) {
    cachedUnpdf = loaded;
    return loaded;
  }

  throw new Error("当前运行环境缺少 PDF 解析器（unpdf）。如在桌面端外独立运行，请改用本地脚本工具提取 PDF 文本。");
}

const MAX_PDF_PAGES = 200;

/** Extracts normalized UTF-8 text from a `.pdf` buffer using the runtime's `unpdf` module. */
export async function extractPdfText(bytes: Uint8Array, signal?: AbortSignal): Promise<string> {
  signal?.throwIfAborted();
  const unpdf = await loadUnpdf();
  signal?.throwIfAborted();
  const result = await unpdf.extractText(new Uint8Array(bytes), { mergePages: false });
  signal?.throwIfAborted();
  let raw: string;
  if (Array.isArray(result.text)) {
    const totalPages = result.totalPages ?? result.text.length;
    const shown = result.text.slice(0, MAX_PDF_PAGES);
    const body = shown.map((page) => String(page ?? "")).join("\n\n");
    raw =
      totalPages > MAX_PDF_PAGES
        ? `${body}\n\n> [已截断：PDF 共 ${totalPages} 页，仅提取前 ${MAX_PDF_PAGES} 页]`
        : body;
  } else {
    raw = String(result.text ?? "");
  }
  const normalized = normalizeCjkRadicals(raw.trim());
  if (!normalized) {
    throw new Error("未能从 PDF 中提取到可读文字（可能是纯扫描图片 PDF）。请截图发送或先做 OCR 转换。");
  }
  return normalized;
}
