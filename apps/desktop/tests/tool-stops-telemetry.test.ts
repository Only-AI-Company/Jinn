import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createClient } from "@libsql/client";
import type { AgentSessionEvent } from "@earendil-works/pi-coding-agent";
import { afterEach, describe, expect, it } from "vitest";
import { TurnCounter } from "../src/main/pi/promptTurn";
import { stopKindOf } from "../src/main/safety/notDone";
import { noteToolCallStopped } from "../src/main/safety/toolStops";
import { openJinnDatabase } from "../src/main/storage/database";
import { JinnRepositories } from "../src/main/storage/repositories";

/**
 * A call the host stopped — a redline, or the person's refusal — is a decision that worked. Pi
 * reports it like a tool that failed; telemetry keeps the two apart.
 */

const tempDirs: string[] = [];

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

const ev = (event: unknown): AgentSessionEvent => event as AgentSessionEvent;

describe("Counting a turn's tool calls", () => {
  it("counts a refused and a blocked call as attempts, never as tools that failed", () => {
    const counter = new TurnCounter();
    noteToolCallStopped("c-refused", "rejected");
    noteToolCallStopped("c-blocked", "blocked");

    counter.handle(ev({ type: "tool_execution_start", toolCallId: "c-ok", toolName: "read" }));
    counter.handle(ev({ type: "tool_execution_end", toolCallId: "c-ok", toolName: "read", isError: false, result: {} }));
    // As Pi reports a stopped call on the real engine: a start, then an end with an error — the gate runs
    // inside the tool's wrapper. Counted once.
    counter.handle(ev({ type: "tool_execution_start", toolCallId: "c-refused", toolName: "gmail_send", args: {} }));
    counter.handle(ev({ type: "tool_execution_end", toolCallId: "c-refused", toolName: "gmail_send", isError: true, result: {} }));
    counter.handle(ev({ type: "tool_execution_start", toolCallId: "c-blocked", toolName: "bash", args: {} }));
    counter.handle(ev({ type: "tool_execution_end", toolCallId: "c-blocked", toolName: "bash", isError: true, result: {} }));
    // And one that only ends.
    noteToolCallStopped("c-unstarted", "blocked");
    counter.handle(ev({ type: "tool_execution_end", toolCallId: "c-unstarted", toolName: "bash", isError: true, result: {} }));
    // A tool that ran and failed.
    counter.handle(ev({ type: "tool_execution_start", toolCallId: "c-broken", toolName: "web_fetch", args: {} }));
    counter.handle(ev({ type: "tool_execution_end", toolCallId: "c-broken", toolName: "web_fetch", isError: true, result: {} }));

    expect(counter.counters).toMatchObject({
      toolCalls: 5,
      toolErrors: 1,
      blockedToolCalls: 2,
      rejectedToolCalls: 1,
      errorBreakdown: { web_fetch: 1 },
    });
  });

  it("counts a step parked for the person apart from a refusal, a block and a tool that failed", () => {
    // A run nobody was watching hands a step back instead of asking: no rule stopped it and nobody refused.
    noteToolCallStopped("c-parked", "deferred");
    const counter = new TurnCounter();
    counter.handle(ev({ type: "tool_execution_start", toolCallId: "c-parked", toolName: "gmail_send", args: {} }));
    counter.handle(ev({ type: "tool_execution_end", toolCallId: "c-parked", toolName: "gmail_send", isError: true, result: {} }));
    expect(counter.counters).toMatchObject({ toolCalls: 1, toolErrors: 0, blockedToolCalls: 0, rejectedToolCalls: 0, deferredToolCalls: 1 });
  });

  it("counts a card nobody answered in time as the host's stop, not as the person's refusal", () => {
    // Until 2026-12-13 it was counted as refused, and the rhythm's own record read "1 次未批准".
    noteToolCallStopped("c-unanswered", stopKindOf({ approvalId: "ap-1", status: "expired", note: null }));
    noteToolCallStopped("c-refused", stopKindOf({ approvalId: "ap-2", status: "denied", note: null, decidedByPerson: true }));
    const counter = new TurnCounter();
    for (const toolCallId of ["c-unanswered", "c-refused"]) {
      counter.handle(ev({ type: "tool_execution_start", toolCallId, toolName: "gmail_send", args: {} }));
      counter.handle(ev({ type: "tool_execution_end", toolCallId, toolName: "gmail_send", isError: true, result: {} }));
    }
    expect(counter.counters).toMatchObject({ toolCalls: 2, toolErrors: 0, blockedToolCalls: 1, rejectedToolCalls: 1, deferredToolCalls: 0 });
  });

  it("a stop is read once: a later failure under the same call id is an ordinary one", () => {
    noteToolCallStopped("c-once", "blocked");
    const counter = new TurnCounter();
    counter.handle(ev({ type: "tool_execution_end", toolCallId: "c-once", toolName: "bash", isError: true, result: {} }));
    counter.handle(ev({ type: "tool_execution_end", toolCallId: "c-once", toolName: "bash", isError: true, result: {} }));
    expect(counter.counters).toMatchObject({ toolCalls: 1, toolErrors: 1, blockedToolCalls: 1 });
  });

  it("counts a real promoted failure and a sibling success accurately in the same batch (21)", () => {
    const counter = new TurnCounter();
    counter.handle(ev({ type: "tool_execution_start", toolCallId: "c-batch-fail", toolName: "task_update" }));
    counter.handle(ev({ type: "tool_execution_start", toolCallId: "c-batch-ok", toolName: "gmail_sync_inbox" }));
    counter.handle(ev({ type: "tool_execution_end", toolCallId: "c-batch-fail", toolName: "task_update", isError: true, result: {} }));
    counter.handle(ev({ type: "tool_execution_end", toolCallId: "c-batch-ok", toolName: "gmail_sync_inbox", isError: false, result: {} }));
    expect(counter.counters).toMatchObject({
      toolCalls: 2,
      toolErrors: 1,
      blockedToolCalls: 0,
      rejectedToolCalls: 0,
      errorBreakdown: { task_update: 1 },
    });
  });
});

describe("Telemetry rows", () => {
  const run = (overrides: Partial<Parameters<JinnRepositories["recordRunTelemetry"]>[0]> = {}) => ({
    threadId: "thr-1",
    partnerId: "boss",
    triggerSource: "user" as const,
    modelId: "prov/model",
    startContextTokens: 100,
    totalInputTokens: 1000,
    totalOutputTokens: 200,
    toolCalls: 10,
    toolErrors: 0,
    errorBreakdownJson: "{}",
    status: "completed" as const,
    durationMs: 1000,
    ...overrides,
  });

  it("takes the context median over every run, not only the fifty the table shows", async () => {
    const db = await openJinnDatabase(":memory:");
    try {
      const repos = new JinnRepositories(db.client);
      // Sixty runs, context 1..60. A median over only the newest ten would sit near 56; the median
      // over every run is the middle value, 31.
      for (let n = 1; n <= 60; n += 1) {
        await repos.recordRunTelemetry(run({ startContextTokens: n, threadId: `thr-${n}` }));
      }
      const summary = await repos.getTelemetrySummary(10);
      expect(summary.recentRuns).toHaveLength(10);
      expect(summary.medianStartContextTokens).toBe(31);
    } finally {
      db.close();
    }
  });

  it("keep stopped calls apart from failures in the summary", async () => {
    const db = await openJinnDatabase(":memory:");
    try {
      const repos = new JinnRepositories(db.client);
      await repos.recordRunTelemetry(run({ toolCalls: 6, rejectedToolCalls: 3, blockedToolCalls: 2 }));
      const summary = await repos.getTelemetrySummary();
      expect(summary).toMatchObject({
        totalToolCalls: 6,
        totalToolErrors: 0,
        totalRejectedToolCalls: 3,
        totalBlockedToolCalls: 2,
        toolErrorRate: 0,
      });
    } finally {
      db.close();
    }
  });

  it("a database from before the change keeps its rows and gains the two counts", async () => {
    const dir = mkdtempSync(join(tmpdir(), "jinn-telemetry-migration-"));
    tempDirs.push(dir);
    const file = join(dir, "jinn-v2.sqlite");

    // The table as an earlier build made it.
    const old = createClient({ url: `file:${file}` });
    await old.executeMultiple(`
      CREATE TABLE IF NOT EXISTS run_telemetry (
        id TEXT PRIMARY KEY,
        thread_id TEXT NOT NULL,
        partner_id TEXT NOT NULL,
        trigger_source TEXT NOT NULL CHECK (trigger_source IN ('user', 'rhythm', 'worker_callback', 'inbox')),
        model_id TEXT NOT NULL,
        start_context_tokens INTEGER NOT NULL DEFAULT 0,
        total_input_tokens INTEGER NOT NULL DEFAULT 0,
        total_output_tokens INTEGER NOT NULL DEFAULT 0,
        tool_calls INTEGER NOT NULL DEFAULT 0,
        tool_errors INTEGER NOT NULL DEFAULT 0,
        error_breakdown_json TEXT NOT NULL DEFAULT '{}',
        status TEXT NOT NULL CHECK (status IN ('completed', 'failed', 'cancelled')),
        duration_ms INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_run_telemetry_created ON run_telemetry(created_at DESC);
      INSERT INTO run_telemetry (id, thread_id, partner_id, trigger_source, model_id, tool_calls, tool_errors, error_breakdown_json, status, duration_ms, created_at)
        VALUES ('tel-old', 'thr-1', 'boss', 'user', 'prov/old', 3, 1, '{"read":1}', 'completed', 10, '2026-12-01T00:00:00.000Z');
    `);
    old.close();

    // Opening it twice must be as harmless as once.
    const first = await openJinnDatabase(file);
    first.close();
    const db = await openJinnDatabase(file);
    try {
      const repos = new JinnRepositories(db.client);
      const rows = await db.client.execute("SELECT * FROM run_telemetry WHERE id = 'tel-old'");
      expect(rows.rows[0]).toMatchObject({ model_id: "prov/old", tool_calls: 3, tool_errors: 1, blocked_tool_calls: 0, rejected_tool_calls: 0 });
      // A worker's own run, the reason the table was rebuilt, is accepted.
      await repos.recordRunTelemetry(run({ triggerSource: "partner_job", blockedToolCalls: 1 }));
      expect(await repos.getTelemetrySummary()).toMatchObject({ totalRuns: 2, totalToolErrors: 1, totalBlockedToolCalls: 1 });
    } finally {
      db.close();
    }
  });
});
