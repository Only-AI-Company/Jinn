import type { ActionProposalRecord, ApprovalRecord } from "@shared/domain";
import { PROPOSAL_OPEN, PROPOSAL_STATUS_LABELS } from "@shared/proposalStatus";
import { approvalLine, describeApproval } from "@shared/approvalSubject";
import { approvalTitle } from "@shared/approvalSurface";

export type DecisionItem =
  | {
      readonly kind: "approval";
      readonly id: string;
      readonly toolName: string;
      readonly createdAt: string;
      readonly record: ApprovalRecord;
    }
  | {
      readonly kind: "proposal";
      readonly id: string;
      readonly toolName: string;
      readonly createdAt: string;
      readonly record: ActionProposalRecord;
    };

export interface DecisionCluster {
  readonly key: string;
  readonly label: string;
  readonly count: number;
  readonly firstItemId: string;
}

export interface DecisionSlidePreview {
  readonly title: string;
  readonly primary: string;
  readonly secondary: string | null;
  readonly statusLabel: string;
  readonly isBlocking: boolean;
}

function compareEarliestFirst(a: { readonly createdAt: string; readonly id: string }, b: { readonly createdAt: string; readonly id: string }): number {
  const aMs = Date.parse(a.createdAt);
  const bMs = Date.parse(b.createdAt);
  if (Number.isFinite(aMs) && Number.isFinite(bMs) && aMs !== bMs) {
    return aMs - bMs;
  }
  if (a.createdAt !== b.createdAt) {
    return a.createdAt.localeCompare(b.createdAt);
  }
  return a.id.localeCompare(b.id);
}

/**
 * Unifies a conversation's pending live approvals and open proposals into one left-to-right slide
 * deck: blocking live approvals first (oldest first), then open proposals (oldest first), so the
 * earliest waiting step is always focused first.
 */
export function buildDecisionItems(
  approvals: readonly ApprovalRecord[],
  proposals: readonly ActionProposalRecord[],
): readonly DecisionItem[] {
  const liveItems: DecisionItem[] = [...approvals]
    .sort(compareEarliestFirst)
    .map((record) => ({
      kind: "approval",
      id: `approval:${record.id}`,
      toolName: record.toolName,
      createdAt: record.createdAt,
      record,
    }));

  const proposalItems: DecisionItem[] = proposals
    .filter((record) => PROPOSAL_OPEN.has(record.status))
    .sort(compareEarliestFirst)
    .map((record) => ({
      kind: "proposal",
      id: `proposal:${record.id}`,
      toolName: record.toolName,
      createdAt: record.createdAt,
      record,
    }));

  return [...liveItems, ...proposalItems];
}

/**
 * Groups items by their user-facing tool/action title in order of first appearance, for compact
 * summary chips (e.g. "Gmail · 发送邮件 3 · Reddit · 发帖 2").
 */
export function summarizeDecisionClusters(
  items: readonly DecisionItem[],
  toolLabelOf: (toolName: string) => string,
): readonly DecisionCluster[] {
  const clusters: DecisionCluster[] = [];
  const indexByKey = new Map<string, number>();

  for (const item of items) {
    const label = approvalTitle(item.record, toolLabelOf(item.toolName));
    const existingIndex = indexByKey.get(label);
    if (existingIndex === undefined) {
      indexByKey.set(label, clusters.length);
      clusters.push({ key: label, label, count: 1, firstItemId: item.id });
    } else {
      const current = clusters[existingIndex]!;
      clusters[existingIndex] = { ...current, count: current.count + 1 };
    }
  }

  return clusters;
}

/**
 * Picks which slide should be expanded: keeps the current focus while it still waits; when it is
 * resolved and disappears, slides smoothly to the item now in that slot (or the previous slot if it
 * was last), falling back to the earliest waiting item.
 */
export function resolveActiveDecisionId(
  items: readonly DecisionItem[],
  selectedId: string | null,
  previousIds: readonly string[],
): string | null {
  if (items.length === 0) return null;
  if (selectedId && items.some((item) => item.id === selectedId)) {
    return selectedId;
  }
  if (selectedId) {
    const oldIndex = previousIds.indexOf(selectedId);
    if (oldIndex >= 0) {
      const present = new Set(items.map((item) => item.id));
      for (let i = oldIndex + 1; i < previousIds.length; i += 1) {
        const candidate = previousIds[i];
        if (candidate && present.has(candidate)) return candidate;
      }
      for (let i = oldIndex - 1; i >= 0; i -= 1) {
        const candidate = previousIds[i];
        if (candidate && present.has(candidate)) return candidate;
      }
    }
  }
  return items[0]!.id;
}

function parseJsonObject(raw: string): Record<string, unknown> | null {
  try {
    const parsed: unknown = JSON.parse(raw);
    return parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

function firstNonEmptyString(obj: Record<string, unknown>, keys: readonly string[]): string | null {
  for (const key of keys) {
    const val = obj[key];
    if (typeof val === "string" && val.trim()) return val.trim();
  }
  return null;
}

/**
 * Produces concise, distinguishable lines for a collapsed slide card so multiple items of the same
 * channel (e.g. four Gmail replies or multiple Reddit posts) are easy to tell apart before hovering.
 */
export function decisionSlidePreview(
  item: DecisionItem,
  toolLabelOf: (toolName: string) => string,
): DecisionSlidePreview {
  const toolLabel = toolLabelOf(item.toolName);
  const title = approvalTitle(item.record, toolLabel);
  const statusLabel = item.kind === "approval" ? "等待确认" : PROPOSAL_STATUS_LABELS[item.record.status];
  const isBlocking = item.kind === "approval";

  const args = parseJsonObject(item.record.payloadJson);
  if (args) {
    // Email / outbound message with recipient and subject: show recipient + subject instead of repeating sender account.
    if (typeof args.to === "string" && args.to.trim()) {
      const subject = typeof args.subject === "string" && args.subject.trim() ? args.subject.trim() : null;
      return {
        title,
        primary: args.to.trim(),
        secondary: subject,
        statusLabel,
        isBlocking,
      };
    }

    // Social post / forum / comment payloads (e.g. Reddit subreddit + title, channel + text).
    const community = firstNonEmptyString(args, ["subreddit", "channel", "target", "url", "path"]);
    const headline = firstNonEmptyString(args, ["title", "subject", "summary", "text", "body", "command", "targetLabel"]);
    if (community && headline && community !== headline) {
      return {
        title,
        primary: community,
        secondary: headline,
        statusLabel,
        isBlocking,
      };
    }
    if (headline) {
      return {
        title,
        primary: headline,
        secondary: community && community !== headline ? community : null,
        statusLabel,
        isBlocking,
      };
    }
  }

  // Fallback: reuse shared approvalLine / describeApproval summary without repeating the title prefix.
  const line = approvalLine(item.record, toolLabel);
  const stripped = line.startsWith(`${title}：`)
    ? line.slice(title.length + 1).trim()
    : line.startsWith(`${title} · `)
      ? line.slice(title.length + 3).trim()
      : line === title
        ? ""
        : line;
  if (stripped) {
    return {
      title,
      primary: stripped,
      secondary: null,
      statusLabel,
      isBlocking,
    };
  }

  const { subject } = describeApproval(item.record.payloadJson);
  const firstLine = subject.body.split("\n").find((entry) => entry.trim())?.trim() ?? subject.heading;
  return {
    title,
    primary: firstLine,
    secondary: null,
    statusLabel,
    isBlocking,
  };
}
