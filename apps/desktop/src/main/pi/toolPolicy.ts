import {
  createToolSearchExtension,
  type ExtensionFactory,
  type ToolDefinition,
} from "@earendil-works/pi-coding-agent";
import type { PartnerRole } from "@shared/domain";

/** Infrastructure tool: stays active even when a partner uses an explicit `allowedTools` allowlist. */
export const TOOL_SEARCH_NAME = "tool_search";

/** D2 只读背景授权类：伙伴配置 `workerReadGrants` 的取值域（缺省全开，`[]` 显式全关）。 */
export type WorkerReadGrant = "knowledge" | "assets" | "artifacts";

export const WORKER_READ_GRANT_CLASSES: readonly WorkerReadGrant[] = ["knowledge", "assets", "artifacts"];

/** 每个授权类覆盖的只读工具；这些工具在 worker 的 policy 层可见，桥接层按白名单类把关。 */
export const WORKER_READ_GRANT_TOOLS: Readonly<Record<WorkerReadGrant, readonly string[]>> = {
  knowledge: ["knowledge_list", "knowledge_read"],
  assets: ["asset_search", "asset_get"],
  artifacts: ["artifact_list"],
};

/** 一个工具名属于哪个 D2 只读授权类；不属于任何类返回 null（worker 的 ownerToolAccess 对它恒 false）。 */
export function workerReadGrantClassOf(name: string): WorkerReadGrant | null {
  for (const [grant, tools] of Object.entries(WORKER_READ_GRANT_TOOLS)) {
    if ((tools as readonly string[]).includes(name)) return grant as WorkerReadGrant;
  }
  return null;
}

/**
 * Tools a worker is never given. They manage the boss's world — delegating further, changing
 * partners, installing extensions, rewriting long-term memory, goals and rhythms — and a worker has
 * no approval path of its own for them.
 */
export const WORKER_FORBIDDEN_TOOLS = [
  "partner_delegate",
  "partner_manage",
  "partner_cancel",
  "partner_wait",
  "extensions_list",
  "extensions_manage",
  "extension_create",
  "asset_overview",
  "asset_update",
  // asset_search / asset_get 已按 D2 放行（只读，桥接层按 worker 白名单类把关）。
  "asset_add",
  "asset_link",
  "asset_type_register",
  "asset_type_merge",
  "asset_remove",
  "light_app_list",
  "light_app_get",
  "light_app_control",
  "light_app_logs",
  // D2 只读放行（knowledge_list/read、asset_search/get、artifact_list）：policy 层对 worker
  // 可见；桥接层仍按 ownerToolAccess 把关——worker 只读白名单 ∩ 会话工具判权（见下）。
  "knowledge_write",
  "knowledge_import",
  "knowledge_archive",
  "memory_search",
  "memory_read",
  "memory_note_list",
  "memory_note_read",
  "memory_record",
  "memory_retract",
  "memory_consolidate",
  "memory_note_write",
  "memory_note_delete",
  "skill_save",
  "skill_propose",
  "goal_manage",
  "task_read",
  "task_update",
  "task_plan",
  "task_collaborate",
  "task_delete",
  "rhythm_manage",
  "thread_inspect",
  "notifications_list",
  "inbox_mark",
  "inbox_ingest",
  "inbox_delete",
  // GLM S2 复审 R-1 的实锤漏网（策略探针 worker=true）：老板的记忆候选、收件箱本体、
  // Apple 个人数据写类、浏览器授权面（host-sdk 自述 boss 专用）。这是收紧，不是 D2 放行。
  "memory_candidates_list",
  "inbox_list",
  "inbox_read",
  "apple_calendar_create_event",
  "apple_reminders_create",
  "apple_reminders_complete",
  // Owner S2 收口补封：个人日历/提醒的读面也是老板个人数据；浏览器身份与人工接管是 boss
  // 专属交互面；伙伴名录/状态暴露团队拓扑，worker 经 partner_delegate 的受托参数即可，
  // 不需要自己翻名录。
  "apple_calendar_list_events",
  "apple_reminders_list",
  "browser_identity",
  "browser_handoff",
  "partner_list",
  "partner_status",
  "browser_request_scope",
] as const;

export const WORKER_OPTIONAL_PLUGIN_FORBIDDEN_TOOLS = [
  "revenue_os_status",
  "revenue_os_install_status",
  "deploy_revenue_os",
  "gmail_accounts",
  "gmail_connect",
  "gmail_search",
  "gmail_read",
  "gmail_send",
  "gmail_sync_inbox",
  "gmail_read_thread",
  "gmail_draft_create",
  "gmail_draft_list",
  "gmail_draft_update",
  "gmail_draft_delete",
  "gmail_label_account",
  "gmail_list_sent",
  "gmail_verify_sent",
  "gmail_check_bounces",
  "gmail_attachment_get",
  // The semantic memory is the boss's, as `MEMORY.md` is: a worker neither reads it into its own
  // context nor writes, forgets or redraws it. The package's own hooks go by this list too — a
  // session without these tools is given no automatic recall and makes no automatic write.
  "hindsight_recall",
  "hindsight_retain",
  "hindsight_reflect",
  "hindsight_forget",
  "hindsight_mental_models",
  "hindsight_curate",
  "github_status",
  "github_repos_list",
  "github_sync_inbox",
  "github_issues_list",
  "github_issue_read",
  "github_issue_create",
  "github_issue_update",
  "github_prs_list",
  "github_pr_read",
  "github_pr_create",
  "github_pr_comment",
  "github_pr_merge",
  "github_actions_runs",
  "github_push_branch",
] as const;

/**
 * The collaboration-binding gate (red line): a partner_delegate that binds a job to a collaborated
 * Task is a COMPOSITE action over two independent sources — the task collaboration write source
 * (task_collaborate, pi-ext-memory) and the delegation source (partner_delegate, pi-ext-partners).
 * BOTH must be granted to the calling session right now; a grant of either alone, a worker session
 * (neither is offered), a reloaded/same-name replacement or a revoked source fails closed here.
 */
export function assertCollaborationDelegateGrants(input: { readonly taskCollaborate: boolean; readonly partnerDelegate: boolean }): void {
  if (!input.taskCollaborate || !input.partnerDelegate) {
    throw new Error("协作绑定需要同时持有任务协作（task_collaborate）与伙伴委派（partner_delegate）两个来源的授权；任一缺失或已撤销，已拒绝本次派发。普通（不绑定任务的）委派不受影响。");
  }
}

/** Never offered, with or without a directory. Pi's Windows shell would be a tool the model cannot run here. */
export const NEVER_OFFERED_TOOLS = ["powershell"] as const;

/** What a session without an authorized directory does not get: shell, directory search, managed terminals, file writes, and directory-bound partner delegation. */
export const NO_DIRECTORY_EXCLUDED_TOOLS = [
  "bash",
  "write",
  "edit",
  "find",
  "grep",
  "ls",
  "partner_delegate",
  "terminal_start",
  "terminal_read",
  "terminal_wait",
  "terminal_write",
  "terminal_stop",
] as const;

/** Pi's own builtin tools offered by default when permitted by the session's access predicate. */
export const PI_DEFAULT_TOOLS: readonly string[] = ["read", "bash", "write", "edit", "find", "grep", "ls"];

/**
 * Fail-closed default allowlist for delegated background workers (`role === "worker" && !interactive`)
 * when the partner has no explicit `allowedTools`. Any newly installed third-party Pi Package or
 * MCP server is DENIED by default unless explicitly granted via `partner.allowedTools` (and even
 * then, `WORKER_FORBIDDEN_TOOLS` / `WORKER_OPTIONAL_PLUGIN_FORBIDDEN_TOOLS` remain hard-blocked).
 */
export const WORKER_DEFAULT_ALLOWED_TOOLS: ReadonlySet<string> = new Set([
  ...PI_DEFAULT_TOOLS,
  "terminal_start",
  "terminal_read",
  "terminal_wait",
  "terminal_write",
  "terminal_stop",
  "web_search",
  "web_fetch",
  "office_read_document",
  "work_review",
  ...Object.values(WORKER_READ_GRANT_TOOLS).flat(),
]);

export interface ToolPolicyInput {
  readonly role: PartnerRole;
  /** Direct owner-facing conversations are not delegated worker jobs. */
  readonly interactive?: boolean;
  /** True for a project grant or a host-created temporary execution directory. */
  readonly hasWorkspace: boolean;
  readonly allowedTools?: readonly string[] | null;
}

export interface SessionToolPolicy {
  readonly excludedTools: readonly string[];
  readonly allowlist: ReadonlySet<string> | null;
  readonly isAllowed: (name: string) => boolean;
}

/**
 * Single source of truth for which tools a session may see, search, or activate.
 * Shared across `createAgentSession.excludeTools`, `offerConfiguredTools`, and `filteredToolSearchExtension`
 * so role limits, workspace boundaries, and partner allowlists can never drift apart.
 */
export function createSessionToolPolicy(input: ToolPolicyInput): SessionToolPolicy {
  const isDelegatedWorker = input.role === "worker" && input.interactive !== true;
  const excluded = new Set<string>([
    ...NEVER_OFFERED_TOOLS,
    ...(isDelegatedWorker
      ? [...WORKER_FORBIDDEN_TOOLS, ...WORKER_OPTIONAL_PLUGIN_FORBIDDEN_TOOLS]
      : []),
    ...(input.hasWorkspace ? [] : NO_DIRECTORY_EXCLUDED_TOOLS),
  ]);
  const allowlist =
    input.allowedTools && input.allowedTools.length > 0 ? new Set<string>(input.allowedTools) : null;

  const isAllowed = (name: string): boolean => {
    if (name === TOOL_SEARCH_NAME) return true;
    if (excluded.has(name)) return false;
    if (allowlist !== null) return allowlist.has(name);
    if (isDelegatedWorker) return WORKER_DEFAULT_ALLOWED_TOOLS.has(name);
    return true;
  };

  return {
    excludedTools: Array.from(excluded),
    allowlist,
    isAllowed,
  };
}

/**
 * Wraps Pi 1.8.0's public `createToolSearchExtension()` with a filtered `ExtensionAPI` view so
 * `tool_search` can never discover or activate tools disallowed by role, workspace, or allowlist.
 *
 * Also enriches the BM25 search view (and ONLY that view) with:
 * - `namespace.aliases` appended to `namespace.description` for domain-level Chinese/English recall;
 * - per-tool `label` appended on line 2 of `description` so BM25 indexes each tool's localized UI
 *   label at full per-tool weight, while `tool_search`'s single-line output (`split(/\r?\n/)[0]`),
 *   `<available_capabilities>`, and declared tool schemas remain clean English.
 */
export function filteredToolSearchExtension(
  isAllowed: (name: string) => boolean,
  getToolLabel?: (name: string) => string | undefined,
): ExtensionFactory {
  return (pi) => {
    const keep = (name: string): boolean => name === TOOL_SEARCH_NAME || isAllowed(name);
    const findAlreadyActiveMatches = (query: string, activeBefore: ReadonlySet<string>): readonly string[] => {
      const trimmed = query.trim().toLowerCase();
      if (!trimmed) return [];
      const tokens = new Set(
        trimmed
          .split(/[\s,，、;；:：()（）/\\|]+/u)
          .map((part) => part.trim())
          .filter((part) => part.length > 0),
      );
      const matched: string[] = [];
      for (const tool of pi.getAllTools()) {
        if (tool.name === TOOL_SEARCH_NAME || !activeBefore.has(tool.name) || !keep(tool.name)) continue;
        const nameLower = tool.name.toLowerCase();
        const label = getToolLabel?.(tool.name)?.trim().toLowerCase();
        const exactNameHit = tokens.has(nameLower);
        const labelHit = Boolean(label && label.length >= 2 && trimmed.includes(label));
        let aliasHit = false;
        if (!exactNameHit && !labelHit && tool.namespace) {
          const keywords = new Set<string>(
            [
              tool.namespace.name,
              ...(tool.namespace.aliases ?? []),
              ...nameLower.split("_").filter((part) => part.length >= 3),
            ]
              .map((w) => w.trim().toLowerCase())
              .filter((w) => w.length >= 2),
          );
          let overlap = 0;
          for (const kw of keywords) {
            if (tokens.has(kw) || (kw.length >= 2 && /[^\x00-\x7f]/u.test(kw) && trimmed.includes(kw))) {
              overlap += 1;
              if (overlap >= 2) {
                aliasHit = true;
                break;
              }
            }
          }
        }
        if (exactNameHit || labelHit || aliasHit) {
          matched.push(tool.name);
          if (matched.length >= 5) break;
        }
      }
      return matched;
    };

    const view = new Proxy(pi, {
      get(target, prop) {
        if (prop === "registerTool") {
          return (tool: ToolDefinition) => {
            if (tool.name !== TOOL_SEARCH_NAME) {
              target.registerTool(tool);
              return;
            }
            const origExecute = tool.execute;
            target.registerTool({
              ...tool,
              async execute(toolCallId, params, signal, onUpdate, ctx) {
                const activeBefore = new Set(target.getActiveTools().filter(keep));
                const result = await origExecute(toolCallId, params, signal, onUpdate, ctx);
                const query =
                  params && typeof params === "object" && "query" in params && typeof params.query === "string"
                    ? params.query
                    : "";
                const alreadyActive = findAlreadyActiveMatches(query, activeBefore);
                if (alreadyActive.length === 0) return result;
                const hint = `\n\n提示：以下工具已在当前会话直接可用（无需 tool_search 加载），可直接调用：${alreadyActive.join("、")}`;
                const content = Array.isArray(result.content) ? [...result.content] : [];
                const lastIdx = content.length - 1;
                const last = lastIdx >= 0 ? content[lastIdx] : undefined;
                if (last && last.type === "text" && typeof last.text === "string") {
                  content[lastIdx] = { ...last, text: `${last.text}${hint}` };
                } else {
                  content.push({ type: "text", text: hint.trimStart() });
                }
                return { ...result, content };
              },
            });
          };
        }
        if (prop === "getAllTools") {
          return () =>
            target
              .getAllTools()
              .filter((tool) => keep(tool.name))
              .map((tool) => {
                let next = tool;
                const label = getToolLabel?.(tool.name)?.trim();
                if (label && !next.description.includes(label)) {
                  next = {
                    ...next,
                    description: next.description ? `${next.description}\n${label}` : label,
                  };
                }
                const aliases = next.namespace?.aliases;
                if (next.namespace && aliases && aliases.length > 0) {
                  const existingDesc = next.namespace.description ?? "";
                  const missing = aliases.filter((alias) => alias.trim() && !existingDesc.includes(alias));
                  if (missing.length > 0) {
                    next = {
                      ...next,
                      namespace: {
                        ...next.namespace,
                        description: [existingDesc, missing.join(" ")].filter(Boolean).join(" "),
                      },
                    };
                  }
                }
                return next;
              });
        }
        if (prop === "getActiveTools") {
          return () => target.getActiveTools().filter((name) => keep(name));
        }
        if (prop === "setActiveTools") {
          return (names: string[]) => target.setActiveTools(names.filter(keep));
        }
        const value = Reflect.get(target, prop, target);
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
    createToolSearchExtension()(view);
  };
}
