import type { ExtensionFactory, ToolInfo } from "@earendil-works/pi-coding-agent";
import { contributePromptSection } from "@shared/hostBridge";

function toolSignatureList(
  allTools: readonly ToolInfo[],
  isAllowed: (name: string) => boolean,
): string[] {
  return allTools
    .filter((tool) => tool.exposure === "deferred" && !isMcpTool(tool) && isAllowed(tool.name))
    .map((tool) => {
      const nsName = tool.namespace?.name?.trim() || "extensions";
      const nsDesc = tool.namespace?.description ? sanitizeInline(tool.namespace.description) : "";
      const aliases = Array.from(tool.namespace?.aliases ?? [])
        .map((alias) => sanitizeInline(alias))
        .filter(Boolean)
        .sort((a, b) => a.localeCompare(b));
      return `${nsName}\u0000${nsDesc}\u0000${aliases.join(",")}\u0000${tool.name}\u0000${summarizeToolDescription(tool.description)}`;
    })
    .sort((a, b) => a.localeCompare(b));
}

interface NamespaceBucket {
  readonly key: string;
  readonly displayName: string;
  readonly description: string;
  readonly aliases: Set<string>;
  readonly tools: Map<string, string>;
}

function isMcpTool(tool: ToolInfo): boolean {
  return tool.name.startsWith("mcp__") || Boolean(tool.namespace?.name.startsWith("mcp__"));
}

function sanitizeInline(text: string): string {
  return text.replace(/\s+/gu, " ").trim();
}

const MAX_DIRECTORY_SUMMARY_CHARS = 115;

/**
 * Extracts a concise single-sentence routing summary for `<available_capabilities>` so deferred
 * tools stay scannable without duplicating multi-paragraph specs into every first turn.
 * Truncates on a clean word/punctuation boundary rather than slicing mid-word.
 */
export function summarizeToolDescription(description: string, maxChars = MAX_DIRECTORY_SUMMARY_CHARS): string {
  const cleaned = sanitizeInline(description);
  if (!cleaned) return "";
  const match = cleaned.match(/^.+?(?:[。！？]|(?<!\be\.g|\bi\.e|\bv\d|\b\d)\.(?=\s|$)|[!?](?=\s|$))/u);
  const firstSentence = (match ? match[0] : cleaned).trim();
  if (firstSentence.length <= maxChars) return firstSentence;
  const budget = Math.max(1, maxChars - 1);
  let cut = firstSentence.slice(0, budget);
  const nextChar = firstSentence[budget] ?? "";
  if (/[A-Za-z0-9_-]/u.test(cut.at(-1) ?? "") && /[A-Za-z0-9_-]/u.test(nextChar)) {
    const lastBreak = cut.search(/[\s,;:(（/][^\s,;:(（/]*$/u);
    if (lastBreak > Math.floor(budget * 0.45)) {
      cut = cut.slice(0, lastBreak);
    }
  }
  cut = cut.replace(/[\s,;:(（/—–-]+$/u, "").trimEnd();
  return `${cut || firstSentence.slice(0, budget).trimEnd()}…`;
}

/**
 * Builds a concise, one-line-per-domain-and-purpose `<available_capabilities>` prompt directory for
 * non-MCP `deferred` tools that are permitted by the session's `toolPolicy`.
 *
 * Intentionally does NOT drop lines once a deferred tool is activated via `tool_search`, so the
 * system prompt prefix stays immutable across turns (preserving prompt KV Cache).
 *
 * MCP servers already have their own `<mcp_servers>` directory from Pi's MCP extension, so they
 * are excluded here to avoid duplication.
 */
export function buildAvailableCapabilitiesSection(
  allTools: readonly ToolInfo[],
  _activeToolNames: ReadonlySet<string>,
  isAllowed: (name: string) => boolean,
): string {
  const buckets = new Map<string, NamespaceBucket>();

  for (const tool of allTools) {
    if (tool.exposure !== "deferred") continue;
    if (isMcpTool(tool)) continue;
    if (!isAllowed(tool.name)) continue;

    const nsName = tool.namespace?.name?.trim() || "extensions";
    // Two providers may share a domain while serving different data or operations.
    const nsDesc = sanitizeInline(tool.namespace?.description ?? "");
    const key = JSON.stringify([nsName, nsDesc]);
    let bucket = buckets.get(key);
    if (!bucket) {
      bucket = {
        key,
        displayName: nsName,
        description: nsDesc,
        aliases: new Set<string>(),
        tools: new Map(),
      };
      buckets.set(key, bucket);
    }

    if (tool.namespace?.aliases) {
      for (const alias of tool.namespace.aliases) {
        const cleaned = sanitizeInline(alias);
        if (cleaned) bucket.aliases.add(cleaned);
      }
    }
    bucket.tools.set(tool.name, summarizeToolDescription(tool.description));
  }

  if (buckets.size === 0) return "";

  const sorted = Array.from(buckets.values()).sort((a, b) => a.key.localeCompare(b.key));
  const lines = sorted.map((bucket) => {
    const toolsSummary = [...bucket.tools].sort(([a], [b]) => a.localeCompare(b)).map(([name, description]) => description ? `${name} — ${description}` : name).join(", ");
    const descPart =
      bucket.description ||
      (bucket.aliases.size > 0 ? Array.from(bucket.aliases).sort().join(" / ") : "扩展工具");
    return `- ${bucket.displayName}（${descPart}）：${toolsSummary}`;
  });

  return [
    "<available_capabilities>",
    "以下为按需工具。用 `tool_search` 按准确名称加载，或按领域、用途检索。以返回的实际工具定义为准。",
    ...lines,
    "</available_capabilities>",
  ].join("\n");
}

/**
 * Pure Extension Factory that contributes `<available_capabilities>` on every `before_agent_start`.
 * Respects `isAllowed` so role, workspace, and allowlist boundaries never leak disallowed tools.
 */
export function createCapabilityDirectoryExtension(
  isAllowed: (name: string) => boolean = () => true,
): ExtensionFactory {
  return (pi) => {
    let lastSignature: string | null = null;
    let lastSection = "";
    pi.on("before_agent_start", (event) => {
      const allTools = pi.getAllTools();
      const activeToolNames = new Set(pi.getActiveTools());
      const signature = toolSignatureList(allTools, isAllowed).join("\n");
      if (lastSignature === signature) {
        contributePromptSection(event, "capabilities", lastSection);
        return undefined;
      }
      const section = buildAvailableCapabilitiesSection(allTools, activeToolNames, isAllowed);
      lastSignature = signature;
      lastSection = section;
      contributePromptSection(event, "capabilities", section);
      return undefined;
    });
  };
}
