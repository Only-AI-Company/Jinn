import type { ManagedExtensionInfo } from "./domain";
import type { ExtensionConfigPanelSnapshot, InboxSourceStatus } from "./hostBridge";

/** One tool a plugin registered, as the person reads it. */
export interface ManagedExtensionToolInfo {
  readonly name: string;
  readonly label: string;
  readonly description: string;
  readonly inputSchema?: Readonly<Record<string, unknown>>;
  readonly inputSchemaTruncated?: boolean;
  readonly exposure?: string;
  readonly namespace?: string;
  readonly annotations?: import("./hostBridge").HostToolAnnotations;
}

export interface ManagedExtensionSkillInfo {
  readonly name: string;
  readonly description: string;
  readonly path: string;
  readonly ownerName?: string | null;
}

/** What the plugin detail page shows: the row plus everything the listing leaves out. */
export interface ManagedExtensionDetail {
  readonly info: ManagedExtensionInfo;
  readonly tools: readonly ManagedExtensionToolInfo[];
  readonly skills: readonly ManagedExtensionSkillInfo[];
  readonly inboxSource: InboxSourceStatus | null;
  readonly configPanel: ExtensionConfigPanelSnapshot | null;
  readonly installedPath: string | null;
  readonly installSource: string | null;
  readonly hostFacets: readonly string[];
}

/** One configured package the package manager says has a newer version. */
export interface PluginUpdateInfo {
  /** The listing id: `packageSourceId(source)`. */
  readonly id: string;
  readonly source: string;
  readonly displayName: string;
  readonly type: "npm" | "git";
}

export interface PluginUpdateCheck {
  readonly offline: boolean;
  readonly checkedAt: string;
  readonly updates: readonly PluginUpdateInfo[];
}

/** What an update or uninstall did, with the listing as it is afterwards. */
export interface PluginOperationResult {
  readonly ok: boolean;
  readonly messages: readonly string[];
  readonly extensions: readonly ManagedExtensionInfo[];
}

/** The plugin-management half of the settings API, kept out of the general IPC contract. */
export interface PluginManagementApi {
  /** The detail page's data: metadata, tools with labels, skills, inbox source and config panel. */
  getExtensionDetail(id: string): Promise<ManagedExtensionDetail>;
  /** Asks the package manager which configured npm/Git packages have newer versions. */
  checkPluginUpdates(): Promise<PluginUpdateCheck>;
  /** Updates one package, or every configured package; returns the listing after the reload. */
  updatePlugins(id?: string): Promise<PluginOperationResult>;
  /** Deletes an npm/Git package's files and removes it from the configuration. */
  uninstallPackage(id: string): Promise<PluginOperationResult>;
  /** Deletes one local extension file from `~/.jinn/extensions`. */
  deleteLocalExtension(id: string): Promise<PluginOperationResult>;
  /** Opens a local extension file in the system editor. */
  openLocalExtension(id: string): Promise<void>;
}
