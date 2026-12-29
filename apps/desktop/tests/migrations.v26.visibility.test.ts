import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { openJinnDatabase } from "../src/main/storage/database";
import { JinnRepositories } from "../src/main/storage/repositories";

it("hides system threads from the default list while retaining id lookup", async () => {
  const dir = mkdtempSync(join(tmpdir(), "jinn-system-thread-"));
  const db = await openJinnDatabase(join(dir, "db.sqlite"));
  try {
    const repos = new JinnRepositories(db.client);
    const thread = {
      title: "Thread", partnerId: "boss", goalId: null, workspacePath: null,
      workspacePaths: [], piSessionPath: "thread.jsonl", state: "idle" as const,
      pinned: false, updatedAt: "2026-12-26T00:00:00.000Z",
    };
    await repos.upsertThread({ ...thread, id: "visible" });
    await repos.upsertThread({ ...thread, id: "system", systemKind: "workflow_arbitration" });
    expect((await repos.listThreads()).map((item) => item.id)).toEqual(["visible"]);
    expect((await repos.getThread("system"))?.systemKind).toBe("workflow_arbitration");
  } finally {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
