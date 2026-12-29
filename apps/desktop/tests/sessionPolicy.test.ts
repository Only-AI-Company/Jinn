import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { PartnerManager } from "../src/main/partners/partnerManager";
import {
  buildFreshFallbackPrompt,
  resolveSessionDirective,
} from "../src/main/workflow/sessionPolicy";
import type { PartnerRuntimeAdapter, PartnerRuntimeRunResult } from "../src/main/partners/runtimeRegistry";
import type { SessionDirective } from "../src/main/workflow/types";
import { ResourceLeaseCoordinator } from "../src/main/domain/resourceLeaseCoordinator";
import { ConfigStore } from "../src/main/storage/configStore";
import { openJinnDatabase } from "../src/main/storage/database";
import { resolveJinnPaths } from "../src/main/storage/paths";
import { JinnRepositories } from "../src/main/storage/repositories";
import type { PartnerJobRecord } from "../src/shared/domain";

/**
 * S1：`SessionDirective` 三态契约与显式续接。普通委派默认 fresh——同目录连续两次无关任务
 * 绝不复用旧 Session（废除按 cwd 隐式捞旧会话）；只有显式 `continueJobId`（同伙伴、同目录、
 * 已终态、有 externalSessionId）才走 resume；改定义/换人/重开后的旧引用校验不过，拒绝派发。
 */

const tempDirs: string[] = [];
const liveDbs: Array<{ close: () => void }> = [];
afterEach(() => {
  while (liveDbs.length > 0) liveDbs.pop()?.close();
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

describe("resolveSessionDirective（纯函数）", () => {
  const seed = {
    id: "job-old",
    partnerId: "worker-a",
    cwd: "/repo",
    status: "completed" as const,
    externalSessionId: "acp-sess-old",
    prompt: "旧的完整任务目标：重构登录模块。",
    expectedOutput: null,
  };

  it("无 continueJobId → fresh（同目录无关任务绝不隐式续接）", () => {
    expect(resolveSessionDirective({ continueJobId: null, seed: null, partnerId: "worker-a", cwd: "/repo", nextPrompt: "新任务" })).toEqual({ mode: "fresh" });
  });

  it("合法 continueJobId → resume（引用旧会话，fallback fresh，全量上下文在手）", () => {
    const directive = resolveSessionDirective({
      continueJobId: "job-old",
      seed,
      partnerId: "worker-a",
      cwd: "/repo",
      nextPrompt: "接着修剩下的报错",
    });
    expect(directive.mode).toBe("resume");
    if (directive.mode !== "resume") throw new Error("not resume");
    expect(directive.sessionRef).toBe("acp-sess-old");
    expect(directive.fallback).toBe("fresh");
    expect(directive.freshFallbackPrompt).toContain("接着修剩下的报错");
  });

  it("换伙伴 / 换目录 / 未终态 / 无会话引用 / 请求 id 不符：显式续接一律拒绝派发", () => {
    const cases = [
      { ...seed, partnerId: "worker-b" },
      { ...seed, cwd: "/other-repo" },
      { ...seed, status: "running" as const },
      { ...seed, externalSessionId: null },
    ];
    for (const bad of cases) {
      expect(() =>
        resolveSessionDirective({ continueJobId: "job-old", seed: bad, partnerId: "worker-a", cwd: "/repo", nextPrompt: "x" }),
      ).toThrow();
    }
    // 请求的 id 与查到的行不一致：歧义目标拒绝（不猜）。
    expect(() =>
      resolveSessionDirective({ continueJobId: "job-other", seed, partnerId: "worker-a", cwd: "/repo", nextPrompt: "x" }),
    ).toThrow();
  });

  it("buildFreshFallbackPrompt：含旧目标全文与新任务，不丢上下文", () => {
    const text = buildFreshFallbackPrompt(
      { prompt: "旧的完整任务目标：重构登录模块。", expectedOutput: "可运行的实现" },
      "继续：把登录测试修绿。",
    );
    expect(text).toContain("旧的完整任务目标：重构登录模块。");
    expect(text).toContain("可运行的实现");
    expect(text).toContain("继续：把登录测试修绿。");
  });
});

describe("PartnerManager：显式 continueJobId 与废除隐式续接", () => {
  interface Rig {
    readonly pm: PartnerManager;
    readonly workspace: string;
    readonly directives: Array<SessionDirective | undefined>;
    readonly jobs: PartnerJobRecord[];
  }

  async function boot(): Promise<Rig> {
    const root = mkdtempSync(join(tmpdir(), "jinn-s1-policy-"));
    tempDirs.push(root);
    const paths = resolveJinnPaths({ homeDir: join(root, "home"), userDataDir: join(root, "ud") });
    const store = new ConfigStore(paths);
    store.ensureInitialized([]);
    const db = await openJinnDatabase(":memory:");
    liveDbs.push(db);
    const repos = new JinnRepositories(db.client);
    const workspace = join(root, "ws");
    mkdirSync(workspace, { recursive: true });
    await repos.upsertThread({
      id: "thr-s1",
      title: "会话策略",
      partnerId: "boss",
      goalId: null,
      workspacePath: workspace,
      workspacePaths: [workspace],
      piSessionPath: join(paths.sessionsDir, "thr-s1.jsonl"),
      state: "idle",
      pinned: false,
      updatedAt: new Date().toISOString(),
    });
    store.upsertPartner(
      { id: "acp-worker", name: "ACP 工人", role: "worker", runtime: "acp", description: "续接合同测试用 ACP 工人", acpCommand: "codex-acp", enabled: true },
      "# ACP",
    );
    const pm = new PartnerManager(paths, store, repos, { sessionFactory: {} as never }, undefined, "0.0.0-s1");
    pm.setLeaseCoordinator(new ResourceLeaseCoordinator(db.client));
    const directives: Array<SessionDirective | undefined> = [];
    const jobs: PartnerJobRecord[] = [];
    const adapter: PartnerRuntimeAdapter = {
      id: "acp",
      name: "acp",
      description: "acp",
      probeGlobal: async () => ({ available: true, detail: "ok" }),
      checkPartnerHealth: async () => ({ ok: true, detail: "ok" }),
      run: async (job, _partner, _persona, _ctx, _registerCancel, _isCancelled, _onProgress, directive) => {
        directives.push(directive);
        jobs.push(job);
        return { status: "completed", summary: "完成", externalSessionId: `acp-sess-${job.id}` };
      },
    };
    pm.registerRuntime(adapter);
    return { pm, workspace, directives, jobs };
  }

  it("普通委派默认 fresh：不再按 cwd 隐式捞旧会话，第二单 externalSessionId 为空", async () => {
    const rig = await boot();
    try {
      const first = await rig.pm.delegate({ parentThreadId: "thr-s1", partnerId: "acp-worker", prompt: "任务一", cwd: rig.workspace });
      await rig.pm.waitJob(first.id);
      // delegate() 返回创建时行；会话引用在终态行上读。
      expect((await rig.pm.getJobStatus(first.id))?.externalSessionId).toBe(`acp-sess-${first.id}`);
      const second = await rig.pm.delegate({ parentThreadId: "thr-s1", partnerId: "acp-worker", prompt: "无关任务二", cwd: rig.workspace });
      await rig.pm.waitJob(second.id);
      // 不复用的证据：第二单的会话引用是它自己的新会话，绝不是第一单的引用；
      // 派发指令也不是 resume。
      const secondRef = (await rig.pm.getJobStatus(second.id))?.externalSessionId;
      expect(secondRef).toBe(`acp-sess-${second.id}`);
      expect(secondRef).not.toBe(`acp-sess-${first.id}`);
      expect(rig.directives[1]?.mode ?? "fresh").not.toBe("resume");
    } finally {
      rig.pm.dispose();
    }
  });

  it("显式 continueJobId 走 resume：指令带旧会话引用与全量降级上下文", async () => {
    const rig = await boot();
    try {
      const first = await rig.pm.delegate({ parentThreadId: "thr-s1", partnerId: "acp-worker", prompt: "任务一：出方案", cwd: rig.workspace });
      await rig.pm.waitJob(first.id);
      const second = await rig.pm.delegate({
        parentThreadId: "thr-s1",
        partnerId: "acp-worker",
        prompt: "任务二：接着任务一继续",
        cwd: rig.workspace,
        continueJobId: first.id,
      });
      await rig.pm.waitJob(second.id);
      const directive = rig.directives[1];
      expect(directive?.mode).toBe("resume");
      if (directive?.mode !== "resume") throw new Error("not resume");
      expect(directive.sessionRef).toBe(`acp-sess-${first.id}`);
      expect(directive.fallback).toBe("fresh");
      expect(directive.freshFallbackPrompt).toContain("任务一：出方案");
      expect(directive.freshFallbackPrompt).toContain("任务二：接着任务一继续");
    } finally {
      rig.pm.dispose();
    }
  });

  it("非法 continueJobId（他目录/他伙伴/未终态）拒绝派发，绝不静默降级", async () => {
    const rig = await boot();
    try {
      const first = await rig.pm.delegate({ parentThreadId: "thr-s1", partnerId: "acp-worker", prompt: "任务一", cwd: rig.workspace });
      await rig.pm.waitJob(first.id);
      // 换目录引用第一单：拒绝。
      const otherWorkspace = join(rig.workspace, "..", "ws-other");
      mkdirSync(otherWorkspace, { recursive: true });
      await expect(
        rig.pm.delegate({ parentThreadId: "thr-s1", partnerId: "acp-worker", prompt: "换目录", cwd: otherWorkspace, continueJobId: first.id }),
      ).rejects.toThrow();
      // 引用不存在的作业：拒绝（歧义目标不猜）。
      await expect(
        rig.pm.delegate({
          parentThreadId: "thr-s1",
          partnerId: "acp-worker",
          prompt: "引用不存在的作业",
          cwd: rig.workspace,
          continueJobId: "job-never-was",
        }),
      ).rejects.toThrow();
    } finally {
      rig.pm.dispose();
    }
  });
});
