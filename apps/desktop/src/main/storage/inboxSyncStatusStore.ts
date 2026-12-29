import type { Client } from "@libsql/client";
import type { InboxSourceSyncStatus } from "@shared/hostBridge";

/**
 * Writes one source's sync status without touching anything else about its cursor row. The plain
 * `setCursor` resets `last_error`/`fail_count` and overwrites `watched_refs_json` on every write,
 * so it cannot carry a failure count or leave watched references alone.
 */
export async function writeInboxSyncStatusRow(
  client: Client,
  extensionId: string,
  cursorKey: string,
  value: InboxSourceSyncStatus,
): Promise<void> {
  const now = new Date().toISOString();
  await client.execute({
    sql: `INSERT INTO extension_cursors (extension_id, cursor_key, cursor_value, watched_refs_json, updated_at, last_error, fail_count)
          VALUES (?, ?, ?, '[]', ?, ?, ?)
          ON CONFLICT(extension_id, cursor_key) DO UPDATE SET
            cursor_value = excluded.cursor_value,
            updated_at = excluded.updated_at,
            last_error = excluded.last_error,
            fail_count = excluded.fail_count`,
    args: [extensionId, cursorKey, JSON.stringify(value), now, value.error, value.consecutiveFailures],
  });
}
