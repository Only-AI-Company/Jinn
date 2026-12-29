import { describe, expect, it } from "vitest";
import type { ActionProposalRecord, ApprovalRecord } from "../../src/shared/domain";
import {
  buildDecisionItems,
  decisionSlidePreview,
  resolveActiveDecisionId,
  summarizeDecisionClusters,
} from "../../src/renderer/src/components/domains/decisionDeckModel";

function makeProposal(overrides: Partial<ActionProposalRecord> & { readonly id: string; readonly createdAt: string }): ActionProposalRecord {
  return {
    id: overrides.id,
    threadId: "t1",
    partnerId: "main",
    goalId: null,
    rhythmId: null,
    toolName: overrides.toolName ?? "gmail_send",
    actionSummary: overrides.actionSummary ?? "发送邮件",
    payloadJson:
      overrides.payloadJson ??
      JSON.stringify({
        account: "demo@example.com",
        to: "support@example.com",
        subject: "Re: Inquiry",
        body: "Hello there",
      }),
    inputDigest: `digest-${overrides.id}`,
    rawInputJson: "{}",
    status: overrides.status ?? "pending",
    reviseRequested: false,
    note: overrides.note ?? null,
    approvalId: null,
    createdAt: overrides.createdAt,
    decidedAt: null,
    executedAt: null,
  };
}

function makeApproval(overrides: Partial<ApprovalRecord> & { readonly id: string; readonly createdAt: string }): ApprovalRecord {
  return {
    id: overrides.id,
    threadId: "t1",
    partnerId: "main",
    toolName: overrides.toolName ?? "bash",
    actionSummary: overrides.actionSummary ?? "运行命令",
    payloadJson: overrides.payloadJson ?? JSON.stringify({ command: "git push origin main" }),
    idempotencyKey: `idem-${overrides.id}`,
    status: "pending",
    createdAt: overrides.createdAt,
    resolvedAt: null,
  };
}

const labelOf = (toolName: string): string => {
  if (toolName === "gmail_send") return "Gmail · 发送邮件";
  if (toolName === "reddit_post") return "Reddit · 发帖";
  if (toolName === "bash") return "运行命令";
  return toolName;
};

describe("decisionDeckModel", () => {
  it("orders blocking approvals first and sorts each group earliest-first (FIFO), excluding settled proposals", () => {
    const proposals = [
      makeProposal({ id: "p-new", createdAt: "2026-12-27T09:10:00.000Z" }),
      makeProposal({ id: "p-done", createdAt: "2026-12-27T09:00:00.000Z", status: "executed" }),
      makeProposal({ id: "p-denied", createdAt: "2026-12-27T09:01:00.000Z", status: "denied" }),
      makeProposal({ id: "p-old", createdAt: "2026-12-27T09:02:00.000Z" }),
      makeProposal({ id: "p-failed", createdAt: "2026-12-27T09:05:00.000Z", status: "failed" }),
    ];
    const approvals = [
      makeApproval({ id: "a-late", createdAt: "2026-12-27T09:12:00.000Z" }),
      makeApproval({ id: "a-early", createdAt: "2026-12-27T09:08:00.000Z" }),
    ];

    const items = buildDecisionItems(approvals, proposals);
    expect(items.map((item) => item.id)).toEqual([
      "approval:a-early",
      "approval:a-late",
      "proposal:p-old",
      "proposal:p-failed",
      "proposal:p-new",
    ]);
  });

  it("summarizes channel clusters in first-appearance order", () => {
    const items = buildDecisionItems(
      [],
      [
        makeProposal({ id: "p1", toolName: "gmail_send", createdAt: "2026-12-27T09:01:00.000Z" }),
        makeProposal({ id: "p2", toolName: "reddit_post", createdAt: "2026-12-27T09:02:00.000Z" }),
        makeProposal({ id: "p3", toolName: "gmail_send", createdAt: "2026-12-27T09:03:00.000Z" }),
      ],
    );

    expect(summarizeDecisionClusters(items, labelOf)).toEqual([
      { key: "Gmail · 发送邮件", label: "Gmail · 发送邮件", count: 2, firstItemId: "proposal:p1" },
      { key: "Reddit · 发帖", label: "Reddit · 发帖", count: 1, firstItemId: "proposal:p2" },
    ]);
  });

  it("advances focus cleanly when the active slide is settled", () => {
    const p1 = makeProposal({ id: "p1", createdAt: "2026-12-27T09:01:00.000Z" });
    const p2 = makeProposal({ id: "p2", createdAt: "2026-12-27T09:02:00.000Z" });
    const p3 = makeProposal({ id: "p3", createdAt: "2026-12-27T09:03:00.000Z" });
    const initial = buildDecisionItems([], [p1, p2, p3]);
    const prevIds = initial.map((item) => item.id);

    // Keeps current selection when still present
    expect(resolveActiveDecisionId(initial, "proposal:p2", prevIds)).toBe("proposal:p2");

    // Middle item resolved -> slides forward to p3
    const withoutMiddle = buildDecisionItems([], [p1, p3]);
    expect(resolveActiveDecisionId(withoutMiddle, "proposal:p2", prevIds)).toBe("proposal:p3");

    // Last item resolved -> slides back to p2
    const withoutLast = buildDecisionItems([], [p1, p2]);
    expect(resolveActiveDecisionId(withoutLast, "proposal:p3", prevIds)).toBe("proposal:p2");

    // All resolved -> null
    expect(resolveActiveDecisionId([], "proposal:p1", prevIds)).toBeNull();
  });

  it("distinguishes collapsed Gmail, Reddit, and bash slides by recipient/subject or target", () => {
    const items = buildDecisionItems(
      [makeApproval({ id: "a1", toolName: "bash", createdAt: "2026-12-27T09:00:00.000Z", payloadJson: JSON.stringify({ command: "git push origin main" }) })],
      [
        makeProposal({
          id: "g1",
          toolName: "gmail_send",
          createdAt: "2026-12-27T09:01:00.000Z",
          payloadJson: JSON.stringify({
            account: "demo@example.com",
            to: "help@support.example.com",
            subject: "Re: [Sample] demo request",
            body: "Thanks for the answers.",
          }),
        }),
        makeProposal({
          id: "r1",
          toolName: "reddit_post",
          createdAt: "2026-12-27T09:02:00.000Z",
          payloadJson: JSON.stringify({
            subreddit: "r/SideProject",
            title: "Launching our desktop agent",
            body: "Details...",
          }),
        }),
      ],
    );

    expect(decisionSlidePreview(items[0]!, labelOf)).toEqual({
      title: "运行命令",
      primary: "git push origin main",
      secondary: null,
      statusLabel: "等待确认",
      isBlocking: true,
    });

    expect(decisionSlidePreview(items[1]!, labelOf)).toEqual({
      title: "Gmail · 发送邮件",
      primary: "help@support.example.com",
      secondary: "Re: [Sample] demo request",
      statusLabel: "等你决定",
      isBlocking: false,
    });

    expect(decisionSlidePreview(items[2]!, labelOf)).toEqual({
      title: "Reddit · 发帖",
      primary: "r/SideProject",
      secondary: "Launching our desktop agent",
      statusLabel: "等你决定",
      isBlocking: false,
    });
  });
});
