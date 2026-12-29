import { describe, expect, it } from "vitest";
import { openJinnDatabase } from "../src/main/storage/database";
import { JinnRepositories } from "../src/main/storage/repositories";

describe("operational telemetry group summaries", () => {
  it("aggregates real tokens, cost and success rate by goal and rhythm", async () => {
    const db = await openJinnDatabase(":memory:");
    try {
      await db.client.execute({
        sql: `INSERT INTO goals (id, title, objective, success_criteria, thread_id, updated_at)
              VALUES (?, ?, '', '', ?, ?)`,
        args: ["goal-1", "季度目标", "thread-1", "2026-12-22T10:00:00.000Z"],
      });
      await db.client.execute({
        sql: `INSERT INTO rhythms (id, title, cron_expr, prompt, dedupe_key)
              VALUES (?, ?, ?, ?, ?)`,
        args: ["rhythm-1", "每日巡检", "0 9 * * *", "检查", "rhythm-1"],
      });
      const repos = new JinnRepositories(db.client);
      await repos.recordRunTelemetry({
        threadId: "thread-1", partnerId: "boss", triggerSource: "rhythm", rhythmId: "rhythm-1", goalId: "goal-1",
        modelId: "test/model", startContextTokens: 10, totalInputTokens: 100, totalOutputTokens: 50,
        toolCalls: 1, toolErrors: 0, errorBreakdownJson: "{}", status: "completed", durationMs: 10, costUsd: 0.12,
      });
      await repos.recordRunTelemetry({
        threadId: "thread-1", partnerId: "boss", triggerSource: "rhythm", rhythmId: "rhythm-1", goalId: "goal-1",
        modelId: "test/model", startContextTokens: 10, totalInputTokens: 200, totalOutputTokens: 100,
        toolCalls: 1, toolErrors: 1, errorBreakdownJson: "{}", status: "failed", durationMs: 10, costUsd: 0.08,
      });

      const summary = await repos.getTelemetrySummary();
      expect(summary.goalSummaries).toEqual([
        expect.objectContaining({ id: "goal-1", label: "季度目标", runs: 2, failedRuns: 1, totalTokens: 450, costUsd: 0.2, successRate: 0.5 }),
      ]);
      expect(summary.rhythmSummaries).toEqual([
        expect.objectContaining({ id: "rhythm-1", label: "每日巡检", runs: 2, failedRuns: 1, totalTokens: 450, costUsd: 0.2, successRate: 0.5 }),
      ]);
    } finally {
      db.close();
    }
  });
});
