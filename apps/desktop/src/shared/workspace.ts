/**
 * A saved, named set of local directories a conversation can be bound to.
 *
 * A workspace is a template, not a live reference: binding copies its directories onto the
 * conversation, so editing the workspace later never quietly widens what an older conversation may
 * read or write. Directories are also first-class on their own — the picker offers every directory
 * a workspace or a previous conversation has used, so a single one can be bound without opening the
 * system folder dialog again.
 */

export interface WorkspaceRecord {
  readonly id: string;
  readonly name: string;
  /** Absolute paths, in the person's order; the first is the conversation's working directory. */
  readonly dirs: readonly string[];
  readonly updatedAt: string;
}

export interface WorkspaceList {
  readonly workspaces: readonly WorkspaceRecord[];
  /** Directories used before, most recent first. Shown as individual choices beside the groups. */
  readonly recent: readonly string[];
}

export interface WorkspaceSaveInput {
  /** Set to replace an existing workspace; omitted to create a new one. */
  readonly id?: string;
  readonly name: string;
  readonly dirs: readonly string[];
}

/** The renderer's door to the saved groups and the directories used before. */
export interface WorkspaceApi {
  list(): Promise<WorkspaceList>;
  save(input: WorkspaceSaveInput): Promise<WorkspaceList>;
  remove(id: string): Promise<WorkspaceList>;
  /** Remembers a directory the person picked, so it can be chosen again without the folder dialog. */
  touchRecent(path: string): Promise<WorkspaceList>;
}
