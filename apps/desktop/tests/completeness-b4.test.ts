import { afterEach, describe, expect, it } from "vitest";
import { openJinnDatabase } from "../src/main/storage/database";
import { JinnRepositories } from "../src/main/storage/repositories";
import type { RunTelemetryRecord } from "../src/shared/domain";
import { formatRunCost } from "../src/shared/runFormat";

const databases: Array<Awaited<ReturnType<typeof openJinnDatabase>>> = [];
afterEach(() => {
  for (const db of databases.splice(0)) db.client.close();
});

async function seedRuns(): Promise<JinnRepositories> {
  const db = await openJinnDatabase(":memory:");
  databases.push(db);
  const repos = new JinnRepositories(db.client);
  for (let index = 0; index < 61; index += 1) {
    const status = index % 4 === 0 ? "failed" : "completed";
    const blocked = index % 3 === 0 ? 2 : 0;
    const cost = index % 5 === 0 ? 0.01 : 0;
    await db.client.execute({
      sql: `INSERT INTO run_telemetry
        (id, thread_id, partner_id, trigger_source, model_id, start_context_tokens, total_input_tokens,
         total_output_tokens, tool_calls, tool_errors, blocked_tool_calls, rejected_tool_calls,
         error_breakdown_json, browser_json, status, duration_ms, created_at, cost_usd)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      args: [
        `tel-${String(index).padStart(3, "0")}`,
        `thr-${index}`,
        "boss",
        index % 10 === 0 ? "partner_job" : "user",
        "test/model",
        index,
        100,
        50,
        2,
        status === "failed" ? 1 : 0,
        blocked,
        blocked,
        "{}",
        "{}",
        status,
        index * 10,
        new Date(Date.UTC(2026, 0, 1, 0, 0, index)).toISOString(),
        cost,
      ],
    });
  }
  return repos;
}

describe("B4 · V19 telemetry history pagination and filters", () => {
  it("pages every run once with stable keyset order and exact totals per filter", async () => {
    const repos = await seedRuns();
    const first = await repos.pageRunTelemetry({ limit: 20 });
    expect(first).toMatchObject({ total: 61, limit: 20, hasMore: true });
    expect(first.items).toHaveLength(20);

    const seen = new Set(first.items.map((run) => run.id));
    let cursor = first.nextCursor;
    let pages = 1;
    while (cursor) {
      const next = await repos.pageRunTelemetry({ limit: 20, cursor });
      expect(next.total).toBe(61);
      for (const run of next.items) {
        expect(seen.has(run.id)).toBe(false);
        seen.add(run.id);
      }
      cursor = next.nextCursor;
      pages += 1;
    }
    expect(pages).toBe(4);
    expect(seen.size).toBe(61);

    const failed = await repos.pageRunTelemetry({ filter: "failed", limit: 200 });
    expect(failed.total).toBe(16);
    expect(failed.items.every((run) => run.status === "failed")).toBe(true);

    const blocked = await repos.pageRunTelemetry({ filter: "blocked", limit: 200 });
    expect(blocked.total).toBe(21);
    expect(blocked.items.every((run) => run.blockedToolCalls > 0)).toBe(true);

    const partner = await repos.pageRunTelemetry({ triggerSource: "partner_job", limit: 200 });
    expect(partner.total).toBe(7);
    expect(partner.items.every((run) => run.triggerSource === "partner_job")).toBe(true);

    await expect(repos.pageRunTelemetry({ cursor: "not-a-cursor" })).rejects.toThrow(/游标无法识别/);
  });

  it("separates a run with tokens but no configured price from a run without consumption", () => {
    const base: RunTelemetryRecord = {
      id: "tel-cost",
      threadId: "thr",
      partnerId: "boss",
      triggerSource: "user",
      modelId: "test/model",
      startContextTokens: 1,
      totalInputTokens: 100,
      totalOutputTokens: 50,
      toolCalls: 0,
      toolErrors: 0,
      blockedToolCalls: 0,
      rejectedToolCalls: 0,
      errorBreakdownJson: "{}",
      browserJson: "{}",
      status: "completed",
      durationMs: 1,
      createdAt: "2026-01-01T00:00:00.000Z",
      costUsd: 0,
    };
    expect(formatRunCost(base).text).toBe("价格未知");
    expect(formatRunCost({ ...base, totalInputTokens: 0, totalOutputTokens: 0 }).text).toBe("—");
    expect(formatRunCost({ ...base, costUsd: 0.002 }).text).toBe("$0.0020");
  });
});
