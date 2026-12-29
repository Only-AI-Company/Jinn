const RESOURCE_PAIR = /\[\s*([a-z][a-z-]*):([^\]\n|｜]+)[|｜]([^\]\n]*)\s*\]/gu;
const RESOURCE_RAW = /\{\{\s*([a-z][a-z-]*):([^{}\n]+?)\s*\}\}/gu;

function humanizeCitation(kind: string, target: string): string {
  const clean = target.trim().split(/[|｜]/)[0]?.trim() ?? target.trim();
  if (kind === "file") return clean.split("/").filter(Boolean).pop() ?? clean;
  if (kind === "url") {
    try {
      return new URL(clean).hostname.replace(/^www\./u, "") || clean;
    } catch {
      return clean;
    }
  }
  return clean;
}

/**
 * Converts assistant Markdown (including Jinn `{{kind:target}}` citations) into clean plain text
 * suitable for pasting directly into WeChat, email, or web forms without raw formatting symbols.
 */
export function markdownToPlainText(markdown: string): string {
  return markdown
    .replace(/\r\n/gu, "\n")
    .replace(/```[a-zA-Z0-9_-]*[ \t]*\n([\s\S]*?)```/gu, (_m, code: string) => code.trimEnd())
    .replace(/!\[([^\]]*)\]\([^)]+\)/gu, "$1")
    .replace(/\[([^\]]+)\]\(([^)]+)\)/gu, "$1")
    .replace(RESOURCE_PAIR, (_m, kind: string, target: string, label: string) =>
      label.trim() ? label.trim() : humanizeCitation(kind, target),
    )
    .replace(RESOURCE_RAW, (_m, kind: string, target: string) => humanizeCitation(kind, target))
    .replace(/^[ \t]{0,3}#{1,6}[ \t]+/gmu, "")
    .replace(/^[ \t]*>[ \t]?/gmu, "")
    .replace(/^[ \t]*[-*_]{3,}[ \t]*$/gmu, "")
    .replace(/(\*\*|__)(.*?)\1/gu, "$2")
    .replace(/~~(.*?)~~/gu, "$1")
    .replace(/`([^`\n]+)`/gu, "$1")
    .replace(/(^|[^\w*])\*([^*\n]+)\*(?=[^\w*]|$)/gu, "$1$2")
    .replace(/\n{3,}/gu, "\n\n")
    .trim();
}
