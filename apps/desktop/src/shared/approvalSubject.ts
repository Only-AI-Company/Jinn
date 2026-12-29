import type { ApprovalRecord } from "./domain";
import { approvalTitle, browserActionHeading, isBrowserApproval } from "./approvalSurface";

/** What a person is asked to approve, in the form they can read fastest. */
export interface ApprovalSubject {
  readonly heading: string;
  readonly body: string;
}

export interface ApprovalContent {
  readonly subject: ApprovalSubject;
  /** The rest of the arguments, once the command or the content is shown on its own. */
  readonly rest: string;
}


/**
 * The approval's payload is the call's arguments as JSON. A command, a piece of code or a file's
 * content is shown as written — nobody approves a command by reading `{"command":"…"}` — anything
 * else as its arguments.
 */
export function describeApproval(payloadJson: string): ApprovalContent {
  if (typeof payloadJson !== "string" || payloadJson.trim() === "") {
    return { subject: { heading: "内容", body: "（这次操作没有附带内容）" }, rest: "" };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(payloadJson);
  } catch {
    return { subject: { heading: "内容", body: payloadJson }, rest: "" };
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return { subject: { heading: "参数", body: payloadJson }, rest: "" };
  }
  const args = parsed as Record<string, unknown>;
  // What the host added for the card, and what it already says: the grant fields the surfaces read
  // themselves, the intent, which is the heading, and the caution, which is shown on its own.
  const { unconfirmedNote: _unconfirmedNote, precheckNote: _precheckNote, precheckLevel: _precheckLevel, code, command, content, path, targetLabel, grantSite, grantCategory, actionKind, alwaysAsk, intent, scopeCard, site, categories, reason, duration, goal, constraints, ...restOut } = args;
  // The page's own handle for an element is not something a person can read; what it is, is the label.
  const { target: _target, ...restWithoutTarget } = restOut;
  const rest = targetLabel !== undefined ? restWithoutTarget : restOut;
  const restJson = Object.keys(rest).length > 0 ? JSON.stringify(rest, null, 2) : "";
  // A request for scope in the browser: what the boss would be allowed to do unasked, and why it asks.
  if (scopeCard === true) {
    const wholeTask = duration === "task";
    const lines: string[] = [];
    if (typeof targetLabel === "string" && targetLabel.trim()) lines.push(targetLabel);
    if (typeof goal === "string" && goal.trim()) lines.push(`目标：${goal.trim()}`);
    if (typeof constraints === "string" && constraints.trim()) lines.push(`边界：${constraints.trim()}`);
    if (typeof reason === "string" && reason.trim()) lines.push(`助手的话：${reason.trim()}`);
    if (wholeTask && args.upload === true) lines.push("交给页面本任务的文件也包含在内。");
    lines.push(
      wholeTask
        ? "钱、删除、公开发布、分享仍然每次先问；页面脚本只在本轮有效。"
        : "只在本次对话有效；钱、删除、公开发布、分享仍然每次先问。",
    );
    lines.push("你列进「总是先问我的操作」的步骤不受影响，仍然会先问。");
    return {
      subject: {
        heading: wholeTask ? "任务授权：这个任务里，这些事不再逐次确认" : "一次授权：本次对话里，这些事不再逐次确认",
        body: lines.join("\n"),
      },
      rest: "",
    };
  }
  // A step in the built-in browser: what the boss said it was going to do, and on what.
  if (typeof targetLabel === "string" && targetLabel.trim() && typeof actionKind === "string") {
    return { subject: { heading: browserActionHeading(payloadJson) ?? "将操作的页面元素", body: targetLabel }, rest: restJson };
  }
  // A click in the built-in browser, by the name of what it lands on.
  if (typeof targetLabel === "string" && targetLabel.trim()) {
    return { subject: { heading: args.action === "click" ? "将点击的页面元素" : "将操作的页面元素", body: targetLabel }, rest: restJson };
  }
  if (typeof code === "string") {
    return { subject: { heading: "将写入的代码", body: code }, rest: restJson };
  }
  if (typeof command === "string") {
    return { subject: { heading: "将执行的命令", body: command }, rest: restJson };
  }
  if (typeof content === "string" && typeof path === "string") {
    const others = Object.keys(rest).length > 0 ? `${JSON.stringify({ path, ...rest }, null, 2)}` : path;
    return { subject: { heading: "将写入的文件内容", body: content }, rest: others };
  }
  // Outgoing message (e.g. email): surface sender account, recipient and subject clearly above the body.
  if (typeof args.to === "string" && typeof args.subject === "string" && typeof args.body === "string") {
    const { account, to, cc, bcc, subject, body, ...extra } = rest;
    const headers = [
      typeof account === "string" && account.trim() ? `发件账号：${account.trim()}` : null,
      `收件人：${to}`,
      typeof cc === "string" && cc.trim() ? `抄送：${cc.trim()}` : null,
      typeof bcc === "string" && bcc.trim() ? `密送：${bcc.trim()}` : null,
      `主题：${subject}`,
    ].filter((line): line is string => line !== null);
    const extraJson = Object.keys(extra).length > 0 ? JSON.stringify(extra, null, 2) : "";
    return {
      subject: { heading: "将发送的邮件内容", body: `${headers.join("\n")}\n\n${body}` },
      rest: extraJson,
    };
  }
  return { subject: { heading: "参数", body: JSON.stringify(args, null, 2) }, rest: "" };
}

/**
 * One line for a step that waits somewhere other than its card — a notification, a row of the
 * notification center: what the step is, in a card's own words, and what it lands on. The card
 * keeps the whole of the arguments; a line has room for the one thing a person recognizes.
 * Until 2026-12-14 the line was the tool as its call spelled it, and its arguments as JSON
 * (`bash: {"command":"git push origin main"}`).
 */
export function approvalLine(approval: Pick<ApprovalRecord, "toolName" | "payloadJson">, toolLabel: string): string {
  const { subject } = describeApproval(approval.payloadJson);
  const title = approvalTitle(approval, toolLabel);
  const target = landedOn(approval.payloadJson, subject);
  if (target === "") return title;
  // A step in the browser is named by what it is about to do; what it lands on follows after a dot.
  return isBrowserApproval(approval) ? `${title} · ${target}` : `${title}：${target}`;
}

/** What the step lands on, on one line: a file by its path, otherwise the first line of what the card shows. */
function landedOn(payloadJson: string, subject: ApprovalSubject): string {
  let args: Record<string, unknown> | null = null;
  try {
    const parsed: unknown = JSON.parse(payloadJson);
    args = parsed !== null && typeof parsed === "object" && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : null;
  } catch {
    args = null;
  }
  // A payload that would not read names nothing to put on a line.
  if (args === null) return "";
  // A file read, edited or written is known by its path: what is written into it is on the card, and
  // is too long for a line. Only where the path is all the card has to go on — an outgoing message
  // that carries a file is known by whom it goes to.
  const fileOnly = args.command === undefined && args.targetLabel === undefined && args.scopeCard !== true && (subject.heading === "参数" || typeof args.content === "string");
  if (fileOnly && typeof args.path === "string") return args.path;
  // A bare list of arguments, or a payload that would not read, names nothing to put on a line.
  if (subject.heading === "参数" || subject.heading === "内容") return "";
  return (subject.body.split("\n")[0] ?? "").trim();
}
