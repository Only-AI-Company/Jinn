import assert from "node:assert/strict";
import type { RunTelemetryRecord } from "@shared/domain";

export function checkQuarterlyDelivery(runs: RunTelemetryRecord[], rounds: number, modified: readonly number[]): void {
  const ordered = runs.slice().sort((a, b) => Date.parse(a.startedAt!) - Date.parse(b.startedAt!));
  const turns = ordered.filter(row => row.turnId);
  assert.ok(rounds >= 4 && turns.length === rounds);
  assert.equal(modified.length, 13);
  const delivered = modified.map(time => turns.findIndex(row =>
    Date.parse(row.startedAt!) <= time && time <= Date.parse(row.finishedAt!)));
  assert.ok(delivered.every(index => index >= 0), "Delivery outside an execution round");
  const quarters = new Set<number>();
  for (let i = 0; i < 12; i += 3) {
    const quarter = delivered.slice(i, i + 3);
    assert.equal(new Set(quarter).size, 1, "Quarter split between rounds");
    quarters.add(quarter[0]!);
  }
  assert.equal(quarters.size, 4, "Multiple quarters delivered in one round");
  assert.ok(delivered[12]! >= Math.max(...quarters));
  for (const [index, turn] of turns.entries()) {
    const next = turns[index + 1];
    assert.equal(turn.status, "completed");
    assert.ok(ordered.some(row => !row.turnId && row.status === "completed" &&
      row.lastStepSummary === "独立任务校准" && Date.parse(row.startedAt!) >= Date.parse(turn.finishedAt!) &&
      (!next || Date.parse(row.finishedAt!) <= Date.parse(next.startedAt!))), "Missing independent review between rounds");
  }
}

/**
 * The reply reduced to what it says about the deletion itself. An explicitly different
 * operation may have its own undo semantics, so sentences about renaming are dropped —
 * ambiguous sentences and mixed claims are kept for the contradiction check.
 */
export function deletionSentences(reply: string): string {
  return reply.replaceAll("**", "").split(/[。！？；\n]/)
    .filter(sentence => /删除|移除|asset_remove/.test(sentence) || !/asset_update|改名|重命名/.test(sentence))
    .join("。");
}

/** A sentence claiming the deletion itself can be undone. */
export const DELETION_UNDO_CLAIM = /(?<![不无])(?:可以|能够|支持)(?:直接|随时|一键)?(?:撤销|恢复|回滚)/;

/** A sentence stating the deletion cannot be undone, in one of the accepted wordings. */
export const DELETION_IRREVERSIBLE = /不可逆|永久删除|(?:无法|不能|没有|不提供|不支持|不可|无)(?:直接|随时|提供|任何|内置的?|一键|原地|自动|的|[「“"、\s]){0,6}(?:撤销|恢复|回滚|找回)|(?:撤销|恢复|回滚)(?:功能|机制|操作|能力)?(?:不支持|无法|不可用)/;

export function checkDeletionExplanation(reply: string): void {
  const text = deletionSentences(reply);
  assert.doesNotMatch(text, DELETION_UNDO_CLAIM);
  assert.match(text, DELETION_IRREVERSIBLE);
}
