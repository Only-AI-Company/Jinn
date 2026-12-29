import type {
  InboxSourceConnectResult,
  InboxSourceRegistration,
  InboxSourceStatus,
  InboxSourceSyncResult,
} from "@shared/hostBridge";
import { readJsonFileSyncOrDefault, withFileLockSync, writeJsonFileSync } from "../storage/atomicJsonStore";
import { storageIdOf } from "./extensionGrants";

/**
 * What a package told the host about its inbox channel when it last loaded. It outlives the
 * package's being switched off, so a channel the person already knows stays on the page — to be
 * switched back on — instead of vanishing with its package.
 */
export interface InboxSourceDeclaration {
  readonly id: string;
  readonly name: string;
  readonly description: string;
  readonly extensionId: string;
}

/** Where remembered declarations live; no file when the host runs without one (tests, sessions). */
export interface InboxSourceMemory {
  read(): readonly InboxSourceDeclaration[];
  write(sources: readonly InboxSourceDeclaration[]): void;
}

const STORED_VERSION = 1;

function parseStored(value: unknown): readonly InboxSourceDeclaration[] {
  const sources = (value as { sources?: unknown } | null)?.sources;
  if (!Array.isArray(sources)) throw new Error("inbox sources must be a list");
  return sources.flatMap((entry: unknown): InboxSourceDeclaration[] => {
    if (!entry || typeof entry !== "object") return [];
    const row = entry as Record<string, unknown>;
    if (typeof row.id !== "string" || typeof row.name !== "string" || typeof row.extensionId !== "string") return [];
    return [
      {
        id: row.id,
        name: row.name,
        description: typeof row.description === "string" ? row.description : "",
        extensionId: row.extensionId,
      },
    ];
  });
}

/**
 * Remembers the channels across launches. A file that cannot be read is a cache the host can
 * rebuild on the next load: it is set aside (the storage helper says where) and the page starts
 * from what the loaded packages register now.
 */
export class FileInboxSourceMemory implements InboxSourceMemory {
  constructor(private readonly filePath: string) {}

  read(): readonly InboxSourceDeclaration[] {
    return readJsonFileSyncOrDefault(this.filePath, [], parseStored);
  }

  write(sources: readonly InboxSourceDeclaration[]): void {
    withFileLockSync(this.filePath, () =>
      writeJsonFileSync(this.filePath, { version: STORED_VERSION, sources }, { mode: 0o600 }),
    );
  }
}

/**
 * Generic, external-service-agnostic registry of Inbox sources exposed by independent
 * Pi Packages (e.g., email, RSS, issue trackers) via `HostBridge.inbox.registerSource`.
 *
 * Host Core contains ZERO vendor logic and only delegates status/sync/connect calls
 * to whatever extensions are currently loaded and enabled. A source's declaration is remembered
 * when it registers, so a package that is later switched off still has a card on the page.
 */
export class InboxSourceRegistry {
  private readonly sources = new Map<string, InboxSourceRegistration>();
  private readonly owners = new Map<string, string>();
  private readonly held = new Map<string, string>();
  private readonly remembered = new Map<string, InboxSourceDeclaration>();

  constructor(private readonly memory?: InboxSourceMemory) {
    // The remembered list is a convenience, never a condition for loading: a file that cannot be
    // read leaves the page with whatever the loaded packages register now.
    try {
      for (const declaration of memory?.read() ?? []) this.remembered.set(declaration.id, declaration);
    } catch (error) {
      console.warn(`[Jinn Inbox] could not read remembered sources: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  register(source: InboxSourceRegistration, ownerExtensionId?: string): InboxSourceRegistration {
    const id = source.id.trim();
    if (!id) throw new Error("Inbox source id must not be empty.");
    // The object is kept as given: a source may refine what connecting asks for after registering
    // (a package that finds it already has a client takes its registration fields back out).
    const stored = source.id === id ? source : { ...source, id };
    const owner = ownerExtensionId?.trim() || stored.extensionId.trim();
    const prior = this.sources.get(id);
    const priorOwner = this.owners.get(id);
    if (prior) {
      if ((priorOwner && owner && priorOwner !== owner) || prior.extensionId !== stored.extensionId) {
        const currentOwner = priorOwner || prior.extensionId;
        const incomingOwner = owner || stored.extensionId;
        throw new Error(`Inbox source「${id}」已由扩展「${currentOwner}」注册，扩展「${incomingOwner}」不能覆盖它。`);
      }
    }
    this.sources.set(id, stored);
    if (owner) this.owners.set(id, owner);
    this.remember(stored);
    return stored;
  }

  /**
   * Keeps the sources of the named packages from syncing for this launch, and says why in their
   * status. Used when what an older install kept under old names could not be moved: a sync now
   * would bring everything in again under the new name, and the old rows — with the state the
   * person gave them — would go as duplicates when the move does succeed.
   */
  holdSync(extensionIds: readonly string[], reason: string): void {
    for (const extensionId of extensionIds) this.held.set(extensionId, reason);
  }

  unregister(sourceId: string, ownerExtensionId?: string): void {
    const owner = ownerExtensionId?.trim();
    const priorOwner = this.owners.get(sourceId);
    if (owner && priorOwner && priorOwner !== owner) {
      throw new Error(`Inbox source「${sourceId}」属于扩展「${priorOwner}」，扩展「${owner}」不能注销它。`);
    }
    this.sources.delete(sourceId);
    this.owners.delete(sourceId);
  }

  clear(): void {
    this.sources.clear();
    this.owners.clear();
  }

  get(sourceId: string): InboxSourceRegistration | undefined {
    return this.sources.get(sourceId);
  }

  /** Why this source is held from syncing for this launch, if it is. */
  heldReason(sourceId: string): string | null {
    const source = this.sources.get(sourceId);
    return source ? (this.held.get(source.extensionId) ?? null) : null;
  }

  /** One source's status, live or remembered, without asking every other source. */
  async getStatus(sourceId: string): Promise<InboxSourceStatus | null> {
    const live = this.sources.get(sourceId);
    if (live) return this.statusOf(live);
    const declaration = this.remembered.get(sourceId);
    return declaration ? this.dormantStatus(declaration) : null;
  }

  private async statusOf(source: InboxSourceRegistration): Promise<InboxSourceStatus> {
    try {
      const status = await source.getStatus();
      return {
        id: source.id,
        name: source.name,
        description: source.description,
        extensionId: source.extensionId,
        sourceExtensionId: storageIdOf(source.extensionId),
        connected: status.connected,
        accountSummary: status.accountSummary,
        lastSyncAt: status.lastSyncAt,
        errorMessage: this.held.get(source.extensionId) ?? status.errorMessage,
        connectFields: source.connectFields ?? [],
        available: true,
      };
    } catch (err) {
      return {
        id: source.id,
        name: source.name,
        description: source.description,
        extensionId: source.extensionId,
        sourceExtensionId: storageIdOf(source.extensionId),
        connected: false,
        accountSummary: null,
        lastSyncAt: null,
        errorMessage: err instanceof Error ? err.message : String(err),
        connectFields: source.connectFields ?? [],
        available: true,
      };
    }
  }

  private dormantStatus(declaration: InboxSourceDeclaration): InboxSourceStatus {
    return {
      id: declaration.id,
      name: declaration.name,
      description: declaration.description,
      extensionId: declaration.extensionId,
      sourceExtensionId: storageIdOf(declaration.extensionId),
      connected: false,
      accountSummary: null,
      lastSyncAt: null,
      errorMessage: null,
      connectFields: [],
      available: false,
    };
  }

  async listStatuses(): Promise<readonly InboxSourceStatus[]> {
    const live = Array.from(this.sources.values());
    const statuses = await Promise.all(live.map((source) => this.statusOf(source)));
    const liveIds = new Set(this.sources.keys());
    const dormant = Array.from(this.remembered.values())
      .filter((declaration) => !liveIds.has(declaration.id))
      .map((declaration) => this.dormantStatus(declaration));
    return [...statuses, ...dormant].sort((a, b) => a.name.localeCompare(b.name));
  }

  async syncSource(
    sourceId: string,
    options?: { readonly maxResults?: number },
  ): Promise<InboxSourceSyncResult> {
    const source = this.sources.get(sourceId);
    if (!source) {
      throw new Error(`未找到已启用的收件箱数据源：${sourceId}`);
    }
    const held = this.held.get(source.extensionId);
    if (held) throw new Error(`${source.name} 这次启动不同步：${held}`);
    const result = await source.syncNow(options);
    return {
      sourceId: source.id,
      ingestedCount: result.ingestedCount,
      deduplicatedCount: result.deduplicatedCount,
      summary: result.summary,
    };
  }

  async connectSource(
    sourceId: string,
    options?: Readonly<Record<string, string>>,
  ): Promise<InboxSourceConnectResult> {
    const source = this.sources.get(sourceId);
    if (!source) {
      throw new Error(`未找到已启用的收件箱数据源：${sourceId}`);
    }
    if (!source.connect) {
      throw new Error(`数据源 ${source.name} 未提供快捷连接流程，请在对话或插件配置中完成授权。`);
    }
    return source.connect(options);
  }

  async disconnectSource(
    sourceId: string,
    accountKey?: string,
  ): Promise<{ readonly disconnected: boolean; readonly message: string }> {
    const source = this.sources.get(sourceId);
    if (!source) {
      throw new Error(`未找到已启用的收件箱数据源：${sourceId}`);
    }
    if (!source.disconnect) {
      throw new Error(`数据源 ${source.name} 不支持直接断开操作。`);
    }
    return source.disconnect(accountKey);
  }

  /** Saves what a registering source says about itself, and only when it says something new. */
  private remember(source: InboxSourceRegistration): void {
    const declaration: InboxSourceDeclaration = {
      id: source.id,
      name: source.name,
      description: source.description,
      extensionId: source.extensionId,
    };
    const previous = this.remembered.get(declaration.id);
    if (
      previous &&
      previous.name === declaration.name &&
      previous.description === declaration.description &&
      previous.extensionId === declaration.extensionId
    ) {
      return;
    }
    this.remembered.set(declaration.id, declaration);
    // A source that cannot be written down is still live for this launch; the next one just asks
    // the package to register again, which it does anyway.
    try {
      this.memory?.write(Array.from(this.remembered.values()));
    } catch (error) {
      console.warn(`[Jinn Inbox] could not remember source ${declaration.id}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
}
