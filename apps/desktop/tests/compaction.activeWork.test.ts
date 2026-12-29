import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { SessionManager } from "@earendil-works/pi-coding-agent";
import { DomainChanges } from "../src/main/domain/domainChanges";
import { TaskService } from "../src/main/domain/taskService";
import {
  ACTIVE_WORK_MARKER,
  activeStageOf,
  buildActiveWorkAnchor,
  buildContextSections,
} from "../src/main/pi/projectContext";
import type { TaskFlowStage, TaskFlowStages } from "../src/shared/domain";
import { buildSessionHandoff } from "../src/main/pi/sessionRotation";
import { openJinnDatabase } from "../src/main/storage/database";
import { resolveJinnPaths, type JinnPaths } from "../src/main/storage/paths";
import { JinnRepositories } from "../src/main/storage/repositories";
import { TaskRepository } from "../src/main/storage/taskRepository";

/**
 * S0 压缩/轮转期 Active Work 实时锚定：线程存在 running/waiting/blocked 活跃任务时，
 * `before_agent_start`（任务上下文段）与 `buildSessionHandoff`（轮转交接）都从 SQLite 实时
 * 拼装精简 ACTIVE WORK 锚点（目标、任务、阶段、约束、验收标准要点、阻塞项）；无活跃任务时不输出。
 */

const tempDirs: string[] = [];

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

interface AnchorRig {
  readonly paths: JinnPaths;
  readonly repos: JinnRepositories;
  readonly tasks: TaskService;
  close(): void;
}

async function bootAnchorStack(): Promise<AnchorRig> {
  const root = mkdtempSync(join(tmpdir(), "jinn-s0-anchor-"));
  tempDirs.push(root);
  const paths = resolveJinnPaths({ homeDir: join(root, "home"), userDataDir: join(root, "ud") });
  const db = await openJinnDatabase(":memory:");
  const repos = new JinnRepositories(db.client);
  await repos.upsertThread({
    id: "thr-aw",
    title: "锚点对话",
    partnerId: "boss",
    goalId: null,
    workspacePath: null,
    workspacePaths: [],
    piSessionPath: join(paths.sessionsDir, "thr-aw.jsonl"),
    state: "idle",
    pinned: false,
    updatedAt: new Date().toISOString(),
  });
  const tasks = new TaskService(new TaskRepository(db.client), new DomainChanges());
  return {
    paths,
    repos,
    tasks,
    close: () => {
      db.close();
      rmSync(root, { recursive: true, force: true });
    },
  };
}

function handoffManager(): Pick<SessionManager, "getBranch"> {
  return {
    getBranch: () => [
      { id: "last", type: "message", message: { role: "user", content: "继续任务" } },
    ],
  } as unknown as Pick<SessionManager, "getBranch">;
}

describe("S0 压缩/轮转期 ACTIVE WORK 锚定", () => {
  it("活跃任务时拼装精简锚点：任务、约束、验收标准与阻塞项齐全；任务完成后消失", async () => {
    const rig = await bootAnchorStack();
    try {
      await rig.tasks.upsertTask({
        id: "t-aw",
        title: "重构登录模块",
        threadId: "thr-aw",
        status: "running",
        boundaries: "不得改动支付模块；不引入新依赖。",
        acceptanceCriteria: "登录流程可通过；相关测试全绿。",
      });

      const anchor = await buildActiveWorkAnchor(rig.repos, "thr-aw");
      expect(anchor).toContain(ACTIVE_WORK_MARKER);
      expect(anchor).toContain("重构登录模块");
      expect(anchor).toContain("不得改动支付模块");
      expect(anchor).toContain("登录流程可通过");
      expect(anchor).toContain("{{task:t-aw}}");

      // 阻塞项进入锚点；nextAction 保持宿主内部（与既有任务段契约一致）。
      await rig.tasks.upsertTask({
        id: "t-aw",
        status: "blocked",
        blockedReason: "等待测试账号开通",
        nextAction: "拿到账号后先跑登录链路",
      });
      const blockedAnchor = await buildActiveWorkAnchor(rig.repos, "thr-aw");
      expect(blockedAnchor).toContain("等待测试账号开通");
      expect(blockedAnchor).not.toContain("拿到账号后先跑登录链路");

      // 轮转交接：提供锚点时写入交接文本，未提供时不出现。
      const handoff = buildSessionHandoff("旧摘要", handoffManager(), null, 12, blockedAnchor);
      expect(handoff).toContain("旧摘要");
      expect(handoff).toContain("等待测试账号开通");
      const plain = buildSessionHandoff("旧摘要", handoffManager(), null);
      expect(plain).not.toContain("等待测试账号开通");
      expect(plain).not.toContain(ACTIVE_WORK_MARKER);

      // 任务完成：无活跃任务 → 空锚点，交接文本同样不再包含。
      await rig.tasks.upsertTask({ id: "t-aw", status: "done", blockedReason: null, nextAction: null });
      expect(await buildActiveWorkAnchor(rig.repos, "thr-aw")).toBe("");
      const doneHandoff = buildSessionHandoff("旧摘要", handoffManager(), null, 12, "");
      expect(doneHandoff).not.toContain(ACTIVE_WORK_MARKER);
    } finally {
      rig.close();
    }
  });

  it("锚点经真实存储取阶段：未挂接子任务时回退第 1 阶段（现有合同不回退丢失）", async () => {
    const rig = await bootAnchorStack();
    try {
      await rig.tasks.upsertTask({
        id: "t-stage",
        title: "分阶段交付任务",
        threadId: "thr-aw",
        status: "running",
      });
      // 真实存储路径：加两个阶段（初始都 locked），任务未挂接任何阶段。
      let flowVersion = 1;
      const addStage = async (label: string): Promise<void> => {
        const result = await rig.tasks.updateTaskFlowStages({
          taskId: "t-stage",
          expectedFlowVersion: flowVersion,
          operation: { kind: "add_stage", label },
        });
        flowVersion = result.flowVersion;
      };
      await addStage("阶段一");
      await addStage("阶段二");

      const anchor = await buildActiveWorkAnchor(rig.repos, "thr-aw");
      expect(anchor).toContain("当前阶段：阶段一");
    } finally {
      rig.close();
    }
  });

  it("activeStageOf：优先 stepId，其次最新 unlocked，再次 pending_wake，最后回退第 1 阶段", () => {
    const stage = (id: string, unlockStatus: TaskFlowStage["unlockStatus"]): TaskFlowStage => ({
      id,
      label: id,
      round: 1,
      unlockStatus,
      unlockKey: unlockStatus === "pending_wake" ? `key-${id}` : null,
      unlockedAt: unlockStatus === "unlocked" ? "2026-12-26T00:00:00.000Z" : null,
    });
    const stages = (...items: readonly TaskFlowStage[]): TaskFlowStages => ({ schemaVersion: 1, items });

    // stepId 优先：挂接哪个阶段就显示哪个。
    const attached = { stepId: "b", stages: stages(stage("a", "unlocked"), stage("b", "locked")) };
    expect(activeStageOf(attached)?.id).toBe("b");

    // 审查发现的 Bug：未挂接子任务时，任务已推进到后续阶段（最新 unlocked），
    // 旧实现回退 items[0] 会错显第 1 阶段。
    const advanced = {
      stepId: null,
      stages: stages(stage("a", "unlocked"), stage("b", "unlocked"), stage("c", "locked")),
    };
    expect(activeStageOf(advanced)?.id).toBe("b");
    const single = { stepId: null, stages: stages(stage("a", "locked"), stage("b", "unlocked")) };
    expect(activeStageOf(single)?.id).toBe("b");

    // 没有 unlocked 时取 pending_wake。
    const waking = { stepId: null, stages: stages(stage("a", "locked"), stage("b", "pending_wake")) };
    expect(activeStageOf(waking)?.id).toBe("b");

    // 全 locked 回退第 1 阶段；无阶段返回 null。
    const fresh = { stepId: null, stages: stages(stage("a", "locked"), stage("b", "locked")) };
    expect(activeStageOf(fresh)?.id).toBe("a");
    expect(activeStageOf({ stepId: null, stages: null })).toBeNull();
    expect(activeStageOf({ stepId: null, stages: stages() })).toBeNull();
  });

  it("每轮 before_agent_start 的任务上下文包含锚点，任务完成后锚点消失", async () => {
    const rig = await bootAnchorStack();
    try {
      await rig.tasks.upsertTask({
        id: "t-aw",
        title: "重构登录模块",
        threadId: "thr-aw",
        status: "running",
        boundaries: "不得改动支付模块。",
        acceptanceCriteria: "登录流程可通过。",
      });
      const input = {
        isAllowed: () => true,
        threadId: "thr-aw",
        role: "boss" as const,
        interactive: true,
        scratch: false,
        cwd: null,
        workspaces: [] as readonly string[],
        paths: { homeDir: rig.paths.homeDir, workspacesFile: rig.paths.workspacesFile },
        repos: rig.repos,
      };
      const sections = await buildContextSections(input);
      expect(sections.task.text).toContain(ACTIVE_WORK_MARKER);
      expect(sections.task.text).toContain("重构登录模块");
      expect(sections.task.text).toContain("不得改动支付模块");

      await rig.tasks.upsertTask({ id: "t-aw", status: "done" });
      const after = await buildContextSections(input);
      expect(after.task.text).not.toContain(ACTIVE_WORK_MARKER);
    } finally {
      rig.close();
    }
  });
});
