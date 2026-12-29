import { join } from "node:path";
import type { ModelRef } from "@shared/providers";
import {
  ensureJsonFileSync,
  readJsonFileSyncOrDefault,
  withFileLock,
  writeTextFileAtomic,
} from "../storage/atomicJsonStore";

interface StoreData {
  models: ModelRef[];
  /**
   * The providers switched off for the model picker. One list for built-in and custom services
   * alike — a built-in one has no row of its own anywhere — and a provider not named here is on.
   */
  disabledProviders?: string[];
  customSeeded?: boolean;
}

const refKey = (ref: ModelRef): string => `${ref.providerId}::${ref.modelId}`;

/** The switched-off provider ids as written, without blanks and repeats; anything else reads as none. */
function parseDisabledProviders(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  const ids: string[] = [];
  for (const item of value) {
    if (typeof item !== "string") continue;
    const id = item.trim();
    if (id && !ids.includes(id)) ids.push(id);
  }
  return ids;
}

function parseModelRef(value: unknown): ModelRef {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error("启用模型引用无效");
  }
  const record = value as Record<string, unknown>;
  if (
    typeof record.providerId !== "string" ||
    !record.providerId.trim() ||
    typeof record.modelId !== "string" ||
    !record.modelId.trim()
  ) {
    throw new Error("启用模型引用缺少 providerId/modelId");
  }
  return { providerId: record.providerId.trim(), modelId: record.modelId.trim() };
}

/**
 * 100% compatible with Jinn v1 `userData/enabled-models.json`.
 */
export class EnabledModelsStore {
  private readonly filePath: string;

  constructor(userDataDir: string) {
    this.filePath = join(userDataDir, "enabled-models.json");
    ensureJsonFileSync(this.filePath, { models: [] });
  }

  list(): ModelRef[] {
    return this.readSafe().models;
  }

  isEnabled(ref: ModelRef): boolean {
    const key = refKey(ref);
    return this.readSafe().models.some((m) => refKey(m) === key);
  }

  listDisabledProviders(): string[] {
    return this.readSafe().disabledProviders ?? [];
  }

  /**
   * Switches a provider off for the model picker or back on. Nothing else about the provider is
   * touched: its key, its models and the conversations running on it stay exactly as they are.
   */
  async setProviderEnabled(providerId: string, enabled: boolean): Promise<void> {
    const id = providerId.trim();
    if (!id) throw new Error("服务商标识不能为空");
    await withFileLock(this.filePath, () => {
      const { disabledProviders: before = [], ...rest } = this.readSafe();
      const next = enabled ? before.filter((item) => item !== id) : before.includes(id) ? before : [...before, id];
      // Already as asked for: the file is left alone, and an empty list is never written.
      if (next.length === before.length) return;
      this.writeRaw(next.length > 0 ? { ...rest, disabledProviders: next } : rest);
    });
  }

  async enable(ref: ModelRef): Promise<void> {
    const normalized = parseModelRef(ref);
    await withFileLock(this.filePath, () => {
      const data = this.readSafe();
      if (!data.models.some((m) => refKey(m) === refKey(normalized))) {
        data.models.push(normalized);
        this.writeRaw(data);
      }
    });
  }

  async disable(ref: ModelRef): Promise<void> {
    const normalized = parseModelRef(ref);
    await withFileLock(this.filePath, () => {
      const data = this.readSafe();
      data.models = data.models.filter((m) => refKey(m) !== refKey(normalized));
      this.writeRaw(data);
    });
  }

  /** Switches on every model of one provider in a single write; already-enabled ids stay as they are. */
  async enableProvider(providerId: string, modelIds: readonly string[]): Promise<void> {
    const id = providerId.trim();
    if (!id) throw new Error("服务商标识不能为空");
    const wanted = [...new Set(modelIds.map((m) => m.trim()).filter(Boolean))];
    if (wanted.length === 0) return;
    await withFileLock(this.filePath, () => {
      const data = this.readSafe();
      const existing = new Set(data.models.filter((m) => m.providerId === id).map((m) => m.modelId));
      const additions = wanted.filter((modelId) => !existing.has(modelId)).map((modelId) => ({ providerId: id, modelId }));
      if (additions.length === 0) return;
      this.writeRaw({ ...data, models: [...data.models, ...additions] });
    });
  }

  async removeProvider(providerId: string): Promise<void> {
    await withFileLock(this.filePath, () => {
      const { disabledProviders: before = [], ...rest } = this.readSafe();
      const filtered = rest.models.filter((m) => m.providerId !== providerId);
      // A provider that is gone must not stay switched off, or a service created later under the
      // same id would start that way.
      const providers = before.filter((id) => id !== providerId);
      if (filtered.length === rest.models.length && providers.length === before.length) return;
      this.writeRaw({ ...rest, models: filtered, ...(providers.length > 0 ? { disabledProviders: providers } : {}) });
    });
  }

  private readSafe(): StoreData {
    // A corrupt file is backed up + reported as a startup warning; enablement flags fall back to defaults.
    const parsed = readJsonFileSyncOrDefault<unknown>(this.filePath, null);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return { models: [] };
    }
    const record = parsed as Record<string, unknown>;
    if (!Array.isArray(record.models)) return { models: [] };
    const models: ModelRef[] = [];
    for (const item of record.models) {
      try {
        models.push(parseModelRef(item));
      } catch {
        // Drop malformed entry
      }
    }
    const deduped = [...new Map(models.map((m) => [refKey(m), m])).values()];
    const disabledProviders = parseDisabledProviders(record.disabledProviders);
    return {
      models: deduped,
      ...(disabledProviders.length > 0 ? { disabledProviders } : {}),
      ...(record.customSeeded === true ? { customSeeded: true } : {}),
    };
  }

  private writeRaw(data: StoreData): void {
    writeTextFileAtomic(this.filePath, `${JSON.stringify(data, null, 2)}\n`, { mode: 0o600 });
  }
}
