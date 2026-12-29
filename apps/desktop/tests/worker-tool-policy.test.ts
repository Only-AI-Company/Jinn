import { describe, expect, it } from "vitest";

import {
  NEVER_OFFERED_TOOLS,
  WORKER_READ_GRANT_TOOLS,
  createSessionToolPolicy,
  type WorkerReadGrant,
  WORKER_FORBIDDEN_TOOLS,
  WORKER_OPTIONAL_PLUGIN_FORBIDDEN_TOOLS,
} from "../src/main/pi/toolPolicy";
import { SessionThreadMap } from "../src/main/pi/sessionThreadMap";

/**
 * S2/F-22 worker 禁列分类账。
 *
 * 判定方式是「精确等值」而非子集包含：禁列并集必须等于下方分类表之并——往禁列加条目不归类
 * 会红（新工具泄漏必须先过分类），从分类表删条目也会红（收紧必须有记录）。GLM 复审 R-1 实锤过
 * 镜像子集写法测不出泄漏（memory_candidates_list 等 worker 当时即可读老板记忆候选），故列收口。
 *
 * 本文件在 S4 扫描器（运行时注册表为源）落地前只做两件事：锁禁列的分类一致性、把 D2 放行
 * 卡在设计审后面；它不证明「每个新注册工具都被考虑到」——那要等 S4。
 */

const CLASS_DelegationAndPartners = [
  "partner_delegate", "partner_manage", "partner_cancel", "partner_wait",
] as const;
const CLASS_Extensions = ["extensions_list", "extensions_manage", "extension_create"] as const;
const CLASS_AssetsManage = [
  "asset_overview", "asset_update", "asset_add", "asset_link",
  "asset_type_register", "asset_type_merge", "asset_remove",
] as const;
const CLASS_MemoryAndSemanticMemory = [
  "memory_search", "memory_read", "memory_record", "memory_retract", "memory_consolidate",
  "memory_note_list", "memory_note_read", "memory_note_write", "memory_note_delete",
  "hindsight_recall", "hindsight_retain", "hindsight_reflect", "hindsight_forget",
  "hindsight_mental_models", "hindsight_curate",
] as const;
const CLASS_BossCandidatesAndInbox = [
  // GLM R-1 实锤补禁：老板的记忆候选正文与收件箱本体，worker 今天起读不到。
  "memory_candidates_list", "inbox_list", "inbox_read",
] as const;
const CLASS_KnowledgeManage = ["knowledge_write", "knowledge_import", "knowledge_archive"] as const;
const CLASS_GoalTaskRhythmSkill = [
  "goal_manage",
  "task_read", "task_update", "task_plan", "task_collaborate", "task_delete",
  "rhythm_manage", "skill_save", "skill_propose",
] as const;
const CLASS_InboxManage = ["inbox_mark", "inbox_ingest", "inbox_delete"] as const;
const CLASS_CommerceOutbound = [
  "revenue_os_status", "revenue_os_install_status", "deploy_revenue_os",
  "gmail_accounts", "gmail_connect", "gmail_search", "gmail_read", "gmail_send", "gmail_sync_inbox",
  "gmail_read_thread", "gmail_draft_create", "gmail_draft_list", "gmail_draft_update", "gmail_draft_delete",
  "gmail_label_account", "gmail_list_sent", "gmail_verify_sent", "gmail_check_bounces", "gmail_attachment_get",
] as const;
const CLASS_LightAppManage = ["light_app_list", "light_app_get", "light_app_control", "light_app_logs"] as const;
const CLASS_ThreadAuditDeferred = [
  // thread_inspect：worker 无独立 thread，归属线程=老板对话（GLM R-3），D2 本轮不放行；
  // 等 job 级视图（按 jobId 读自己的执行记录）单独设计。
  "thread_inspect", "notifications_list",
] as const;
const CLASS_ApplePersonal = [
  // GLM R-1：个人日历/提醒写类，readOnlyHint:false，worker 无审批通道；读面同为老板个人数据。
  "apple_calendar_create_event", "apple_reminders_create", "apple_reminders_complete",
  "apple_calendar_list_events", "apple_reminders_list",
] as const;
const CLASS_BrowserBossSurface = [
  // 授权面与身份/接管是 boss 专属交互面（browser_request_scope 自述 boss 专用）。
  "browser_request_scope", "browser_identity", "browser_handoff",
] as const;
const CLASS_PartnershipDirectory = [
  // Owner S2 收口：伙伴名录/状态暴露团队拓扑，worker 经 partner_delegate 的受托参数即可。
  "partner_list", "partner_status",
] as const;
const CLASS_GitHubOptional = [
  // GitHub 扩展绑定 Owner 的 Keychain PAT、收件箱游标与仓库外发审批通道，后台 worker 默认禁止访问。
  "github_status", "github_repos_list", "github_sync_inbox",
  "github_issues_list", "github_issue_read", "github_issue_create", "github_issue_update",
  "github_prs_list", "github_pr_read", "github_pr_create", "github_pr_comment", "github_pr_merge",
  "github_actions_runs", "github_push_branch",
] as const;
// D2 已放行（Owner 2026-12-20 拍板，readGrants 缺省全开、桥接层按白名单类∩会话判权把关）：
// knowledge_list/read、asset_search/get、artifact_list 不再在 worker 禁列——由
// sessionThreadMap 的 worker ownerToolAccess 把关，本分类账只管禁列本身。

/** 禁列的应然全貌：每一类之并，不多不少。 */
const CLASSIFIED_FORBIDDEN: readonly string[] = [
  ...CLASS_DelegationAndPartners, ...CLASS_Extensions, ...CLASS_AssetsManage,
  ...CLASS_MemoryAndSemanticMemory, ...CLASS_BossCandidatesAndInbox, ...CLASS_KnowledgeManage,
  ...CLASS_GoalTaskRhythmSkill, ...CLASS_InboxManage, ...CLASS_CommerceOutbound,
  ...CLASS_LightAppManage, ...CLASS_ThreadAuditDeferred, ...CLASS_ApplePersonal,
  ...CLASS_BrowserBossSurface, ...CLASS_PartnershipDirectory, ...CLASS_GitHubOptional,
];

const forbiddenUnion: readonly string[] = [...WORKER_FORBIDDEN_TOOLS, ...WORKER_OPTIONAL_PLUGIN_FORBIDDEN_TOOLS];

const sorted = (names: readonly string[]): string[] => [...names].sort();

describe("S2/F-22 worker 禁列分类账", () => {
  it("禁列并集与分类表精确相等：多一条（未归类的新工具）或多一条（未记录的收紧）都红", () => {
    expect(sorted(forbiddenUnion)).toEqual(sorted(CLASSIFIED_FORBIDDEN));
  });

  it("D2 放行的五个只读工具已离开禁列，且都在授权类的工具映射里", () => {
    const released = ["knowledge_list", "knowledge_read", "asset_search", "asset_get", "artifact_list"];
    expect(released.filter((name) => forbiddenUnion.includes(name))).toEqual([]);
    const mapped = Object.values(WORKER_READ_GRANT_TOOLS).flat();
    expect(sorted(released)).toEqual(sorted(mapped));
  });

  it("thread_inspect 在 job 级视图设计落地前不放行", () => {
    expect(forbiddenUnion).toContain("thread_inspect");
  });

  it("禁列没有重复条目，且 powershell 仍被全局排除", () => {
    expect(new Set(forbiddenUnion).size).toBe(forbiddenUnion.length);
    expect(NEVER_OFFERED_TOOLS).toContain("powershell");
  });
});

describe("S2/D2 worker 只读背景授权（Owner 2026-12-20 拍板）", () => {
  function workerRig(grants: readonly WorkerReadGrant[] | undefined, allowedTools?: readonly string[] | null) {
    const map = new SessionThreadMap();
    const toolPolicy = createSessionToolPolicy({ role: "worker", interactive: false, hasWorkspace: true, allowedTools });
    map.register("ses-worker", "thr-w", undefined, [], {
      role: "worker", interactive: false, canReadPromptContext: false,
      isToolAllowed: (name) => toolPolicy.isAllowed(name),
      workerReadGrants: grants,
    });
    return map;
  }

  it("worker 缺省（全开）：五个只读工具判权通过，管理类恒拒", () => {
    const map = workerRig(undefined);
    expect(map.canUseOwnerTool("ses-worker", "knowledge_list")).toBe(true);
    expect(map.canUseOwnerTool("ses-worker", "knowledge_read")).toBe(true);
    expect(map.canUseOwnerTool("ses-worker", "asset_search")).toBe(true);
    expect(map.canUseOwnerTool("ses-worker", "asset_get")).toBe(true);
    expect(map.canUseOwnerTool("ses-worker", "artifact_list")).toBe(true);
    expect(map.canUseOwnerTool("ses-worker", "goal_manage")).toBe(false);
    expect(map.canUseOwnerTool("ses-worker", "memory_read")).toBe(false);
    expect(map.canUseOwnerTool("ses-worker", "thread_inspect")).toBe(false);
    expect(map.canUseOwnerTool("ses-worker", "partner_delegate")).toBe(false);
  });

  it("worker readGrants: [] 全关；白名单与伙伴 allowedTools 取交集（Owner 修正）", () => {
    const closed = workerRig([]);
    expect(closed.canUseOwnerTool("ses-worker", "knowledge_list")).toBe(false);
    expect(closed.canUseOwnerTool("ses-worker", "artifact_list")).toBe(false);

    // 伙伴配了 allowedTools 白名单但没放 knowledge_read：即使 grants 全开，桥接层也拒。
    const narrowed = workerRig(undefined, ["knowledge_list", "bash", "read"]);
    expect(narrowed.canUseOwnerTool("ses-worker", "knowledge_list")).toBe(true);
    expect(narrowed.canUseOwnerTool("ses-worker", "knowledge_read")).toBe(false);
    expect(narrowed.canUseOwnerTool("ses-worker", "asset_get")).toBe(false);
  });

  it("worker 单类收窄：assets 之外全拒", () => {
    const map = workerRig(["assets"]);
    expect(map.canUseOwnerTool("ses-worker", "asset_search")).toBe(true);
    expect(map.canUseOwnerTool("ses-worker", "knowledge_read")).toBe(false);
    expect(map.canUseOwnerTool("ses-worker", "artifact_list")).toBe(false);
  });
});
