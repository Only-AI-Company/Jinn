import { describe, expect, it } from "vitest";
import type { TaskFlowStages, TaskStageUnlockStatus } from "../../src/shared/domain";
import {
  selectThreadTaskFlowFocus,
  TASK_COLLAB_CONFLICT_MARK,
  type TaskListItem,
  type TaskWorkbenchChildView,
} from "../../src/shared/taskIpc";
import {
  drawerWidthStyle,
  groupChildrenByStage,
  isOptimisticConflict,
  parentBadgeText,
  parseInputRefDraft,
  stageRelationOf,
  stageUnlockLabel,
  SUBTASK_DRAWER_WIDTH,
  taskScopeBadge,
  WORKBENCH_RAIL_COLLAPSE_PX,
} from "../../src/renderer/src/components/domains/TaskWorkbenchDetail";

const stages: TaskFlowStages = {
  schemaVersion: 1,
  items: [
    { id: "stg-a", label: "资料收集", round: 1, unlockStatus: "unlocked", unlockKey: "k1", unlockedAt: "t1" },
    { id: "stg-b", label: "起草", round: 2, unlockStatus: "pending_wake", unlockKey: "k2", unlockedAt: null },
    { id: "stg-c", label: "终审", round: 1, unlockStatus: "locked", unlockKey: null, unlockedAt: null },
  ],
};

function child(id: string, stepId: string | null): TaskWorkbenchChildView {
  return { id, title: `子任务${id}`, status: "pending", stepId, priority: 2, progress: { total: 0, done: 0 } };
}

describe("drawer geometry (V2.1 §5.3.3)", () => {
  it("uses min(660px, 100vw-48px) so a 960px window still fits the drawer", () => {
    expect(SUBTASK_DRAWER_WIDTH).toBe("min(660px, calc(100vw - 48px))");
    const style = drawerWidthStyle();
    expect(style.width).toBe(SUBTASK_DRAWER_WIDTH);
    expect(style.maxWidth).toBe("calc(100vw - 48px)");
  });

  it("pins the rail collapse threshold used by the workbench shell", () => {
    expect(WORKBENCH_RAIL_COLLAPSE_PX).toBe(1100);
  });
});

describe("stageUnlockLabel (F4: readiness, never busy-ness)", () => {
  it("never calls an unlocked stage 'running'", () => {
    const labels = ["unlocked", "pending_wake", "locked"].map((status) => stageUnlockLabel(status as TaskStageUnlockStatus));
    expect(labels).toEqual(["已就绪", "等待启动", "未开放"]);
    for (const label of labels) {
      expect(label).not.toContain("执行中");
    }
  });
});

describe("stageRelationOf", () => {
  it("reads 前置/当前/后续 straight off the stage order", () => {
    expect(stageRelationOf({ parentStageId: "stg-b", parentStages: stages })).toEqual({
      stageLabel: "起草",
      previousLabel: "资料收集",
      nextLabel: "终审",
    });
  });

  it("bounds the first and last stage without inventing neighbours", () => {
    expect(stageRelationOf({ parentStageId: "stg-a", parentStages: stages })).toMatchObject({ previousLabel: null, nextLabel: "起草" });
    expect(stageRelationOf({ parentStageId: "stg-c", parentStages: stages })).toMatchObject({ previousLabel: "起草", nextLabel: null });
  });

  it("returns nulls for tasks without a stage or with an unknown stage id", () => {
    expect(stageRelationOf({ parentStageId: null, parentStages: stages })).toEqual({ stageLabel: null, previousLabel: null, nextLabel: null });
    expect(stageRelationOf({ parentStageId: "stg-gone", parentStages: stages })).toEqual({ stageLabel: null, previousLabel: null, nextLabel: null });
    expect(stageRelationOf({ parentStageId: "stg-a", parentStages: null })).toEqual({ stageLabel: null, previousLabel: null, nextLabel: null });
  });
});

describe("groupChildrenByStage", () => {
  it("folds children under their stages in flow order and leaves empty stages out", () => {
    const groups = groupChildrenByStage([child("c2", "stg-c"), child("c1", "stg-a"), child("c3", "stg-a")], stages);
    expect(groups.map((group) => group.stageId)).toEqual(["stg-a", "stg-c"]);
    expect(groups[0]!.label).toBe("资料收集");
    expect(groups[0]!.children.map((item) => item.id)).toEqual(["c1", "c3"]);
    expect(groups[1]!.unlock).toBe("locked");
  });

  it("keeps stageless children in a trailing 未挂到阶段 group", () => {
    const groups = groupChildrenByStage([child("c1", null)], stages);
    expect(groups).toEqual([{ stageId: null, label: "未挂到阶段", unlock: null, children: [child("c1", null)] }]);
  });

  it("degrades to one flat group when the flow has no stages at all", () => {
    const groups = groupChildrenByStage([child("c1", "stg-a"), child("c2", null)], null);
    expect(groups.length).toBe(1);
    expect(groups[0]!.label).toBe("子任务");
    expect(groups[0]!.children.map((item) => item.id)).toEqual(["c1", "c2"]);
  });

  it("returns nothing for a leaf task", () => {
    expect(groupChildrenByStage([], stages)).toEqual([]);
  });
});

describe("scope and parent badges", () => {
  it("marks a root task as 主任务", () => {
    expect(taskScopeBadge({ parent: null, parentStageLabel: null })).toEqual({ isChild: false, text: "主任务" });
  });

  it("marks a child with its parent and its own stage name", () => {
    expect(taskScopeBadge({ parent: { id: "p", title: "发布准备", status: "running" }, parentStageLabel: "起草" })).toEqual({
      isChild: true,
      text: "子任务 · 隶属「发布准备」 · 起草",
    });
  });

  it("keeps the drawer's parent line present for a parented task and absent for a root, without claiming the parent is the 主任务", () => {
    expect(parentBadgeText({ title: "发布准备" }, "资料收集")).toBe("隶属「发布准备」 · 资料收集");
    expect(parentBadgeText({ title: "发布准备" }, null)).toBe("隶属「发布准备」");
    expect(parentBadgeText({ title: "写发布说明" }, null)).not.toContain("主任务");
    expect(parentBadgeText(null, null)).toBeNull();
  });
});

describe("optimistic-lock conflict detection", () => {
  it("recognizes the shared refusal phrase of the collab and flow doors", () => {
    expect(isOptimisticConflict(`任务 t1 的流程版本已推进到第 3 版；${TASK_COLLAB_CONFLICT_MARK}，阶段未改动。`)).toBe(true);
    expect(isOptimisticConflict("桌面服务暂不可用。")).toBe(false);
    expect(TASK_COLLAB_CONFLICT_MARK).toBe("请重新读取后再提交");
  });
});

describe("parseInputRefDraft (syntax gate, never an authorization)", () => {
  it("accepts a well-formed kind:target and trims it", () => {
    expect(parseInputRefDraft(" file:notes.md ")).toEqual({ ok: true, ref: "file:notes.md" });
    expect(parseInputRefDraft("artifact:art-1").ok).toBe(true);
  });

  it("refuses anything without a closed-set kind locally, without a write", () => {
    const refused = parseInputRefDraft("随便写的一句话");
    expect(refused.ok).toBe(false);
    if (!refused.ok) expect(refused.problem).toContain("类型:地址");
    expect(parseInputRefDraft("notakind:x").ok).toBe(false);
    expect(parseInputRefDraft("   ").ok).toBe(false);
  });
});

function taskListItem(overrides: Partial<TaskListItem> = {}): TaskListItem {
  return {
    id: "tsk-1",
    goalId: null,
    parentTaskId: null,
    stepId: null,
    flowVersion: 1,
    stages: null,
    inputRefs: null,
    title: "测试任务",
    description: "",
    boundaries: "",
    acceptanceCriteria: "",
    progressSummary: "",
    status: "pending",
    priority: 2,
    blockedReason: null,
    nextAction: null,
    threadId: "thr-1",
    partnerJobId: null,
    dueAt: null,
    createdAt: "2026-12-24T10:00:00.000Z",
    updatedAt: "2026-12-24T10:00:00.000Z",
    completedAt: null,
    completedBy: null,
    collabSummary: null,
    boardBucket: "plan",
    childProgress: null,
    ...overrides,
  };
}

describe("selectThreadTaskFlowFocus (session capsule projection)", () => {
  it("stays quiet when the thread only has done/cancelled tasks or a passive single-line pending todo", () => {
    const focus = selectThreadTaskFlowFocus(
      [
        taskListItem({ id: "t-done", status: "done", boardBucket: "done" }),
        taskListItem({ id: "t-cancel", status: "cancelled", boardBucket: null }),
        taskListItem({ id: "t-backlog", status: "pending", boardBucket: "plan" }),
        taskListItem({ id: "t-other", threadId: "thr-2", status: "running", boardBucket: "active" }),
      ],
      "thr-1",
    );
    expect(focus.hasActiveTasks).toBe(false);
    expect(focus.primaryTask).toBeNull();
    expect(focus.activeTasks).toEqual([]);
  });

  it("includes pending multi-step flow roots until all children finish, and ranks needsMe > working > active > staged root", () => {
    const stagedRoot = taskListItem({
      id: "t-flow",
      title: "多阶段发布流",
      status: "pending",
      boardBucket: "plan",
      stages,
      childProgress: { total: 3, done: 1 },
      updatedAt: "2026-12-24T12:00:00.000Z",
    });
    const allDoneFlow = taskListItem({
      id: "t-flow-done",
      status: "pending",
      boardBucket: "plan",
      stages,
      childProgress: { total: 2, done: 2 },
    });
    const runningTask = taskListItem({
      id: "t-run",
      status: "running",
      boardBucket: "active",
      updatedAt: "2026-12-24T11:00:00.000Z",
    });
    const reviewTask = taskListItem({
      id: "t-review",
      status: "waiting",
      boardBucket: "review",
      collabSummary: {
        phase: "review",
        hold: "none",
        holdReason: null,
        deliveryCount: 1,
        handlerLabel: "Owner",
        working: false,
        needsMe: true,
        needsMeReason: "等你验收",
        nextStep: "待你验收",
      },
      updatedAt: "2026-12-24T10:30:00.000Z",
    });

    const focus = selectThreadTaskFlowFocus([stagedRoot, allDoneFlow, runningTask, reviewTask], "thr-1");
    expect(focus.hasActiveTasks).toBe(true);
    expect(focus.needsMeCount).toBe(1);
    expect(focus.activeTasks.map((t) => t.id)).toEqual(["t-review", "t-run", "t-flow"]);
    expect(focus.primaryTask?.id).toBe("t-review");
  });
});
