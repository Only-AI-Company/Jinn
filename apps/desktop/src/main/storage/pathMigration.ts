import { copyFileSync as fsCopyFileSync, existsSync, mkdirSync, readdirSync, renameSync, rmSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { USER_DATA_MIGRATION_MANIFEST } from "./paths";

export interface ResolveCanonicalUserDataDirOptions {
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly homeDir?: string;
  readonly fallbackUserDataDir?: string;
}

/**
 * Resolves the canonical runtime/userData directory.
 * Explicit `JINN_USER_DATA_DIR` wins for isolated runs; otherwise delegates to
 * `resolveJinnPaths({ homeDir: JINN_HOME_DIR }).userDataDir` so runtime state
 * stays unified under `~/.jinn/runtime-data`.
 */
export function resolveCanonicalUserDataDir(
  options?: ResolveCanonicalUserDataDirOptions,
  resolveUserDataDir: (homeDir?: string, fallbackUserDataDir?: string) => string = (
    homeDir,
    fallbackUserDataDir,
  ) => {
    if (homeDir) return join(homeDir, "runtime-data");
    if (fallbackUserDataDir) return fallbackUserDataDir;
    return join(homedir(), ".jinn", "runtime-data");
  },
): string {
  const env = options?.env ?? process.env;
  const override = env.JINN_USER_DATA_DIR?.trim();
  if (override) return override;
  const homeDir = options?.homeDir ?? env.JINN_HOME_DIR?.trim() ?? undefined;
  return resolveUserDataDir(homeDir, options?.fallbackUserDataDir);
}

export interface MigrateLegacyDatabaseOptions {
  readonly targetDatabaseFile: string;
  readonly legacyDatabaseFiles?: readonly string[];
  readonly existsSync?: (path: string) => boolean;
  readonly mkdirSync?: (path: string, opts?: { readonly recursive?: boolean }) => void;
  readonly copyFileSync?: (src: string, dest: string) => void;
}

/**
 * One-time safe migration from legacy macOS `Application Support/@jinn/desktop/jinn-v2.sqlite`
 * (plus WAL/SHM sidecars if present) into the target database path when the target does not
 * exist yet. Never overwrites an existing target database and never deletes the source.
 */
export function migrateLegacyDatabaseIfNeeded(
  options: MigrateLegacyDatabaseOptions,
  fsOps?: {
    readonly existsSync?: (path: string) => boolean;
    readonly mkdirSync?: (path: string, opts?: { readonly recursive?: boolean }) => void;
    readonly copyFileSync?: (src: string, dest: string) => void;
  },
): { readonly migratedFrom: string | null } {
  const exists = options.existsSync ?? fsOps?.existsSync ?? existsSync;
  const mkdir = options.mkdirSync ?? fsOps?.mkdirSync ?? mkdirSync;
  const copyFile = options.copyFileSync ?? fsOps?.copyFileSync;
  if (!copyFile) {
    throw new Error("migrateLegacyDatabaseIfNeeded requires copyFileSync");
  }
  if (exists(options.targetDatabaseFile)) {
    return { migratedFrom: null };
  }
  const candidates = options.legacyDatabaseFiles ?? [
    join(homedir(), "Library", "Application Support", "@jinn", "desktop", "jinn-v2.sqlite"),
  ];
  for (const src of candidates) {
    if (!src || src === options.targetDatabaseFile || !exists(src)) continue;
    mkdir(dirname(options.targetDatabaseFile), { recursive: true });
    copyFile(src, options.targetDatabaseFile);
    for (const suffix of ["-wal", "-shm"]) {
      const sidecarSrc = `${src}${suffix}`;
      if (exists(sidecarSrc)) {
        copyFile(sidecarSrc, `${options.targetDatabaseFile}${suffix}`);
      }
    }
    return { migratedFrom: src };
  }
  return { migratedFrom: null };
}

export interface MigrateLegacyUserDataOptions {
  readonly targetUserDataDir: string;
  readonly legacyUserDataDirs?: readonly string[];
  readonly existsSync?: (path: string) => boolean;
  readonly mkdirSync?: (path: string, opts?: { readonly recursive?: boolean }) => void;
  readonly copyFileSync?: (src: string, dest: string) => void;
  readonly renameSync?: (oldPath: string, newPath: string) => void;
  readonly rmSync?: (path: string, opts?: { readonly recursive?: boolean; readonly force?: boolean }) => void;
  readonly readdirSync?: (path: string) => readonly string[];
  readonly isDirectory?: (path: string) => boolean;
}

export interface MigrateLegacyUserDataResult {
  readonly migratedFrom: string | null;
  readonly copiedDatabase: boolean;
  readonly copiedVault: boolean;
  readonly copiedConfigs: readonly string[];
  readonly skippedExisting: readonly string[];
}

function defaultLegacyUserDataDirs(): readonly string[] {
  return [join(homedir(), "Library", "Application Support", "@jinn", "desktop")];
}

/**
 * One-time safe migration from legacy macOS `Application Support/@jinn/desktop` into the canonical
 * `userDataDir` (`~/.jinn/runtime-data`), driven by `USER_DATA_MIGRATION_MANIFEST`.
 *
 * Invariants:
 * - Never overwrites existing target files and never deletes legacy sources.
 * - Database + `-wal`/`-shm` sidecars migrate together via temp staging; partial failures leave no shell.
 * - `jinn/vault/*` migrates as one indivisible directory group only when the target vault is absent/empty,
 *   preventing `dek.wrapped` and encrypted stores from mixing across directories.
 * - Individual JSON config files are backfilled only when absent at the target.
 */
export function migrateLegacyUserDataIfNeeded(
  options: MigrateLegacyUserDataOptions,
): MigrateLegacyUserDataResult {
  const exists = options.existsSync ?? existsSync;
  const mkdir = options.mkdirSync ?? mkdirSync;
  const copyFile = options.copyFileSync ?? fsCopyFileSync;
  const rename = options.renameSync ?? renameSync;
  const remove = options.rmSync ?? rmSync;
  const readDir = options.readdirSync ?? ((dir: string) => readdirSync(dir));
  const isDir = options.isDirectory ?? ((p: string) => exists(p) && statSync(p).isDirectory());

  const targetDir = options.targetUserDataDir;
  const candidates = options.legacyUserDataDirs ?? defaultLegacyUserDataDirs();

  const hasLegacyContent = (legacyDir: string): boolean => {
    if (!legacyDir || legacyDir === targetDir || !exists(legacyDir)) return false;
    if (exists(join(legacyDir, USER_DATA_MIGRATION_MANIFEST.databaseFile))) return true;
    const legacyVault = join(legacyDir, USER_DATA_MIGRATION_MANIFEST.vaultDir);
    if (isDir(legacyVault) && readDir(legacyVault).length > 0) return true;
    return USER_DATA_MIGRATION_MANIFEST.configFiles.some((rel) => exists(join(legacyDir, rel)));
  };

  const sourceDir = candidates.find(hasLegacyContent) ?? null;
  if (!sourceDir) {
    return { migratedFrom: null, copiedDatabase: false, copiedVault: false, copiedConfigs: [], skippedExisting: [] };
  }

  const copiedConfigs: string[] = [];
  const skippedExisting: string[] = [];
  let copiedDatabase = false;
  let copiedVault = false;
  const suffixTag = `.migrating-${process.pid}`;

  const copyFileAtomic = (src: string, dest: string): void => {
    mkdir(dirname(dest), { recursive: true });
    const tmp = `${dest}${suffixTag}`;
    try {
      copyFile(src, tmp);
      rename(tmp, dest);
    } catch (error) {
      try { remove(tmp, { force: true }); } catch { /* best-effort cleanup */ }
      throw error;
    }
  };

  // 1. Database + WAL/SHM sidecars as one atomic group.
  const srcDb = join(sourceDir, USER_DATA_MIGRATION_MANIFEST.databaseFile);
  const targetDb = join(targetDir, USER_DATA_MIGRATION_MANIFEST.databaseFile);
  if (exists(srcDb)) {
    if (exists(targetDb)) {
      skippedExisting.push(USER_DATA_MIGRATION_MANIFEST.databaseFile);
    } else {
      mkdir(dirname(targetDb), { recursive: true });
      const stagedPairs: Array<{ readonly tmp: string; readonly dest: string }> = [];
      const committedDests: string[] = [];
      try {
        const dbFiles = [
          USER_DATA_MIGRATION_MANIFEST.databaseFile,
          ...USER_DATA_MIGRATION_MANIFEST.databaseSidecars
            .map((s) => `${USER_DATA_MIGRATION_MANIFEST.databaseFile}${s}`)
            .filter((rel) => exists(join(sourceDir, rel))),
        ];
        for (const rel of dbFiles) {
          const dest = join(targetDir, rel);
          const tmp = `${dest}${suffixTag}`;
          copyFile(join(sourceDir, rel), tmp);
          stagedPairs.push({ tmp, dest });
        }
        for (const pair of stagedPairs) {
          rename(pair.tmp, pair.dest);
          committedDests.push(pair.dest);
        }
        copiedDatabase = true;
      } catch (error) {
        for (const pair of stagedPairs) {
          try { remove(pair.tmp, { force: true }); } catch { /* best-effort */ }
        }
        for (const dest of committedDests) {
          try { remove(dest, { force: true }); } catch { /* best-effort */ }
        }
        throw error;
      }
    }
  }

  // 2. Vault directory as one indivisible atomic group.
  const srcVault = join(sourceDir, USER_DATA_MIGRATION_MANIFEST.vaultDir);
  const targetVault = join(targetDir, USER_DATA_MIGRATION_MANIFEST.vaultDir);
  if (isDir(srcVault)) {
    const vaultEntries = readDir(srcVault);
    if (vaultEntries.length > 0) {
      const targetVaultPopulated = isDir(targetVault) && readDir(targetVault).length > 0;
      if (targetVaultPopulated) {
        skippedExisting.push(USER_DATA_MIGRATION_MANIFEST.vaultDir);
      } else {
        const stagingVault = `${targetVault}${suffixTag}`;
        try {
          if (exists(stagingVault)) remove(stagingVault, { recursive: true, force: true });
          mkdir(stagingVault, { recursive: true });
          const copyTree = (fromDir: string, toDir: string): void => {
            for (const entry of readDir(fromDir)) {
              const fromPath = join(fromDir, entry);
              const toPath = join(toDir, entry);
              if (isDir(fromPath)) {
                mkdir(toPath, { recursive: true });
                copyTree(fromPath, toPath);
              } else {
                copyFile(fromPath, toPath);
              }
            }
          };
          copyTree(srcVault, stagingVault);
          if (isDir(targetVault)) {
            remove(targetVault, { recursive: true, force: true });
          } else {
            mkdir(dirname(targetVault), { recursive: true });
          }
          rename(stagingVault, targetVault);
          copiedVault = true;
        } catch (error) {
          try { remove(stagingVault, { recursive: true, force: true }); } catch { /* best-effort */ }
          throw error;
        }
      }
    }
  }

  // 3. Independent config JSON files (backfill only when target is absent).
  for (const rel of USER_DATA_MIGRATION_MANIFEST.configFiles) {
    const src = join(sourceDir, rel);
    if (!exists(src)) continue;
    const dest = join(targetDir, rel);
    if (exists(dest)) {
      skippedExisting.push(rel);
      continue;
    }
    copyFileAtomic(src, dest);
    copiedConfigs.push(rel);
  }

  const didWork = copiedDatabase || copiedVault || copiedConfigs.length > 0;
  return {
    migratedFrom: didWork ? sourceDir : null,
    copiedDatabase,
    copiedVault,
    copiedConfigs,
    skippedExisting,
  };
}
