import { posix } from "node:path";
import { requireRuntimeModule } from "./runtimeModule";

export interface XmlAttr {
  readonly name: string;
  readonly value: string;
}

export interface XmlNamedNodeMap {
  readonly length: number;
  item(index: number): XmlAttr | null;
}

export interface XmlNodeList {
  readonly length: number;
  item(index: number): XmlNode | null;
}

export interface XmlNode {
  readonly nodeType: number;
  readonly nodeName: string;
  readonly localName?: string | null;
  readonly textContent?: string | null;
  readonly childNodes?: XmlNodeList;
}

export interface XmlElement extends XmlNode {
  readonly attributes?: XmlNamedNodeMap;
}

export interface XmlDocument extends XmlNode {
  readonly documentElement: XmlElement | null;
}

interface DomParserCtor {
  new (options?: {
    readonly xmlns?: Readonly<Record<string, string>>;
    readonly onError?: (level: string, msg: unknown) => void;
  }): {
    parseFromString(source: string, mimeType: string): XmlDocument;
  };
}

let cachedDomParser: DomParserCtor | null = null;

function isDomParserModule(value: unknown): value is { readonly DOMParser: DomParserCtor } {
  return (
    typeof value === "object" &&
    value !== null &&
    typeof (value as { DOMParser?: unknown }).DOMParser === "function"
  );
}

function loadDomParser(): DomParserCtor {
  if (cachedDomParser) return cachedDomParser;
  const moduleName = "@xmldom/" + "xmldom";
  const loaded = requireRuntimeModule(moduleName, import.meta.url, isDomParserModule);
  if (loaded) {
    cachedDomParser = loaded.DOMParser;
    return cachedDomParser;
  }
  throw new Error("当前运行环境缺少 XML 解析器（@xmldom/xmldom）。");
}

const ELEMENT_NODE = 1;

/** Fallback namespace bindings so partial/minimal OOXML fixtures missing `xmlns:*` parse cleanly. */
const DEFAULT_OOXML_XMLNS: Readonly<Record<string, string>> = {
  a: "http://schemas.openxmlformats.org/drawingml/2006/main",
  p: "http://schemas.openxmlformats.org/presentationml/2006/main",
  r: "http://schemas.openxmlformats.org/officeDocument/2006/relationships",
  w: "http://schemas.openxmlformats.org/wordprocessingml/2006/main",
  x: "http://schemas.openxmlformats.org/spreadsheetml/2006/main",
  c: "http://schemas.openxmlformats.org/drawingml/2006/chart",
  wp: "http://schemas.openxmlformats.org/drawingml/2006/wordprocessingDrawing",
  pic: "http://schemas.openxmlformats.org/drawingml/2006/picture",
  mc: "http://schemas.openxmlformats.org/markup-compatibility/2006",
  v: "urn:schemas-microsoft-com:vml",
  o: "urn:schemas-microsoft-com:office:office",
  dgm: "http://schemas.openxmlformats.org/drawingml/2006/diagram",
  xml: "http://www.w3.org/XML/1998/namespace",
};

/** Parses XML into a W3C DOM Document without logging recoverable Office XML warnings to stderr. */
export function parseXmlDocument(xml: string): XmlDocument {
  const DOMParser = loadDomParser();
  const parser = new DOMParser({
    xmlns: DEFAULT_OOXML_XMLNS,
    onError: () => {
      // Malformed fragments are tolerated where possible; callers validate required nodes.
    },
  });
  return parser.parseFromString(xml, "text/xml");
}

/** Local element name stripped of any XML namespace prefix (e.g. `w:p` -> `p`, `x:row` -> `row`). */
export function localNameOf(node: XmlNode): string {
  const raw = node.localName || node.nodeName || "";
  const colon = raw.indexOf(":");
  return colon >= 0 ? raw.slice(colon + 1) : raw;
}

/** Returns direct child elements, optionally matching `localName`. */
export function childElements(parent: XmlNode | null | undefined, localName?: string): XmlElement[] {
  if (!parent || !parent.childNodes) return [];
  const out: XmlElement[] = [];
  for (let i = 0; i < parent.childNodes.length; i += 1) {
    const child = parent.childNodes.item(i);
    if (!child || child.nodeType !== ELEMENT_NODE) continue;
    if (!localName || localNameOf(child) === localName) {
      out.push(child as XmlElement);
    }
  }
  return out;
}

/** Depth-first search for descendant elements matching `localName`. */
export function descendantElements(root: XmlNode | null | undefined, localName: string): XmlElement[] {
  if (!root) return [];
  const out: XmlElement[] = [];
  const visit = (node: XmlNode): void => {
    const children = node.childNodes;
    if (!children) return;
    for (let i = 0; i < children.length; i += 1) {
      const child = children.item(i);
      if (!child || child.nodeType !== ELEMENT_NODE) continue;
      if (localNameOf(child) === localName) out.push(child as XmlElement);
      visit(child);
    }
  };
  visit(root);
  return out;
}

/** Finds an attribute on an element by exact name or namespace-stripped local name. */
export function attrByLocalName(el: XmlElement, wanted: string): string | undefined {
  const attrs = el.attributes;
  if (!attrs) return undefined;
  for (let i = 0; i < attrs.length; i += 1) {
    const attr = attrs.item(i);
    if (!attr) continue;
    const rawName = attr.name;
    if (rawName === wanted) return attr.value;
    const colon = rawName.indexOf(":");
    const local = colon >= 0 ? rawName.slice(colon + 1) : rawName;
    if (local === wanted) return attr.value;
  }
  return undefined;
}

/**
 * Resolves an OOXML `.rels` Target relative to its owning part directory (e.g. `xl`, `ppt`),
 * normalizing `./`, `../`, and leading `/` forms safely inside the ZIP archive.
 */
export function resolveOoxmlRelTarget(baseDir: string, rawTarget: string): string | null {
  const trimmed = rawTarget.trim().replace(/\\/g, "/");
  if (!trimmed || /^[a-z]+:/i.test(trimmed)) return null;
  const joined = trimmed.startsWith("/") ? trimmed.slice(1) : posix.join(baseDir, trimmed);
  const normalized = posix.normalize(joined).replace(/^\/+/, "");
  if (!normalized || normalized === "." || normalized.startsWith("../") || normalized === "..") {
    return null;
  }
  return normalized;
}
