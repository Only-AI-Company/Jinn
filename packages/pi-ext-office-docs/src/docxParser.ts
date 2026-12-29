import { readOoxmlZipEntries } from "./zipReader";
import {
  attrByLocalName,
  childElements,
  descendantElements,
  localNameOf,
  parseXmlDocument,
  type XmlElement as Element,
  type XmlNode as Node,
} from "./xmlDom";

const MAX_BLOCKS = 2_000;

function extractRunsText(container: Node): string {
  const parts: string[] = [];
  const walk = (node: Node): void => {
    const children = node.childNodes;
    if (!children) return;
    for (let i = 0; i < children.length; i += 1) {
      const child = children.item(i);
      if (!child || child.nodeType !== 1) continue;
      const name = localNameOf(child);
      if (name === "t") {
        parts.push(child.textContent ?? "");
      } else if (name === "tab") {
        parts.push("\t");
      } else if (name === "br" || name === "cr") {
        parts.push("\n");
      } else if (name === "tbl" || name === "instrText" || name === "delText") {
        // Never duplicate nested tables or deleted/field-instruction text inside paragraph runs.
        continue;
      } else {
        walk(child);
      }
    }
  };
  walk(container);
  return parts
    .join("")
    .replace(/[ \t]+\n/g, "\n")
    .replace(/\n[ \t]+/g, "\n")
    .replace(/[ \t]{2,}/g, " ")
    .trim();
}

function headingLevelOf(paragraph: Element): number {
  const pPr = childElements(paragraph, "pPr")[0];
  if (!pPr) return 0;
  const pStyle = childElements(pPr, "pStyle")[0];
  const styleVal = pStyle ? attrByLocalName(pStyle, "val") : undefined;
  if (!styleVal) return 0;
  const match = styleVal.match(/^(?:heading|标题|title)\s*([1-6])?$/i);
  if (!match) return 0;
  if (/^title$/i.test(styleVal)) return 1;
  const level = Number.parseInt(match[1] ?? "1", 10);
  return Number.isFinite(level) && level >= 1 && level <= 6 ? level : 0;
}

function isListParagraph(paragraph: Element): boolean {
  const pPr = childElements(paragraph, "pPr")[0];
  return Boolean(pPr && childElements(pPr, "numPr").length > 0);
}

function renderParagraph(paragraph: Element): string {
  const text = extractRunsText(paragraph);
  if (!text) return "";
  const heading = headingLevelOf(paragraph);
  if (heading > 0) {
    return `${"#".repeat(heading)} ${text.replace(/\n+/g, " ")}`;
  }
  if (isListParagraph(paragraph)) {
    return `- ${text.replace(/\n+/g, " ")}`;
  }
  return text;
}

function escapeMarkdownCell(value: string): string {
  return value.replace(/\|/g, "\\|").replace(/\r?\n/g, " ").trim();
}

function renderCellText(cell: Element): string {
  const fragments: string[] = [];
  for (const child of childElements(cell)) {
    const name = localNameOf(child);
    if (name === "p") {
      const text = extractRunsText(child);
      if (text) fragments.push(text);
    } else if (name === "tbl") {
      // Flatten nested tables cleanly into semicolon-separated row snippets inside the parent cell.
      const nestedRows: string[] = [];
      for (const tr of childElements(child, "tr")) {
        const vals = childElements(tr, "tc")
          .map((tc) => renderCellText(tc))
          .filter(Boolean);
        if (vals.length > 0) nestedRows.push(vals.join(" / "));
      }
      if (nestedRows.length > 0) fragments.push(nestedRows.join("; "));
    } else if (name === "sdt") {
      const content = childElements(child, "sdtContent")[0];
      if (content) {
        const inner = renderCellText(content);
        if (inner) fragments.push(inner);
      }
    }
  }
  return fragments.join(" ");
}

function renderTable(table: Element): string {
  const rows: string[][] = [];
  for (const row of childElements(table, "tr")) {
    const cells = childElements(row, "tc").map((cell) => escapeMarkdownCell(renderCellText(cell)));
    if (cells.some((cell) => cell.length > 0)) {
      rows.push(cells);
    }
  }
  if (rows.length === 0) return "";
  const width = Math.max(...rows.map((r) => r.length));
  const normalize = (row: readonly string[]): string[] =>
    Array.from({ length: width }, (_, idx) => row[idx] ?? "");

  const header = normalize(rows[0]!);
  const lines = [
    `| ${header.join(" | ")} |`,
    `| ${header.map(() => "---").join(" | ")} |`,
    ...rows.slice(1).map((row) => `| ${normalize(row).join(" | ")} |`),
  ];
  return lines.join("\n");
}

function collectBodyBlocks(container: Element, blocks: string[], limit: number): boolean {
  for (const child of childElements(container)) {
    if (blocks.length >= limit) return true;
    const name = localNameOf(child);
    if (name === "p") {
      const rendered = renderParagraph(child);
      if (rendered) blocks.push(rendered);
    } else if (name === "tbl") {
      const rendered = renderTable(child);
      if (rendered) blocks.push(rendered);
    } else if (name === "sdt") {
      const content = childElements(child, "sdtContent")[0];
      if (content && collectBodyBlocks(content, blocks, limit)) return true;
    }
  }
  return false;
}

/**
 * DOM-backed OOXML Word (`.docx`) extractor built on `@xmldom/xmldom` + `readOoxmlZipEntries`.
 * Handles self-closing `<w:p/>`, nested `<w:tbl>`, headings, lists, and Structured Document Tags.
 */
export function extractDocxMarkdown(bytes: Uint8Array, signal?: AbortSignal): string {
  signal?.throwIfAborted();
  const entries = readOoxmlZipEntries(bytes, { signal });
  const docXml = entries.get("word/document.xml")?.toString("utf8");
  if (!docXml) {
    throw new Error("未在 Word 文档中找到正文数据（word/document.xml）。");
  }

  const doc = parseXmlDocument(docXml);
  const body = descendantElements(doc, "body")[0] ?? doc.documentElement;
  if (!body) {
    throw new Error("Word 文档 XML 结构无效，无法解析。");
  }

  const blocks: string[] = [];
  const truncated = collectBodyBlocks(body, blocks, MAX_BLOCKS);

  if (blocks.length === 0) {
    throw new Error("未从 Word 文档中提取到可读文字。");
  }
  if (truncated) {
    blocks.push(`> [已截断：文档段落过多，仅提取前 ${MAX_BLOCKS} 个区块]`);
  }
  return blocks.join("\n\n").trim();
}
