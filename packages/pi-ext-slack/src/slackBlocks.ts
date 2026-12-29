import type {
  ChannelApprovalPayload,
  ChannelApprovalUpdatePayload,
  ChannelNoticePayload,
  ChannelReplyPayload,
} from "../../host-sdk/src/index";

export const ACTION_APPROVE = "jinn_approval_approve";
export const ACTION_DENY = "jinn_approval_deny";

const SLACK_TEXT_MAX_CHARS = 35_000;

export interface SlackBlock {
  readonly type: string;
  readonly [key: string]: unknown;
}

export function formatNoticeMessage(notice: ChannelNoticePayload): {
  readonly text: string;
  readonly blocks: readonly SlackBlock[];
} {
  const icon = notice.severity === "error" ? "🔴" : notice.severity === "warning" ? "🟡" : "ℹ️";
  const text = `${icon} ${notice.title}\n${notice.body}`;
  return {
    text,
    blocks: [
      {
        type: "section",
        text: { type: "mrkdwn", text: `${icon} *${escapeMrkdwn(notice.title)}*\n${notice.body}` },
      },
    ],
  };
}

export function formatApprovalRequestMessage(approval: ChannelApprovalPayload): {
  readonly text: string;
  readonly blocks: readonly SlackBlock[];
} {
  const risk = approval.destructive ? "⚠️ 高风险外发操作" : "🔐 待确认操作";
  const text = `${risk}：${approval.toolName} — ${approval.actionSummary}`;
  return {
    text,
    blocks: [
      {
        type: "section",
        text: {
          type: "mrkdwn",
          text: `${risk}\n*工具*：\`${escapeMrkdwn(approval.toolName)}\`\n*摘要*：${escapeMrkdwn(approval.actionSummary)}`,
        },
      },
      {
        type: "context",
        elements: [
          {
            type: "mrkdwn",
            text: `单次审批（不授予永久免审） · ID: \`${escapeMrkdwn(approval.approvalId)}\``,
          },
        ],
      },
      {
        type: "actions",
        block_id: `jinn_approval_${approval.approvalId}`,
        elements: [
          {
            type: "button",
            action_id: ACTION_APPROVE,
            text: { type: "plain_text", text: "批准本次" },
            style: "primary",
            value: approval.approvalId,
          },
          {
            type: "button",
            action_id: ACTION_DENY,
            text: { type: "plain_text", text: "拒绝" },
            style: "danger",
            value: approval.approvalId,
          },
        ],
      },
    ],
  };
}

export function formatApprovalSettledMessage(
  approval: ChannelApprovalPayload,
  update: ChannelApprovalUpdatePayload,
): {
  readonly text: string;
  readonly blocks: readonly SlackBlock[];
} {
  const label =
    update.status === "approved"
      ? "✅ 已批准"
      : update.status === "denied"
        ? "⛔ 已拒绝"
        : update.status === "expired"
          ? "⌛ 已过期"
          : `状态：${update.status}`;
  const noteLine = update.note ? `\n*备注*：${escapeMrkdwn(update.note)}` : "";
  const text = `${label}：${approval.toolName} — ${approval.actionSummary}`;
  return {
    text,
    blocks: [
      {
        type: "section",
        text: {
          type: "mrkdwn",
          text: `${label}\n*工具*：\`${escapeMrkdwn(approval.toolName)}\`\n*摘要*：${escapeMrkdwn(approval.actionSummary)}${noteLine}`,
        },
      },
    ],
  };
}

export function formatReplyText(reply: ChannelReplyPayload): string {
  const body = reply.text.trim();
  return formatReplyBody(body, reply);
}

/** Formats one reply without dropping content; the channel controller performs bounded chunking. */
function formatReplyBody(body: string, reply: ChannelReplyPayload): string {
  let formatted: string;
  if (reply.status === "failed") {
    const detail = reply.error?.trim() || "执行失败，请在桌面端查看详情。";
    formatted = body ? `${body}\n\n⚠️ 本轮执行受阻：${detail}` : `⚠️ 本轮执行受阻：${detail}`;
  } else if (reply.status === "cancelled") {
    formatted = body ? `${body}\n\n⏹️ 本轮已停止。` : "⏹️ 本轮已停止。";
  } else if (reply.status === "truncated") {
    formatted = body ? `${body}\n\n⚠️ 输出因上限截断，完整记录请在桌面端查看。` : "⚠️ 输出因上限截断。";
  } else {
    formatted = body || "（已完成，无文本输出）";
  }
  return formatted;
}

/** Slack has a per-message limit; preserve the full reply as ordered messages in one thread. */
export function formatReplyChunks(reply: ChannelReplyPayload): readonly string[] {
  const formatted = formatReplyBody(reply.text.trim(), reply);
  if (formatted.length <= SLACK_TEXT_MAX_CHARS) return [formatted];

  const codePoints = Array.from(formatted);
  const chunks: string[] = [];
  let offset = 0;
  while (offset < codePoints.length) {
    const continuation = offset === 0 ? "" : "（续）\n";
    const available = SLACK_TEXT_MAX_CHARS - Array.from(continuation).length;
    const chunk = codePoints.slice(offset, offset + available).join("");
    chunks.push(`${continuation}${chunk}`);
    offset += available;
  }
  return chunks;
}

export function stripLeadingBotMention(text: string): string {
  return text.replace(/^(?:<@[A-Z0-9]+>\s*)+/u, "").trim();
}

function escapeMrkdwn(text: string): string {
  return text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}
