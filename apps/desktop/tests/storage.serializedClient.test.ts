import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { openJinnDatabase } from "../src/main/storage/database";

it("queues reads behind a local transaction and releases the connection on close", async () => {
  const dir = mkdtempSync(join(tmpdir(), "jinn-serialized-db-"));
  const db = await openJinnDatabase(join(dir, "db.sqlite"));
  try {
    const tx = await db.client.transaction("write");
    try {
      await tx.execute("CREATE TABLE fixture (id TEXT PRIMARY KEY)");
      await tx.execute("INSERT INTO fixture VALUES ('committed')");
      const read = db.client.execute("SELECT id FROM fixture");
      await tx.commit();
      expect((await read).rows.map(row => row.id)).toEqual(["committed"]);
    } finally { tx.close(); }
    const abandoned = await db.client.transaction("write");
    await abandoned.execute("INSERT INTO fixture VALUES ('rolled-back')");
    const read = db.client.execute("SELECT id FROM fixture");
    abandoned.close();
    expect((await read).rows.map(row => row.id)).toEqual(["committed"]);
  } finally { db.close(); rmSync(dir, { recursive: true, force: true }); }
});
