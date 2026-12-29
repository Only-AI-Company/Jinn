import { it, expect } from "vitest";
import { DomainChanges } from "../src/main/domain/domainChanges";
import { GoalService } from "../src/main/domain/goalService";
import { openJinnDatabase } from "../src/main/storage/database";
import { JinnRepositories } from "../src/main/storage/repositories";
import { charter } from "../src/main/room/charter";

it("章程并发修改拒绝旧草稿，保留最新进度和其他字段", async () => {
  const db = await openJinnDatabase(":memory:");
  try {
    const repos = new JinnRepositories(db.client);
    const service = new GoalService(repos, new DomainChanges());
    const g = await service.upsertGoal({ title: "计划", objective: "原文" }, "owner");
    const patch = { field: "objective" as const, text: "新结论", append: true, digest: charter(g).digest };
    await service.upsertGoal({ id: g.id, stage: "第二阶段" }, "owner");
    const draft = await service.getGoal(g.id);
    await service.writeRoomConclusion(g, patch);
    await expect(
      service.upsertGoal(
        {
          id: g.id,
          objective: "旧草稿",
          expectedUpdatedAt: draft!.updatedAt,
        },
        "owner",
      ),
    ).rejects.toThrow("目标已更新");
    await expect(service.writeRoomConclusion(g, patch)).rejects.toThrow();
    await expect(repos.upsertGoal({ ...g, title: "覆盖" }, g)).rejects.toThrow();
    expect(await service.getGoal(g.id)).toMatchObject({
      objective: "原文\n新结论",
      stage: "第二阶段",
      title: "计划",
      definitionSources: { objective: "owner" },
    });
  } finally {
    db.close();
  }
});
