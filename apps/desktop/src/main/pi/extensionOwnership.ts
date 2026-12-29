import type { Client } from "@libsql/client";
import type { KeychainVault } from "../storage/vault";
import { existsSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { legacyNamesOf, storageIdOf, type LegacyNames } from "./extensionGrants";

/** What the packages in `packagesDir` used to be called; nothing when there is no such directory. */
export function renamedPackagesIn(packagesDir: string): readonly LegacyNames[] {
  if (!existsSync(packagesDir)) return [];
  return readdirSync(packagesDir)
    .map((name) => legacyNamesOf(join(packagesDir, name)))
    .filter((names): names is LegacyNames => names !== null);
}

/**
 * What an extension keeps is named by the host under the extension's own id (`ext:<id>…`), where a
 * package once named it itself. This moves what an install that predates the rule still has under
 * an old name — a connection's client id and secret, the place a sync got to (without it everything
 * is fetched again, as duplicates), who an inbox item came from — so nothing kept is orphaned.
 *
 * Each package says in its own manifest (`jinn.legacyNames`) what it used to be called; the host
 * knows no package in particular. Idempotent: with nothing under an old name, nothing is written.
 * A package whose move fails is returned by id, so its sources can be kept from syncing until it does.
 */

export async function migrateExtensionOwnership(
  vault: Pick<KeychainVault, "listSecretNames" | "getSecret" | "setSecret" | "deleteSecret">,
  db: Client,
  renamed: readonly LegacyNames[],
): Promise<readonly string[]> {
  const notMoved: string[] = [];
  for (const names of renamed) {
    try {
      await moveOne(vault, db, names);
    } catch (error) {
      console.warn(`[Jinn Extensions] what ${names.extensionId} kept under its old name was not moved; it is tried again next launch: ${String(error)}`);
      notMoved.push(names.extensionId);
    }
  }
  return notMoved;
}

async function moveOne(vault: Pick<KeychainVault, "listSecretNames" | "getSecret" | "setSecret" | "deleteSecret">, db: Client, names: LegacyNames): Promise<void> {
  const owner = storageIdOf(names.extensionId);
  for (const name of await vault.listSecretNames()) {
    if (!name.startsWith(names.legacySecretPrefix)) continue;
    const moved = `${owner}:${name}`;
    // The new name wins when both exist: it is what the extension has kept since the rule.
    const value = await vault.getSecret(name);
    if (value !== null && (await vault.getSecret(moved)) === null) await vault.setSecret(moved, value);
    await vault.deleteSecret(name);
  }
  // A row already kept under the new id is not replaced by the old one's.
  await db.execute({
    sql: `UPDATE extension_cursors SET extension_id = ? WHERE extension_id = ?
          AND NOT EXISTS (SELECT 1 FROM extension_cursors AS kept WHERE kept.extension_id = ? AND kept.cursor_key = extension_cursors.cursor_key)`,
    args: [owner, names.legacyExtensionId, owner],
  });
  await db.execute({ sql: "DELETE FROM extension_cursors WHERE extension_id = ?", args: [names.legacyExtensionId] });
  await db.execute({
    sql: "UPDATE OR IGNORE inbox_items SET source_extension_id = ? WHERE source_extension_id = ?",
    args: [owner, names.legacyExtensionId],
  });
  // What could not move is mail already kept under the new id: a duplicate, not a loss.
  await db.execute({ sql: "DELETE FROM inbox_items WHERE source_extension_id = ?", args: [names.legacyExtensionId] });
}
