import { describe, expect, it } from "vitest";
import {
  canStartTaskNow,
  resolveTaskDisplayState,
  type TaskCollabSummary,
  type TaskListItem,
} from "../../src/shared/taskIpc";
import { TASK_BOARD_BUCKET_LABELS } from "../../src/shared/resourceLabels";
import { emptyPagedList, failInto, pageInto } from "../../src/renderer/src/pages/resources/workbench/listState";
import {
  boardQueryOf,
  childrenQueryOf,
  DEFAULT_BOARD_DONE_DAYS,
  DEFAULT_TASK_WORKBENCH_TAB,
  flatQueryOf,
  presentationOf,
  stageLabelFor,
  taskFilterKey,
  treeQueryOf,
  type TaskWorkbenchScope,
} from "../../src/renderer/src/pages/resources/workbench/model";

/**
 * W04 workbench main view invariants that live in pure functions: the scope→query mapping (the
 * renderer only narrows trusted server queries, never derives business state), the stage-label
 * lookup off complete parent data, and the shared paged-list state transitions.
 */

const BASE: TaskWorkbenchScope = { goalId: null, search: "", needsMe: false, cancelled: false, partnerId: null };

describe("workbench presentation decision (V2.1 §5.3.1)", () => {
  it("defaults to the Kanban board presentation and uses the tree only when nothing narrows the list view", () => {
    expect(DEFAULT_TASK_WORKBENCH_TAB).toBe("board");
    expect(presentationOf(DEFAULT_TASK_WORKBENCH_TAB, BASE)).toBe("board");
    expect(presentationOf("list", BASE)).toBe("tree");
    expect(presentationOf("board", BASE)).toBe("board");
  });

  it("forces the flat presentation when a search, 待我处理 or 已取消 is active — no match may hide under an unexpanded parent", () => {
    expect(presentationOf("list", { ...BASE, search: "月报" })).toBe("flat");
    expect(presentationOf("board", { ...BASE, search: "月报" })).toBe("flat");
    expect(presentationOf("list", { ...BASE, needsMe: true })).toBe("flat");
    expect(presentationOf("list", { ...BASE, cancelled: true })).toBe("flat");
  });
});

describe("scope→query mapping (the renderer only narrows server queries)", () => {
  it("the tree asks for roots in scope and never forwards a search", () => {
    expect(treeQueryOf(BASE)).toEqual({ rootOnly: true });
    expect(treeQueryOf({ ...BASE, goalId: "g-1", partnerId: "p-1", search: " ignored " })).toEqual({
      rootOnly: true,
      goalId: "g-1",
      partnerId: "p-1",
    });
  });

  it("已取消 filters by status (cancelled sits outside the four board buckets)", () => {
    expect(flatQueryOf({ ...BASE, cancelled: true, goalId: "g-1" })).toEqual({
      goalId: "g-1",
      status: "cancelled",
    });
  });

  it("待我处理 forwards the server needsMe filter — the renderer never computes needs-me itself", () => {
    expect(flatQueryOf({ ...BASE, needsMe: true, partnerId: "p-2" })).toEqual({
      partnerId: "p-2",
      needsMe: true,
    });
  });

  it("a search becomes the server search parameter; empty search is no parameter at all", () => {
    expect(flatQueryOf({ ...BASE, search: "  周报  " })).toEqual({ search: "周报" });
    expect(flatQueryOf(BASE)).toEqual({});
  });

  it("each board column narrows by exactly its server-projected bucket (§5.1) and forwards non-default sortBy", () => {
    expect(boardQueryOf(BASE, "review")).toEqual({ boardBucket: "review" });
    expect(boardQueryOf(BASE, "done")).toEqual({ boardBucket: "done", completedWithinDays: DEFAULT_BOARD_DONE_DAYS });
    expect(boardQueryOf(BASE, "done", { showAllDone: true })).toEqual({ boardBucket: "done" });
    expect(boardQueryOf({ ...BASE, search: "旧任务" }, "done")).toEqual({ search: "旧任务", boardBucket: "done" });
    expect(boardQueryOf({ ...BASE, goalId: "g-1", search: "巡检", sortBy: "due" }, "active")).toEqual({
      goalId: "g-1",
      search: "巡检",
      sortBy: "due",
      boardBucket: "active",
    });
    expect(treeQueryOf({ ...BASE, sortBy: "default" })).toEqual({ rootOnly: true });
    expect(treeQueryOf({ ...BASE, sortBy: "updated" })).toEqual({ rootOnly: true, sortBy: "updated" });
  });

  it("an expanded node reads its children under the same scope", () => {
    expect(childrenQueryOf("t-1", { ...BASE, goalId: "g-1" })).toEqual({
      goalId: "g-1",
      parentTaskId: "t-1",
    });
  });

  it("one stable key per filter content, regardless of object identity", () => {
    expect(taskFilterKey({ goalId: "g-1", rootOnly: true })).toBe(taskFilterKey({ rootOnly: true, goalId: "g-1" }));
    expect(taskFilterKey({ goalId: "g-1" })).not.toBe(taskFilterKey({ goalId: "g-2" }));
  });
});

describe("stage labels come from complete parent data, never invented", () => {
  const parent = {
    stages: {
      schemaVersion: 1 as const,
      items: [
        { id: "stg-a", label: "调研", round: 1, unlockStatus: "unlocked" as const, unlockKey: null, unlockedAt: null },
        { id: "stg-b", label: "实施", round: 1, unlockStatus: "locked" as const, unlockKey: null, unlockedAt: null },
      ],
    },
  };

  it("resolves the owning stage's label by stable id", () => {
    expect(stageLabelFor(parent, "stg-b")).toBe("实施");
  });

  it("renders nothing for a null step, an unknown/stale id, or a parent without a flow", () => {
    expect(stageLabelFor(parent, null)).toBeNull();
    expect(stageLabelFor(parent, "stg-gone")).toBeNull();
    expect(stageLabelFor({ stages: null }, "stg-a")).toBeNull();
    expect(stageLabelFor(null, "stg-a")).toBeNull();
  });
});

describe("board bucket labels cover the closed bucket set", () => {
  it("one user-visible label per server bucket, cancelled deliberately absent", () => {
    expect(Object.keys(TASK_BOARD_BUCKET_LABELS).sort()).toEqual(["active", "done", "plan", "review"]);
    expect(TASK_BOARD_BUCKET_LABELS.plan).toBe("待规划");
    expect(TASK_BOARD_BUCKET_LABELS.active).toBe("进行中");
    expect(TASK_BOARD_BUCKET_LABELS.review).toBe("验收中");
    expect(TASK_BOARD_BUCKET_LABELS.done).toBe("已完成");
    expect(Object.values(TASK_BOARD_BUCKET_LABELS)).not.toContain("已取消");
  });
});

describe("paged list state transitions", () => {
  const row = (id: string): TaskListItem => ({
    id,
    goalId: null,
    parentTaskId: null,
    stepId: null,
    flowVersion: 1,
    stages: null,
    inputRefs: null,
    title: id,
    description: "",
    boundaries: "",
    acceptanceCriteria: "",
    progressSummary: "",
    status: "pending",
    priority: 2,
    blockedReason: null,
    nextAction: null,
    threadId: null,
    partnerJobId: null,
    dueAt: null,
    createdAt: "2026-12-23T00:00:00.000Z",
    updatedAt: "2026-12-23T00:00:00.000Z",
    completedAt: null,
    completedBy: null,
    collabSummary: null,
    boardBucket: "plan",
    childProgress: null,
  });
  const page = (ids: string[], hasMore: boolean) => ({ items: ids.map(row), total: ids.length + (hasMore ? 5 : 0), limit: 50, hasMore, nextCursor: hasMore ? "cur" : null });

  it("a reset replaces; a follow-up page appends without duplicates", () => {
    const first = pageInto(emptyPagedList<TaskListItem>(), page(["a", "b"], true), true);
    expect(first.items.map((item) => item.id)).toEqual(["a", "b"]);
    expect(first.hasMore).toBe(true);
    const second = pageInto(first, page(["b", "c"], false), false);
    expect(second.items.map((item) => item.id)).toEqual(["a", "b", "c"]);
    expect(second.error).toBeNull();
    expect(second.stale).toBe(false);
  });

  it("a failed first read is an error; a failed quiet refresh marks the on-screen data stale instead of hiding it", () => {
    const base = emptyPagedList<TaskListItem>();
    expect(failInto(base, "boom", true).stale).toBe(false);
    const loaded = pageInto(base, page(["a"], false), true);
    const failed = failInto(loaded, "boom", true);
    expect(failed.stale).toBe(true);
    expect(failed.items).toEqual(loaded.items);
    expect(failInto(loaded, "boom", false).stale).toBe(false);
  });
});

describe("single-source task display state & start eligibility", () => {
  const collab = (patch: Partial<TaskCollabSummary> = {}): TaskCollabSummary => ({
    phase: "execute",
    hold: "none",
    holdReason: null,
    deliveryCount: 0,
    handlerLabel: "Forge",
    working: false,
    needsMe: false,
    needsMeReason: null,
    readyToSettle: false,
    hasDelivery: false,
    nextStep: "等待派发执行",
    ...patch,
  });

  it("projects collaboration states honestly without leaking raw tasks.status", () => {
    expect(resolveTaskDisplayState({ status: "waiting", collabSummary: collab({ working: true }) })).toMatchObject({
      label: "执行中",
      tone: "accent",
      ring: "active",
    });
    expect(resolveTaskDisplayState({ status: "pending", collabSummary: collab({ working: false }) })).toMatchObject({
      label: "待派发",
      ring: "active",
    });
    expect(resolveTaskDisplayState({ status: "pending", collabSummary: collab({ phase: "review", needsMe: true, hasDelivery: true }) })).toMatchObject({
      label: "验收中",
      tone: "warning",
      ring: "attention",
      needsAttention: true,
    });
    expect(resolveTaskDisplayState({ status: "pending", collabSummary: collab({ phase: "review", readyToSettle: true, hasDelivery: true }) })).toMatchObject({
      label: "待结算",
      tone: "accent",
    });
    expect(resolveTaskDisplayState({ status: "waiting", collabSummary: collab({ hold: "paused" }) })).toMatchObject({
      label: "已暂停",
      ring: "paused",
    });
    expect(resolveTaskDisplayState({ status: "blocked", collabSummary: collab({ hold: "input" }) })).toMatchObject({
      label: "待处理",
      tone: "warning",
      needsAttention: true,
    });
    expect(resolveTaskDisplayState({ status: "blocked", collabSummary: collab({ hold: "reconcile" }) })).toMatchObject({
      label: "待核对",
      tone: "warning",
      needsAttention: true,
    });
  });

  it("forbids startTaskNow on executing, reviewing, held, delivered, or waiting tasks", () => {
    expect(canStartTaskNow({ status: "waiting", collabSummary: collab({ working: true }) }).allowed).toBe(false);
    expect(canStartTaskNow({ status: "pending", collabSummary: collab({ phase: "review", needsMe: true, hasDelivery: true }) }).allowed).toBe(false);
    expect(canStartTaskNow({ status: "pending", collabSummary: collab({ phase: "review", readyToSettle: true, hasDelivery: true }) }).allowed).toBe(false);
    expect(canStartTaskNow({ status: "pending", collabSummary: collab({ hold: "paused" }) }).allowed).toBe(false);
    expect(canStartTaskNow({ status: "pending", collabSummary: collab({ phase: "execute", hasDelivery: true }) }).allowed).toBe(false);
    expect(canStartTaskNow({ status: "pending", collabSummary: collab({ phase: "plan" }), stageUnlocked: false }).allowed).toBe(false);
    expect(canStartTaskNow({ status: "pending", collabSummary: collab({ phase: "plan" }), waitingDepsCount: 1 }).allowed).toBe(false);
    expect(canStartTaskNow({ status: "pending", collabSummary: collab({ phase: "plan" }) }).allowed).toBe(true);
    expect(canStartTaskNow({ status: "pending", collabSummary: collab({ phase: "execute", working: false, hasDelivery: false }) }).allowed).toBe(true);
    expect(canStartTaskNow({ status: "waiting" }).allowed).toBe(false);
    expect(canStartTaskNow({ status: "pending", linkedJobActive: true }).allowed).toBe(false);
    expect(canStartTaskNow({ status: "pending" }).allowed).toBe(true);
  });
});
