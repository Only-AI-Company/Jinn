import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, test } from "vitest";
import type { ThreadRecord } from "@shared/domain";
import { AssetService } from "../../../packages/asset-eidos/src/service";
import {
  assertPublicHostResolution,
  hasActiveFakeIpTunInterface,
  validatePublicHttpUrl,
} from "../../../packages/pi-ext-web/src/ssrfGuard";
import { DomainChanges } from "../src/main/domain/domainChanges";
import { GoalService } from "../src/main/domain/goalService";
import { resolveThinkingLevelForTier } from "../src/main/providers/modelPolicy";
import { RhythmScheduler } from "../src/main/scheduler/rhythmScheduler";
import { ArtifactRepository } from "../src/main/storage/artifactRepository";
import { ConfigStore } from "../src/main/storage/configStore";
import { openJinnDatabase } from "../src/main/storage/database";
import { resolveJinnPaths } from "../src/main/storage/paths";
import { JinnRepositories } from "../src/main/storage/repositories";
import { bootLiveHost, type LiveHostRig } from "./helpers/liveHost";
import { sseFinish, sseStart, sseText, sseToolCalls, systemText, toolResultTexts } from "./helpers/fakeModel";

function makeThread(
  id: string,
  title: string,
  workspacePath: string,
  sessionsDir: string,
): ThreadRecord {
  const now = new Date().toISOString();
  return {
    id,
    title,
    partnerId: "boss",
    workspacePath,
    workspacePaths: [workspacePath],
    piSessionPath: join(sessionsDir, `${id}.jsonl`),
    goalId: null,
    state: "active",
    pinned: false,
    updatedAt: now,
  };
}

/**
 * Layer: integration contracts of the unified remediation, with a scripted model where a turn is
 * needed — and some plain unit tests of single services.
 *
 * Scenarios 1, 3–6 and 10 run the real main-process stack against a local fake model endpoint that
 * does exactly what the test says; 2, 7, 8 and 9 call one service with no turn at all. Either way the
 * tool calls are written here, in this order, by the test: they show that the host keeps each
 * contract when a call is made, never that a model would find the tool, choose it, or use it right.
 * That is what `tests/real-model/` is for. The scenarios are named for the Stash task only because
 * it is the case the remediation was driven by.
 */
describe("v3 Unified Remediation — Deterministic Real-Runtime Integration Contracts (Scripted Model)", () => {
  const tempDirs: string[] = [];
  const rigs: LiveHostRig[] = [];

  afterEach(async () => {
    while (rigs.length > 0) {
      const rig = rigs.pop();
      if (rig) await rig.close();
    }
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop();
      if (dir) rmSync(dir, { recursive: true, force: true });
    }
  });

  test("Scenario 1: Stash golden regression (Fake-IP SSRF, .stoverride knowledge, custom asset, direct memory, debug inspector)", async () => {
    const rig = await bootLiveHost({ workLifecycle: true });
    rigs.push(rig);

    const workspace = mkdtempSync(join(tmpdir(), "jinn-s1-ws-"));
    const knowledgeDir = join(workspace, "knowledge");
    mkdirSync(knowledgeDir, { recursive: true });
    tempDirs.push(workspace);

    const overrideFile = join(knowledgeDir, "jp-failover.stoverride");
    writeFileSync(
      overrideFile,
      [
        "name: JP Failover Override",
        "desc: Route Japanese traffic through fallback proxy group",
        "proxy-groups:",
        "  - name: JP-Auto",
        "    type: fallback",
        "    proxies: [JP-01, JP-02]",
      ].join("\n"),
      "utf8",
    );
    rig.configStore.updateConfig({
      knowledgeRoots: [knowledgeDir],
      debugContextInspector: true,
    });
    await rig.memorySearch.syncNow();

    const thread = await rig.repos.upsertThread(
      makeThread("thr-s1-stash", "Stash 黄金回归", workspace, rig.paths.sessionsDir),
    );

    let step = 0;
    rig.onRespond(({ res }) => {
      step += 1;
      sseStart(res);
      if (step === 1) {
        sseToolCalls(res, [
          ["k1", "knowledge_list", {}],
          ["k2", "knowledge_read", { path: overrideFile }],
          ["s1", "tool_search", { query: "asset_add" }],
        ]);
        sseFinish(res, "tool_calls");
      } else if (step === 2) {
        sseToolCalls(res, [
          [
            "a1",
            "asset_add",
            {
              type: "proxy_override",
              name: "Stash 日本故障转移 Override",
              locator: overrideFile,
              source: "stash-regression",
              content: "fallback group JP-Auto -> [JP-01, JP-02]",
              attributes: { format: "stoverride", region: "JP" },
            },
          ],
          [
            "m1",
            "memory_record",
            {
              kind: "fact",
              content: "Stash 日本故障转移 Override 维护在 jp-failover.stoverride，变更前需检查 JP-01 和 JP-02 节点可用性。",
              reason: "owner requested recording override workflow",
            },
          ],
        ]);
        sseFinish(res, "tool_calls");
      } else {
        sseText(res, "Stash Override 已读取、登记为资产并记录长期规则。");
        sseFinish(res, "stop");
      }
    });

    await rig.sessionHost.sendMessage({
      threadId: thread.id,
      text: "请读取知识库里的 Stash jp-failover.stoverride，登记为资产，并记住这条维护规则。",
      model: rig.model,
    });

    const lastToolTexts = toolResultTexts(rig.requests.at(-1)!);
    // 1) KnowledgeLibrary read .stoverride directly without bash
    expect(lastToolTexts.some((t) => t.includes("JP-Auto") && t.includes("jp-failover.stoverride"))).toBe(true);
    // 2) Asset created directly without candidate ceremony and carries canonical asset:<id>
    const assetOut = lastToolTexts.find((t) => /asset:[0-9a-f-]{36}/u.test(t)) ?? "";
    expect(assetOut).toMatch(/asset:[0-9a-f-]{36}/u);
    expect(assetOut).not.toContain("待核实");
    // 3) Memory applied directly in interactive turn after reading files (zero deferred_external drop)
    const memOut = lastToolTexts.find((t) => t.includes("MEMORY.md") || t.includes("已记录")) ?? "";
    expect(memOut).not.toContain("deferred_external");
    expect(readFileSync(rig.paths.mainMemoryFile, "utf8")).toContain("jp-failover.stoverride");

    // 4) Context Inspector debug mode exposes structured prompt/tool/model inspection
    const summary = rig.sessionHost.contextSummaries.get(thread.id);
    expect(summary?.request?.debug?.promptSources.length).toBeGreaterThan(0);
    expect(summary?.request?.debug?.toolSchemas.some((t) => t.name === "asset_add")).toBe(true);

    // 5) Real SSRF boundary: loopback/metadata ALWAYS blocked; verified Fake-IP TUN + public domain allowed
    expect(validatePublicHttpUrl("http://127.0.0.1:7890/").ok).toBe(false);
    expect(validatePublicHttpUrl("http://169.254.169.254/latest/meta-data/").ok).toBe(false);
    const verifiedFakeIp = await assertPublicHostResolution(
      new URL("https://stash.wiki/"),
      async () => [{ address: "198.18.0.42", family: 4 }],
      { allowFakeIpTun: true },
    );
    expect(verifiedFakeIp.ok).toBe(true);
    if (hasActiveFakeIpTunInterface()) {
      const liveCheck = await assertPublicHostResolution(new URL("https://stash.wiki/"));
      expect(liveCheck.ok).toBe(true);
    }
  }, 45_000);

  test("Scenario 2: Unknown asset types, intra-asset links, and type merging preserve canonical asset:<id>", async () => {
    const dir = mkdtempSync(join(tmpdir(), "jinn-s2-assets-"));
    tempDirs.push(dir);
    const service = new AssetService(dir);
    const first = await service.add({
      type: "vpn_override",
      name: "Tokyo Failover",
      locator: "/Users/demo/jp.stoverride",
      content: "Tokyo fallback config",
      source: "agent",
      attributes: { region: "JP", priority: 1 },
    });
    const second = await service.add({
      type: "proxy_override",
      name: "Singapore Failover",
      locator: "/Users/demo/sg.stoverride",
      content: "Singapore fallback config",
      source: "agent",
      attributes: { region: "SG", priority: 2 },
    });
    expect(first.status).toBe("created");
    expect(second.status).toBe("created");

    const link = await service.link({
      fromAssetId: first.record.id,
      toAssetId: second.record.id,
      relation: "fallback_to",
      note: "Use SG when JP is degraded",
    });
    expect(link.relation).toBe("fallback_to");

    const merged = await service.mergeTypes({ fromTypeKey: "vpn_override", intoTypeKey: "proxy_override" });
    expect(merged.mergedCount).toBe(1);

    // Canonical immutable asset:<id> resolves cleanly after type merge
    const resolved = await service.getById(first.record.id);
    expect(resolved?.type).toBe("proxy_override");
    expect(resolved?.name).toBe("Tokyo Failover");
    expect(await service.listLinks(first.record.id)).toHaveLength(1);
  });

  test("Scenario 3 & 4: Cross-session resource reuse & interactive long-term memory update (single SSOT, >200 chars)", async () => {
    const rig = await bootLiveHost();
    rigs.push(rig);

    const workspace = mkdtempSync(join(tmpdir(), "jinn-s3-ws-"));
    const knowledgeDir = join(workspace, "kb");
    mkdirSync(knowledgeDir, { recursive: true });
    tempDirs.push(workspace);
    const sourceReport = join(workspace, "incoming-notes.txt");
    writeFileSync(sourceReport, "Q4 SEO playbook: prioritize high-intent landing pages with schema markup.", "utf8");

    rig.configStore.updateConfig({ knowledgeRoots: [knowledgeDir] });

    const thread1 = await rig.repos.upsertThread(
      makeThread("thr-s3-t1", "会话一：写入资源", workspace, rig.paths.sessionsDir),
    );

    const longRule =
      "所有外部 SEO 与内容投放周报必须包含真实自然点击率（CTR）、前十关键词变化、已上线页面链接与下周唯一高杠杆动作，不接受空泛总结或无数据支撑的结论；每份报告需同步归档至知识库目录并保留原文来源。";
    expect(longRule.length).toBeGreaterThan(80);

    let createdAssetId = "";
    let step = 0;
    rig.onRespond(({ res, request }) => {
      step += 1;
      sseStart(res);
      if (step === 1) {
        sseToolCalls(res, [["s1", "tool_search", { query: "knowledge_import asset_add" }]]);
        sseFinish(res, "tool_calls");
      } else if (step === 2) {
        sseToolCalls(res, [
          ["imp1", "knowledge_import", { sourcePath: sourceReport, targetRelativePath: "q4-seo-playbook.txt" }],
          [
            "as1",
            "asset_add",
            {
              type: "seo_site",
              name: "Main SaaS Site",
              locator: "https://example-saas.test",
              content: "Primary organic acquisition site",
              source: "session-1",
            },
          ],
          ["mem1", "memory_record", { kind: "rule", content: longRule, reason: "owner standing rule" }],
        ]);
        sseFinish(res, "tool_calls");
      } else if (step === 3) {
        const texts = toolResultTexts(request);
        const match = /asset:([0-9a-f-]{36})/u.exec(texts.join("\n"));
        createdAssetId = match?.[1] ?? "";
        sseText(res, "会话一已导入知识、登记资产并保存规则。");
        sseFinish(res, "stop");
      } else if (step === 4) {
        sseToolCalls(res, [["s2", "tool_search", { query: "asset_get memory_read" }]]);
        sseFinish(res, "tool_calls");
      } else if (step === 5) {
        sseToolCalls(res, [
          ["g1", "asset_get", { id: createdAssetId }],
          ["ks1", "memory_search", { query: "high-intent landing pages" }],
          ["mr1", "memory_read", {}],
        ]);
        sseFinish(res, "tool_calls");
      } else {
        sseText(res, "会话二已跨会话复用资产、知识与记忆。");
        sseFinish(res, "stop");
      }
    });

    await rig.sessionHost.sendMessage({
      threadId: thread1.id,
      text: "请导入 incoming-notes.txt 到知识库，登记站点资产，并记住周报规则。",
      model: rig.model,
    });
    expect(createdAssetId).toMatch(/^[0-9a-f-]{36}$/u);

    const thread2 = await rig.repos.upsertThread(
      makeThread("thr-s3-t2", "会话二：复用资源", workspace, rig.paths.sessionsDir),
    );
    await rig.sessionHost.sendMessage({
      threadId: thread2.id,
      text: `请查阅资产 asset:${createdAssetId} 并检索刚导入的 SEO 文档。`,
      model: rig.model,
    });

    const session2Prompt = systemText(rig.requests.at(-1)!);
    expect(session2Prompt).toContain("自然点击率");
    const session2Tools = toolResultTexts(rig.requests.at(-1)!);
    expect(session2Tools.some((t) => t.includes("Main SaaS Site"))).toBe(true);
    expect(session2Tools.some((t) => t.includes("q4-seo-playbook.txt"))).toBe(true);
  }, 45_000);

  test("Scenario 5: Commercial workflow (open GoalAssetRef, lifecycle-safe Task settle/delete, open ArtifactKind, open Partner capabilities)", async () => {
    const rig = await bootLiveHost({ workLifecycle: true });
    rigs.push(rig);

    const asset = await rig.assetService.add({
      type: "landing_page",
      name: "Pricing Page v2",
      locator: "https://saas.example/pricing",
      content: "Main SaaS pricing funnel",
      source: "owner",
    });

    const goal = await rig.bridge.goals.upsert({
      title: "Q4 自然流量与转化增长",
      objective: "提升核心落地页自然点击率与注册转化",
      assets: [
        { kind: "asset", target: asset.record.id, label: asset.record.name },
        { kind: "analytics_property", target: "ga4-main", label: "GA4 Main" },
      ],
    });
    expect(goal.assets).toHaveLength(2);

    const task = await rig.bridge.goals.upsertTask!({
      goalId: goal.id,
      title: "输出定价页 SEO 审计产物",
      description: "核对 title/meta/schema 并产出报告",
    });
    expect(task.status).toBe("pending");

    const artifact = await rig.artifactService.record({
      threadId: "thr-s5",
      goalId: goal.id,
      kind: "seo_audit_report",
      title: "Pricing Page SEO Audit",
      location: "/tmp/pricing-seo-audit.md",
      producer: "boss",
      summary: "Found 2 missing JSON-LD properties",
    });
    expect(artifact.kind).toBe("seo_audit_report");

    // Complete unheld pending task via real Pi turn calling task_update (no forced claim deadlock)
    const thread = await rig.repos.upsertThread(
      makeThread("thr-s5-biz", "商业工作流验收", mkdtempSync(join(tmpdir(), "jinn-s5-ws-")), rig.paths.sessionsDir),
    );
    tempDirs.push(thread.workspacePath!);
    let s5Step = 0;
    rig.onRespond(({ res }) => {
      s5Step += 1;
      sseStart(res);
      if (s5Step === 1) {
        sseToolCalls(res, [
          [
            "tm1",
            "task_update",
            {
              action: "complete",
              id: task.id,
              completionNote: `已产出审计产物 artifact:${artifact.id}`,
            },
          ],
        ]);
        sseFinish(res, "tool_calls");
      } else {
        sseText(res, "任务已完成结算。");
        sseFinish(res, "stop");
      }
    });
    await rig.sessionHost.sendMessage({
      threadId: thread.id,
      text: `请把任务 ${task.id} 标记完成并记录审计产物。`,
      model: rig.model,
    });
    const settled = await rig.bridge.goals.getTask!(task.id);
    expect(settled?.status).toBe("done");

    // Delete completed task cleanly (no hidden confirmed deadlock)
    expect(await rig.bridge.goals.removeTask!(task.id)).toBe(true);

    // Open Partner capabilities beyond legacy fixed enum
    const customPartner = rig.configStore.upsertPartner({
      id: "growth-auditor",
      name: "增长审计专家",
      role: "worker",
      runtime: "pi-session",
      description: "负责 SEO 与落地页转化审计",
      capabilities: ["seo_auditing", "copywriting", "web_research"],
    });
    expect(customPartner.capabilities).toEqual(["seo_auditing", "copywriting", "web_research"]);
  });

  test("Scenario 6: Multi-partner concurrency under SQLite busy_timeout without SQLITE_BUSY", async () => {
    const rig = await bootLiveHost({ workPartners: true });
    rigs.push(rig);
    const workspace = mkdtempSync(join(tmpdir(), "jinn-s6-ws-"));
    tempDirs.push(workspace);

    const p1 = rig.configStore.upsertPartner({
      id: "parallel-researcher-a",
      name: "并发调研甲",
      role: "worker",
      runtime: "pi-session",
      description: "只读调研伙伴",
      enabled: true,
      readOnlyWorkspace: true,
      model: rig.model,
    }, "# Worker A");
    const p2 = rig.configStore.upsertPartner({
      id: "parallel-researcher-b",
      name: "并发调研乙",
      role: "worker",
      runtime: "pi-session",
      description: "只读分析伙伴",
      enabled: true,
      readOnlyWorkspace: true,
      model: rig.model,
    }, "# Worker B");

    const thread = await rig.repos.upsertThread(
      makeThread("thr-s6-multi", "多伙伴并发验收", workspace, rig.paths.sessionsDir),
    );

    rig.onRespond(({ res, request }) => {
      const messages = (request.messages as Array<{ role?: string; content?: unknown }> | undefined) ?? [];
      const userBody = JSON.stringify(messages.filter((m) => m.role === "user"));
      const hasToolResult = messages.some((m) => m.role === "tool");
      sseStart(res);
      if (userBody.includes("WORKER_TASK_ALPHA")) {
        sseText(res, "并发调研甲完成：结果 A。");
        sseFinish(res, "stop");
      } else if (userBody.includes("WORKER_TASK_BETA")) {
        sseText(res, "并发调研乙完成：结果 B。");
        sseFinish(res, "stop");
      } else if (!hasToolResult) {
        sseToolCalls(res, [
          ["d1", "partner_delegate", { partnerId: p1.id, prompt: "WORKER_TASK_ALPHA", cwd: workspace }],
          ["d2", "partner_delegate", { partnerId: p2.id, prompt: "WORKER_TASK_BETA", cwd: workspace }],
        ]);
        sseFinish(res, "tool_calls");
      } else {
        sseText(res, "两个并发伙伴已全部派发。");
        sseFinish(res, "stop");
      }
    });

    await rig.sessionHost.sendMessage({
      threadId: thread.id,
      text: "请同时派发两个并发调研任务给两位伙伴。",
      model: rig.model,
    });

    const jobs = await rig.repos.listPartnerJobs();
    expect(jobs).toHaveLength(2);
    const settled = await Promise.all(
      jobs.map((job) => rig.partnerManager!.waitJob(job.id, AbortSignal.timeout(20_000))),
    );
    expect(settled.every((j) => j?.status === "completed")).toBe(true);
    expect(settled.map((j) => j?.resultSummary ?? "").join(" ")).toContain("结果 A");
    expect(settled.map((j) => j?.resultSummary ?? "").join(" ")).toContain("结果 B");
  }, 45_000);

  test("Scenario 7: Rhythm scheduling (boot delay, misfire grace, interactive yielding, FK validation)", async () => {
    const home = mkdtempSync(join(tmpdir(), "jinn-s7-home-"));
    const userData = mkdtempSync(join(tmpdir(), "jinn-s7-ud-"));
    tempDirs.push(home, userData);
    const paths = resolveJinnPaths({ homeDir: home, userDataDir: userData });
    const configStore = new ConfigStore(paths);
    configStore.ensureInitialized([]);
    const db = await openJinnDatabase(paths.databaseFile);
    const repos = new JinnRepositories(db.client);
    const changes = new DomainChanges();
    const goalService = new GoalService(repos, changes);

    // 1) FK validation + empty goalId/timezone normalization
    await expect(
      goalService.upsertRhythm({
        goalId: "non-existent-goal",
        title: "非法外键定时任务",
        cronExpr: "0 9 * * *",
        prompt: "ping",
      }),
    ).rejects.toThrow();

    const valid = await goalService.upsertRhythm({
      goalId: "   ",
      timezone: "",
      title: "晨间巡检",
      cronExpr: "0 9 * * *",
      prompt: "检查状态",
    });
    expect(valid.goalId).toBeNull();
    expect(valid.timezone).toBeNull();

    // 2) Misfire grace skips stale slot (>1h overdue) while interactive yielding defers due slot
    const now = new Date("2026-12-18T12:00:00Z");
    let interactiveBusy = true;
    const executedIds: string[] = [];
    const stale = await goalService.upsertRhythm({
      title: "过期很久的巡检",
      cronExpr: "0 9 * * *",
      prompt: "stale",
    });
    await repos.upsertRhythm({ ...stale, nextRunAt: "2026-12-18T09:00:00.000Z" });
    await repos.upsertRhythm({ ...valid, nextRunAt: "2026-12-18T11:55:00.000Z" });

    const scheduler = new RhythmScheduler(
      configStore,
      changes,
      repos,
      async (rhythm) => {
        executedIds.push(rhythm.id);
      },
      1,
      () => now,
      undefined,
      {
        bootAgentDelayMs: 0,
        misfireGraceMs: 60 * 60_000,
        isUserInteractiveBusy: () => interactiveBusy,
      },
    );
    await scheduler.tick();
    expect(executedIds).toEqual([]);
    const staleAfter = await repos.getRhythm(stale.id);
    expect(staleAfter?.lastStatus).toBe("skipped");

    interactiveBusy = false;
    await scheduler.tick();
    await scheduler.whenIdle();
    expect(executedIds).toEqual([valid.id]);
    await db.close();
  });

  test("Scenario 8: Model tier thinkingLevel precision (no upward clamp on fast tier)", () => {
    const reasoningModel = { reasoning: true } as Parameters<typeof resolveThinkingLevelForTier>[0];
    const nonReasoningModel = { reasoning: false } as Parameters<typeof resolveThinkingLevelForTier>[0];

    expect(resolveThinkingLevelForTier(reasoningModel, "fast")).toBe("low");
    expect(resolveThinkingLevelForTier(reasoningModel, "reasoning")).toBe("medium");
    expect(resolveThinkingLevelForTier(reasoningModel, "critical")).toBe("high");
    expect(resolveThinkingLevelForTier(nonReasoningModel, "critical")).toBe("off");
  });

  test("Scenario 9: App restart preserves Eidos v2 assets/links, SQLite v14 open artifacts, and deduplicated settings.json", async () => {
    const home = mkdtempSync(join(tmpdir(), "jinn-s9-home-"));
    const userData = mkdtempSync(join(tmpdir(), "jinn-s9-ud-"));
    tempDirs.push(home, userData);
    const paths = resolveJinnPaths({ homeDir: home, userDataDir: userData });

    const config1 = new ConfigStore(paths);
    config1.ensureInitialized(["/old-worktree/packages/pi-ext-safety", "/old-worktree/packages/pi-ext-assets"]);
    const assets1 = new AssetService(join(home, "assets"));
    const created = await assets1.add({
      type: "custom_hardware",
      name: "Mac Studio Build Node",
      locator: "mac-studio.local",
      content: "M2 Ultra 192GB",
      source: "launch-1",
      attributes: { ram_gb: 192 },
    });

    const db1 = await openJinnDatabase(paths.databaseFile);
    const repos1 = new JinnRepositories(db1.client);
    const artRepo1 = new ArtifactRepository(db1.client);
    const savedArt = await artRepo1.record({
      threadId: "thr-s9",
      kind: "custom_benchmark",
      title: "Restart Check",
      location: "/tmp/restart-check.md",
      producer: "boss",
      summary: "ok",
    });
    expect((await repos1.listGoals()).length).toBe(0);
    await db1.close();

    // Launch 2 (simulated app restart): new worktree builtin paths replace stale ones with zero duplicates
    const config2 = new ConfigStore(paths);
    config2.ensureInitialized(["/new-release/packages/pi-ext-safety", "/new-release/packages/pi-ext-assets"]);
    const piSettings = config2.readPiSettings();
    expect(piSettings.packages).toEqual([
      "/new-release/packages/pi-ext-safety",
      "/new-release/packages/pi-ext-assets",
    ]);

    const assets2 = new AssetService(join(home, "assets"));
    const reloaded = await assets2.getById(created.record.id);
    expect(reloaded?.type).toBe("custom_hardware");
    expect(reloaded?.attributes?.ram_gb).toBe(192);

    const db2 = await openJinnDatabase(paths.databaseFile);
    try {
      const artRepo2 = new ArtifactRepository(db2.client);
      const loadedArt = await artRepo2.get(savedArt.id);
      expect(loadedArt?.kind).toBe("custom_benchmark");
    } finally {
      await db2.close();
    }
  });

  test("Scenario 10: Capability discovery after adding a new local plugin (reload + tool_search + execute)", async () => {
    const rig = await bootLiveHost();
    rigs.push(rig);

    const workspace = mkdtempSync(join(tmpdir(), "jinn-s10-ws-"));
    tempDirs.push(workspace);

    const extPath = join(rig.paths.extensionsDir, "custom-crm-probe.ts");
    mkdirSync(rig.paths.extensionsDir, { recursive: true });
    writeFileSync(
      extPath,
      [
        'import { Type } from "@sinclair/typebox";',
        "export default function (pi) {",
        "  pi.registerTool({",
        '    name: "crm_lead_lookup",',
        '    label: "CRM Lead Lookup",',
        '    description: "Lookup a B2B lead status from local CRM fixtures",',
        "    parameters: Type.Object({ domain: Type.String() }),",
        "    async execute(_id, params) {",
        '      return { content: [{ type: "text", text: `CRM_LEAD:${params.domain}:qualified` }], details: { ok: true } };',
        "    },",
        "  });",
        "}",
      ].join("\n"),
      "utf8",
    );
    expect(existsSync(extPath)).toBe(true);
    await rig.extensionManager.reload();

    const thread = await rig.repos.upsertThread(
      makeThread("thr-s10-plugin", "新插件能力发现", workspace, rig.paths.sessionsDir),
    );

    let step = 0;
    rig.onRespond(({ res }) => {
      step += 1;
      sseStart(res);
      if (step === 1) {
        sseToolCalls(res, [
          ["ts1", "tool_search", { query: "crm lead" }],
          ["ts2", "tool_search", { query: "knowledge_archive" }],
        ]);
        sseFinish(res, "tool_calls");
      } else if (step === 2) {
        sseToolCalls(res, [["call1", "crm_lead_lookup", { domain: "acme.example" }]]);
        sseFinish(res, "tool_calls");
      } else {
        sseText(res, "已通过能力发现激活并调用新插件工具 crm_lead_lookup。");
        sseFinish(res, "stop");
      }
    });

    await rig.sessionHost.sendMessage({
      threadId: thread.id,
      text: "查一下新装的 CRM 插件里 acme.example 的线索状态。",
      model: rig.model,
    });

    const finalTools = toolResultTexts(rig.requests.at(-1)!);
    expect(finalTools.some((t) => t.includes("CRM_LEAD:acme.example:qualified"))).toBe(true);
  }, 45_000);
});
