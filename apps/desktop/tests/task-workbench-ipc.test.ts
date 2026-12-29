import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Client } from "@libsql/client";
vi.mock("electron", () => ({ ipcMain: { handle: vi.fn() }, shell: { openPath: vi.fn(), showItemInFolder: vi.fn(), openExternal: vi.fn() } }));
import { ipcMain } from "electron";
import { createTrustedIpcHandle } from "../src/main/ipc/trustedHandle";
import { registerTaskIpcHandlers, type PartnerSubjectResolver } from "../src/main/ipc/taskIpc";
import { TaskService } from "../src/main/domain/taskService";
import { TaskWorkbenchService } from "../src/main/domain/taskWorkbenchService";
import { TaskRepository } from "../src/main/storage/taskRepository";
import { ArtifactRepository } from "../src/main/storage/artifactRepository";
import { ArtifactService } from "../src/main/domain/artifactService";
import { BlobStore } from "../src/main/storage/blobStore";
import { DomainChanges } from "../src/main/domain/domainChanges";
import { openJinnDatabase, type JinnDatabase } from "../src/main/storage/database";
import { ResourceResolver, type ResourceResolverDeps } from "../src/main/domain/resourceResolver";
import { PartnerDispatchService } from "../src/main/partners/partnerDispatchService";
import { AttachmentService } from "../src/main/attachments/attachmentService";
import { partnerSubjectOf } from "../src/main/partners/partnerSubjects";
import { TASK_COLLAB_CONFLICT_MARK, boardBucketOf, type TaskListItem } from "../src/shared/taskIpc";
import type { TaskCollaborationRecord } from "../src/shared/domain";
import type { JinnPaths } from "../src/main/storage/paths";
import type { TrustedIpcHandle } from "../src/main/ipc/trustedHandle";

/**
 * W02: trusted Task IPC — the trusted-sender gate, host-injected identity (a client-supplied
 * actor is ignored, partner subjects resolve from the REAL config with fingerprints), the
 * revision/flow-version locks with draft-preserving conflicts, idempotent operation keys, the
 * zero-N+1 page projection with its server-side board bucket, input-reference syntax gates, and
 * the aggregated workbench view that carries metadata only. Cross-thread partner dispatch is
 * re-verified in `partner-dispatch.test.ts`; here the parent/child boundary gets the workbench
 * case: the parent view may SHOW a child's deliverable, dispatching it still refuses.
 */

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const agentActor = { kind: "agent" as const, id: "main-agent", displayName: "主 Agent" };
const payload = { schemaVersion: 1 as const, fields: {} };
const digest = (key: string): string => `${key}-digest`;

/** Partners the fake host knows; `disabled-b` proves a disabled partner is refused. */
const partnerConfig: Record<string, { readonly id: string; readonly name: string; readonly enabled: boolean; readonly runtime: string; readonly readOnlyWorkspace?: boolean }> = {
  "worker-a": { id: "worker-a", name: "执行伙伴甲", enabled: true, runtime: "pi-session" },
  "reviewer-b": { id: "reviewer-b", name: "验收伙伴乙", enabled: true, runtime: "pi-session", readOnlyWorkspace: true },
  "disabled-b": { id: "disabled-b", name: "停用伙伴乙", enabled: false, runtime: "pi-session" },
};
const partnerSubject: PartnerSubjectResolver = (partnerId, role) =>
  partnerSubjectOf(partnerId, role, (id) => partnerConfig[id] ?? null);

interface Rig {
  db: JinnDatabase;
  tasks: TaskRepository;
  taskService: TaskService;
  artifacts: ArtifactRepository;
  workbench: TaskWorkbenchService;
  executeCount: () => number;
  root: string;
}

async function rig(): Promise<Rig> {
  const root = mkdtempSync(join(tmpdir(), "jinn-w02-ipc-"));
  dirs.push(root);
  const db = await openJinnDatabase(":memory:");
  let queries = 0;
  const counting = new Proxy(db.client, {
    get(target, prop) {
      if (prop === "execute") {
        return async (stmt: Parameters<Client["execute"]>[0]) => {
          queries += 1;
          return target.execute(stmt);
        };
      }
      const value = Reflect.get(target, prop);
      return typeof value === "function" ? (value as (...args: unknown[]) => unknown).bind(target) : value;
    },
  }) as Client;
  const tasks = new TaskRepository(counting);
  const artifacts = new ArtifactRepository(counting);
  const blobs = new BlobStore(join(root, "blobs"));
  const taskService = new TaskService(tasks, new DomainChanges(), undefined, undefined, new ArtifactService(artifacts), blobs);
  const resolver = new ResourceResolver({
    repos: {
      getThread: async (id: string) => (id === "th-1" ? { id, title: "主对话", state: "active", workspacePath: root } : null),
      getGoal: async () => null,
    },
    tasks,
    artifacts,
    configStore: { listTopicNotes: () => [] },
    memoryService: { activeEntries: () => [] },
    extensionManager: { listExtensions: () => [], listSkills: () => [] },
    providerManager: { listProviders: async () => [], getProviderDetail: async () => null },
    partnerManager: { listPartners: () => [] },
    approvalService: { listPending: async () => [] },
    attachmentService: { resolveAttachmentById: () => { throw new Error("no attachment in this rig"); } },
    paths: { blobsDir: join(root, "blobs") },
    shell: { openPath: async () => "", openExternal: async () => undefined, showItemInFolder: () => undefined },
  } as unknown as ResourceResolverDeps);
  const workbench = new TaskWorkbenchService({ tasks: taskService, repo: tasks, artifacts, resolver });
  return { db, tasks, taskService, artifacts, workbench, executeCount: () => queries, root };
}

type IpcHandlers = Map<string, (...args: unknown[]) => unknown>;

/** The registered `jinn:tasks:*` handlers, invoked directly (the same map pattern as resource-ipc). */
function ipcHandlers(r: Rig): IpcHandlers {
  const handlers = new Map<string, (...args: unknown[]) => unknown>();
  registerTaskIpcHandlers(
    { tasks: r.taskService, workbench: r.workbench, partnerSubject },
    ((channel: string, handler: (...args: unknown[]) => unknown) => {
      handlers.set(channel, handler);
    }) as TrustedIpcHandle,
  );
  return handlers;
}

/**
 * Calls a registered handler the way Electron would: a synchronous gate throw and an async
 * service rejection both surface as the returned promise's rejection.
 */
function invoke(handlers: IpcHandlers, channel: string, ...args: unknown[]): Promise<unknown> {
  const handler = handlers.get(channel);
  if (!handler) throw new Error(`fixture: channel ${channel} not registered`);
  return Promise.resolve().then(() => handler(...args));
}

/** The same, over the trusted-sender gate's own registration map. */
function invokeFrom(handlers: Map<string, (...args: unknown[]) => unknown>, channel: string, ...args: unknown[]): Promise<unknown> {
  const handler = handlers.get(channel);
  if (!handler) throw new Error(`fixture: channel ${channel} not registered`);
  return Promise.resolve().then(() => handler(...args));
}

async function seedParentWithStages(r: Rig, parentId: string): Promise<{ stageA: string; stageB: string; flowVersion: number }> {
  await r.taskService.upsertTask({ id: parentId, title: `父任务 ${parentId}`, threadId: "th-1" });
  await r.taskService.updateTaskFlowStages({ taskId: parentId, expectedFlowVersion: 1, operation: { kind: "add_stage", label: "调研" } });
  const afterA = (await r.tasks.get(parentId))!;
  await r.taskService.updateTaskFlowStages({ taskId: parentId, expectedFlowVersion: afterA.flowVersion, operation: { kind: "add_stage", label: "实现" } });
  const parent = (await r.tasks.get(parentId))!;
  return { stageA: parent.stages!.items[0]!.id, stageB: parent.stages!.items[1]!.id, flowVersion: parent.flowVersion };
}

describe("trusted IPC gate and identity injection (W02)", () => {
  it("refuses a non-trusted sender before the handler runs, on reads and writes alike", async () => {
    const r = await rig();
    try {
      vi.mocked(ipcMain.handle).mockClear();
      const handle = createTrustedIpcHandle((sender: unknown) => sender === "trusted-window");
      handle("jinn:tasks:page", (() => []) as never);
      handle("jinn:tasks:settleCollaboration", (() => {
        throw new Error("处理函数不应该被调用");
      }) as never);
      const registered = new Map<string, (...args: unknown[]) => unknown>();
      for (const call of vi.mocked(ipcMain.handle).mock.calls) {
        const [channel, handler] = call as [string, (...args: unknown[]) => unknown];
        registered.set(channel, handler);
      }
      const eventOf = (sender: unknown): unknown => ({ sender });
      await expect(invokeFrom(registered, "jinn:tasks:page", eventOf("embedded-page"))).rejects.toThrow(/只对应用自己的窗口开放/);
      await expect(invokeFrom(registered, "jinn:tasks:settleCollaboration", eventOf("embedded-page"), "t1", {})).rejects.toThrow(/只对应用自己的窗口开放/);
      await expect(invokeFrom(registered, "jinn:tasks:page", eventOf("trusted-window"))).resolves.toEqual([]);
    } finally {
      r.db.close();
    }
  });

  it("records the trusted user as the actor even when the payload forges one, and fingerprints real partner subjects", async () => {
    const r = await rig();
    try {
      await r.taskService.upsertTask({ id: "t-arrange", title: "外部整理", threadId: "th-1" });
      const handlers = ipcHandlers(r);
      // The renderer tries to self-report an `actor` and a reviewer identity: neither is read.
      const card = (await invoke(handlers, "jinn:tasks:arrangeCollaboration", {}, "t-arrange", {
        operationId: "ui-arrange-1",
        executorPartnerId: "worker-a",
        reviewFree: true,
        actor: { kind: "partner", id: "worker-a", displayName: "执行伙伴甲", sourceFingerprint: "forged" },
        reviewer: { kind: "user", id: "someone-else", displayName: "别人" },
      })) as TaskCollaborationRecord;
      expect(card.taskId).toBe("t-arrange");
      const stored = await r.tasks.getCollaboration("t-arrange");
      expect(stored!.roles.reviewer).toBeNull();
      expect(stored!.roles.executor).toMatchObject({ kind: "partner", id: "worker-a" });
      // The executor fingerprint came from the REAL config, never the forged payload.
      expect(stored!.roles.executor.sourceFingerprint).toBe(partnerSubject("worker-a", "执行者").sourceFingerprint);
      const history = await r.taskService.collaborationEventsPage("t-arrange", { limit: 10 });
      const arrange = history.items.find((event) => event.kind === "arrange")!;
      expect(arrange.actor).toMatchObject({ kind: "user", id: "owner" });
      expect(arrange.actor.sourceFingerprint).toBeUndefined();
    } finally {
      r.db.close();
    }
  });

  it("refuses arrange without a reviewer choice, and disabled or unknown partners", async () => {
    const r = await rig();
    try {
      await r.taskService.upsertTask({ id: "t-gate", title: "待安排", threadId: "th-1" });
      const handlers = ipcHandlers(r);
      await expect(invoke(handlers, "jinn:tasks:arrangeCollaboration", {}, "t-gate", { operationId: "k1", executorPartnerId: "worker-a" }))
        .rejects.toThrow(/需要验收者/);
      await expect(invoke(handlers, "jinn:tasks:arrangeCollaboration", {}, "t-gate", { operationId: "k2", executorPartnerId: "disabled-b", reviewFree: true }))
        .rejects.toThrow(/已停用/);
      await expect(invoke(handlers, "jinn:tasks:arrangeCollaboration", {}, "t-gate", { operationId: "k3", executorPartnerId: "ghost", reviewFree: true }))
        .rejects.toThrow(/不存在或已删除/);
      expect(await r.tasks.getCollaboration("t-gate")).toBeNull();
    } finally {
      r.db.close();
    }
  });
});

describe("locks, idempotency and conflict draft preservation (W02)", () => {
  it("refuses a stale revision with nothing written, and a review-free card never enters review", async () => {
    const r = await rig();
    try {
      await r.taskService.upsertTask({ id: "t-settle", title: "免验收委派", threadId: "th-1" });
      await r.taskService.arrangeCollaborationByUser({
        taskId: "t-settle", operationId: "arrange-1", executor: partnerSubject("worker-a", "执行者"), reviewer: null,
      });
      // Arrange leaves the card at revision 1: the optimistic lock the start must carry.
      await r.taskService.startCollaborationByUser({ taskId: "t-settle", expectedRevision: 1, operationId: "start-1" });
      // A stale revision on start is the recoverable conflict error and writes nothing.
      await expect(r.taskService.startCollaborationByUser({ taskId: "t-settle", expectedRevision: 1, operationId: "start-stale" }))
        .rejects.toThrow(TASK_COLLAB_CONFLICT_MARK);
      await expect(r.taskService.settleCollaborationByUser({ taskId: "t-settle", expectedRevision: 99, operationId: "settle-1", completedNote: "依据" }))
        .rejects.toThrow(TASK_COLLAB_CONFLICT_MARK);
      const afterConflict = await r.tasks.getCollaboration("t-settle");
      expect(afterConflict!.phase).toBe("execute");
      // A review-free card refuses the review door entirely (fail-closed).
      await expect(r.taskService.requestCollaborationReview({
        taskId: "t-settle", actor: agentActor, operationId: "review-1", requestDigest: digest("review-1"), payload,
      })).rejects.toThrow(/免验收/);
    } finally {
      r.db.close();
    }
  });

  it("settle through the trusted door completes a review-free card after a real delivery; the same key replays, different content refuses", async () => {
    const r = await rig();
    try {
      await r.taskService.upsertTask({ id: "t-done", title: "免验收委派", threadId: "th-1" });
      await r.taskService.arrangeCollaborationByUser({
        taskId: "t-done", operationId: "arrange-1", executor: partnerSubject("worker-a", "执行者"), reviewer: null,
      });
      await r.taskService.startCollaborationByUser({ taskId: "t-done", expectedRevision: 1, operationId: "start-1" });
      // 免验收结算核对真实回执（§2 核验 5）：先跑完一次派发 → 完成 → 回执，再登记交付。
      const dispatched = await r.tasks.beginCollaborationDelegation({
        taskId: "t-done",
        jobId: "job-done-1",
        job: { parentThreadId: "th-1", partnerId: "worker-a", runtime: "pi-session", prompt: "汇总", cwd: r.root },
        expectedRevision: (await r.tasks.getCollaboration("t-done"))!.revision,
        actor: agentActor,
        operationId: "dispatch:job-done-1",
        requestDigest: digest("dispatch:job-done-1"),
        payload,
      });
      expect(dispatched.outcome).toBe("appended");
      await r.db.client.execute({ sql: "UPDATE partner_jobs SET status = 'completed', finished_at = ? WHERE id = 'job-done-1'", args: [new Date().toISOString()] });
      const receipt = await r.tasks.recordCollaborationReceipt({
        taskId: "t-done", jobId: "job-done-1", expectedRevision: (await r.tasks.getCollaboration("t-done"))!.revision,
        relatedEventId: dispatched.event.id, actor: agentActor,
        operationId: "receipt:job-done-1", requestDigest: digest("receipt:job-done-1"),
        payload,
      });
      expect(receipt.outcome).toBe("appended");
      const delivered = await r.taskService.recordCollaborationDelivery({
        taskId: "t-done", expectedRevision: (await r.tasks.getCollaboration("t-done"))!.revision, actor: agentActor,
        operationId: "delivery-1", requestDigest: digest("delivery-1"),
        items: [{ purpose: "汇总", ref: "summary.md", text: "外部伙伴已按边界完成汇总。" }],
      });
      expect(delivered.manifestSha256).toBeTruthy();
      const handlers = ipcHandlers(r);
      const settleRevision = (await r.tasks.getCollaboration("t-done"))!.revision;
      const settle = (await invoke(handlers, "jinn:tasks:settleCollaboration", {}, "t-done", {
        expectedRevision: settleRevision, operationId: "ui-settle-1", completedNote: "已核对回执与交付清单。",
      })) as { readonly taskId: string; readonly status: string };
      expect(settle).toEqual({ taskId: "t-done", status: "done" });
      // Same key + same content = idempotent replay (no second close event, task stays done).
      await expect(invoke(handlers, "jinn:tasks:settleCollaboration", {}, "t-done", {
        expectedRevision: settleRevision, operationId: "ui-settle-1", completedNote: "已核对回执与交付清单。",
      })).resolves.toEqual(settle);
      // Same key with DIFFERENT content is refused outright.
      await expect(invoke(handlers, "jinn:tasks:settleCollaboration", {}, "t-done", {
        expectedRevision: settleRevision, operationId: "ui-settle-1", completedNote: "换了个说法。",
      })).rejects.toThrow(/换新的操作键/);
      const history = await r.taskService.collaborationEventsPage("t-done", { limit: 50 });
      expect(history.items.filter((event) => event.kind === "close")).toHaveLength(1);
      const close = history.items.find((event) => event.kind === "close")!;
      expect(close.actor).toMatchObject({ kind: "user", id: "owner" });
    } finally {
      r.db.close();
    }
  });

  it("stage and input-ref writes keep the flow-version CAS: a stale version refuses with the current one; the input-ref write advances exactly +1 and an identical replay is a no-op", async () => {
    const r = await rig();
    try {
      const { flowVersion } = await seedParentWithStages(r, "p-1");
      const handlers = ipcHandlers(r);
      await expect(invoke(handlers, "jinn:tasks:updateFlowStages", {}, { taskId: "p-1", expectedFlowVersion: flowVersion - 1, operation: { kind: "add_stage", label: "新阶段" } }))
        .rejects.toThrow(/请重新读取后再提交/);
      expect(((await r.tasks.get("p-1"))!).flowVersion).toBe(flowVersion);
      // Input refs are provenance metadata that still serializes editors (§5.2): the write CASes
      // the task's own version and advances it exactly +1.
      const first = (await invoke(handlers, "jinn:tasks:updateInputRefs", {}, "p-1", {
        expectedFlowVersion: flowVersion, add: [{ ref: "goal:g1", label: "背景目标" }],
      })) as { readonly entries: { readonly ref: string }[]; readonly flowVersion: number };
      expect(first.entries).toHaveLength(1);
      expect(first.entries[0]!.ref).toBe("goal:g1");
      expect(first.flowVersion).toBe(flowVersion + 1);
      const parent = (await r.tasks.get("p-1"))!;
      expect(parent.flowVersion).toBe(flowVersion + 1);
      // A concurrent editor still on the OLD version is refused with the current one; nothing written.
      await expect(invoke(handlers, "jinn:tasks:updateInputRefs", {}, "p-1", {
        expectedFlowVersion: flowVersion, add: [{ ref: "file:late.md" }],
      })).rejects.toThrow(/已推进到第 .* 版/);
      expect(((await r.tasks.get("p-1"))!).inputRefs!.map((entry) => entry.ref)).toEqual(["goal:g1"]);
      // An identical replay (nothing left to change) is a no-op: state returned, no further bump.
      const replay = (await invoke(handlers, "jinn:tasks:updateInputRefs", {}, "p-1", {
        expectedFlowVersion: flowVersion + 1, add: [{ ref: "goal:g1", label: "别的标签" }],
      })) as { readonly entries: unknown[]; readonly flowVersion: number };
      expect(replay.entries).toHaveLength(1);
      expect(replay.flowVersion).toBe(flowVersion + 1);
      expect(((await r.tasks.get("p-1"))!).flowVersion).toBe(flowVersion + 1);
      // Missing / malformed version refuses up front.
      await expect(invoke(handlers, "jinn:tasks:updateInputRefs", {}, "p-1", { add: [{ ref: "goal:g2" }], expectedFlowVersion: 0 }))
        .rejects.toThrow(/缺少有效的流程版本/);
    } finally {
      r.db.close();
    }
  });

  it("settling a card that hangs on a parent stage requires the caller's expectedFlowVersion (V2.1 §2 第 7 项)", async () => {
    const r = await rig();
    try {
      const { stageA } = await seedParentWithStages(r, "p-settle");
      await r.taskService.upsertTask({ id: "t-hang", parentTaskId: "p-settle", title: "阶段上的免验收卡", threadId: "th-1" });
      const version = (await r.tasks.get("p-settle"))!.flowVersion;
      await r.taskService.moveTaskToStage({ taskId: "t-hang", expectedFlowVersion: version, toStepId: stageA });
      await r.taskService.arrangeCollaborationByUser({ taskId: "t-hang", operationId: "a-hang", executor: partnerSubject("worker-a", "执行者"), reviewer: null });
      await r.taskService.startCollaborationByUser({ taskId: "t-hang", expectedRevision: 1, operationId: "s-hang" });
      const revision = (await r.tasks.getCollaboration("t-hang"))!.revision;
      const handlers = ipcHandlers(r);
      // The stale-basis settle is refused BEFORE any write: the caller must first re-read the flow.
      await expect(invoke(handlers, "jinn:tasks:settleCollaboration", {}, "t-hang", {
        expectedRevision: revision, operationId: "settle-hang-1", completedNote: "依据",
      })).rejects.toThrow(/必须携带.*流程版本/);
      expect(((await r.tasks.get("t-hang"))!).status).not.toBe("done");
      // With the version carried, the settle proceeds far enough to pass the caller-basis gate
      // (the card still lacks a delivery/receipt, so the settlement gates themselves refuse next —
      // the point here is that the version gate no longer blocks a correctly-armed caller).
      await expect(invoke(handlers, "jinn:tasks:settleCollaboration", {}, "t-hang", {
        expectedRevision: revision, operationId: "settle-hang-2", expectedFlowVersion: version, completedNote: "依据",
      })).rejects.toThrow(/结算前交付复算未通过|还没有有效交付|没有真实回执|免验收/);
      expect(((await r.tasks.get("t-hang"))!).status).not.toBe("done");
    } finally {
      r.db.close();
    }
  });

  it("the start rework ceiling must be a whole number >= 0 — NaN would silently disable the rework breaker", async () => {
    const r = await rig();
    try {
      await r.taskService.upsertTask({ id: "t-start", title: "免验收委派", threadId: "th-1" });
      await r.taskService.arrangeCollaborationByUser({ taskId: "t-start", operationId: "a-start", executor: partnerSubject("worker-a", "执行者"), reviewer: null });
      const revision = (await r.tasks.getCollaboration("t-start"))!.revision;
      const handlers = ipcHandlers(r);
      for (const bad of [Number.NaN, -1, 1.5]) {
        await expect(invoke(handlers, "jinn:tasks:startCollaboration", {}, "t-start", {
          expectedRevision: revision, operationId: `start-bad-${String(bad)}`, reworkLimit: bad,
        })).rejects.toThrow(/不小于 0 的整数/);
      }
      // A valid ceiling lands in the start event's payload (the verdict hold reads it from there).
      await expect(r.taskService.startCollaborationByUser({ taskId: "t-start", expectedRevision: revision, operationId: "start-ok", reworkLimit: 2 }))
        .resolves.toMatchObject({ startedEventId: expect.any(String) });
      const history = await r.taskService.collaborationEventsPage("t-start", { limit: 10 });
      const start = history.items.find((event) => event.kind === "start")!;
      expect((start.payload.fields as { reworkLimit?: unknown }).reworkLimit).toBe(2);
    } finally {
      r.db.close();
    }
  });
});

describe("input reference syntax gate and provenance-only storage (W02 §4.2)", () => {
  it("accepts every closed-set kind, stores ref + provenance only, dedupes, and refuses unknown kinds explicitly", async () => {
    const r = await rig();
    try {
      await r.taskService.upsertTask({ id: "t-refs", title: "带输入资料", threadId: "th-1" });
      const version0 = (await r.tasks.get("t-refs"))!.flowVersion;
      const added = await r.taskService.updateTaskInputRefs({
        taskId: "t-refs",
        expectedFlowVersion: version0,
        add: [
          { ref: "file:notes/调研.md", label: "调研笔记" },
          { ref: "blob:reports/a.md" },
          { ref: "url:https://example.com/spec" },
          { ref: "artifact:art-9" },
          { ref: "thread:th-1" },
        ],
        addedBy: "user",
        originThreadId: null,
      });
      expect(added.entries.map((entry) => entry.ref)).toEqual(["file:notes/调研.md", "blob:reports/a.md", "url:https://example.com/spec", "artifact:art-9", "thread:th-1"]);
      expect(added.flowVersion).toBe(version0 + 1);
      expect(added.entries[0]!.label).toBe("调研笔记");
      expect(added.entries.every((entry) => entry.addedBy === "user")).toBe(true);
      // originThreadId falls back to the task's own conversation — provenance, not a path.
      expect(added.entries.every((entry) => entry.originThreadId === "th-1")).toBe(true);
      // The stored JSON is refs + metadata only: no content, no resolved absolute path.
      const row = await r.db.client.execute({ sql: "SELECT input_refs_json FROM tasks WHERE id = 't-refs'", args: [] });
      const stored = String(row.rows[0]!.input_refs_json);
      expect(stored).not.toContain(r.root);
      // A duplicate ref is a no-op (idempotent replay): same state, no further version bump.
      const again = await r.taskService.updateTaskInputRefs({ taskId: "t-refs", expectedFlowVersion: version0 + 1, add: [{ ref: "file:notes/调研.md", label: "换标签" }], addedBy: "user", originThreadId: null });
      expect(again.entries).toHaveLength(5);
      expect(again.flowVersion).toBe(version0 + 1);
      expect(again.entries.find((entry) => entry.ref === "file:notes/调研.md")!.label).toBe("调研笔记");
      // Unknown kind and non-ref text fail closed with an explicit error and write nothing.
      await expect(r.taskService.updateTaskInputRefs({ taskId: "t-refs", expectedFlowVersion: version0 + 1, add: [{ ref: "database:customers" }], addedBy: "user", originThreadId: null }))
        .rejects.toThrow(/无法识别的资源引用/);
      await expect(r.taskService.updateTaskInputRefs({ taskId: "t-refs", expectedFlowVersion: version0 + 1, add: [{ ref: "kind:target" }], addedBy: "user", originThreadId: null }))
        .rejects.toThrow(/无法识别的资源引用/);
      expect(((await r.tasks.get("t-refs"))!).inputRefs).toHaveLength(5);
      // Removal is by exact ref, under the current version.
      const afterRemove = await r.taskService.updateTaskInputRefs({ taskId: "t-refs", expectedFlowVersion: version0 + 1, removeRefs: ["url:https://example.com/spec"], addedBy: "user", originThreadId: null });
      expect(afterRemove.entries.map((entry) => entry.ref)).not.toContain("url:https://example.com/spec");
      expect(afterRemove.flowVersion).toBe(version0 + 2);
    } finally {
      r.db.close();
    }
  });

  it("shows availability metadata only in the aggregated view; a denied path stays visible and fails explicitly", async () => {
    const r = await rig();
    try {
      writeFileSync(join(r.root, "ok.md"), "可见内容");
      await r.taskService.upsertTask({ id: "t-view", title: "聚合视图", threadId: "th-1" });
      await r.taskService.updateTaskInputRefs({
        taskId: "t-view",
        expectedFlowVersion: (await r.tasks.get("t-view"))!.flowVersion,
        add: [
          { ref: `file:${join(r.root, "ok.md")}`, label: "可见文件" },
          { ref: "file:~/.ssh/id_rsa", label: "敏感凭据" },
          { ref: "file:gone/missing.md" },
        ],
        addedBy: "user",
        originThreadId: null,
      });
      const view = (await r.workbench.detail("t-view"))!;
      const byRef = new Map(view.inputRefs.map((entry) => [entry.ref, entry]));
      const allowed = byRef.get(`file:${join(r.root, "ok.md")}`)!;
      expect(allowed.available).toBe(true);
      expect(allowed.statusDetail).toBeNull();
      // Metadata only: no file content ever rides in the view.
      expect(JSON.stringify(view)).not.toContain("可见内容");
      // A well-formed-but-unauthorized ref is NOT dropped; it fails explicitly at use (§4.2).
      const denied = byRef.get("file:~/.ssh/id_rsa")!;
      expect(denied.available).toBe(false);
      expect(denied.statusDetail).toContain("受保护的敏感凭据路径");
      const missing = byRef.get("file:gone/missing.md")!;
      expect(missing.available).toBe(false);
      expect(missing.statusDetail).toBeTruthy();
    } finally {
      r.db.close();
    }
  });
});

describe("zero-N+1 projection and server-side board bucket (W02 §5.1/§5.2)", () => {
  it("projects one page with summaries, buckets and child progress in a bounded number of queries", async () => {
    const r = await rig();
    try {
      // A parent with two children (one done), a started免验收 card, an autonomy-active row,
      // a plain pending row and a cancelled row: every bucket shape the SQL filter must match.
      // Creating a child under a parent is itself a semantic write (+1), so the CAS anchor is
      // re-read before the move.
      const { stageA, stageB } = await seedParentWithStages(r, "p-tree");
      await r.taskService.upsertTask({ id: "c-1", parentTaskId: "p-tree", title: "子任务一", threadId: "th-1" });
      const versionAfterChild = (await r.tasks.get("p-tree"))!.flowVersion;
      await r.taskService.moveTaskToStage({ taskId: "c-1", expectedFlowVersion: versionAfterChild, toStepId: stageA });
      await r.taskService.upsertTask({ id: "c-2", parentTaskId: "p-tree", title: "子任务二", threadId: "th-1" });
      await r.taskService.upsertTask({ id: "c-2", status: "done", title: "子任务二", threadId: "th-1" });
      await r.taskService.upsertTask({ id: "t-reviewfree", title: "免验收委派", threadId: "th-1" });
      await r.taskService.arrangeCollaborationByUser({ taskId: "t-reviewfree", operationId: "a1", executor: partnerSubject("worker-a", "执行者"), reviewer: null });
      await r.taskService.startCollaborationByUser({ taskId: "t-reviewfree", expectedRevision: 1, operationId: "s1" });
      await r.taskService.upsertTask({ id: "t-blocked", title: "受阻中", status: "blocked", blockedReason: "等外部回复", threadId: "th-1" });
      await r.taskService.upsertTask({ id: "t-pending", title: "还没开始" });
      await r.taskService.upsertTask({ id: "t-cancelled", title: "已取消", status: "cancelled" });

      const before = r.executeCount();
      const page = await r.taskService.listTasksPage({ limit: 200 });
      const after = r.executeCount();
      // Bounded: page count + page rows + batched summary/progress/deps/schedule queries.
      expect(after - before).toBeLessThanOrEqual(7);
      expect(page.items.length).toBeGreaterThanOrEqual(7);
      const byId = new Map(page.items.map((item) => [item.id, item]));
      expect(byId.get("p-tree")!.boardBucket).toBe("plan");
      expect(byId.get("p-tree")!.childProgress).toEqual({
        total: 2,
        done: 1,
        blocked: 0,
        running: 0,
        waiting: 0,
        pending: 1,
        cancelled: 0,
        aggregateStatus: "partially_completed",
      });
      expect(byId.get("c-1")!.boardBucket).toBe("plan");
      expect(byId.get("t-reviewfree")!.boardBucket).toBe("active");
      expect(byId.get("t-blocked")!.boardBucket).toBe("active");
      expect(byId.get("t-pending")!.boardBucket).toBe("plan");
      expect(byId.get("t-cancelled")!.boardBucket).toBeNull();

      // The pure derivation and the stored SQL projection agree for EVERY row, using the same
      // raw inputs (roles blob + started pointer), not the display summary's approximation.
      const summaries = await r.tasks.listCollaborationSummaries(page.items.map((item) => item.id));
      const summaryById = new Map(summaries.map((summary) => [summary.taskId, summary]));
      for (const item of page.items as readonly TaskListItem[]) {
        const summary = summaryById.get(item.id);
        const reviewerPresent = summary
          ? (JSON.parse(summary.rolesJson) as { reviewer?: unknown }).reviewer !== null && (JSON.parse(summary.rolesJson) as { reviewer?: unknown }).reviewer !== undefined
          : false;
        expect(item.boardBucket).toBe(boardBucketOf({
          status: item.status,
          collab: summary ? { phase: summary.phase, started: summary.startedEventId !== null, reviewerPresent } : null,
        }));
      }

      // Server-side bucket FILTER matches the same derivation.
      const active = await r.taskService.listTasksPage({ boardBucket: "active", limit: 200 });
      expect(active.items.map((item) => item.id).sort()).toEqual(["t-blocked", "t-reviewfree"]);
      const plan = await r.taskService.listTasksPage({ boardBucket: "plan", limit: 200 });
      expect(plan.items.map((item) => item.id).sort()).toEqual(["c-1", "p-tree", "t-pending"]);
      const done = await r.taskService.listTasksPage({ boardBucket: "done", limit: 200 });
      expect(done.items.map((item) => item.id)).toEqual(["c-2"]);
      // The cancelled row sits in NO bucket; it stays reachable through its own status filter.
      const cancelled = await r.taskService.listTasksPage({ status: "cancelled", limit: 200 });
      expect(cancelled.items.map((item) => item.id)).toEqual(["t-cancelled"]);

      // New filters: rootOnly, priority, partnerId, stepId (同阶段并行).
      const roots = await r.taskService.listTasksPage({ rootOnly: true, boardBucket: "plan", limit: 200 });
      expect(roots.items.map((item) => item.id)).toContain("p-tree");
      expect(roots.items.map((item) => item.id)).not.toContain("c-1");
      await r.taskService.upsertTask({ id: "t-high", title: "高优先", priority: 1 });
      const highPriority = await r.taskService.listTasksPage({ priority: 1, limit: 200 });
      expect(highPriority.items.map((item) => item.id)).toEqual(["t-high"]);
      const partnersTasks = await r.taskService.listTasksPage({ partnerId: "worker-a", limit: 200 });
      expect(partnersTasks.items.map((item) => item.id)).toEqual(["t-reviewfree"]);
      const stageAPeers = await r.taskService.listTasksPage({ parentTaskId: "p-tree", stepId: stageA, limit: 200 });
      expect(stageAPeers.items.map((item) => item.id)).toEqual(["c-1"]);
      expect((await r.taskService.listTasksPage({ parentTaskId: "p-tree", stepId: stageB, limit: 200 })).items).toEqual([]);
    } finally {
      r.db.close();
    }
  });

  it("keeps SQL board buckets strictly mutually exclusive for review tasks, enforces completedWithinDays, and guards requestWorkflowStart", async () => {
    const r = await rig();
    try {
      const deliverable = join(r.root, "review-proof.md");
      writeFileSync(deliverable, "proof");
      // 1. User-reviewed collaboration task in `review` phase (with status='pending' after receipt)
      await r.taskService.upsertTask({ id: "t-user-review", title: "待本人验收任务", threadId: "th-1" });
      await r.taskService.arrangeCollaborationByUser({
        taskId: "t-user-review",
        operationId: "arr-ur",
        executor: partnerSubject("worker-a", "执行者"),
        reviewer: { kind: "user", id: "owner", displayName: "Owner" },
        criteria: [{ id: "c1", text: "证明文件存在" }],
      });
      await r.taskService.startCollaborationByUser({ taskId: "t-user-review", expectedRevision: 1, operationId: "start-ur" });
      let card = (await r.tasks.getCollaboration("t-user-review"))!;
      await r.taskService.recordCollaborationDelivery({
        taskId: "t-user-review",
        expectedRevision: card.revision,
        actor: agentActor,
        operationId: "del-ur",
        requestDigest: digest("del-ur"),
        items: [{ ref: "review-proof.md", absPath: deliverable, purpose: "交付证明" }],
      });
      card = (await r.tasks.getCollaboration("t-user-review"))!;
      await r.taskService.requestCollaborationReview({
        taskId: "t-user-review",
        expectedRevision: card.revision,
        actor: agentActor,
        operationId: "rev-ur",
        requestDigest: digest("rev-ur"),
        payload,
      });

      // 2. Partner-reviewed task actively running a blind-review job (partner_jobs.partner_id = reviewer-b)
      await r.taskService.upsertTask({ id: "t-partner-review", title: "伙伴盲审中任务", threadId: "th-1" });
      await r.taskService.arrangeCollaborationByUser({
        taskId: "t-partner-review",
        operationId: "arr-pr",
        executor: partnerSubject("worker-a", "执行者"),
        reviewer: partnerSubject("reviewer-b", "验收者"),
        criteria: [{ id: "c1", text: "盲审核验" }],
      });
      await r.taskService.startCollaborationByUser({ taskId: "t-partner-review", expectedRevision: 1, operationId: "start-pr" });
      card = (await r.tasks.getCollaboration("t-partner-review"))!;
      await r.taskService.recordCollaborationDelivery({
        taskId: "t-partner-review",
        expectedRevision: card.revision,
        actor: agentActor,
        operationId: "del-pr",
        requestDigest: digest("del-pr"),
        items: [{ ref: "review-proof.md", absPath: deliverable, purpose: "交付证明" }],
      });
      card = (await r.tasks.getCollaboration("t-partner-review"))!;
      await r.taskService.requestCollaborationReview({
        taskId: "t-partner-review",
        expectedRevision: card.revision,
        actor: agentActor,
        operationId: "rev-pr",
        requestDigest: digest("rev-pr"),
        payload,
      });
      card = (await r.tasks.getCollaboration("t-partner-review"))!;
      await r.tasks.beginCollaborationDelegation({
        taskId: "t-partner-review",
        jobId: "job-review-b",
        job: { parentThreadId: "th-1", partnerId: "reviewer-b", runtime: "pi-session", prompt: "review", cwd: r.root },
        expectedRevision: card.revision,
        actor: agentActor,
        operationId: "dispatch:job-review-b",
        requestDigest: digest("dispatch-review-b"),
        payload,
      });

      // 3. Actively executing collaboration task (activeJobId != null, status='waiting')
      await r.taskService.upsertTask({ id: "t-executing", title: "执行中任务", threadId: "th-1" });
      await r.taskService.arrangeCollaborationByUser({
        taskId: "t-executing",
        operationId: "arr-ex",
        executor: partnerSubject("worker-a", "执行者"),
        reviewer: null,
      });
      await r.taskService.startCollaborationByUser({ taskId: "t-executing", expectedRevision: 1, operationId: "start-ex" });
      card = (await r.tasks.getCollaboration("t-executing"))!;
      await r.tasks.beginCollaborationDelegation({
        taskId: "t-executing",
        jobId: "job-exec-a",
        job: { parentThreadId: "th-1", partnerId: "worker-a", runtime: "pi-session", prompt: "exec", cwd: r.root },
        expectedRevision: card.revision,
        actor: agentActor,
        operationId: "dispatch:job-exec-a",
        requestDigest: digest("dispatch-exec-a"),
        payload,
      });

      // 4. Done tasks: one within the 3-calendar-day window (2 days ago 00:01), one just outside (3 days ago 23:59)
      await r.taskService.upsertTask({ id: "t-done-recent", title: "近期已完成", status: "done" });
      await r.taskService.upsertTask({ id: "t-done-old", title: "三天前已完成", status: "done" });
      const nowLocal = new Date();
      const within3Days = new Date(nowLocal.getFullYear(), nowLocal.getMonth(), nowLocal.getDate() - 2, 0, 1, 0).toISOString();
      const outside3Days = new Date(nowLocal.getFullYear(), nowLocal.getMonth(), nowLocal.getDate() - 3, 23, 59, 0).toISOString();
      await r.db.client.execute({ sql: "UPDATE tasks SET completed_at = ?, updated_at = ? WHERE id = 't-done-recent'", args: [within3Days, within3Days] });
      await r.db.client.execute({ sql: "UPDATE tasks SET completed_at = ?, updated_at = ? WHERE id = 't-done-old'", args: [outside3Days, outside3Days] });

      // Invariant 1: SQL boardBucket filters are STRICTLY mutually exclusive — review tasks NEVER appear in active/plan!
      const [planPage, activePage, reviewPage, done3dPage, doneAllPage] = await Promise.all([
        r.taskService.listTasksPage({ boardBucket: "plan", limit: 200 }),
        r.taskService.listTasksPage({ boardBucket: "active", limit: 200 }),
        r.taskService.listTasksPage({ boardBucket: "review", limit: 200 }),
        r.taskService.listTasksPage({ boardBucket: "done", completedWithinDays: 3, limit: 200 }),
        r.taskService.listTasksPage({ boardBucket: "done", limit: 200 }),
      ]);
      expect(planPage.items.map((item) => item.id)).toEqual([]);
      expect(activePage.items.map((item) => item.id)).toEqual(["t-executing"]);
      expect(reviewPage.items.map((item) => item.id).sort()).toEqual(["t-partner-review", "t-user-review"]);
      expect(done3dPage.items.map((item) => item.id)).toEqual(["t-done-recent"]);
      expect(doneAllPage.items.map((item) => item.id).sort()).toEqual(["t-done-old", "t-done-recent"]);

      // Invariant 2: requestWorkflowStart refuses review & active-job tasks with specific actionable errors.
      await expect(r.tasks.requestWorkflowStart("t-user-review")).rejects.toThrow(/已进入验收阶段/);
      await expect(r.tasks.requestWorkflowStart("t-executing")).rejects.toThrow(/已有伙伴正在执行/);

      // Invariant 3: Reviewer partner running a blind review is credited to reviewer-b (NOT worker-a),
      // and partnerId filter finds tasks where that partner is reviewer as well as executor.
      const liveStates = await r.workbench.listPartnerLiveStates();
      const liveByPartner = new Map(liveStates.map((s) => [s.partnerId, s]));
      expect(liveByPartner.get("worker-a")).toMatchObject({ runningJobs: 1, taskIds: ["t-executing"] });
      expect(liveByPartner.get("reviewer-b")).toMatchObject({ runningJobs: 1, taskIds: ["t-partner-review"], displayName: "验收伙伴乙" });
      const reviewerBTasks = await r.taskService.listTasksPage({ partnerId: "reviewer-b", limit: 200 });
      expect(reviewerBTasks.items.map((item) => item.id)).toEqual(["t-partner-review"]);

      // Invariant 4: After user approves (pass), collabSummary reports readyToSettle + "验收通过，等结算" (not "验收人核对中").
      const beforeVerdict = (await r.tasks.getCollaboration("t-user-review"))!;
      await r.taskService.applyUserVerdictByUser({
        taskId: "t-user-review",
        expectedRevision: beforeVerdict.revision,
        operationId: "verdict-pass-ur",
        items: [{ criterionId: "c1", decision: "pass", reason: "" }],
      });
      const detailAfterPass = await r.workbench.detail("t-user-review");
      expect(detailAfterPass?.collabSummary).toMatchObject({
        phase: "review",
        needsMe: false,
        readyToSettle: true,
        nextStep: "验收通过，等结算",
      });
    } finally {
      r.db.close();
    }
  });
});

describe("aggregated workbench detail and live states (W02 §5.2)", () => {
  it("returns relations, stages, children, labeled child artifacts and the card summary through one IPC call", async () => {
    const r = await rig();
    try {
      const { stageA } = await seedParentWithStages(r, "p-view");
      await r.taskService.upsertTask({ id: "k-1", parentTaskId: "p-view", title: "子任务", threadId: "th-1" });
      const versionAfterChild = (await r.tasks.get("p-view"))!.flowVersion;
      await r.taskService.moveTaskToStage({ taskId: "k-1", expectedFlowVersion: versionAfterChild, toStepId: stageA });
      await r.artifacts.record({
        threadId: "th-1", taskId: "k-1", kind: "report", title: "子任务交付", location: join(r.root, "deliverable.md"),
        mimeType: "text/markdown", producer: "worker-a", summary: "",
      });
      await r.taskService.upsertTask({ id: "t-reviewfree", title: "免验收委派", threadId: "th-1" });
      await r.taskService.arrangeCollaborationByUser({ taskId: "t-reviewfree", operationId: "a2", executor: partnerSubject("worker-a", "执行者"), reviewer: null });

      const handlers = ipcHandlers(r);
      const parentView = (await invoke(handlers, "jinn:tasks:workbenchDetail", {}, "p-view")) as NonNullable<Awaited<ReturnType<TaskWorkbenchService["detail"]>>>;
      expect(parentView.children.map((child) => child.id)).toEqual(["k-1"]);
      expect(parentView.children[0]!.progress).toEqual({ total: 1, done: 0 });
      expect(parentView.parentStages?.items.map((stage) => stage.id)).toContain(stageA);
      // Child artifacts aggregate onto the parent, labeled by source, metadata only.
      expect(parentView.artifacts.map((item) => item.fromChildTaskId)).toEqual(["k-1"]);
      expect(parentView.artifacts[0]!.title).toBe("子任务交付");
      expect(JSON.stringify(parentView)).not.toContain(r.root);

      const childView = (await invoke(handlers, "jinn:tasks:workbenchDetail", {}, "k-1")) as NonNullable<Awaited<ReturnType<TaskWorkbenchService["detail"]>>>;
      expect(childView.parent!.id).toBe("p-view");
      expect(childView.parentStageLabel).toBe("调研");
      expect(childView.stageSiblings).toEqual([]);
      expect(childView.artifacts.map((item) => item.fromChildTaskId)).toEqual([null]);

      const cardView = (await invoke(handlers, "jinn:tasks:workbenchDetail", {}, "t-reviewfree")) as NonNullable<Awaited<ReturnType<TaskWorkbenchService["detail"]>>>;
      expect(cardView.collabSummary).toMatchObject({ phase: "plan", handlerLabel: "执行伙伴甲", nextStep: "等开始执行" });
      expect(await invoke(handlers, "jinn:tasks:workbenchDetail", {}, "ghost")).toBeNull();
      await expect(invoke(handlers, "jinn:tasks:partnerLiveStates", {})).resolves.toEqual([]);
    } finally {
      r.db.close();
    }
  });

  it("derives partner live states from real dispatched jobs only, never from stage unlock state", async () => {
    const r = await rig();
    try {
      const { stageB } = await seedParentWithStages(r, "p-live");
      await r.taskService.upsertTask({ id: "t-live", title: "在途委派", threadId: "th-1" });
      await r.taskService.arrangeCollaborationByUser({ taskId: "t-live", operationId: "a3", executor: partnerSubject("worker-a", "执行者"), reviewer: null });
      await r.taskService.startCollaborationByUser({ taskId: "t-live", expectedRevision: 1, operationId: "s3" });
      const revision = (await r.tasks.getCollaboration("t-live"))!.revision;
      const dispatched = await r.tasks.beginCollaborationDelegation({
        taskId: "t-live",
        jobId: "job-live-1",
        job: { parentThreadId: "th-1", partnerId: "worker-a", runtime: "pi-session", prompt: "p", cwd: r.root },
        expectedRevision: revision,
        actor: agentActor,
        operationId: "dispatch:job-live-1",
        requestDigest: digest("dispatch"),
        payload,
      });
      expect(dispatched.outcome).toBe("appended");
      // A stage sitting in pending_wake must NOT read as anyone working (F4).
      await r.db.client.execute({
        sql: "UPDATE tasks SET stages_json = json_set(stages_json, '$.items[1].unlockStatus', 'pending_wake', '$.items[1].unlockKey', 'stage_unlock:p-live:x:v2:r1') WHERE id = 'p-live'",
        args: [],
      });
      expect(stageB).toBeTruthy();
      const live = await r.workbench.listPartnerLiveStates();
      expect(live).toEqual([{ partnerId: "worker-a", displayName: "执行伙伴甲", runningJobs: 1, taskIds: ["t-live"] }]);
      // An orphan dispatch (card row gone — the backup-restore orphan shape) must stay in the
      // recovery occupancy list (C04 LEFT JOIN), while the live states skip it: no executor to name.
      await r.db.client.execute({
        sql: `INSERT INTO partner_jobs (id, parent_thread_id, partner_id, runtime, prompt, cwd, status, artifacts_json, created_at)
              VALUES ('job-orphan', 'th-1', 'worker-a', 'pi-session', 'p', ?, 'queued', '[]', ?)`,
        args: [r.root, new Date().toISOString()],
      });
      await r.db.client.execute({
        sql: `INSERT INTO task_collaboration_events (id, task_id, seq, definition_version, kind, actor_json, created_at, operation_id, request_digest, partner_job_id, related_event_id, payload_json)
              VALUES ('tce-orphan', 't-orphan', 1, 1, 'dispatch', '{"kind":"agent","id":"main-agent","displayName":"主 Agent"}', ?, 'dispatch:job-orphan', 'd', 'job-orphan', NULL, '{"schemaVersion":1,"fields":{}}')`,
        args: [new Date().toISOString()],
      });
      const occupancy = await r.tasks.listActiveCollaborationJobs();
      expect(occupancy.map((row) => row.jobId).sort()).toEqual(["job-live-1", "job-orphan"]);
      const orphan = occupancy.find((row) => row.jobId === "job-orphan")!;
      expect(orphan.taskId).toBe("t-orphan");
      expect(orphan.executorJson).toBeNull();
      expect((await r.workbench.listPartnerLiveStates()).map((state) => state.taskIds)).toEqual([["t-live"]]);
      // A finished job (awaiting receipt) is not someone working either.
      await r.db.client.execute({ sql: "UPDATE partner_jobs SET status = 'completed' WHERE id = 'job-live-1'", args: [] });
      expect(await r.workbench.listPartnerLiveStates()).toEqual([]);

      // Non-collaboration active partner jobs (linked via task.partner_job_id AND standalone) are unified
      // into live states while orphan collaboration dispatches stay hidden.
      await r.taskService.upsertTask({ id: "t-plain-live", title: "普通委派任务", partnerJobId: "job-plain-1", threadId: "th-1" });
      const nowIso = new Date().toISOString();
      await r.db.client.execute({
        sql: `INSERT INTO partner_jobs (id, parent_thread_id, partner_id, runtime, prompt, cwd, status, artifacts_json, created_at)
              VALUES ('job-plain-1', 'th-1', 'worker-b', 'acp', 'ordinary', ?, 'running', '[]', ?)`,
        args: [r.root, nowIso],
      });
      await r.db.client.execute({
        sql: `INSERT INTO partner_jobs (id, parent_thread_id, partner_id, runtime, prompt, cwd, status, artifacts_json, created_at)
              VALUES ('job-standalone-1', 'th-1', 'worker-b', 'acp', 'standalone', ?, 'queued', '[]', ?)`,
        args: [r.root, nowIso],
      });
      const unifiedWorkbench = new TaskWorkbenchService({
        tasks: r.taskService,
        repo: r.tasks,
        activePartnerJobs: async () => [
          { id: "job-orphan", partnerId: "worker-a", status: "queued" },
          { id: "job-plain-1", partnerId: "worker-b", status: "running" },
          { id: "job-standalone-1", partnerId: "worker-b", status: "queued" },
        ],
        resolvePartnerName: (id) => (id === "worker-b" ? "Forge" : null),
        artifacts: r.artifacts,
        resolver: {} as ResourceResolver,
      });
      expect(await unifiedWorkbench.listPartnerLiveStates()).toEqual([
        { partnerId: "worker-b", displayName: "Forge", runningJobs: 2, taskIds: ["t-plain-live"] },
      ]);
    } finally {
      r.db.close();
    }
  });
});

describe("resource re-authorization boundaries (W02 §4.2)", () => {
  it("keeps partner dispatch explicit: a child task's artifact from another conversation is refused", async () => {
    const r = await rig();
    try {
      const workspace = join(r.root, "workspace");
      mkdirSync(workspace, { recursive: true });
      const attachments = new AttachmentService(join(r.root, "blobs"), join(r.root, "open-copies"));
      const source = join(workspace, "child-result.md");
      writeFileSync(source, "child deliverable");
      const childArtifact = {
        id: "art-child", runId: null, threadId: "th-child", goalId: null, partnerJobId: null,
        kind: "document", title: "子任务产物", location: source, mimeType: "text/markdown", sizeBytes: 16,
        producer: "worker-a", status: "produced", summary: "", createdAt: new Date(0).toISOString(),
      };
      const dispatch = new PartnerDispatchService(
        { homeDir: r.root } as JinnPaths,
        attachments,
        { get: vi.fn(async () => childArtifact) } as unknown as ArtifactRepository,
      );
      // The parent view may SHOW the child artifact (fromChildTaskId label), but dispatching it
      // from the parent's conversation transfers nothing: the thread check refuses explicitly.
      await expect(dispatch.prepare({
        parentThreadId: "th-parent",
        objective: "使用子任务产物继续",
        expectedOutput: null,
        contextRefs: ["artifact:art-child"],
        cwd: workspace,
        authorizedWorkspaces: [workspace],
      })).rejects.toThrow(/当前对话明确选择的产物/);
    } finally {
      r.db.close();
    }
  });
});
