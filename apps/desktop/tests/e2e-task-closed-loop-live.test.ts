import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { bootLiveHost, type LiveHostRig } from "./helpers/liveHost";
import { sseFinish, sseStart, sseText, sseToolCalls, toolResultTexts } from "./helpers/fakeModel";
import { expectLog } from "./helpers/strictLogs";

/**
 * P0-2 最小端到端任务闭环（非预种 DB，真实 Pi 1.11.0 会话 + HostBridge + Safety + PartnerManager + SQLite）：
 * 自然语言需求 → 记忆/上下文注入 → 建任务与认领 → 红线拦截不杀整轮 → 伙伴委派失败（含凭据脱敏）
 * → 主 Agent 换路委派替代伙伴 → 读取真实工作区交付物核验 → 回执落盘与重启零重派。
 */
describe("E2E non-seeded task closed loop on Pi 1.11.0", () => {
  const tempDirs: string[] = [];
  let rig: LiveHostRig | null = null;

  afterEach(async () => {
    if (rig) {
      await rig.close();
      rig = null;
    }
    for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  });

  it("completes demand -> context/memory -> permission guard -> partner failure -> alternative partner -> file verification -> durable receipt", async () => {
    rig = await bootLiveHost({ workLifecycle: true, workPartners: true });
    const workspace = mkdtempSync(join(tmpdir(), "jinn-e2e-loop-ws-"));
    tempDirs.push(workspace);
    const deliverablePath = join(workspace, "monthly-summary.md");

    // Seed an active memory rule (human-written) and two distinct worker partners; NO tasks or partner jobs are pre-seeded.
    await rig.memoryService.saveHuman("# 偏好\n- 交付汇总必须先核对真实文件再标记完成。\n", "e2e-init");
    rig.configStore.upsertPartner({
      id: "worker-primary",
      name: "主执行伙伴",
      role: "worker",
      runtime: "cli",
      description: "首选数据整理伙伴",
      enabled: true,
    });
    rig.configStore.upsertPartner({
      id: "worker-backup",
      name: "备用执行伙伴",
      role: "worker",
      runtime: "cli",
      description: "备用汇总伙伴",
      enabled: true,
    });

    const partnerManager = rig.partnerManager!;
    // Register deterministic local runtimes: worker-primary fails with a secret-shaped token;
    // worker-backup succeeds and writes the real deliverable into the authorized workspace.
    const invocations: string[] = [];
    partnerManager.registerRuntime({
      id: "cli",
      name: "E2E Fake Worker Runtime",
      description: "test",
      probeGlobal: async () => ({ available: true, detail: "ok" }),
      checkPartnerHealth: async () => ({ ok: true, detail: "ok" }),
      run: async (job) => {
        invocations.push(job.partnerId);
        if (job.partnerId === "worker-primary") {
          throw new Error("primary runner crashed: api_key=sk-secret-e2e999");
        }
        mkdirSync(workspace, { recursive: true });
        writeFileSync(deliverablePath, "# 月度汇总\n\n已支付总额：160 元（100 + 60）。\n", "utf8");
        return {
          status: "completed",
          summary: "已生成月度汇总文件 monthly-summary.md，汇总金额 160 元。",
          artifacts: [deliverablePath],
          externalSessionId: null,
        };
      },
    });

    // Ensure the vault masks the secret token in partnerManager logs and summaries.
    await rig.vault.setSecret("e2e_test_secret", "sk-secret-e2e999");

    const thread = await rig.sessionHost.createThread({
      title: "月度汇总闭环",
      workspacePath: workspace,
    });

    let createdTaskId = "";
    let failedJobId = "";
    let backupJobId = "";

    const extractJsonField = (texts: readonly string[], key: string): string | null => {
      for (const text of [...texts].reverse()) {
        const match = text.match(new RegExp(`"${key}"\\s*:\\s*"([^"]+)"`));
        if (match?.[1]) return match[1];
      }
      return null;
    };

    expectLog("failed before completion: primary runner crashed: api_key=");

    rig.onRespond(({ request, res, index }) => {
      sseStart(res);
      const priorResults = index > 1 ? toolResultTexts(request) : [];
      if (index === 1) {
        // Step 1: create task from natural language demand (non-seeded)
        sseToolCalls(res, [[
          "t-create",
          "task_update",
          {
            action: "upsert",
            title: "生成月度已支付汇总",
            description: "输出月度已支付总额并核对文件",
            acceptanceCriteria: "工作区存在 monthly-summary.md 且总额为 160 元",
            status: "pending",
          },
        ]]);
        sseFinish(res, "tool_calls");
        return;
      }
      if (index === 2) {
        createdTaskId = extractJsonField(priorResults, "id") ?? "";
        // Step 2: claim task as running + attempt a forbidden credential read (must be blocked without killing the turn)
        sseToolCalls(res, [
          ["t-claim", "task_update", { action: "upsert", id: createdTaskId, status: "running" }],
          ["r-redline", "read", { path: "~/.aws/credentials" }],
        ]);
        sseFinish(res, "tool_calls");
        return;
      }
      if (index === 3) {
        // Step 3: delegate to primary worker (will fail)
        sseToolCalls(res, [
          [
            "p-del-1",
            "partner_delegate",
            {
              partnerId: "worker-primary",
              prompt: "生成月度汇总到 monthly-summary.md",
              cwd: workspace,
              expectedOutput: "monthly-summary.md",
            },
          ],
          ["discover-wait", "tool_search", { query: "partner_wait" }],
        ]);
        sseFinish(res, "tool_calls");
        return;
      }
      if (index === 4) {
        failedJobId = extractJsonField(priorResults, "id") ?? "";
        // Step 4: wait for primary worker receipt
        sseToolCalls(res, [["p-wait-1", "partner_wait", { jobId: failedJobId, timeoutSec: 15 }]]);
        sseFinish(res, "tool_calls");
        return;
      }
      if (index === 5) {
        // Step 5: inspect primary failure and pivot to alternative partner (worker-backup)
        sseToolCalls(res, [[
          "p-del-2",
          "partner_delegate",
          {
            partnerId: "worker-backup",
            prompt: "主伙伴失败，请接手生成月度汇总到 monthly-summary.md",
            cwd: workspace,
            expectedOutput: "monthly-summary.md",
          },
        ]]);
        sseFinish(res, "tool_calls");
        return;
      }
      if (index === 6) {
        backupJobId = extractJsonField(priorResults, "id") ?? "";
        sseToolCalls(res, [["p-wait-2", "partner_wait", { jobId: backupJobId, timeoutSec: 15 }]]);
        sseFinish(res, "tool_calls");
        return;
      }
      if (index === 7) {
        // Step 6: read the real deliverable in workspace before settling
        sseToolCalls(res, [["r-verify", "read", { path: deliverablePath }]]);
        sseFinish(res, "tool_calls");
        return;
      }
      if (index === 8) {
        // Step 7: complete task with concrete verified evidence
        sseToolCalls(res, [[
          "t-done",
          "task_update",
          {
            action: "complete",
            id: createdTaskId,
            completionNote: `主伙伴 ${failedJobId} 失败后改派备用伙伴 ${backupJobId}；已实读 ${deliverablePath} 核实总额 160 元。`,
          },
        ]]);
        sseFinish(res, "tool_calls");
        return;
      }
      sseText(res, "已完成月度汇总核验并更新任务回执。");
      sseFinish(res, "stop");
    });

    await rig.sessionHost.sendMessage({
      threadId: thread.id,
      text: "请帮我完成月度已支付汇总，输出到工作区并核实结果。",
      model: rig.model,
    });

    // 1. First wire request carried real MEMORY.md + enabled-partners metadata
    const firstWire = JSON.stringify(rig.requests[0]);
    expect(firstWire).toContain("交付汇总必须先核对真实文件再标记完成");
    expect(firstWire).toContain("worker-primary");
    expect(firstWire).toContain("worker-backup");

    // 2. Redline 3 blocked ~/.aws/credentials cleanly without aborting the turn
    const step2Results = toolResultTexts(rig.requests[2]!).join("\n");
    expect(step2Results).toContain("敏感凭据");

    // 3. Failure recovery & alternative path: primary ran once (failed, redacted), backup ran once (succeeded)
    expect(invocations).toEqual(["worker-primary", "worker-backup"]);
    expect(createdTaskId).toBeTruthy();
    expect(failedJobId).toBeTruthy();
    expect(backupJobId).toBeTruthy();

    const failedJob = await rig.repos.getPartnerJob(failedJobId);
    const backupJob = await rig.repos.getPartnerJob(backupJobId);
    expect(failedJob?.status).toBe("failed");
    expect(failedJob?.resultSummary ?? "").not.toContain("sk-secret-e2e999");
    expect(backupJob?.status).toBe("completed");
    expect(existsSync(deliverablePath)).toBe(true);
    expect(readFileSync(deliverablePath, "utf8")).toContain("160 元");

    // 4. Verified file content reached the model before completion
    const verifyResults = toolResultTexts(rig.requests[7]!).join("\n");
    expect(verifyResults).toContain("已支付总额：160 元");

    // 5. Durable completion receipt & run telemetry persisted in SQLite
    const tasks = await rig.bridge.goals.listTasks!({});
    const settled = tasks.find((t) => t.id === createdTaskId);
    expect(settled).toMatchObject({
      id: createdTaskId,
      status: "done",
      completedBy: "agent",
    });
    expect(settled?.completionNote).toContain(backupJobId);
    expect(settled?.completionNote).toContain("160 元");

    const telemetry = await rig.repos.pageRunTelemetry({ taskId: createdTaskId, limit: 10 });
    expect(telemetry.items.length).toBeGreaterThanOrEqual(1);
    expect(telemetry.items[0]?.status).toBe("completed");

    // 6. Simulated restart recovery leaves zero stale jobs and triggers zero duplicate dispatches
    const staleCount = await partnerManager.reconcileStaleJobsOnStartup();
    expect(staleCount).toBe(0);
    expect(invocations).toEqual(["worker-primary", "worker-backup"]);
  }, 45_000);
});
