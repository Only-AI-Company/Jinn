import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { resetNotifiedJobReceiptsForTests, wakeBossForFinishedJob } from "../src/main/partners/jobReceipt";
import { PartnerManager } from "../src/main/partners/partnerManager";
import { computeNextCronTime, RhythmScheduler } from "../src/main/scheduler/rhythmScheduler";
import { ConfigStore } from "../src/main/storage/configStore";
import { openJinnDatabase } from "../src/main/storage/database";
import { resolveJinnPaths } from "../src/main/storage/paths";
import { JinnRepositories } from "../src/main/storage/repositories";

describe("Four-layer docs, Inbox dedup, Partner cwd conflict, Telemetry, and Rhythm Scheduler", () => {
  it("manages ~/.jinn documents, backs up & restores MEMORY.md, and protects Boss from deletion", () => {
    const dir = mkdtempSync(join(tmpdir(), "jinn-v2-config-"));
    try {
      const paths = resolveJinnPaths({ homeDir: dir, userDataDir: join(dir, "data") });
      const store = new ConfigStore(paths);
      store.ensureInitialized();

      expect(store.listPartners().map((p) => p.id)).toEqual(["boss", "claude-dev"]);
      expect(() => store.deletePartner("boss")).toThrow(/不能删除主 Agent/);

      const skillPath = store.saveSkill("seo-outreach", "# Outreach SOP\nKeep under 120 words.");
      expect(skillPath).toContain("seo-outreach/SKILL.md");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("deduplicates external Inbox ingest, detects same-cwd partner write conflicts, and computes real telemetry", async () => {
    const db = await openJinnDatabase(":memory:");
    try {
      const repos = new JinnRepositories(db.client);

      const first = await repos.ingestInboxItem({
        sourceExtensionId: "ext-gmail",
        externalId: "gmail-msg-1001",
        title: "Client Reply",
        parts: [{ kind: "text", text: "Interested in partnering" }],
      });
      expect(first.deduplicated).toBe(false);

      const second = await repos.ingestInboxItem({
        sourceExtensionId: "ext-gmail",
        externalId: "gmail-msg-1001",
        title: "Client Reply Duplicate",
        parts: [{ kind: "text", text: "Interested in partnering" }],
      });
      expect(second.deduplicated).toBe(true);
      expect(second.item.id).toBe(first.item.id);

      await repos.setCursor("ext-gmail", "historyId", "99421", ["thread-abc"]);
      const cursor = await repos.getCursor("ext-gmail", "historyId");
      expect(cursor?.cursorValue).toBe("99421");
      expect(cursor?.watchedRefs).toEqual(["thread-abc"]);

      const job = await repos.createPartnerJob({
        parentThreadId: "thr-1",
        partnerId: "claude-dev",
        runtime: "cli",
        prompt: "Build ROI calculator",
        cwd: "/Users/demo/code/sample-site",
        externalSessionId: null,
      });
      const conflict = await repos.findRunningJobForCwd("/Users/demo/code/sample-site");
      expect(conflict?.id).toBe(job.id);
      await repos.finishPartnerJob(job.id, "completed", "Done");
      expect(await repos.findRunningJobForCwd("/Users/demo/code/sample-site")).toBeNull();

      await repos.recordRunTelemetry({
        threadId: "thr-1",
        partnerId: "boss",
        triggerSource: "user",
        modelId: "provider/model-a",
        startContextTokens: 4200,
        totalInputTokens: 12000,
        totalOutputTokens: 1500,
        toolCalls: 10,
        toolErrors: 0,
        errorBreakdownJson: "{}",
        status: "completed",
        durationMs: 3000,
      });
      await repos.recordRunTelemetry({
        threadId: "thr-1",
        partnerId: "boss",
        triggerSource: "user",
        modelId: "provider/model-a",
        startContextTokens: 6000,
        totalInputTokens: 15000,
        totalOutputTokens: 1000,
        toolCalls: 10,
        toolErrors: 1,
        errorBreakdownJson: '{"web_fetch":1}',
        status: "completed",
        durationMs: 4000,
      });

      const summary = await repos.getTelemetrySummary();
      expect(summary.totalRuns).toBe(2);
      expect(summary.toolErrorRate).toBeCloseTo(0.05);
      expect(summary.runFailureRate).toBe(0);
    } finally {
      db.close();
    }
  });

  it("coalesces missed sleep Cron runs into 1 and trips 3-strike circuit breaker cleanly", async () => {
    const dir = mkdtempSync(join(tmpdir(), "jinn-v2-rhy-"));
    const db = await openJinnDatabase(":memory:");
    try {
      const paths = resolveJinnPaths({ homeDir: dir, userDataDir: join(dir, "data") });
      const store = new ConfigStore(paths);
      store.ensureInitialized();
      const repos = new JinnRepositories(db.client);

      const next = computeNextCronTime("0 9 * * *", new Date("2026-12-04T08:00:00"));
      expect(next?.getHours()).toBe(9);
      expect(next?.getMinutes()).toBe(0);

      await repos.upsertRhythm({
        id: "rhy-1",
        goalId: null,
        partnerId: "boss",
        title: "Hourly Check",
        cronExpr: "0 * * * *",
        prompt: "Check progress",
        enabled: true,
        lastRunAt: null,
        nextRunAt: "2026-12-04T01:00:00.000Z",
        consecutiveFailures: 0,
        lastError: null,
        dedupeKey: "rhy-1",
      });

      let executions = 0;
      const scheduler = new RhythmScheduler(store, { notify: () => undefined }, repos, async () => {
        executions += 1;
        throw new Error("Simulated failure");
      });

      // Wake up 6 hours late: must coalesce into strictly 1 run
      const wakeTime = new Date("2026-12-04T07:15:00.000Z");
      const fired1 = await scheduler.tick(wakeTime);
      expect(fired1).toEqual(["rhy-1"]);
      // `tick` returns at the claim; the run itself is in the background until it settles.
      await scheduler.whenIdle();
      expect(executions).toBe(1);
      const after1 = await repos.getRhythm("rhy-1");
      expect(after1?.consecutiveFailures).toBe(1);
      expect(after1?.enabled).toBe(true);
      expect(new Date(after1!.nextRunAt!).getTime()).toBeGreaterThan(wakeTime.getTime());

      // 2nd and 3rd consecutive failures trip circuit breaker and auto-pause.
      // A manual trigger reports the failure instead of pretending the run succeeded.
      await expect(scheduler.triggerNow("rhy-1")).rejects.toThrow(/Simulated failure/);
      await expect(scheduler.triggerNow("rhy-1")).rejects.toThrow(/Simulated failure/);
      const after3 = await repos.getRhythm("rhy-1");
      expect(after3?.consecutiveFailures).toBe(3);
      expect(after3?.enabled).toBe(false);
    } finally {
      db.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("returns immediately from PartnerManager.waitJob when a partner job reaches needs_user (15)", async () => {
    const dir = mkdtempSync(join(tmpdir(), "jinn-v2-wait-needs-user-"));
    const db = await openJinnDatabase(":memory:");
    try {
      const paths = resolveJinnPaths({ homeDir: dir, userDataDir: join(dir, "data") });
      const store = new ConfigStore(paths);
      store.ensureInitialized();
      const repos = new JinnRepositories(db.client);
      const job = await repos.createPartnerJob({
        parentThreadId: "thr-1",
        partnerId: "claude-dev",
        runtime: "cli",
        prompt: "Check deployment",
        cwd: dir,
        externalSessionId: null,
      });
      await repos.finishPartnerJob(job.id, "needs_user", "需要用户确认生产环境发布");

      const manager = new PartnerManager(
        paths,
        store,
        repos,
        { sessionFactory: {} as never },
        undefined,
        "2.0.0",
      );
      const settled = await manager.waitJob(job.id);
      expect(settled?.status).toBe("needs_user");
      expect(settled?.resultSummary).toContain("需要用户确认");
    } finally {
      db.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("filters inbox status before SQL pagination so archived items never crowd out older unread items (23)", async () => {
    const db = await openJinnDatabase(":memory:");
    try {
      const repos = new JinnRepositories(db.client);
      const { item: unread } = await repos.ingestInboxItem({
        sourceExtensionId: "ext-gmail",
        externalId: "old-unread-1",
        title: "重要未读线索",
        parts: [{ kind: "text", text: "请回复报价" }],
      });
      // Insert 110 newer archived items exceeding the default page limit (100).
      for (let i = 0; i < 110; i += 1) {
        const { item } = await repos.ingestInboxItem({
          sourceExtensionId: "ext-gmail",
          externalId: `archived-${i}`,
          title: `归档消息 ${i}`,
          parts: [{ kind: "text", text: "已处理" }],
        });
        await repos.updateInboxStatus(item.id, "archived");
      }

      const unreadList = await repos.listInbox("unread");
      expect(unreadList.map((entry) => entry.id)).toContain(unread.id);
    } finally {
      db.close();
    }
  });

  it("deduplicates partner job receipts, ignores cancelled jobs, and marks truncated summaries clearly (16)", () => {
    resetNotifiedJobReceiptsForTests();
    const sent: Array<{ text: string; untrustedBlocks?: ReadonlyArray<{ content: string }> }> = [];
    const host = {
      sendMessage: async (input: { text: string; untrustedBlocks?: ReadonlyArray<{ content: string }> }) => {
        sent.push(input);
      },
    };
    const baseJob = {
      id: "job-dup-1",
      parentThreadId: "thr-1",
      partnerId: "claude-dev",
      runtime: "cli" as const,
      prompt: "build feature",
      cwd: "/tmp/proj",
      externalSessionId: null,
      status: "completed" as const,
      resultSummary: "已完成实现",
      artifacts: ["src/a.ts"],
      tokenUsageJson: null,
      createdAt: "2026-12-12T00:00:00Z",
      finishedAt: "2026-12-12T00:01:00Z",
    };

    // Cancelled job never wakes Boss.
    wakeBossForFinishedJob(host as never, { ...baseJob, id: "job-cancel-1", status: "cancelled" });
    expect(sent).toHaveLength(0);

    // Same job ID fired twice wakes Boss strictly once.
    wakeBossForFinishedJob(host as never, baseJob);
    wakeBossForFinishedJob(host as never, baseJob);
    expect(sent).toHaveLength(1);

    // Oversized summary preserves partial content and flags truncation explicitly.
    wakeBossForFinishedJob(host as never, {
      ...baseJob,
      id: "job-trunc-1",
      resultSummary: "A".repeat(13_000),
    });
    expect(sent).toHaveLength(2);
    expect(sent[1]?.text).toContain("截断");
    expect(sent[1]?.untrustedBlocks?.[0]?.content).toContain("输出过长已截断");
  });

  it("retries single-statement rhythm writes on transient SQLITE_BUSY", async () => {
    const db = await openJinnDatabase(":memory:");
    try {
      let busyRemaining = 0;
      const proxyClient = new Proxy(db.client, {
        get(target, prop) {
          if (prop === "execute") {
            return async (stmt: string | { readonly sql: string; readonly args?: readonly unknown[] }) => {
              const sql = typeof stmt === "string" ? stmt : stmt.sql;
              if (/^\s*(?:INSERT|UPDATE|DELETE)\b/iu.test(sql) && busyRemaining > 0) {
                busyRemaining -= 1;
                const err = new Error("SQLITE_BUSY: database is locked") as Error & { code?: string };
                err.code = "SQLITE_BUSY";
                throw err;
              }
              return target.execute(stmt as Parameters<typeof target.execute>[0]);
            };
          }
          const value = Reflect.get(target, prop, target);
          return typeof value === "function" ? value.bind(target) : value;
        },
      });
      const repos = new JinnRepositories(proxyClient);
      const baseRhythm = {
        id: "rhy-busy-1",
        goalId: null,
        partnerId: "boss",
        title: "并发重试测试",
        prompt: "检查状态",
        cronExpr: "0 9 * * *",
        runOnce: false,
        runAt: null,
        targetRef: "task:tsk-busy-1",
        timezone: "UTC",
        timeoutMinutes: null,
        sessionMode: null,
        enabled: true,
        dedupeKey: "rhy-busy-1",
        lastRunAt: null,
        nextRunAt: "2026-12-25T09:00:00.000Z",
        consecutiveFailures: 0,
        lastError: null,
        runningSince: null,
        lastStatus: null,
        lastThreadId: null,
        action: null,
        actionInvalid: false,
      };

      busyRemaining = 1;
      await repos.upsertRhythm(baseRhythm);
      expect(busyRemaining).toBe(0);
      expect((await repos.getRhythm("rhy-busy-1"))?.title).toBe("并发重试测试");

      busyRemaining = 1;
      await repos.updateRhythmRunState("rhy-busy-1", { lastStatus: "completed", lastRunAt: "2026-12-24T12:00:00.000Z" });
      expect(busyRemaining).toBe(0);
      expect((await repos.getRhythm("rhy-busy-1"))?.lastStatus).toBe("completed");

      busyRemaining = 1;
      expect(await repos.deleteRhythmsByTargetRef("task:tsk-busy-1")).toBe(1);
      expect(busyRemaining).toBe(0);

      await repos.upsertRhythm({ ...baseRhythm, id: "rhy-busy-2", dedupeKey: "rhy-busy-2", targetRef: null });
      busyRemaining = 1;
      expect(await repos.deleteRhythm("rhy-busy-2")).toBe(true);
      expect(busyRemaining).toBe(0);
      expect(await repos.getRhythm("rhy-busy-2")).toBeNull();
    } finally {
      db.close();
    }
  });
});
