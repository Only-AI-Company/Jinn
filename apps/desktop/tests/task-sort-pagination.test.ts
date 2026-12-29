import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { openJinnDatabase } from "../src/main/storage/database";
import { TaskRepository } from "../src/main/storage/taskRepository";

const dirs: string[] = [];

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

async function openRepo(): Promise<{ readonly repo: TaskRepository; readonly close: () => void; readonly client: Awaited<ReturnType<typeof openJinnDatabase>>["client"] }> {
  const dir = mkdtempSync(join(tmpdir(), "jinn-task-sort-"));
  dirs.push(dir);
  const db = await openJinnDatabase(join(dir, "jinn-v2.sqlite"));
  return { repo: new TaskRepository(db.client), close: () => db.close(), client: db.client };
}

describe("TaskRepository.listPage server-side sortBy + keyset pagination", () => {
  it("sorts by default, updated, created, and due (nulls last) with stable pagination across pages", async () => {
    const { repo, close, client } = await openRepo();
    try {
      await client.execute({
        sql: `INSERT INTO tasks (id, title, status, priority, due_at, created_at, updated_at) VALUES
          ('t-1', '低优但最早截止', 'pending', 3, '2026-12-24T23:59:59.000Z', '2026-12-20T00:00:00.000Z', '2026-12-21T00:00:00.000Z'),
          ('t-2', '高优但无截止日', 'pending', 1, NULL, '2026-12-21T00:00:00.000Z', '2026-12-22T00:00:00.000Z'),
          ('t-3', '普通且最新创建与更新', 'pending', 2, '2026-12-30T23:59:59.000Z', '2026-12-23T00:00:00.000Z', '2026-12-23T12:00:00.000Z'),
          ('t-4', '已完成高优', 'done', 1, '2026-12-22T23:59:59.000Z', '2026-12-19T00:00:00.000Z', '2026-12-22T12:00:00.000Z')`,
        args: [],
      });

      const collect = async (sortBy: "default" | "updated" | "created" | "due"): Promise<readonly string[]> => {
        const ids: string[] = [];
        let cursor: string | null = null;
        for (;;) {
          const page = await repo.listPage({ sortBy, limit: 2, cursor });
          ids.push(...page.items.map((item) => item.id));
          if (!page.hasMore || !page.nextCursor) break;
          cursor = page.nextCursor;
        }
        return ids;
      };

      expect(await collect("default")).toEqual(["t-2", "t-3", "t-1", "t-4"]);
      expect(await collect("updated")).toEqual(["t-3", "t-4", "t-2", "t-1"]);
      expect(await collect("created")).toEqual(["t-3", "t-2", "t-1", "t-4"]);
      expect(await collect("due")).toEqual(["t-4", "t-1", "t-3", "t-2"]);

      // A cursor issued for one sort order is refused under a different sort order (fail-closed).
      const firstUpdated = await repo.listPage({ sortBy: "updated", limit: 2 });
      await expect(repo.listPage({ sortBy: "due", limit: 2, cursor: firstUpdated.nextCursor })).rejects.toThrow("游标无法识别");
    } finally {
      close();
    }
  });
});
