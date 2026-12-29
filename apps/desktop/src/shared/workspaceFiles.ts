export type WorkspaceEntryKind = "directory" | "file";

export interface WorkspaceDirEntry {
  readonly name: string;
  readonly path: string;
  readonly kind: WorkspaceEntryKind;
  readonly size?: number;
}

export interface WorkspaceDirListing {
  readonly rootPath: string;
  readonly dirPath: string;
  readonly entries: readonly WorkspaceDirEntry[];
}

export interface GitChangedFileSummary {
  readonly path: string;
  readonly status: string;
  readonly additions: number;
  readonly deletions: number;
  readonly patch: string;
}

export interface GitWorkspaceDiffResult {
  readonly ok: boolean;
  readonly branchLine: string;
  readonly summaryText: string;
  readonly files: readonly GitChangedFileSummary[];
  readonly error?: string;
}
