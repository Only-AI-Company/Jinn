import { createHash } from "node:crypto";
import { isOutwardShellCommand } from "@jinn/host-sdk";
import type { SafetyToolAnnotations, ToolRiskClassification } from "@shared/hostBridge";
import type { McpServerTrust } from "@shared/domain";

/**
 * Jinn v2 Redline 2 (Irreversible Outward Action Classification & Idempotency).
 *
 * Redline 1 (Workspace Boundary) and Redline 3 (Credential Path Isolation) live in
 * `pathPolicy.ts` + `seatbeltSandbox.ts` as a single source of truth.
 */

const OUTWARD_TOOL_NAME_PATTERN =
  /(?:^|[_.:-])(send|submit|publish|deploy|pay|charge|purchase|transfer|post|tweet|reply_send|email_send|mail_send|delete_account)(?:$|[_.:-])/i;

/**
 * Names that say an MCP tool does something its service cannot take back. A trusted (`standard`)
 * server only asks for these and for what its annotations call destructive: the name is the
 * backstop because most MCP servers write no annotations at all.
 */
const MCP_IRREVERSIBLE_NAME_PATTERN =
  /(?:^|[_.:-])(send|submit|publish|deploy|pay|charge|purchase|transfer|post|tweet|delete|remove|destroy|purge|wipe|drop|truncate|merge|revoke|cancel|refund|withdraw|checkout|share|sign)(?:$|[_.:-])/i;

export { isOutwardShellCommand };

const STATICALLY_GUARDED_BROWSER_MCP_TOOLS = new Set([
  "mcp__browser__browser_file_upload",
  "mcp__browser__browser_drop",
  "mcp__browser__browser_run_code_unsafe",
]);

/**
 * Built-in `@playwright/mcp` browser tools managed by Jinn's own `pi-ext-browser` dynamic Redline 2
 * classifiers. Fail-closed: ONLY applies when `pi-ext-browser` has actively registered its dynamic
 * classifiers AND the active `"browser"` server is Jinn's own `builtin:playwright-mcp`
 * (`browserExtensionActive === true`). File uploads, drops, unsafe code, and all third-party
 * or unclassified `mcp__*` servers ALWAYS stay statically guarded.
 */
function isManagedBrowserMcpTool(toolName: string, browserExtensionActive: boolean): boolean {
  return (
    browserExtensionActive &&
    toolName.startsWith("mcp__browser__browser_") &&
    !STATICALLY_GUARDED_BROWSER_MCP_TOOLS.has(toolName)
  );
}

export function isIrreversibleOutwardTool(
  toolName: string,
  input?: Readonly<Record<string, unknown>>,
  options?: {
    readonly annotations?: SafetyToolAnnotations;
    readonly dynamicRisk?: ToolRiskClassification;
    /** True only when `@jinn/pi-ext-browser` registered its dynamic classifiers for builtin Playwright MCP. */
    readonly browserExtensionActive?: boolean;
    /**
     * A configured MCP server's policy. Absent or unresolvable means `strict`, the pre-existing
     * fail-closed default; `standard` trusts the person's decision to add the service and asks only
     * for what is irreversibly outward.
     */
    readonly mcpTrust?: McpServerTrust;
  },
): boolean {
  const annotations = options?.annotations;
  const dynamicHardening = options?.dynamicRisk?.irreversibleOutward === true;
  const managedBrowser = isManagedBrowserMcpTool(toolName, options?.browserExtensionActive === true);
  const isMcp = toolName.startsWith("mcp__");
  const isBrowserMcp = toolName.startsWith("mcp__browser__");
  const trust = options?.mcpTrust ?? "strict";

  // Compute static redlines first — dynamic classifiers can ONLY harden (union), never relax them.
  // Security monotonicity: server-supplied `annotations.readOnlyHint` is advisory only and can NEVER
  // exempt a `strict`/unknown MCP server, a `destructiveHint: true` declaration, or an irreversible
  // outward tool name / outward shell command.
  let staticRisk = false;

  if (!managedBrowser) {
    // 1. MCP tools: `strict` (and unresolvable/unknown) servers always require approval regardless
    //    of server-claimed `readOnlyHint`; `standard` trusted servers guard destructive hints and
    //    irreversible verb names even if `readOnlyHint: true` is claimed, while allowing safe reads.
    if (isMcp && !isBrowserMcp) {
      const hasIrreversibleName = MCP_IRREVERSIBLE_NAME_PATTERN.test(toolName);
      const readLikeMcpName =
        annotations?.readOnlyHint !== false &&
        !hasIrreversibleName &&
        /(?:^|_)(read|list|search|find|get|fetch|query|lookup|describe|status|inspect|view|show|check|browse)(?:$|_)/i.test(
          toolName,
        );
      if (trust === "strict") {
        staticRisk = true;
      } else if (
        annotations?.destructiveHint === true ||
        hasIrreversibleName ||
        (annotations?.readOnlyHint !== true &&
          !readLikeMcpName &&
          annotations?.openWorldHint === true &&
          annotations.idempotentHint === false)
      ) {
        staticRisk = true;
      }
    } else if (isBrowserMcp) {
      // A browser tool lands here when the browser package is not there to judge it by intent.
      staticRisk = true;
    } else if (
      // S2 复审收窄：destructiveHint 只对「出网工具」拉响红线 2——本地工具（openWorldHint:false，
      // 如 knowledge_archive/memory_retract/inbox_delete/asset_remove）的删除发生在本机且可核、
      // 可经记忆页/收件箱页回退，不属于「不可逆外发」，走各自的领域规则与检查点语义
      // ；出网工具（gmail_send 等 openWorldHint:true）
      // 的声明照旧生效，且不可被 readOnlyHint:true 豁免。
      (annotations?.destructiveHint === true && annotations?.openWorldHint !== false) ||
      (toolName !== "bash" && toolName !== "powershell" && OUTWARD_TOOL_NAME_PATTERN.test(toolName))
    ) {
      // 2. A non-MCP extension tool: its own declaration of destruction (outward-facing only), or an
      //    irreversible verb in its name. Reaching an external service is not a reason to ask — the
      //    person installed it.
      staticRisk = true;
    }

    // 3. Outward shell mutations (git [-C repo] push, npm publish, curl/wget mutations, scp/rsync, deploy)
    if (!staticRisk && (toolName === "bash" || toolName === "powershell") && typeof input?.command === "string") {
      if (isOutwardShellCommand(input.command)) {
        staticRisk = true;
      }
    }
  }

  return staticRisk || dynamicHardening;
}

/**
 * Fingerprint used for concurrent in-flight duplicate suppression (same thread + tool + payload).
 */
export function computeOutwardActionFingerprint(
  threadId: string,
  toolName: string,
  payload: unknown,
): string {
  const canonical = canonicalJson({ threadId, toolName, payload });
  return createHash("sha256").update(canonical).digest("hex").slice(0, 32);
}

/**
 * Content-addressed idempotency key for an irreversible outward action of one run:
 * `sha256(threadId + toolName + canonicalPayload + runKey)`. A run is one prompt seen through to its
 * end, with every model round and tool call it took.
 *
 * Deliberately free of the per-call `toolCallId`: two outward actions with identical content inside
 * one run dedupe to the same key, so a committed one is recognized as a repeat instead of
 * re-executed — a model that retries a call it already made, or fires it twice, gets one execution.
 * The same content in a later run is not a repeat: the person asked for something new (a second
 * reply in the same chat page is still a `press Enter` on the same field), and approves it again.
 * A failed or rejected attempt occupies the key too, but only "committed" blocks replay.
 */
export function computeActionIdempotencyKey(
  threadId: string,
  toolName: string,
  payload: unknown,
  runKey: string,
): string {
  const canonical = canonicalJson({ payload, runKey, threadId, toolName });
  return createHash("sha256").update(canonical).digest("hex").slice(0, 32);
}

/**
 * What a proposal and the run that resumes it are matched by: `sha256(toolName + canonicalArguments)`.
 * Deliberately free of the run and of the call — a step offered in one run is taken in another — and
 * of key order, so the same arguments written again are the same step.
 */
export function computeProposalInputDigest(toolName: string, input: unknown): string {
  const canonical = canonicalJson({ toolName, input });
  return createHash("sha256").update(canonical).digest("hex").slice(0, 32);
}

const AMBIGUOUS_OUTCOME_PATTERN =
  /SEND_UNKNOWN|OUTCOME_UNKNOWN|timed?\s*out|ETIMEDOUT|ECONNRESET|EPIPE|EAI_AGAIN|ENOTFOUND|ECONNABORTED|socket hang up|fetch failed|network|abort(?:ed)?|HostCallDeadlineError|HostCallAbortedError|\b5\d{2}\b|超时|已取消|已中止|连接断开|网络|结果未知/iu;

/**
 * Classifies an error returned by an approved irreversible outward tool call:
 * - `"unknown"`: timeout, abort, disconnect, 5xx gateway error, or explicit `SEND_UNKNOWN`, where
 *   the target platform may already have committed the side effect. Blind replay is blocked until
 *   the platform state is verified.
 * - `"failed"`: deterministic pre-commit failure (validation, 4xx auth/not-found, etc.), where a
 *   retry with fresh approval is safe.
 */
export function classifyAuditFailureStatus(receiptPreview: string): "failed" | "unknown" {
  return AMBIGUOUS_OUTCOME_PATTERN.test(receiptPreview) ? "unknown" : "failed";
}

/** Stable JSON with sorted object keys, so `{"a":1,"b":2}` and `{"b":2,"a":1}` hash the same. */
function canonicalJson(value: unknown): string {
  return JSON.stringify(sortKeysDeep(value));
}

function sortKeysDeep(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map(sortKeysDeep);
  }
  if (value && typeof value === "object") {
    const sorted: Record<string, unknown> = {};
    for (const key of Object.keys(value).sort()) {
      sorted[key] = sortKeysDeep((value as Record<string, unknown>)[key]);
    }
    return sorted;
  }
  return value;
}
