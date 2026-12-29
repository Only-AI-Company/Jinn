import { join } from "node:path";
import type { ApiType, ModelConfig } from "@shared/providers";
import {
  ensureJsonFileSync,
  readJsonFileSyncOrDefault,
  withFileLock,
  writeTextFileAtomic,
} from "../storage/atomicJsonStore";
import { parseStoredModel } from "./userProviderStore";

export interface StoredModelTransport {
  readonly api: ApiType;
  readonly baseUrl: string;
}

export interface StoredModelCatalog {
  readonly fetchedAt: string;
  readonly models: ModelConfig[];
  readonly catalogSource?: "fetched" | "manual";
  readonly manualModelIds?: string[];
  readonly modelTransports?: Record<string, StoredModelTransport>;
  readonly manualCostOverrideModelIds?: string[];
  readonly manualCostOverrideOriginalCosts?: Record<string, ModelConfig["cost"] | null>;
}

interface StoreData {
  schemaVersion: 1;
  providers: Record<string, StoredModelCatalog>;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value && typeof value === "object" && !Array.isArray(value));
}

function parseCatalog(value: unknown): StoredModelCatalog | undefined {
  if (!isRecord(value) || typeof value.fetchedAt !== "string" || !Array.isArray(value.models)) {
    return undefined;
  }
  const models: ModelConfig[] = [];
  for (const item of value.models) {
    try {
      models.push(parseStoredModel(item));
    } catch {
      // Skip malformed model entry
    }
  }
  const catalogSource =
    value.catalogSource === "fetched" || value.catalogSource === "manual" ? value.catalogSource : undefined;
  const manualModelIds = Array.isArray(value.manualModelIds)
    ? value.manualModelIds.filter((id): id is string => typeof id === "string" && Boolean(id.trim()))
    : undefined;
  const manualCostOverrideModelIds = Array.isArray(value.manualCostOverrideModelIds)
    ? value.manualCostOverrideModelIds.filter((id): id is string => typeof id === "string" && Boolean(id.trim()))
    : undefined;

  let modelTransports: Record<string, StoredModelTransport> | undefined;
  if (isRecord(value.modelTransports)) {
    const next: Record<string, StoredModelTransport> = {};
    for (const [modelId, entry] of Object.entries(value.modelTransports)) {
      if (isRecord(entry) && typeof entry.api === "string" && typeof entry.baseUrl === "string" && entry.baseUrl.trim()) {
        next[modelId] = { api: entry.api as ApiType, baseUrl: entry.baseUrl.trim() };
      }
    }
    if (Object.keys(next).length > 0) modelTransports = next;
  }

  return {
    fetchedAt: value.fetchedAt,
    models,
    ...(catalogSource ? { catalogSource } : {}),
    ...(manualModelIds && manualModelIds.length > 0 ? { manualModelIds } : {}),
    ...(modelTransports ? { modelTransports } : {}),
    ...(manualCostOverrideModelIds && manualCostOverrideModelIds.length > 0 ? { manualCostOverrideModelIds } : {}),
  };
}

/**
 * 100% compatible with Jinn v1 `userData/provider-model-catalog.json`.
 */
export class ProviderModelCatalogStore {
  private readonly filePath: string;

  constructor(userDataDir: string) {
    this.filePath = join(userDataDir, "provider-model-catalog.json");
    ensureJsonFileSync(this.filePath, { schemaVersion: 1, providers: {} });
  }

  get(providerId: string): StoredModelCatalog | undefined {
    const data = this.readSafe();
    return data.providers[providerId];
  }

  async set(providerId: string, catalog: StoredModelCatalog): Promise<void> {
    await withFileLock(this.filePath, () => {
      const data = this.readSafe();
      data.providers[providerId] = catalog;
      this.writeRaw(data);
    });
  }

  async delete(providerId: string): Promise<void> {
    await withFileLock(this.filePath, () => {
      const data = this.readSafe();
      delete data.providers[providerId];
      this.writeRaw(data);
    });
  }

  private readSafe(): StoreData {
    // A corrupt file is backed up + reported as a startup warning; the catalog falls back to empty
    // (it is a cache — a fresh fetch rebuilds it, but the reset is never silent).
    const parsed = readJsonFileSyncOrDefault<unknown>(this.filePath, null);
    if (!isRecord(parsed) || !isRecord(parsed.providers)) {
      return { schemaVersion: 1, providers: {} };
    }
    const providers: Record<string, StoredModelCatalog> = {};
    for (const [providerId, rawCatalog] of Object.entries(parsed.providers)) {
      const parsedCatalog = parseCatalog(rawCatalog);
      if (parsedCatalog) providers[providerId] = parsedCatalog;
    }
    return { schemaVersion: 1, providers };
  }

  private writeRaw(data: StoreData): void {
    writeTextFileAtomic(this.filePath, `${JSON.stringify(data, null, 2)}\n`, { mode: 0o600 });
  }
}
