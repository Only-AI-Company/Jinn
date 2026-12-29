import type { ApprovalRecord } from "./domain";
import { isAskReasonLabel } from "./hostBridge";

/**
 * Where one approval is shown. There is never an app-wide modal: a confirmation that covers the
 * page it is about leaves the person approving what they cannot see, and it stops whatever they
 * were doing elsewhere.
 */

export function isBrowserApproval(approval: Pick<ApprovalRecord, "toolName">): boolean {
  return approval.toolName.startsWith("browser_") || approval.toolName.startsWith("mcp__browser__");
}

/** What a kind of action is called when the person is offered to allow it for the rest of the run. */
const CATEGORY_LABELS: Readonly<Record<string, string>> = {
  pay: "支付",
  send: "发送",
  publish: "发布",
  purchase: "支付或作出承诺",
  delete: "删除",
  share: "分享或授权",
  authorize: "登录",
  sign: "签署",
  submit: "提交",
  scripts: "运行页面脚本",
};

/** The payload of an approval, if it is what the host wrote: the call's arguments with what the card reads. */
function payloadOf(payloadJson: string): Record<string, unknown> | null {
  try {
    const parsed: unknown = JSON.parse(payloadJson);
    return typeof parsed === "object" && parsed !== null && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

/**
 * What the card calls a browser action, from what the boss said it was going to do: "将删除",
 * "将上传文件". A step asked about for a reason of its own — the person listed it, the page or the
 * rules could not be read — is called by that reason.
 */
export function browserActionHeading(payloadJson: string): string | null {
  const payload = payloadOf(payloadJson);
  if (!payload || typeof payload.actionKind !== "string" || payload.actionKind.trim() === "") return null;
  return isAskReasonLabel(payload.actionKind) ? payload.actionKind : `将${payload.actionKind}`;
}

/** The scope a browser card asks for — the sites, the kinds of action, whether it is the whole task — or null. */
export interface ScopeCard {
  readonly sites: readonly string[];
  readonly categories: readonly string[];
  readonly duration: "run" | "task";
  readonly scripts: boolean;
  readonly goal?: string;
  readonly constraints?: string;
  readonly reason?: string;
}

export function scopeCardOf(payloadJson: string): ScopeCard | null {
  const payload = payloadOf(payloadJson);
  if (!payload || payload.scopeCard !== true) return null;
  const rawSites = Array.isArray(payload.sites) ? payload.sites : typeof payload.site === "string" ? [payload.site] : [];
  const sites = rawSites.filter((site): site is string => typeof site === "string" && site.trim() !== "");
  if (sites.length === 0) return null;
  const text = (value: unknown): string | undefined =>
    typeof value === "string" && value.trim() ? value.trim() : undefined;
  return {
    sites,
    categories: Array.isArray(payload.categories) ? payload.categories.filter((c): c is string => typeof c === "string") : [],
    duration: payload.duration === "task" ? "task" : "run",
    scripts: payload.scripts === true,
    goal: text(payload.goal),
    constraints: text(payload.constraints),
    reason: text(payload.reason),
  };
}

/** What an approval is called in a title: the kind of browser action when it is one, the tool otherwise. */
export function approvalTitle(approval: Pick<ApprovalRecord, "toolName" | "payloadJson">, toolLabel: string): string {
  if (!isBrowserApproval(approval)) return toolLabel;
  const scope = scopeCardOf(approval.payloadJson);
  if (scope) return scope.duration === "task" ? "浏览器：任务授权" : "浏览器：一次授权";
  const heading = browserActionHeading(approval.payloadJson);
  return heading ? `浏览器：${heading}` : toolLabel;
}

/**
 * "Always allow this tool" is for tools that said they are safe to repeat: MCP tools that did not
 * declare themselves destructive. Never for a browser step — there what may be allowed to repeat is
 * a kind of action on a site, not a tool, and a button that changed nothing would say otherwise.
 */
export function canAlwaysAllowTool(approval: Pick<ApprovalRecord, "toolName" | "destructive">): boolean {
  return approval.toolName.startsWith("mcp__") && !approval.destructive && !isBrowserApproval(approval);
}

/** What may be allowed for the rest of the run: one kind of action on one site, as the approval names them. */
export interface ApprovalGrant {
  readonly site: string;
  readonly category: string;
  /** Read by the person: "支付 · shop.example.com". */
  readonly label: string;
}

export function grantOf(payloadJson: string): ApprovalGrant | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(payloadJson);
  } catch {
    return null;
  }
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) return null;
  const { grantSite, grantCategory } = parsed as Record<string, unknown>;
  // A kind with no name of its own is not offered: the person would not know what they allowed.
  if (typeof grantSite !== "string" || typeof grantCategory !== "string" || grantSite.trim() === "") return null;
  const name = CATEGORY_LABELS[grantCategory];
  if (!name || grantSite.trim() === "") return null;
  return { site: grantSite, category: grantCategory, label: `${name} · ${grantSite}` };
}

export interface ApprovalView {
  readonly page: string;
  readonly activeThreadId: string | null;
}

/**
 * Whether the notice card steps aside for what the conversation already shows. Only that one
 * case: on the conversation page, an approval of the conversation in front of the person is its
 * own card in the timeline — and, for the browser, the confirmation beside the page. Everywhere
 * else — another page, another conversation — the notice is how the person hears about it.
 */
export function noticeStepsAside(approval: ApprovalRecord, view: ApprovalView): boolean {
  return view.page === "chat" && view.activeThreadId === approval.threadId;
}
