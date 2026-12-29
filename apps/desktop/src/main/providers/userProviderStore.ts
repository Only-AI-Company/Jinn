import { join } from "node:path";
import type { ApiType, ModelConfig, ModelInput, ProviderAuthMode, ProviderInput } from "@shared/providers";
import {
  ensureJsonFileSync,
  readJsonFileSync,
  readJsonFileSyncOrDefault,
  withFileLock,
  writeTextFileAtomic,
} from "../storage/atomicJsonStore";

export interface StoredProvider {
  readonly id: string;
  readonly name: string;
  readonly api: ApiType;
  readonly baseUrl?: string;
  readonly authMode: ProviderAuthMode;
  readonly models: ModelConfig[];
  readonly manualCostOverrideModelIds?: string[];
}

interface StoreData {
  providers: StoredProvider[];
}

const VALID_API_TYPES: ReadonlySet<string> = new Set<ApiType>([
  "openai-completions",
  "openai-responses",
  "azure-openai-responses",
  "openai-codex-responses",
  "anthropic-messages",
  "bedrock-converse-stream",
  "google-generative-ai",
  "google-vertex",
  "mistral-conversations",
  "pi-messages",
]);

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value && typeof value === "object" && !Array.isArray(value));
}

function isApiType(value: unknown): value is ApiType {
  return typeof value === "string" && VALID_API_TYPES.has(value);
}

function parseBaseUrl(value: unknown, providerId: string): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "string" || value.length > 2_000) {
    throw new Error(`Provider ${providerId} 的 baseUrl 无效`);
  }
  const normalized = value.trim();
  if (!normalized) return undefined;
  let parsed: URL;
  try {
    parsed = new URL(normalized);
  } catch {
    throw new Error(`Provider ${providerId} 的 baseUrl 必须是有效 URL`);
  }
  if (!["http:", "https:"].includes(parsed.protocol) || parsed.username || parsed.password) {
    throw new Error(`Provider ${providerId} 的 baseUrl 仅支持不含凭据的 HTTP(S) 地址`);
  }
  if (parsed.search || parsed.hash) {
    throw new Error(`Provider ${providerId} 的 baseUrl 不得包含 query/hash`);
  }
  return normalized;
}

export function parseStoredModel(value: unknown): ModelConfig {
  if (!isRecord(value)) throw new Error("Model 配置结构无效");
  if (typeof value.id !== "string" || !value.id.trim()) throw new Error("Model 缺少 id");
  const id = value.id.trim();
  const name = typeof value.name === "string" && value.name.trim() ? value.name.trim() : id;

  let input: readonly ("text" | "image")[] | undefined;
  if (Array.isArray(value.input)) {
    const valid = value.input.filter((item): item is "text" | "image" => item === "text" || item === "image");
    if (valid.length > 0) input = valid;
  }

  const contextWindow =
    typeof value.contextWindow === "number" && Number.isFinite(value.contextWindow) && value.contextWindow > 0
      ? value.contextWindow
      : undefined;
  const maxTokens =
    typeof value.maxTokens === "number" && Number.isFinite(value.maxTokens) && value.maxTokens > 0
      ? value.maxTokens
      : undefined;

  let cost: ModelConfig["cost"] | undefined;
  if (isRecord(value.cost)) {
    const inp = value.cost.input;
    const out = value.cost.output;
    if (typeof inp === "number" && Number.isFinite(inp) && inp >= 0 && typeof out === "number" && Number.isFinite(out) && out >= 0) {
      const cacheRead =
        typeof value.cost.cacheRead === "number" && Number.isFinite(value.cost.cacheRead) && value.cost.cacheRead >= 0
          ? value.cost.cacheRead
          : undefined;
      const cacheWrite =
        typeof value.cost.cacheWrite === "number" && Number.isFinite(value.cost.cacheWrite) && value.cost.cacheWrite >= 0
          ? value.cost.cacheWrite
          : undefined;
      cost = {
        input: inp,
        output: out,
        ...(cacheRead !== undefined ? { cacheRead } : {}),
        ...(cacheWrite !== undefined ? { cacheWrite } : {}),
      };
    }
  }

  return {
    id,
    name,
    ...(typeof value.reasoning === "boolean" ? { reasoning: value.reasoning } : {}),
    ...(input ? { input } : {}),
    ...(contextWindow !== undefined ? { contextWindow } : {}),
    ...(maxTokens !== undefined ? { maxTokens } : {}),
    ...(cost ? { cost } : {}),
  };
}

function parseProvider(value: unknown): StoredProvider {
  if (!isRecord(value)) throw new Error("Provider 配置结构无效");
  if (typeof value.id !== "string" || !value.id.trim() || typeof value.name !== "string" || !value.name.trim()) {
    throw new Error("Provider 配置缺少 id/name");
  }
  const id = value.id.trim();
  const name = value.name.trim();
  if (!isApiType(value.api)) throw new Error(`Provider ${id} 的 API 类型无效`);
  const baseUrl = parseBaseUrl(value.baseUrl, id);
  if (!Array.isArray(value.models)) throw new Error(`Provider ${id} 的 models 无效`);
  const models = value.models.map(parseStoredModel);
  if (new Set(models.map((m) => m.id)).size !== models.length) {
    throw new Error(`Provider ${id} 的 Model ID 重复`);
  }
  const authMode: ProviderAuthMode = value.authMode === "none" ? "none" : "api-key";
  const manualCostOverrideModelIds = Array.isArray(value.manualCostOverrideModelIds)
    ? value.manualCostOverrideModelIds.filter((item): item is string => typeof item === "string" && Boolean(item.trim()))
    : [];

  return {
    id,
    name,
    api: value.api,
    authMode,
    ...(baseUrl ? { baseUrl } : {}),
    models,
    manualCostOverrideModelIds,
  };
}

/**
 * 100% compatible with Jinn v1 `userData/providers.json`.
 */
export class UserProviderStore {
  private readonly filePath: string;

  constructor(userDataDir: string) {
    this.filePath = join(userDataDir, "providers.json");
    ensureJsonFileSync(this.filePath, { providers: [] });
  }

  list(): StoredProvider[] {
    // Tolerant view: a corrupt file is backed up + reported as a startup warning; healthy entries still load.
    const parsed = readJsonFileSyncOrDefault<unknown>(this.filePath, null);
    if (!isRecord(parsed) || !Array.isArray(parsed.providers)) return [];
    const providers: StoredProvider[] = [];
    for (const raw of parsed.providers) {
      try {
        const parsedProvider = parseProvider(raw);
        if (!providers.some((p) => p.id === parsedProvider.id)) {
          providers.push(parsedProvider);
        }
      } catch {
        // Quarantine individual malformed entries so healthy providers still load.
      }
    }
    return providers;
  }

  get(id: string): StoredProvider | undefined {
    return this.list().find((p) => p.id === id);
  }

  async create(input: ProviderInput): Promise<StoredProvider> {
    return this.withLock(async (data) => {
      const provider = parseProvider({ ...input, models: [] });
      if (data.providers.some((p) => p.id === provider.id)) {
        throw new Error(`服务商 "${provider.id}" 已存在`);
      }
      data.providers.push(provider);
      return provider;
    });
  }

  async update(id: string, input: Partial<Omit<ProviderInput, "id">>): Promise<StoredProvider> {
    return this.withLock(async (data) => {
      const index = data.providers.findIndex((p) => p.id === id);
      if (index < 0) throw new Error(`服务商 "${id}" 不存在`);
      const current = data.providers[index]!;
      const updated = parseProvider({ ...current, ...input, id: current.id, models: current.models });
      data.providers[index] = updated;
      return updated;
    });
  }

  async delete(id: string): Promise<void> {
    await this.withLock(async (data) => {
      data.providers = data.providers.filter((p) => p.id !== id);
    });
  }

  async addModel(providerId: string, input: ModelInput): Promise<ModelConfig> {
    return this.withLock(async (data) => {
      const provider = data.providers.find((p) => p.id === providerId);
      if (!provider) throw new Error(`服务商 "${providerId}" 不存在`);
      const model = parseStoredModel(input);
      if (provider.models.some((m) => m.id === model.id)) {
        throw new Error(`模型 "${model.id}" 已存在`);
      }
      provider.models.push(model);
      return model;
    });
  }

  /** Records whether a model takes images; only text and image are ever claimed. */
  async setModelAcceptsImage(providerId: string, modelId: string, acceptsImage: boolean): Promise<void> {
    await this.withLock(async (data) => {
      const index = data.providers.findIndex((p) => p.id === providerId);
      const current = data.providers[index];
      if (!current) throw new Error(`服务商 "${providerId}" 不存在`);
      if (!current.models.some((m) => m.id === modelId)) throw new Error(`模型 "${modelId}" 不存在`);
      data.providers[index] = {
        ...current,
        models: current.models.map((m) => (m.id === modelId ? { ...m, input: acceptsImage ? ["text", "image"] : ["text"] } : m)),
      };
    });
  }

  async deleteModel(providerId: string, modelId: string): Promise<void> {
    await this.withLock(async (data) => {
      const index = data.providers.findIndex((p) => p.id === providerId);
      if (index < 0) throw new Error(`服务商 "${providerId}" 不存在`);
      const current = data.providers[index]!;
      data.providers[index] = {
        ...current,
        models: current.models.filter((m) => m.id !== modelId),
        manualCostOverrideModelIds: (current.manualCostOverrideModelIds ?? []).filter((id) => id !== modelId),
      };
    });
  }

  async replaceModels(providerId: string, models: readonly ModelConfig[]): Promise<void> {
    await this.withLock(async (data) => {
      const index = data.providers.findIndex((p) => p.id === providerId);
      if (index < 0) throw new Error(`服务商 "${providerId}" 不存在`);
      const current = data.providers[index]!;
      const parsedModels = models.map(parseStoredModel);
      const validIds = new Set(parsedModels.map((m) => m.id));
      data.providers[index] = {
        ...current,
        models: parsedModels,
        manualCostOverrideModelIds: (current.manualCostOverrideModelIds ?? []).filter((id) => validIds.has(id)),
      };
    });
  }

  private readRawStrict(): StoreData {
    // Strict read-modify-write: a corrupt file is backed up and surfaced as a structured error
    // BEFORE any write happens, so the unreadable original is never silently overwritten.
    const data = readJsonFileSync<StoreData>(this.filePath, (parsed) => {
      if (!isRecord(parsed) || !Array.isArray(parsed.providers)) {
        throw new Error("providers.json 格式损坏，拒绝覆盖原文件");
      }
      return { providers: parsed.providers.map(parseProvider) };
    });
    if (data === null) throw new Error("providers.json 不存在，已拒绝写入");
    return data;
  }

  private writeRaw(data: StoreData): void {
    writeTextFileAtomic(this.filePath, `${JSON.stringify(data, null, 2)}\n`, { mode: 0o600 });
  }

  private async withLock<T>(fn: (data: StoreData) => Promise<T>): Promise<T> {
    return withFileLock(this.filePath, async () => {
      const data = this.readRawStrict();
      const result = await fn(data);
      this.writeRaw(data);
      return result;
    });
  }
}
