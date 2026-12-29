import { describe, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { TaskRecord } from "@shared/domain";
import { NotificationService } from "../src/main/notifications/notificationService";
import { TaskDueReminder } from "../src/main/scheduler/taskDueReminder";
import { openJinnDatabase } from "../src/main/storage/database";
import { TaskRepository } from "../src/main/storage/taskRepository";

function task(id: string, dueAt: string): TaskRecord {
  return {
    id,
    goalId: null,
    parentTaskId: null,
    stepId: null,
    flowVersion: 1,
    stages: null,
    inputRefs: null,
    title: `任务 ${id}`,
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
    dueAt,
    createdAt: dueAt,
    updatedAt: dueAt,
    completedAt: null,
    completedBy: null,
    completionNote: null,
  };
}

describe("TaskDueReminder", () => {
  it("shares one in-flight scan and passes the scheduler time to the repository", async () => {
    const due = task("task-1", "2026-12-22T10:00:00.000Z");
    let release: (() => void) | undefined;
    const listDueTasks = vi.fn(async () => {
      await new Promise<void>((resolve) => { release = resolve; });
      return [due];
    });
    const notifications = { taskDue: vi.fn() };
    const reminder = new TaskDueReminder({ listDueTasks }, notifications);
    const now = new Date("2026-12-22T10:01:00.000Z");

    const first = reminder.checkNow(now);
    const second = reminder.checkNow(now);
    expect(second).toBe(first);
    expect(listDueTasks).toHaveBeenCalledWith(now.toISOString());
    release!();
    await first;
    expect(notifications.taskDue).toHaveBeenCalledWith({ id: due.id, title: due.title, dueAt: due.dueAt });
  });

  it("writes only a notification and does not alter the task", async () => {
    const due = task("task-2", "2026-12-22T10:00:00.000Z");
    const dir = mkdtempSync(join(tmpdir(), "jinn-task-due-"));
    const service = new NotificationService(join(dir, "notifications.json"));
    const listDueTasks = vi.fn(async () => [due]);
    const reminder = new TaskDueReminder({ listDueTasks }, service);

    await reminder.checkNow(new Date("2026-12-22T10:01:00.000Z"));
    expect(service.page().items).toMatchObject([
      { kind: "task_due", groupKey: "task_due:task-2:2026-12-22T10:00:00.000Z" },
    ]);
    expect(due.status).toBe("pending");
    rmSync(dir, { recursive: true, force: true });
  });

  it("lists only eligible tasks whose deadline has arrived", async () => {
    const db = await openJinnDatabase(":memory:");
    try {
      const repo = new TaskRepository(db.client);
      const now = "2026-12-22T10:00:00.000Z";
      for (const input of [
        { id: "pending-due", status: "pending" as const, dueAt: "2026-12-22T09:59:00.000Z" },
        { id: "waiting-due", status: "waiting" as const, dueAt: now },
        { id: "blocked-due", status: "blocked" as const, dueAt: "2026-12-21T09:00:00.000Z" },
        { id: "running-due", status: "running" as const, dueAt: "2026-12-22T09:00:00.000Z" },
        { id: "future", status: "pending" as const, dueAt: "2026-12-23T09:00:00.000Z" },
      ]) {
        await repo.upsert({ id: input.id, title: input.id, status: input.status, dueAt: input.dueAt });
      }

      const due = await repo.listDueTasks(now);
      expect(due.map((item) => item.id)).toEqual(["blocked-due", "pending-due", "waiting-due"]);
    } finally {
      db.close();
    }
  });
});
