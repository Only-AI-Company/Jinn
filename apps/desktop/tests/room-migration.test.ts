import { it, expect } from "vitest";
import { createClient } from "@libsql/client";
import { MIGRATIONS, migrateDatabase } from "../src/main/storage/migrations";
it("v26 保留原有租约和唯一索引，允许群聊持有读租约", async () => {
  const c = createClient({ url: ":memory:" });
  try {
    for (const sql of MIGRATIONS.find((m) => m.version === 24)!.statements) await c.execute(sql);
    await c.execute("CREATE TABLE goals (id TEXT PRIMARY KEY, title TEXT NOT NULL, objective TEXT NOT NULL, success_criteria TEXT NOT NULL, boundaries TEXT NOT NULL DEFAULT '', stage TEXT NOT NULL DEFAULT '', status TEXT NOT NULL DEFAULT 'active', workspace_path TEXT, thread_id TEXT NOT NULL, assets_json TEXT NOT NULL DEFAULT '[]', definition_sources_json TEXT NOT NULL DEFAULT '{}', progress_json TEXT, updated_at TEXT NOT NULL)");
    await c.execute("PRAGMA user_version=26");
    const row =
      "INSERT INTO resource_leases VALUES ('a','r','workspace','shared_read','partner_job','x',NULL,'held','none','1','2','3')";
    await c.execute(row);
    const room = row.replace("'a'", "'b'").replace("partner_job", "room_turn");
    await expect(c.execute(room)).rejects.toThrow();
    await migrateDatabase(c);
    await c.execute(room);
    expect((await c.execute("SELECT * FROM resource_leases")).rows).toHaveLength(2);
    await expect(c.execute(room.replace("'b'", "'c'"))).rejects.toThrow();
  } finally {
    c.close();
  }
});
