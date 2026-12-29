import { readOoxmlZipEntries } from "./zipReader";
import {
  attrByLocalName,
  descendantElements,
  localNameOf,
  parseXmlDocument,
  resolveOoxmlRelTarget,
  type XmlNode as Node,
} from "./xmlDom";

const MAX_SLIDES = 120;

function parseSlideRelationships(xml: string | undefined): ReadonlyMap<string, string> {
  const map = new Map<string, string>();
  if (!xml) return map;
  const doc = parseXmlDocument(xml);
  for (const rel of descendantElements(doc, "Relationship")) {
    const id = attrByLocalName(rel, "Id");
    const target = attrByLocalName(rel, "Target");
    if (!id || !target) continue;
    const resolved = resolveOoxmlRelTarget("ppt", target);
    if (resolved) map.set(id, resolved);
  }
  return map;
}

function resolveSlidePaths(entries: ReadonlyMap<string, Buffer>): readonly string[] {
  const presXml = entries.get("ppt/presentation.xml")?.toString("utf8");
  const relsXml = entries.get("ppt/_rels/presentation.xml.rels")?.toString("utf8");
  if (presXml && relsXml) {
    const rels = parseSlideRelationships(relsXml);
    const doc = parseXmlDocument(presXml);
    const ordered: string[] = [];
    for (const sldId of descendantElements(doc, "sldId")) {
      const rId = attrByLocalName(sldId, "id");
      const target = rId ? rels.get(rId) : undefined;
      if (target && entries.has(target)) ordered.push(target);
    }
    if (ordered.length > 0) return ordered;
  }

  return Array.from(entries.keys())
    .filter((key) => /^ppt\/slides\/slide\d+\.xml$/i.test(key))
    .sort((a, b) => a.localeCompare(b, undefined, { numeric: true }));
}

function extractParagraphText(pNode: Node): string {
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
      } else if (name === "br") {
        parts.push(" ");
      } else {
        walk(child);
      }
    }
  };
  walk(pNode);
  return parts.join("").replace(/\s+/g, " ").trim();
}

function extractParagraphsFromXml(xml: string): readonly string[] {
  const doc = parseXmlDocument(xml);
  const paragraphs: string[] = [];
  for (const p of descendantElements(doc, "p")) {
    const line = extractParagraphText(p);
    if (line) paragraphs.push(line);
  }
  return paragraphs;
}

/** DOM-backed slide extractor for `.pptx` / `.ppsx` presentations. */
export function extractPptxMarkdown(bytes: Uint8Array, signal?: AbortSignal): string {
  signal?.throwIfAborted();
  const entries = readOoxmlZipEntries(bytes, { signal });
  const slidePaths = resolveSlidePaths(entries);
  if (slidePaths.length === 0) {
    throw new Error("未在 PowerPoint 演示文稿中找到任何幻灯片内容。");
  }

  const sections: string[] = [];
  for (let idx = 0; idx < Math.min(slidePaths.length, MAX_SLIDES); idx += 1) {
    const slidePath = slidePaths[idx]!;
    const xml = entries.get(slidePath)?.toString("utf8");
    if (!xml) continue;
    const lines = extractParagraphsFromXml(xml);
    const body = lines.length > 0 ? lines.map((line) => `- ${line}`).join("\n") : "（本页无可读文字）";
    sections.push(`## 第 ${idx + 1} 页\n\n${body}`);
  }
  if (slidePaths.length > MAX_SLIDES) {
    sections.push(`> [已截断：演示文稿共 ${slidePaths.length} 页，仅展示前 ${MAX_SLIDES} 页]`);
  }
  return sections.join("\n\n").trim();
}
