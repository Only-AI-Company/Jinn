import type { PhrasingContent, Root, RootContent } from "mdast";
import type { Plugin } from "unified";
import { formatResourceRef, parseResourceRef } from "@shared/resourceRefs";

const TOKEN_AT = /^\{\{([a-z][a-z-]*):([^{}\n]+)\}\}/;

export interface ProtectedCitations {
  /** Markdown with each citation replaced by a placeholder GFM cannot autolink or emphasize. */
  readonly text: string;
  /** Placeholder → canonical `kind:target`, for the remark pass. */
  readonly refs: ReadonlyMap<string, string>;
}

function escapeAttribute(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/"/g, "&quot;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
}

/** Replaces citations in one non-fenced line, leaving inline code spans untouched. */
function protectLine(line: string, refs: Map<string, string>, nonce: string): string {
  let out = "";
  let index = 0;
  while (index < line.length) {
    const token = TOKEN_AT.exec(line.slice(index));
    if (token) {
      const parsed = parseResourceRef(`${token[1]}:${token[2]}`);
      if (parsed) {
        const placeholder = `JINNREF${nonce}${refs.size}X`;
        refs.set(placeholder, formatResourceRef(parsed));
        out += placeholder;
        index += token[0].length;
        continue;
      }
    }
    if (line[index] === "`") {
      let ticks = 0;
      while (line[index + ticks] === "`") ticks += 1;
      const fence = "`".repeat(ticks);
      const close = line.indexOf(fence, index + ticks);
      if (close !== -1) {
        out += line.slice(index, close + ticks);
        index = close + ticks;
        continue;
      }
      out += fence;
      index += ticks;
      continue;
    }
    out += line[index];
    index += 1;
  }
  return out;
}

/**
 * Protects `{{kind:target}}` before Streamdown parses the text. Without this, GFM's autolink rule
 * consumes the `https://…}}` part of a URL citation, so the text-node pass never sees the token.
 * Fenced blocks and inline code are copied verbatim; a citation there stays literal.
 */
export function protectCitationTokens(markdown: string): ProtectedCitations {
  const refs = new Map<string, string>();
  const nonce = Math.random().toString(36).slice(2, 8).toUpperCase();
  const lines = markdown.replace(/\r\n?/g, "\n").split("\n");
  const output: string[] = [];
  let fence: string | null = null;
  let htmlBlock = false;

  for (const line of lines) {
    const opening = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line);
    if (fence) {
      output.push(line);
      if (opening && opening[1]![0] === fence[0] && opening[1]!.length >= fence.length && opening[2]!.trim() === "") {
        fence = null;
      }
      continue;
    }
    if (htmlBlock) {
      output.push(line);
      // CommonMark's HTML blocks end at a blank line; keep their contents literal until then.
      if (line.trim() === "") htmlBlock = false;
      continue;
    }
    if (opening) {
      fence = opening[1]!;
      output.push(line);
      continue;
    }
    if (/^ {0,3}</.test(line)) {
      htmlBlock = true;
      output.push(line);
      continue;
    }
    output.push(protectLine(line, refs, nonce));
  }

  return { text: output.join("\n"), refs };
}

function replacePlaceholders(
  value: string,
  inLink: boolean,
  refs: ReadonlyMap<string, string>,
  pattern: RegExp,
): PhrasingContent[] | null {
  pattern.lastIndex = 0;
  const nodes: PhrasingContent[] = [];
  let last = 0;
  let match: RegExpExecArray | null;
  while ((match = pattern.exec(value)) !== null) {
    const ref = refs.get(match[0]);
    if (!ref) continue;
    if (match.index > last) nodes.push({ type: "text", value: value.slice(last, match.index) });
    nodes.push(
      inLink
        ? // A chip is a button; a button inside a link is invalid and would fire both actions.
          { type: "text", value: `[${ref}]` }
        : { type: "html", value: `<jinn-ref data-ref="${escapeAttribute(ref)}"></jinn-ref>` },
    );
    last = match.index + match[0].length;
  }
  if (last === 0) return null;
  if (last < value.length) nodes.push({ type: "text", value: value.slice(last) });
  return nodes;
}

function restoreLiterals(value: string, refs: ReadonlyMap<string, string>): string {
  let next = value;
  for (const [placeholder, ref] of refs) next = next.split(placeholder).join(`{{${ref}}}`);
  return next;
}

interface ParentNode {
  readonly type: string;
  readonly children: RootContent[];
}

const DANGEROUS_OR_EXTERNAL_SCHEME_RE = /^[a-z][a-z0-9+.-]*:/i;
const ALLOWED_NON_FILE_SCHEME_RE = /^(?:https?|mailto|tel):/i;

function extractLocalFileTargetFromUrl(rawUrl: string): string | null {
  const trimmed = rawUrl.trim();
  if (!trimmed || trimmed.startsWith("#")) return null;
  if (ALLOWED_NON_FILE_SCHEME_RE.test(trimmed)) return null;
  if (/^file:\/\//i.test(trimmed)) {
    const parsed = parseResourceRef(`file:${trimmed}`);
    return parsed ? formatResourceRef(parsed) : null;
  }
  if (/^file:/i.test(trimmed)) {
    const parsed = parseResourceRef(trimmed);
    return parsed ? formatResourceRef(parsed) : null;
  }
  // Reject javascript:, data:, vbscript:, etc. — leave them to rehype-harden.
  if (DANGEROUS_OR_EXTERNAL_SCHEME_RE.test(trimmed)) return null;
  // Relative or home/absolute filesystem path (e.g. `drafts/foo.md`, `./a.ts`, `/Users/...`, `~/...`)
  if (/^(?:~\/|\/|\.\.?\/)/.test(trimmed) || /^[^/\s]+\/[^\s]+$/.test(trimmed) || /^[^\s/]+\.[a-z0-9]{1,10}$/i.test(trimmed)) {
    const parsed = parseResourceRef(`file:${trimmed}`);
    return parsed ? formatResourceRef(parsed) : null;
  }
  return null;
}

function singleCitationInsideLink(
  node: ParentNode,
  refs: ReadonlyMap<string, string>,
): string | null {
  if (node.children.length !== 1) return null;
  const only = node.children[0];
  if (!only || only.type !== "text") return null;
  const key = only.value.trim();
  return refs.get(key) ?? null;
}

function walk(node: ParentNode, inLink: boolean, refs: ReadonlyMap<string, string>, pattern: RegExp | null): void {
  for (let index = 0; index < node.children.length; index += 1) {
    const child = node.children[index]!;
    if (child.type === "link" && !inLink) {
      const linkNode = child as ParentNode & { url: string };
      const restoredUrl = refs.size > 0 ? restoreLiterals(linkNode.url, refs) : linkNode.url;
      // 1. `[{{file:a.md}}](a.md)` or `[{{kind:target}}](non-http)` -> unwrap directly into a clickable chip
      const innerRef = singleCitationInsideLink(linkNode, refs);
      if (innerRef && !ALLOWED_NON_FILE_SCHEME_RE.test(restoredUrl)) {
        node.children.splice(index, 1, {
          type: "html",
          value: `<jinn-ref data-ref="${escapeAttribute(innerRef)}"></jinn-ref>`,
        });
        continue;
      }
      // 2. Standard Markdown local file link `[草稿](drafts/foo.md)` / `[a](file:///...)` -> clickable file chip
      //    instead of letting Streamdown's rehype-harden destroy it into `... [blocked]`.
      const fileRef = extractLocalFileTargetFromUrl(restoredUrl);
      if (fileRef) {
        node.children.splice(index, 1, {
          type: "html",
          value: `<jinn-ref data-ref="${escapeAttribute(fileRef)}"></jinn-ref>`,
        });
        continue;
      }
      linkNode.url = restoredUrl;
      walk(linkNode, true, refs, pattern);
      continue;
    }
    if (child.type === "text") {
      if (!pattern) continue;
      const parts = replacePlaceholders(child.value, inLink, refs, pattern);
      if (!parts) continue;
      node.children.splice(index, 1, ...parts);
      index += parts.length - 1;
      continue;
    }
    if (child.type === "code" || child.type === "inlineCode" || child.type === "html") {
      // A citation that landed in a literal node (indented code, multiline code span, raw HTML)
      // must read as its original token, not as the random placeholder that protected it.
      if (refs.size > 0) child.value = restoreLiterals(child.value, refs);
      continue;
    }
    if ("children" in child) {
      walk(child as ParentNode, inLink || child.type === "link" || child.type === "linkReference", refs, pattern);
    }
  }
}

/**
 * Turns protected `{{kind:target}}` citations AND standard Markdown local-file links into
 * `<jinn-ref>` tags so Streamdown renders clickable in-app chips instead of `rehype-harden`
 * turning local file links into `[blocked]`. Citations inside external http(s) links still
 * degrade to plain `[kind:target]` text so a button never nests inside an anchor.
 */
export function remarkJinnCitations(refs: ReadonlyMap<string, string>): Plugin<[], Root> {
  return () => (tree) => {
    const pattern =
      refs.size > 0
        ? new RegExp([...refs.keys()].sort((left, right) => right.length - left.length).join("|"), "g")
        : null;
    walk(tree as ParentNode, false, refs, pattern);
  };
}
