import type { ToolPreApprovalCheckResult } from "../../host-sdk/src/index";
import { callGmail, type GmailHostBridge } from "./account";
import { getGmailMessageSummary, getGmailThread, listGmailMessageIds } from "./gmailApi";

const SENT_CHECK_DAYS = 7;

function extractAddresses(raw: string): readonly string[] {
  return raw
    .split(/[,;\n]/u)
    .map((part) => {
      const angled = part.match(/<([^<>]+)>/u);
      return (angled?.[1] ?? part.replace(/^.*"/u, "")).trim().toLowerCase();
    })
    .filter((addr) => addr.includes("@"))
    .map((addr) => addr.replace(/[^a-zA-Z0-9@._+-]/g, ""))
    .filter((addr) => addr.length > 0);
}

function shortDate(raw: string): string {
  const ms = Date.parse(raw);
  if (Number.isNaN(ms)) return raw.trim() || "未知时间";
  return new Intl.DateTimeFormat("zh-CN", {
    month: "numeric",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  }).format(new Date(ms));
}

function shortSubject(raw: string): string {
  const flat = raw.replace(/\s+/gu, " ").trim();
  if (!flat) return "(无主题)";
  return flat.length > 48 ? `${flat.slice(0, 47)}…` : flat;
}

/**
 * Checks Gmail's `in:sent` (and the target thread when replying) before showing a `gmail_send`
 * approval/proposal card, so the Owner immediately sees whether the recipient or thread was
 * already replied to manually.
 */
export async function checkGmailSentBeforeApproval(
  bridge: GmailHostBridge,
  input: Readonly<Record<string, unknown>>,
  signal?: AbortSignal,
): Promise<ToolPreApprovalCheckResult | null> {
  const rawTo = typeof input.to === "string" ? input.to.trim() : "";
  const recipients = extractAddresses(rawTo);
  if (recipients.length === 0) return null;

  const account = typeof input.account === "string" && input.account.trim() ? input.account.trim() : undefined;
  const threadId = typeof input.threadId === "string" && input.threadId.trim() ? input.threadId.trim() : undefined;
  const primaryTo = recipients[0]!;

  try {
    const { email, result } = await callGmail(
      bridge,
      account,
      signal,
      async (token) => {
        const [threadMessages, recentIds] = await Promise.all([
          threadId ? getGmailThread(token, threadId, 15, signal).catch(() => []) : Promise.resolve([]),
          listGmailMessageIds(token, `in:sent to:${primaryTo} newer_than:${SENT_CHECK_DAYS}d`, 3, signal),
        ]);

        const threadSent = [...threadMessages]
          .reverse()
          .find((msg) => msg.labelIds.includes("SENT"));

        let recentSummary = null;
        if (recentIds.length > 0) {
          recentSummary = await getGmailMessageSummary(token, recentIds[0]!, signal).catch(() => null);
        }

        return { threadSent, recentCount: recentIds.length, recentSummary };
      },
      { requireExplicitWhenMultiple: true },
    );

    const warnings: string[] = [];
    if (result.threadSent) {
      warnings.push(
        `当前线程已有已发邮件（${shortDate(result.threadSent.date)}，「${shortSubject(result.threadSent.subject)}」）`,
      );
    }
    if (result.recentCount > 0) {
      const detail = result.recentSummary
        ? `最近一封于 ${shortDate(result.recentSummary.date)}「${shortSubject(result.recentSummary.subject)}」`
        : `共 ${result.recentCount} 封`;
      warnings.push(`近 ${SENT_CHECK_DAYS} 天已向 ${primaryTo} 发过邮件（${detail}）`);
    }

    if (warnings.length > 0) {
      return {
        level: "warn",
        note: `⚠ 自动核查 Sent（${email}）发现可能重复：${warnings.join("；")}。请确认是否仍需发送。`,
      };
    }

    return {
      level: "ok",
      note: `✓ 已自动核查 Sent（${email}）：近 ${SENT_CHECK_DAYS} 天无向 ${primaryTo} 的已发记录${threadId ? "，且当前线程无已发邮件" : ""}。`,
    };
  } catch (error) {
    const reason = error instanceof Error ? error.message.slice(0, 80) : "未知异常";
    return {
      level: "warn",
      note: `⚠ 未能自动核查 Sent（${reason}），请手动确认未重复发件。`,
    };
  }
}
