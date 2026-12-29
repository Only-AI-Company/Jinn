/** Shared IPC contract for readable export, restorable archives and restore status. */
import type { CursorPage } from "./pagination";

/** What came of writing a readable export. */
export type BackupExportSummary =
  | {
      readonly kind: "written";
      readonly path: string;
      readonly files: number;
      readonly rows: number;
      readonly skipped: number;
      readonly redactedValues: number;
    }
  | { readonly kind: "failed"; readonly reason: string };

export const BACKUP_ARCHIVE_FORMAT = "jinn-backup-archive";
export const BACKUP_ARCHIVE_VERSION = 1;

export interface BackupArchiveFileEntry {
  /** Relative path under `files/`; always POSIX separators, never absolute or containing `..`. */
  readonly path: string;
  readonly size: number;
  readonly sha256: string;
}

export interface BackupArchiveManifest {
  readonly format: typeof BACKUP_ARCHIVE_FORMAT;
  readonly version: number;
  readonly createdAt: string;
  readonly appVersion: string;
  readonly databaseVersion: number;
  readonly includedPaths: readonly string[];
  readonly files: readonly BackupArchiveFileEntry[];
  readonly database: {
    readonly path: string;
    readonly size: number;
    readonly sha256: string;
    readonly schemaVersion: number;
  };
  readonly skipped: readonly { readonly path: string; readonly reason: string }[];
  readonly redactedValues: number;
  readonly redactedFiles: readonly string[];
  readonly excluded: readonly string[];
}

export interface BackupArchiveSummary {
  readonly path: string;
  readonly files: number;
  readonly bytes: number;
  readonly databaseVersion: number;
  readonly redactedValues: number;
  readonly skipped: number;
  readonly createdAt: string;
}

export interface BackupArchiveInspection {
  readonly ok: boolean;
  readonly archivePath: string;
  readonly manifest: BackupArchiveManifest | null;
  readonly issues: readonly string[];
  readonly warnings: readonly string[];
  readonly totalBytes: number;
  readonly canRestore: boolean;
}

export interface BackupRestorePreparation {
  readonly ok: boolean;
  readonly archivePath: string;
  readonly requiresRestart: true;
  readonly manifest: BackupArchiveManifest;
  readonly rollbackArchivePath: string | null;
  readonly warnings: readonly string[];
}

export interface BackupRestoreResult {
  readonly ok: boolean;
  readonly appliedAt: string;
  readonly archivePath: string;
  readonly rollbackArchivePath: string | null;
  readonly databaseVersion: number | null;
  readonly warnings: readonly string[];
  readonly error?: string;
}

export interface BackupRestoreStatus {
  readonly pending: {
    readonly archivePath: string;
    readonly preparedAt: string;
    readonly rollbackArchivePath: string | null;
    readonly manifest: BackupArchiveManifest;
  } | null;
  readonly lastResult: BackupRestoreResult | null;
  readonly currentSchemaVersion: number;
}
