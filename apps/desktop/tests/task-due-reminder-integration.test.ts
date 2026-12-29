import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { RhythmScheduler } from "../src/main/scheduler/rhythmScheduler";
import { ConfigStore } from "../src/main/storage/configStore";
import { openJinnDatabase } from "../src/main/storage/database";
import { resolveJinnPaths } from "../src/main/storage/paths";
import { JinnRepositories } from "../src/main/storage/repositories";

describe("task due reminder scheduler integration", () => {
  it("runs the host callback on the scheduler tick", async () => {
    const dir = mkdtempSync(join(tmpdir(), "jinn-task-due-integration-"));
    const db = await openJinnDatabase(":memory:");
    try {
      const paths = resolveJinnPaths({ homeDir: dir, userDataDir: join(dir, "data") });
      const config = new ConfigStore(paths);
      config.ensureInitialized();
      const onTick = vi.fn();
      const scheduler = new RhythmScheduler(
        config,
        { notify: () => undefined },
        new JinnRepositories(db.client),
        async () => undefined,
        undefined,
        undefined,
        { onTick },
      );
      const now = new Date("2026-12-22T10:00:00.000Z");

      await scheduler.tick(now);

      expect(onTick).toHaveBeenCalledWith(now);
    } finally {
      db.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
