import {
  modifyJsonFileSync,
  readJsonFileSyncOrDefault,
} from "../storage/atomicJsonStore";
import type { ChannelBindingStore, ChannelThreadBinding } from "./channelRegistry";

const BINDING_STORE_VERSION = 1;
const MAX_RECENT_EVENTS = 128;

interface PersistedBindingsFile {
  readonly version: number;
  readonly bindings: readonly ChannelThreadBinding[];
}

function validateBindingsFile(value: unknown): PersistedBindingsFile {
  if (!value || typeof value !== "object") {
    throw new Error("Invalid channel bindings file root.");
  }
  const obj = value as { readonly version?: unknown; readonly bindings?: unknown };
  if (obj.version !== BINDING_STORE_VERSION) {
    throw new Error(`Unsupported channel bindings version: ${String(obj.version)}`);
  }
  if (!Array.isArray(obj.bindings)) {
    throw new Error("Invalid channel bindings array.");
  }
  const bindings: ChannelThreadBinding[] = [];
  for (const item of obj.bindings) {
    if (!item || typeof item !== "object") continue;
    const row = item as Record<string, unknown>;
    if (
      typeof row.channelId === "string" &&
      typeof row.bindingKey === "string" &&
      typeof row.threadId === "string" &&
      typeof row.updatedAt === "string"
    ) {
      bindings.push({
        channelId: row.channelId,
        ...(typeof row.channelName === "string" && row.channelName.trim() ? { channelName: row.channelName.trim() } : {}),
        accountScope: typeof row.accountScope === "string" && row.accountScope ? row.accountScope : "default",
        bindingKey: row.bindingKey,
        threadId: row.threadId,
        updatedAt: row.updatedAt,
        ...(Array.isArray(row.previousThreadIds)
          ? { previousThreadIds: row.previousThreadIds.filter((v): v is string => typeof v === "string") }
          : {}),
        ...(Array.isArray(row.recentEventIds)
          ? { recentEventIds: row.recentEventIds.filter((v): v is string => typeof v === "string").slice(-MAX_RECENT_EVENTS) }
          : {}),
      });
    }
  }
  return { version: BINDING_STORE_VERSION, bindings };
}

/**
 * File-backed `ChannelBindingStore` using Jinn's atomic JSON store (file lock + atomic rename +
 * corrupt-file backup + 0600 permissions). Never deletes bindings on extension reload/unregister.
 */
export class FileChannelBindingStore implements ChannelBindingStore {
  private readonly records = new Map<string, ChannelThreadBinding>();

  constructor(private readonly filePath: string) {
    const initial = readJsonFileSyncOrDefault<PersistedBindingsFile>(
      filePath,
      { version: BINDING_STORE_VERSION, bindings: [] },
      validateBindingsFile,
    );
    for (const row of initial.bindings) {
      this.records.set(this.keyOf(row.channelId, row.accountScope, row.bindingKey), row);
    }
  }

  private keyOf(channelId: string, accountScope: string, bindingKey: string): string {
    return `${channelId}\u0000${accountScope}\u0000${bindingKey}`;
  }

  get(channelId: string, accountScope: string, bindingKey: string): ChannelThreadBinding | null {
    return this.records.get(this.keyOf(channelId, accountScope, bindingKey)) ?? null;
  }

  listByThreadId(threadId: string): readonly ChannelThreadBinding[] {
    const out: ChannelThreadBinding[] = [];
    for (const item of this.records.values()) {
      if (item.threadId === threadId) out.push(item);
    }
    return out;
  }

  set(binding: ChannelThreadBinding): void {
    const key = this.keyOf(binding.channelId, binding.accountScope, binding.bindingKey);
    this.records.set(key, binding);
    modifyJsonFileSync<PersistedBindingsFile>(
      this.filePath,
      (current) => {
        const base = current?.bindings ?? [];
        const filtered = base.filter(
          (row) =>
            this.keyOf(row.channelId, row.accountScope || "default", row.bindingKey) !== key,
        );
        return {
          version: BINDING_STORE_VERSION,
          bindings: [...filtered, binding],
        };
      },
      validateBindingsFile,
    );
  }

  deleteThread(threadId: string): void {
    let changed = false;
    for (const [k, item] of this.records) {
      if (item.threadId === threadId) {
        this.records.delete(k);
        changed = true;
      }
    }
    if (!changed) return;
    modifyJsonFileSync<PersistedBindingsFile>(
      this.filePath,
      (current) => ({
        version: BINDING_STORE_VERSION,
        bindings: (current?.bindings ?? []).filter((row) => row.threadId !== threadId),
      }),
      validateBindingsFile,
    );
  }

  clear(): void {
    this.records.clear();
    modifyJsonFileSync<PersistedBindingsFile>(
      this.filePath,
      () => ({ version: BINDING_STORE_VERSION, bindings: [] }),
      validateBindingsFile,
    );
  }
}
