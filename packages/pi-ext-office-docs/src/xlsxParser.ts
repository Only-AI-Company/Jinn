import { readOoxmlZipEntries } from "./zipReader";
import {
  attrByLocalName,
  childElements,
  descendantElements,
  parseXmlDocument,
  resolveOoxmlRelTarget,
  type XmlElement as Element,
} from "./xmlDom";

const MAX_SHEETS = 20;
const MAX_ROWS_PER_SHEET = 400;
const MAX_COLS_PER_ROW = 40;

function columnLettersToIndex(letters: string): number {
  let index = 0;
  for (let i = 0; i < letters.length; i += 1) {
    const code = letters.charCodeAt(i) - 64;
    if (code < 1 || code > 26) return -1;
    index = index * 26 + code;
  }
  return index - 1;
}

function parseSharedStrings(xml: string | undefined): readonly string[] {
  if (!xml) return [];
  const doc = parseXmlDocument(xml);
  const strings: string[] = [];
  for (const si of descendantElements(doc, "si")) {
    const parts = descendantElements(si, "t").map((t) => t.textContent ?? "");
    strings.push(parts.join(""));
  }
  return strings;
}

function parseRelationships(xml: string | undefined): ReadonlyMap<string, string> {
  const map = new Map<string, string>();
  if (!xml) return map;
  const doc = parseXmlDocument(xml);
  for (const rel of descendantElements(doc, "Relationship")) {
    const id = attrByLocalName(rel, "Id");
    const target = attrByLocalName(rel, "Target");
    if (!id || !target) continue;
    const resolved = resolveOoxmlRelTarget("xl", target);
    if (resolved) map.set(id, resolved);
  }
  return map;
}

interface SheetDescriptor {
  readonly name: string;
  readonly path: string;
}

function resolveWorkbookSheets(entries: ReadonlyMap<string, Buffer>): readonly SheetDescriptor[] {
  const wbXml = entries.get("xl/workbook.xml")?.toString("utf8");
  const relsXml = entries.get("xl/_rels/workbook.xml.rels")?.toString("utf8");
  if (wbXml) {
    const rels = parseRelationships(relsXml);
    const doc = parseXmlDocument(wbXml);
    const sheets: SheetDescriptor[] = [];
    for (const sheetEl of descendantElements(doc, "sheet")) {
      const rawName = attrByLocalName(sheetEl, "name");
      const rId = attrByLocalName(sheetEl, "id");
      const target = rId ? rels.get(rId) : undefined;
      if (rawName && target && entries.has(target)) {
        sheets.push({ name: rawName, path: target });
      }
    }
    if (sheets.length > 0) return sheets;
  }

  return Array.from(entries.keys())
    .filter((key) => /^xl\/worksheets\/sheet\d+\.xml$/i.test(key))
    .sort((a, b) => a.localeCompare(b, undefined, { numeric: true }))
    .map((path, idx) => ({ name: `Sheet${idx + 1}`, path }));
}

function extractCellText(cell: Element, sharedStrings: readonly string[]): string {
  const type = attrByLocalName(cell, "t") ?? "n";
  if (type === "inlineStr") {
    return descendantElements(cell, "t")
      .map((t) => t.textContent ?? "")
      .join("");
  }
  const vEl = childElements(cell, "v")[0];
  if (!vEl) return "";
  const value = (vEl.textContent ?? "").trim();
  if (type === "s") {
    const idx = Number.parseInt(value, 10);
    return Number.isFinite(idx) && idx >= 0 && idx < sharedStrings.length ? sharedStrings[idx]! : "";
  }
  if (type === "b") {
    return value === "1" ? "TRUE" : "FALSE";
  }
  return value;
}

function escapeMarkdownCell(value: string): string {
  return value.replace(/\r?\n/g, " ").replace(/\|/g, "\\|").trim();
}

function renderSheetMarkdown(xml: string, sharedStrings: readonly string[]): { readonly text: string; readonly truncated: boolean } {
  const doc = parseXmlDocument(xml);
  const sheetData = descendantElements(doc, "sheetData")[0];
  const rowEls = sheetData ? childElements(sheetData, "row") : descendantElements(doc, "row");

  const rows: string[][] = [];
  let maxCols = 0;
  let totalRows = 0;
  let truncated = false;

  for (const rowEl of rowEls) {
    totalRows += 1;
    if (rows.length >= MAX_ROWS_PER_SHEET) {
      truncated = true;
      continue;
    }
    const cells: string[] = [];
    for (const cellEl of childElements(rowEl, "c")) {
      const refAttr = attrByLocalName(cellEl, "r");
      const refLetters = refAttr ? /^([A-Z]+)\d+$/i.exec(refAttr)?.[1] : undefined;
      const colIdx = refLetters ? columnLettersToIndex(refLetters.toUpperCase()) : cells.length;
      if (colIdx < 0 || colIdx >= MAX_COLS_PER_ROW) {
        if (colIdx >= MAX_COLS_PER_ROW) truncated = true;
        continue;
      }
      while (cells.length <= colIdx) cells.push("");
      cells[colIdx] = escapeMarkdownCell(extractCellText(cellEl, sharedStrings));
    }
    if (cells.some((c) => c.length > 0)) {
      rows.push(cells);
      if (cells.length > maxCols) maxCols = cells.length;
    }
  }

  if (rows.length === 0 || maxCols === 0) {
    return { text: "（空工作表）", truncated: false };
  }

  const normalizeRow = (row: readonly string[]): string => {
    const padded = Array.from({ length: maxCols }, (_, idx) => row[idx] ?? "");
    return `| ${padded.join(" | ")} |`;
  };

  const lines: string[] = [
    normalizeRow(rows[0]!),
    `| ${Array.from({ length: maxCols }, () => "---").join(" | ")} |`,
    ...rows.slice(1).map(normalizeRow),
  ];
  if (truncated) {
    lines.push("", `> [已截断：原表共 ${totalRows} 行，仅展示前 ${MAX_ROWS_PER_SHEET} 行 / 前 ${MAX_COLS_PER_ROW} 列]`);
  }
  return { text: lines.join("\n"), truncated };
}

/** DOM-backed extractor for `.xlsx` / `.xlsm` workbooks (supports namespace prefixes, self-closing rows, and relative `.rels`). */
export function extractXlsxMarkdown(bytes: Uint8Array, signal?: AbortSignal): string {
  signal?.throwIfAborted();
  const entries = readOoxmlZipEntries(bytes, { signal });
  const sharedStrings = parseSharedStrings(entries.get("xl/sharedStrings.xml")?.toString("utf8"));
  const sheets = resolveWorkbookSheets(entries);
  if (sheets.length === 0) {
    throw new Error("未在 Excel 工作簿中找到任何可读取的工作表。");
  }

  const sections: string[] = [];
  for (const sheet of sheets.slice(0, MAX_SHEETS)) {
    const xml = entries.get(sheet.path)?.toString("utf8");
    if (!xml) continue;
    const rendered = renderSheetMarkdown(xml, sharedStrings);
    sections.push(`## 工作表：${sheet.name}\n\n${rendered.text}`);
  }
  if (sheets.length > MAX_SHEETS) {
    sections.push(`> [已截断：工作簿共 ${sheets.length} 个工作表，仅展示前 ${MAX_SHEETS} 个]`);
  }
  return sections.join("\n\n").trim();
}
