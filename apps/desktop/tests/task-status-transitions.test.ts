import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { openJinnDatabase } from "../src/main/storage/database";
import { TaskRepository } from "../src/main/storage/taskRepository";
import { TaskService } from "../src/main/domain/taskService";

const tempDirs: string[] = [];

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

describe("Batch 2 hardening: TaskService terminal transition guards", () => {
  it("rejects direct terminal-to-terminal or cancelled-to-running jumps and requires reopening to pending first", async () => {
    const dir = mkdtempSync(join(tmpdir(), "jinn-task-guard-"));
    tempDirs.push(dir);
    const db = await openJinnDatabase(join(dir, "jinn-v2.sqlite"));
    const repo = new TaskRepository(db.client);
    const service = new TaskService(repo);
    try {
      const task = await service.upsertTask({ title: "guard check" });
      await service.upsertTask({ id: task.id, status: "cancelled" });

      await expect(service.upsertTask({ id: task.id, status: "done" })).rejects.toThrow(/请先重开为待处理/);
      await expect(service.upsertTask({ id: task.id, status: "running" })).rejects.toThrow(/请先重开为待处理/);

      // Reopening to pending first is allowed, then completing is allowed.
      const reopened = await service.upsertTask({ id: task.id, status: "pending" });
      expect(reopened.status).toBe("pending");
      const done = await service.upsertTask({ id: task.id, status: "done" });
      expect(done.status).toBe("done");

      // Done cannot flip directly to cancelled without reopening, while reopening to running is allowed.
      await expect(service.upsertTask({ id: task.id, status: "cancelled" })).rejects.toThrow(/任务状态不能从「已完成」直接改为「已取消」/);
      const rerun = await service.upsertTask({ id: task.id, status: "running" });
      expect(rerun.status).toBe("running");
    } finally {
      db.close();
    }
  });
});
