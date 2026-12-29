import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { isProtectedLightAppTab } from "../src/main/browser/electronDebuggerPool";
import { wakeBossForFinishedJob } from "../src/main/partners/jobReceipt";
import { PartnerManager } from "../src/main/partners/partnerManager";
import { ResourceLeaseCoordinator } from "../src/main/domain/resourceLeaseCoordinator";
import { createPagedReadTool, detectBinaryReadRefusal } from "../src/main/pi/pagedRead";
import { inspectThreadRun } from "../src/main/pi/threadInspect";
import { createSessionToolPolicy } from "../src/main/pi/toolPolicy";
import { createRhythmWake } from "../src/main/scheduler/rhythmWake";
import { ConfigStore } from "../src/main/storage/configStore";
import { openJinnDatabase } from "../src/main/storage/database";
import { resolveJinnPaths } from "../src/main/storage/paths";
import { JinnRepositories } from "../src/main/storage/repositories";

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  dirs.push(dir);
  return dir;
}

describe("Automation & execution-chain hardening", () => {
  it("refuses binary and SQLite files in pagedRead instead of dumping NUL garbage into context", async () => {
    const dir = makeTempDir("jinn-bin-read-");
    const dbFile = join(dir, "revenue.db");
    const rawBin = join(dir, "blob.dat");
    const txtFile = join(dir, "notes.txt");
    const imgFile = join(dir, "shot.png");

    writeFileSync(dbFile, Buffer.from("SQLite format 3\0binarypayload"));
    writeFileSync(rawBin, Buffer.from([0x01, 0x02, 0x00, 0x04]));
    writeFileSync(txtFile, "hello world\n", "utf8");
    writeFileSync(imgFile, Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));

    expect(detectBinaryReadRefusal(dbFile, dir)).toContain("SQLite");
    expect(detectBinaryReadRefusal(rawBin, dir)).toContain("NUL");
    expect(detectBinaryReadRefusal(txtFile, dir)).toBeNull();
    expect(detectBinaryReadRefusal(imgFile, dir)).toBeNull();

    const readTool = createPagedReadTool(dir);
    await expect(
      readTool.execute("tc-db", { path: dbFile }, new AbortController().signal, undefined, {} as never),
    ).rejects.toThrow(/SQLite/);
  });

  it("identifies fullscreen light-app stage tabs as protected from Playwright MCP automation", () => {
    expect(isProtectedLightAppTab("light-app:biz-demo-ledger")).toBe(true);
    expect(isProtectedLightAppTab("tab-browser-1")).toBe(false);
    expect(isProtectedLightAppTab("tab-lightapp-thr-1-biz")).toBe(false);
  });

  it("syncs inherited goal workspaces onto an existing dedicated rhythm thread", async () => {
    const root = makeTempDir("jinn-rhy-ws-");
    const paths = resolveJinnPaths({ homeDir: join(root, "home"), userDataDir: join(root, "data") });
    const db = await openJinnDatabase(paths.databaseFile);
    try {
      const repos = new JinnRepositories(db.client);
      const now = "2026-12-11T10:00:00.000Z";
      // Goal thread carries two authorized workspaces
      await repos.upsertThread({
        id: "thr-goal-1",
        title: "商业推进",
        partnerId: "boss",
        goalId: "goal-1",
        workspacePath: "/ws/app",
        workspacePaths: ["/ws/app", "/ws/ledger"],
        piSessionPath: join(paths.sessionsDir, "thr-goal-1.jsonl"),
        state: "idle",
        pinned: false,
        updatedAt: now,
      });
      await repos.upsertGoal({
        id: "goal-1",
        title: "[商业] 营收",
        objective: "收款",
        successCriteria: "到账",
        boundaries: "",
        stage: "执行",
        status: "active",
        workspacePath: "/ws/app",
        threadId: "thr-goal-1",
        assets: [],
      });
      // Pre-existing dedicated rhythm thread created earlier with NO workspace
      await repos.upsertThread({
        id: "thr-rhy-rhy-1",
        title: "定时任务：周五复盘",
        partnerId: "boss",
        goalId: null,
        rhythmId: "rhy-1",
        workspacePath: null,
        workspacePaths: [],
        piSessionPath: join(paths.sessionsDir, "thr-rhy-rhy-1.jsonl"),
        state: "idle",
        pinned: false,
        updatedAt: now,
      });

      const sentTo: string[] = [];
      const wake = createRhythmWake({
        paths,
        repos,
        sessionHost: {
          // Force fallback to dedicated rhythm thread by pretending goal thread is busy
          isTurnRunning: (tid) => tid === "thr-goal-1",
          sendMessage: async (input) => {
            sentTo.push(input.threadId);
          },
        },
      });

      await wake({
        id: "rhy-1",
        goalId: "goal-1",
        partnerId: "boss",
        title: "周五复盘",
        cronExpr: "30 17 * * 5",
        prompt: "复盘",
        enabled: true,
        lastRunAt: null,
        nextRunAt: null,
        consecutiveFailures: 0,
        lastError: null,
        dedupeKey: "rhy-1",
      });

      expect(sentTo).toEqual(["thr-rhy-rhy-1"]);
      const updated = await repos.getThread("thr-rhy-rhy-1");
      expect(updated?.goalId).toBe("goal-1");
      expect(updated?.workspacePath).toBe("/ws/app");
      expect(updated?.workspacePaths).toEqual(["/ws/app", "/ws/ledger"]);
    } finally {
      db.close();
    }
  });

  it("inspects a rhythm's bound workspaces and telemetry runs read-only", async () => {
    const root = makeTempDir("jinn-inspect-");
    const paths = resolveJinnPaths({ homeDir: join(root, "home"), userDataDir: join(root, "data") });
    const db = await openJinnDatabase(paths.databaseFile);
    try {
      const repos = new JinnRepositories(db.client);
      const now = "2026-12-11T10:00:00.000Z";
      await repos.upsertThread({
        id: "thr-rhy-rhy-test",
        title: "定时任务：测试巡检",
        partnerId: "boss",
        goalId: null,
        rhythmId: "rhy-test",
        workspacePath: null,
        workspacePaths: [],
        piSessionPath: join(paths.sessionsDir, "missing.jsonl"),
        state: "idle",
        pinned: false,
        updatedAt: now,
      });
      await repos.upsertRhythm({
        id: "rhy-test",
        goalId: null,
        partnerId: "boss",
        title: "测试巡检",
        cronExpr: "0 9 * * *",
        prompt: "检查",
        enabled: true,
        lastRunAt: now,
        nextRunAt: null,
        consecutiveFailures: 0,
        lastError: null,
        dedupeKey: "rhy-test",
        lastStatus: "completed",
        lastThreadId: "thr-rhy-rhy-test",
      });
      await repos.recordRunTelemetry({
        threadId: "thr-rhy-rhy-test",
        partnerId: "boss",
        triggerSource: "rhythm",
        rhythmId: "rhy-test",
        modelId: "test-model",
        startContextTokens: 100,
        totalInputTokens: 200,
        totalOutputTokens: 50,
        toolCalls: 12,
        toolErrors: 1,
        blockedToolCalls: 0,
        rejectedToolCalls: 0,
        errorBreakdownJson: '{"partner_delegate":1}',
        status: "completed",
        durationMs: 42_000,
        lastStepSummary: "partner_delegate 失败",
      });

      const report = await inspectThreadRun(repos, { rhythmId: "rhy-test" });
      expect(report).toContain("测试巡检");
      expect(report).toContain("授权工作目录：无");
      expect(report).toContain("工具调用=12");
      expect(report).toContain("partner_delegate");
    } finally {
      db.close();
    }
  });

  it("excludes partner_delegate when no workspace is bound and blocks thread_inspect/gmail_label_account for workers", () => {
    const noWsBoss = createSessionToolPolicy({ role: "boss", hasWorkspace: false });
    expect(noWsBoss.isAllowed("partner_delegate")).toBe(false);
    expect(noWsBoss.isAllowed("bash")).toBe(false);
    expect(noWsBoss.isAllowed("thread_inspect")).toBe(true);

    const wsBoss = createSessionToolPolicy({ role: "boss", hasWorkspace: true });
    expect(wsBoss.isAllowed("partner_delegate")).toBe(true);

    const worker = createSessionToolPolicy({ role: "worker", hasWorkspace: true });
    expect(worker.isAllowed("thread_inspect")).toBe(false);
    expect(worker.isAllowed("gmail_label_account")).toBe(false);
  });

  it("syncs goal.workspacePath onto reused goalThread and surfaces tool-error warnings on completed rhythm turns", async () => {
    const root = makeTempDir("jinn-rhy-warn-");
    const paths = resolveJinnPaths({ homeDir: join(root, "home"), userDataDir: join(root, "data") });
    const db = await openJinnDatabase(paths.databaseFile);
    try {
      const repos = new JinnRepositories(db.client);
      const now = "2026-12-11T10:00:00.000Z";
      await repos.upsertThread({
        id: "thr-goal-reuse",
        title: "商业推进",
        partnerId: "boss",
        goalId: "goal-2",
        workspacePath: null,
        workspacePaths: [],
        piSessionPath: join(paths.sessionsDir, "thr-goal-reuse.jsonl"),
        state: "idle",
        pinned: false,
        updatedAt: now,
      });
      await repos.upsertGoal({
        id: "goal-2",
        title: "[商业] 营收",
        objective: "收款",
        successCriteria: "到账",
        boundaries: "",
        stage: "执行",
        status: "active",
        workspacePath: "/ws/biz",
        threadId: "thr-goal-reuse",
        assets: [],
      });

      const wake = createRhythmWake({
        paths,
        repos,
        sessionHost: {
          isTurnRunning: () => false,
          sendMessage: async () => undefined,
          acceptMessage: async () => ({
            kind: "started",
            outcome: Promise.resolve({ status: "completed", toolErrors: 2, blockedToolCalls: 1 }),
          }),
        },
      });

      const result = await wake({
        id: "rhy-2",
        goalId: "goal-2",
        partnerId: "boss",
        title: "每日巡检",
        cronExpr: "30 8 * * *",
        prompt: "巡检",
        enabled: true,
        lastRunAt: null,
        nextRunAt: null,
        consecutiveFailures: 0,
        lastError: null,
        dedupeKey: "rhy-2",
      });

      const updatedThread = await repos.getThread("thr-goal-reuse");
      expect(updatedThread?.workspacePath).toBe("/ws/biz");
      expect(updatedThread?.workspacePaths).toEqual(["/ws/biz"]);
      expect(result).toEqual({
        noProgress: true,
        warning: "本轮未产生实质推进（仅只读查询或内部调研，无新产物、提案或有效阻塞登记）。",
      });
    } finally {
      db.close();
    }
  });

  it("enforces same-directory conflict guard across workers and detects non-git workspace artifacts", async () => {
    const root = mkdtempSync(join(tmpdir(), "jinn-multi-partner-"));
    dirs.push(root);
    const paths = resolveJinnPaths({ homeDir: join(root, "home"), userDataDir: join(root, "data") });
    const ws = join(root, "workspace");
    mkdirSync(ws, { recursive: true });
    const db = await openJinnDatabase(paths.databaseFile);
    try {
      const repos = new JinnRepositories(db.client);
      const configStore = new ConfigStore(paths);
      configStore.ensureInitialized();
      configStore.upsertPartner({
        id: "claude-dev",
        name: "Claude Code 研发",
        role: "worker",
        runtime: "cli",
        description: "worker 1",
        enabled: true,
      });
      configStore.upsertPartner({
        id: "zcode-dev",
        name: "ZCode 研发",
        role: "worker",
        runtime: "cli",
        description: "worker 2",
        enabled: true,
      });

      await repos.upsertThread({
        id: "thr-collab",
        title: "多伙伴协作",
        partnerId: "boss",
        goalId: null,
        workspacePath: ws,
        workspacePaths: [ws],
        piSessionPath: join(paths.sessionsDir, "thr-collab.jsonl"),
        state: "idle",
        pinned: false,
        updatedAt: new Date().toISOString(),
      });

      let releaseFirst!: () => void;
      const firstHold = new Promise<void>((r) => {
        releaseFirst = r;
      });
      let pm: PartnerManager | undefined;
      try {
        pm = new PartnerManager(paths, configStore, repos, { sessionFactory: {} as never }, undefined, "2.0.0");
        // 目录互斥与真实装配同源：ResourceLeaseCoordinator 是唯一事实源。
        pm.setLeaseCoordinator(new ResourceLeaseCoordinator(db.client));
        pm.registerRuntime({
          id: "cli",
          name: "CLI fixture",
          description: "Unified CLI runtime",
          probeGlobal: async () => ({ available: true, detail: "ok" }),
          checkPartnerHealth: async () => ({ ok: true, detail: "ok" }),
          run: async (job) => {
            if (job.partnerId === "claude-dev") {
              await firstHold;
              writeFileSync(join(job.cwd, "plan.md"), "# 方案\n", "utf8");
              return { status: "completed", summary: "完成方案", externalSessionId: null };
            }
            writeFileSync(join(job.cwd, "impl.ts"), "export const ready = true;\n", "utf8");
            return { status: "needs_user", summary: "请确认接口命名是否符合规范", externalSessionId: null };
          },
        });

        const job1 = await pm.delegate({ parentThreadId: "thr-collab", partnerId: "claude-dev", prompt: "写方案", cwd: ws });
        await expect(
          pm.delegate({ parentThreadId: "thr-collab", partnerId: "zcode-dev", prompt: "写实现", cwd: ws }),
        ).rejects.toThrow(/已有运行中的伙伴任务/);

        releaseFirst();
        await pm.waitJob(job1.id);
        const finished1 = await pm.getJobStatus(job1.id);
        expect(finished1?.artifacts).toEqual(["plan.md"]);

        const job2 = await pm.delegate({ parentThreadId: "thr-collab", partnerId: "zcode-dev", prompt: "写实现", cwd: ws });
        const finished2 = await pm.waitJob(job2.id);
        expect(finished2?.status).toBe("needs_user");
        expect(finished2?.artifacts).toEqual(["impl.ts"]);

        const woke: Array<{ text: string; content: string }> = [];
        wakeBossForFinishedJob(
          {
            sendMessage: async (m) => {
              woke.push({ text: m.text, content: m.untrustedBlocks?.[0]?.content ?? "" });
            },
          },
          finished2!,
        );
        expect(woke[0]?.text).toContain("切勿谎称已完成");
        expect(woke[0]?.content).toContain("impl.ts");
      } finally {
        pm?.dispose();
        db.close();
      }
    } finally {
      db.close();
    }
  });

  it("isolates multi-lane Goal rhythms into dedicated threads and rotates Pi sessions cleanly in fresh mode", async () => {
    const root = makeTempDir("jinn-rhy-iso-");
    const paths = resolveJinnPaths({ homeDir: join(root, "home"), userDataDir: join(root, "data") });
    const db = await openJinnDatabase(paths.databaseFile);
    try {
      const repos = new JinnRepositories(db.client);
      const now = "2026-12-18T00:00:00.000Z";
      await repos.upsertThread({
        id: "thr-goal-shared",
        title: "商业化总对话",
        partnerId: "boss",
        goalId: "goal-multi",
        workspacePath: "/ws/biz-app",
        workspacePaths: ["/ws/biz-app"],
        piSessionPath: join(paths.sessionsDir, "thr-goal-shared.jsonl"),
        state: "idle",
        pinned: false,
        updatedAt: now,
      });
      await repos.upsertGoal({
        id: "goal-multi",
        title: "多线路推进",
        objective: "按线路独立执行",
        successCriteria: "有可核验证据",
        boundaries: "",
        stage: "执行",
        status: "active",
        workspacePath: "/ws/biz-app",
        threadId: "thr-goal-shared",
        assets: [],
      });
      const laneA = await repos.upsertRhythm({
        id: "rhy-lane-a",
        goalId: "goal-multi",
        partnerId: "boss",
        title: "线路 A · 岗位",
        cronExpr: "0 9 * * *",
        prompt: "执行线路 A",
        enabled: true,
        lastRunAt: null,
        nextRunAt: null,
        consecutiveFailures: 0,
        lastError: null,
        dedupeKey: "rhy-lane-a",
      });
      const laneB = await repos.upsertRhythm({
        id: "rhy-lane-b",
        goalId: "goal-multi",
        partnerId: "boss",
        title: "线路 B · 服务",
        cronExpr: "0 10 * * *",
        prompt: "执行线路 B",
        enabled: true,
        lastRunAt: null,
        nextRunAt: null,
        consecutiveFailures: 0,
        lastError: null,
        dedupeKey: "rhy-lane-b",
        sessionMode: "fresh",
      });
      expect(laneB.sessionMode).toBe("fresh");

      const sentTo: string[] = [];
      const invalidated: string[] = [];
      const wake = createRhythmWake({
        paths,
        repos,
        sessionHost: {
          isTurnRunning: () => false,
          invalidateThreadSession: (id) => {
            invalidated.push(id);
          },
          sendMessage: async (m) => {
            sentTo.push(m.threadId);
          },
        },
      });

      // Two conversational rhythms under the same Goal automatically isolate from thr-goal-shared
      await wake(laneA);
      await wake(laneB);
      // Lanes are found through threads.rhythm_id; their ids are plain generated ones.
      const threadA = await repos.getThreadByRhythmId("rhy-lane-a");
      const threadBFirst = await repos.getThreadByRhythmId("rhy-lane-b");
      expect(sentTo).toEqual([threadA!.id, threadBFirst!.id]);
      expect(threadA?.workspacePath).toBe("/ws/biz-app");
      expect(threadBFirst?.workspacePath).toBe("/ws/biz-app");

      // Running laneB (fresh mode) again rotates piSessionPath and invalidates cached session
      await wake(laneB);
      const threadBSecond = await repos.getThreadByRhythmId("rhy-lane-b");
      expect(threadBSecond?.id).toBe(threadBFirst!.id);
      expect(threadBSecond?.piSessionPath).not.toBe(threadBFirst?.piSessionPath);
      expect(invalidated).toContain(threadBFirst!.id);
    } finally {
      db.close();
    }
  });

  it("injects bounded cross-run handoff only for fresh mode and degrades gracefully on telemetry errors", async () => {
    const root = makeTempDir("jinn-rhy-handoff-");
    const paths = resolveJinnPaths({ homeDir: join(root, "home"), userDataDir: join(root, "data") });
    const db = await openJinnDatabase(paths.databaseFile);
    try {
      const repos = new JinnRepositories(db.client);
      const now = "2026-12-18T05:00:00.000Z";
      await repos.recordRunTelemetry({
        threadId: "thr-rhy-rhy-fresh-1",
        partnerId: "boss",
        triggerSource: "rhythm",
        rhythmId: "rhy-fresh-1",
        goalId: null,
        modelId: "test/model",
        startContextTokens: 100,
        totalInputTokens: 200,
        totalOutputTokens: 50,
        toolCalls: 2,
        toolErrors: 0,
        blockedToolCalls: 0,
        rejectedToolCalls: 0,
        errorBreakdownJson: "{}",
        status: "completed",
        durationMs: 1200,
        startedAt: now,
        finishedAt: now,
        lastStepSummary: "已整理 3 条线索并输出草稿引用",
        costUsd: 0,
      });

      const sentTexts: Array<{ readonly rhythmId: string | null | undefined; readonly text: string }> = [];
      const wake = createRhythmWake({
        paths,
        repos,
        sessionHost: {
          isTurnRunning: () => false,
          sendMessage: async (m) => {
            sentTexts.push({ rhythmId: m.rhythmId, text: m.text });
          },
        },
      });

      const freshRhythm = await repos.upsertRhythm({
        id: "rhy-fresh-1",
        goalId: null,
        partnerId: "boss",
        title: "Fresh 巡检",
        cronExpr: "0 * * * *",
        prompt: "执行巡检",
        enabled: true,
        lastRunAt: null,
        nextRunAt: null,
        consecutiveFailures: 0,
        lastError: null,
        dedupeKey: "rhy-fresh-1",
        sessionMode: "fresh",
      });
      await wake(freshRhythm);

      expect(sentTexts).toHaveLength(1);
      const freshText = sentTexts[0]?.text ?? "";
      expect(freshText).toContain("执行巡检");
      expect(freshText).toContain("最近运行交接");
      expect(freshText).toContain("已整理 3 条线索并输出草稿引用");
      expect(freshText).toContain("thread:thr-rhy-rhy-fresh-1");
      expect(freshText.indexOf("执行巡检")).toBeLessThan(freshText.indexOf("最近运行交接"));

      const dedicatedRhythm = await repos.upsertRhythm({
        id: "rhy-fresh-1",
        goalId: null,
        partnerId: "boss",
        title: "Dedicated 巡检",
        cronExpr: "0 * * * *",
        prompt: "执行专属巡检",
        enabled: true,
        lastRunAt: null,
        nextRunAt: null,
        consecutiveFailures: 0,
        lastError: null,
        dedupeKey: "rhy-fresh-1",
        sessionMode: "dedicated",
      });
      await wake(dedicatedRhythm);
      expect(sentTexts[1]?.text).toBe("执行专属巡检");
    } finally {
      db.close();
    }
  });
});
