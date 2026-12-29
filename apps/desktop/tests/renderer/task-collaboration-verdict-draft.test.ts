import { describe, expect, it } from "vitest";
import {
  carryoverDraftsFrom,
  EVIDENCE_PLACEHOLDERS,
  REASON_PLACEHOLDERS,
  verdictDraftValid,
  type VerdictDraft,
} from "../../src/renderer/src/components/domains/TaskCollaborationSection";
import type { TaskCollabChecklistItem } from "../../src/shared/taskIpc";

/**
 * Per-decision verdict requiredness (the friction contract): 通过 carries no required fields,
 * 退回 must say why, 缺证据 must cite evidence. The server's user door enforces the same rule.
 */

const CRITERIA = {
  schemaVersion: 1 as const,
  items: [
    { id: "crit-1", text: "数字对得上" },
    { id: "crit-2", text: "明细齐全" },
  ],
};

const draft = (patch: Partial<VerdictDraft>): VerdictDraft => ({ decision: null, reason: "", evidence: "", ...patch });

describe("verdict draft validity (per-decision requiredness)", () => {
  it("通过 may submit with an empty reason and no evidence refs", () => {
    const drafts = new Map([
      ["crit-1", draft({ decision: "pass" })],
      ["crit-2", draft({ decision: "pass" })],
    ]);
    expect(verdictDraftValid(CRITERIA, drafts)).toEqual({ ok: true, problem: null });
  });

  it("退回 with a blank reason is blocked; a filled reason passes without evidence", () => {
    const blank = new Map([
      ["crit-1", draft({ decision: "reject" })],
      ["crit-2", draft({ decision: "pass" })],
    ]);
    expect(verdictDraftValid(CRITERIA, blank)).toMatchObject({ ok: false, problem: expect.stringContaining("判定理由") });

    const explained = new Map([
      ["crit-1", draft({ decision: "reject", reason: "第二条明细缺失" })],
      ["crit-2", draft({ decision: "pass" })],
    ]);
    expect(verdictDraftValid(CRITERIA, explained)).toEqual({ ok: true, problem: null });
  });

  it("缺证据 with no evidence refs is blocked; citing evidence passes with a blank reason", () => {
    const bare = new Map([
      ["crit-1", draft({ decision: "missing" })],
      ["crit-2", draft({ decision: "pass" })],
    ]);
    expect(verdictDraftValid(CRITERIA, bare)).toMatchObject({ ok: false, problem: expect.stringContaining("可核验证据") });

    const cited = new Map([
      ["crit-1", draft({ decision: "missing", evidence: "file:report.md" })],
      ["crit-2", draft({ decision: "pass" })],
    ]);
    expect(verdictDraftValid(CRITERIA, cited)).toEqual({ ok: true, problem: null });
  });

  it("undecided criteria stay blocked", () => {
    const partial = new Map([["crit-1", draft({ decision: "pass" })]]);
    expect(verdictDraftValid(CRITERIA, partial)).toMatchObject({ ok: false, problem: expect.stringContaining("还有未判定的标准") });
  });

  it("placeholders mirror the requiredness so the hint matches what submit enforces", () => {
    expect(REASON_PLACEHOLDERS.reject).toContain("必填");
    expect(REASON_PLACEHOLDERS.pass).toContain("可留空");
    expect(REASON_PLACEHOLDERS.missing).toContain("可留空");
    expect(REASON_PLACEHOLDERS.none).toContain("可留空");
    expect(EVIDENCE_PLACEHOLDERS.missing).toContain("必填");
    expect(EVIDENCE_PLACEHOLDERS.pass).toContain("可留空");
    expect(EVIDENCE_PLACEHOLDERS.reject).toContain("可留空");
  });
});

describe("carry-over drafts from the previous round (沿用上轮判定)", () => {
  const checklistItem = (
    criterionId: string,
    text: string,
    decision: TaskCollabChecklistItem["decision"],
  ): TaskCollabChecklistItem => ({ criterionId, text, decision, reason: null });

  it("a) 全部上轮 pass → prefill satisfies the validator", () => {
    const checklist = [checklistItem("crit-1", "数字对得上", "pass"), checklistItem("crit-2", "明细齐全", "pass")];
    const merged = carryoverDraftsFrom(checklist, new Map());
    expect(merged.get("crit-1")).toEqual(draft({ decision: "pass" }));
    expect(merged.get("crit-2")).toEqual(draft({ decision: "pass" }));
    expect(verdictDraftValid(CRITERIA, merged)).toEqual({ ok: true, problem: null });
  });

  it("b) 上轮含 missing → still blocked and the criterion is named by name", () => {
    const checklist = [checklistItem("crit-1", "数字对得上", "pass"), checklistItem("crit-2", "明细齐全", "missing")];
    const merged = carryoverDraftsFrom(checklist, new Map());
    expect(verdictDraftValid(CRITERIA, merged)).toMatchObject({
      ok: false,
      problem: expect.stringContaining("明细齐全"),
    });
  });

  it("c) a manually chosen decision is never overridden and inputs are not mutated", () => {
    const manual = new Map([["crit-1", draft({ decision: "reject", reason: "数字不对" })]]);
    const checklist = [checklistItem("crit-1", "数字对得上", "pass"), checklistItem("crit-2", "明细齐全", "pass")];
    const merged = carryoverDraftsFrom(checklist, manual);
    expect(merged.get("crit-1")).toEqual(draft({ decision: "reject", reason: "数字不对" }));
    expect(merged.get("crit-2")).toEqual(draft({ decision: "pass" }));
    expect(manual.get("crit-1")).toEqual(draft({ decision: "reject", reason: "数字不对" }));
    expect(manual.size).toBe(1);
  });

  it("d) criteria without a previous verdict stay undecided and keep blocking", () => {
    const checklist = [checklistItem("crit-1", "数字对得上", "pass"), checklistItem("crit-2", "明细齐全", null)];
    const merged = carryoverDraftsFrom(checklist, new Map());
    expect(merged.has("crit-2")).toBe(false);
    expect(verdictDraftValid(CRITERIA, merged)).toMatchObject({
      ok: false,
      problem: expect.stringContaining("还有未判定的标准"),
    });
  });
});
