import { existsSync, mkdirSync, realpathSync } from "node:fs";
import { dirname, isAbsolute, relative, resolve } from "node:path";
import { PARTNER_CAPABILITIES, type PartnerCapability, type PartnerConfig } from "@shared/domain";

/**
 * How a partner is written, and where its prompt may live. Pure: the store calls these inside its lock.
 */

/**
 * A partner as it is written: the id and the fields to set. On an existing partner every field left out
 * keeps its value, so a change asked for by the model cannot wipe what the person configured.
 */
export type PartnerUpsert = Readonly<Partial<Omit<PartnerConfig, "id">> & { readonly id: string }>;

/**
 * The id of a partner being created: lower-case letters, digits, `-` and `_`, starting with a letter or a
 * digit. It becomes a file name (`partners/<id>.md`), so nothing else is allowed. An existing partner
 * keeps the id it has, whatever its form.
 */
const NEW_PARTNER_ID = /^[a-z0-9][a-z0-9_-]{0,48}$/;

function suppliedFields<T extends object>(value: T): Partial<T> {
  return Object.fromEntries(Object.entries(value).filter(([, field]) => field !== undefined)) as Partial<T>;
}

function normalizeCapabilities(value: unknown): readonly PartnerCapability[] {
  if (!Array.isArray(value)) {
    throw new Error("能力标签必须是字符串数组。现有伙伴配置未改动。");
  }
  const out: PartnerCapability[] = [];
  for (const item of value) {
    if (typeof item !== "string") {
      throw new Error(`能力标签必须是字符串，收到「${String(item)}」。现有伙伴配置未改动。`);
    }
    const trimmed = item.trim();
    if (!trimmed || trimmed.length > 64 || /[\u0000-\u001f]/u.test(trimmed)) {
      throw new Error(`能力标签「${item}」不合规（需为 1-64 字符且不含控制字符）。现有伙伴配置未改动。`);
    }
    const normalized = /^[A-Za-z0-9_.-]+$/u.test(trimmed) ? trimmed.toLowerCase() : trimmed;
    if (!out.includes(normalized)) out.push(normalized);
  }
  return out;
}

function normalizeResourcePoolId(value: unknown): string | null {
  if (value === null) return null;
  if (typeof value !== "string") {
    throw new Error("资源池标识必须是字符串或 null。现有伙伴配置未改动。");
  }
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function normalizeReadOnlyWorkspace(value: unknown): boolean {
  if (typeof value !== "boolean") {
    throw new Error("只读工作区开关必须是布尔值。现有伙伴配置未改动。");
  }
  return value;
}

function normalizeAllowedTools(value: unknown): readonly string[] | null {
  if (value === null) return null;
  if (!Array.isArray(value)) {
    throw new Error("工具白名单必须是工具名数组或 null（继承角色默认工具集）。现有伙伴配置未改动。");
  }
  const out: string[] = [];
  for (const item of value) {
    if (typeof item !== "string" || !item.trim()) {
      throw new Error("工具白名单里每一项都必须是非空的工具名。现有伙伴配置未改动。");
    }
    const name = item.trim();
    if (name.includes("*")) {
      throw new Error(`工具白名单不支持通配符「${name}」；请逐个写出工具名，或设为 null 继承默认工具集。现有伙伴配置未改动。`);
    }
    if (!out.includes(name)) out.push(name);
  }
  if (out.length === 0) {
    throw new Error("工具白名单不能为空：至少选一个工具，或设为 null 继承角色默认工具集。现有伙伴配置未改动。");
  }
  return out;
}

function normalizeDefaultSkills(value: unknown): readonly string[] {
  if (!Array.isArray(value)) {
    throw new Error("默认技能必须是技能名数组（留空表示不限制）。现有伙伴配置未改动。");
  }
  const out: string[] = [];
  for (const item of value) {
    if (typeof item !== "string" || !item.trim()) {
      throw new Error("默认技能里每一项都必须是非空的技能名。现有伙伴配置未改动。");
    }
    const name = item.trim();
    if (!out.includes(name)) out.push(name);
  }
  return out;
}

function normalizeDefaultCwd(value: unknown): string | null {
  if (value === null) return null;
  if (typeof value !== "string") {
    throw new Error("默认目录必须是绝对路径字符串或 null。现有伙伴配置未改动。");
  }
  const trimmed = value.trim();
  if (!trimmed) return null;
  if (!isAbsolute(trimmed) || trimmed.includes("\0")) {
    throw new Error("默认目录必须是绝对路径，或留空。现有伙伴配置未改动。");
  }
  return trimmed;
}

/** The ACP session mode is a permission posture, so what gets written is a plain, bounded id — anything else is refused. */
function normalizeAcpMode(value: unknown): string | null {
  if (value === null) return null;
  if (typeof value !== "string") {
    throw new Error("会话模式必须是字符串或 null。现有伙伴配置未改动。");
  }
  const trimmed = value.trim();
  if (!trimmed) return null;
  if (trimmed.length > 128 || /[\u0000-\u001f]/u.test(trimmed)) {
    throw new Error(`会话模式「${trimmed.slice(0, 32)}…」不合规（需为 1-128 字符且不含控制字符）。现有伙伴配置未改动。`);
  }
  return trimmed;
}

function normalizeModel(value: unknown): PartnerConfig["model"] {
  if (value === null) return null;
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error("伙伴模型必须同时包含 provider 和 modelId，或设为 null。现有伙伴配置未改动。");
  }
  const model = value as Record<string, unknown>;
  if (typeof model.provider !== "string" || !model.provider.trim() || model.provider.length > 256 || /[\u0000-\u001f]/u.test(model.provider) ||
      typeof model.modelId !== "string" || !model.modelId.trim() || model.modelId.length > 256 || /[\u0000-\u001f]/u.test(model.modelId)) {
    throw new Error("伙伴模型必须同时包含非空 provider 和 modelId，或设为 null。现有伙伴配置未改动。");
  }
  return { provider: model.provider.trim(), modelId: model.modelId.trim() };
}

function normalizeWorkerReadGrants(value: unknown): PartnerConfig["workerReadGrants"] {
  if (!Array.isArray(value)) throw new Error("只读背景授权必须是 knowledge、assets、artifacts 数组。现有伙伴配置未改动。");
  const allowed = new Set(["knowledge", "assets", "artifacts"]);
  if (value.some((entry) => typeof entry !== "string" || !allowed.has(entry))) {
    throw new Error("只读背景授权包含未知类别。现有伙伴配置未改动。");
  }
  return [...new Set(value)] as PartnerConfig["workerReadGrants"];
}

type PartnerChangeFields = Partial<Omit<PartnerConfig, "id" | "promptFile">>;

/** Validates and normalizes the optional routing metadata before anything is written. */
function normalizePartnerChanges(changes: PartnerChangeFields): PartnerChangeFields {
  return {
    ...changes,
    ...(changes.name !== undefined ? { name: normalizeString(changes.name, "伙伴名称", 120) } : {}),
    ...(changes.description !== undefined ? { description: normalizeDescription(changes.description) } : {}),
    ...(changes.role !== undefined ? { role: normalizeRole(changes.role) } : {}),
    ...(changes.runtime !== undefined ? { runtime: normalizeRuntime(changes.runtime) } : {}),
    ...(changes.enabled !== undefined ? { enabled: normalizeBoolean(changes.enabled, "伙伴启用状态") } : {}),
    ...(changes.allowMcp !== undefined ? { allowMcp: normalizeBoolean(changes.allowMcp, "MCP 工具授权") } : {}),
    ...(changes.acpCommand !== undefined ? { acpCommand: normalizeOptionalCommand(changes.acpCommand) } : {}),
    ...(changes.acpArgs !== undefined ? { acpArgs: normalizeCommandArgs(changes.acpArgs) } : {}),
    ...(changes.acpSignInPaths !== undefined ? { acpSignInPaths: normalizeSignInPaths(changes.acpSignInPaths) } : {}),
    ...(changes.model !== undefined ? { model: normalizeModel(changes.model) } : {}),
    ...(changes.avatar !== undefined && changes.avatar !== null
      ? { avatar: normalizeString(changes.avatar, "伙伴头像", 256) }
      : {}),
    ...(changes.workerReadGrants !== undefined ? { workerReadGrants: normalizeWorkerReadGrants(changes.workerReadGrants) } : {}),
    ...(changes.capabilities !== undefined
      ? { capabilities: normalizeCapabilities(changes.capabilities) }
      : {}),
    ...(changes.resourcePoolId !== undefined
      ? { resourcePoolId: normalizeResourcePoolId(changes.resourcePoolId) }
      : {}),
    ...(changes.readOnlyWorkspace !== undefined
      ? { readOnlyWorkspace: normalizeReadOnlyWorkspace(changes.readOnlyWorkspace) }
      : {}),
    ...(changes.allowedTools !== undefined
      ? { allowedTools: normalizeAllowedTools(changes.allowedTools) }
      : {}),
    ...(changes.defaultSkills !== undefined
      ? { defaultSkills: normalizeDefaultSkills(changes.defaultSkills) }
      : {}),
    ...(changes.defaultCwd !== undefined
      ? { defaultCwd: normalizeDefaultCwd(changes.defaultCwd) }
      : {}),
    ...(changes.acpMode !== undefined
      ? { acpMode: normalizeAcpMode(changes.acpMode) }
      : {}),
  };
}

function normalizeString(value: unknown, label: string, maxLength: number): string {
  if (typeof value !== "string" || !value.trim() || value.trim().length > maxLength || /[\u0000-\u001f]/u.test(value)) {
    throw new Error(`${label}格式不正确。现有伙伴配置未改动。`);
  }
  return value.trim();
}

function normalizeDescription(value: unknown): string {
  if (typeof value !== "string" || !value.trim() || value.length > 10_000 || /[\u0000-\u0008\u000b\u000c\u000e-\u001f]/u.test(value)) {
    throw new Error("伙伴职责格式不正确；可保留多行文字。现有伙伴配置未改动。");
  }
  return value.trim();
}

function normalizeRole(value: unknown): PartnerConfig["role"] {
  if (value !== "boss" && value !== "worker") throw new Error("伙伴角色无效。现有伙伴配置未改动。");
  return value;
}

function normalizeRuntime(value: unknown): PartnerConfig["runtime"] {
  if (typeof value !== "string" || !value.trim() || value.length > 128 || /[\u0000-\u001f]/u.test(value)) {
    throw new Error("伙伴运行时标识无效。现有伙伴配置未改动。");
  }
  return value.trim() as PartnerConfig["runtime"];
}

function normalizeBoolean(value: unknown, label: string): boolean {
  if (typeof value !== "boolean") throw new Error(`${label}必须是布尔值。现有伙伴配置未改动。`);
  return value;
}

function normalizeOptionalCommand(value: unknown): string | null {
  if (value === null) return null;
  if (typeof value !== "string" || !value.trim() || value.length > 2048 || /[\u0000-\u001f]/u.test(value)) {
    throw new Error("伙伴启动命令必须是非空字符串或 null。现有伙伴配置未改动。");
  }
  return value.trim();
}

function normalizeCommandArgs(value: unknown): readonly string[] {
  if (!Array.isArray(value) || value.some((entry) => typeof entry !== "string" || /[\u0000-\u001f]/u.test(entry))) {
    throw new Error("伙伴启动参数必须是字符串数组。现有伙伴配置未改动。");
  }
  return value;
}

function normalizeSignInPaths(value: unknown): readonly string[] {
  if (!Array.isArray(value) || value.some((entry) => typeof entry !== "string")) {
    throw new Error("登录目录授权必须是相对路径数组。现有伙伴配置未改动。");
  }
  const paths: string[] = [];
  for (const entry of value) {
    if (typeof entry !== "string") throw new Error("登录目录授权必须是相对路径数组。现有伙伴配置未改动。");
    const normalized = entry.replace(/\\/g, "/").trim().replace(/\/+$/u, "");
    const segments: readonly string[] = normalized.split("/");
    if (!normalized || /[\u0000-\u001f]/u.test(normalized) || normalized.startsWith("/") || /^[a-zA-Z]:/u.test(normalized) || segments.some((part) => !part || part === ".." || part === ".") || normalized === ".jinn" || normalized.startsWith(".jinn/")) {
      throw new Error(`登录目录授权「${entry}」必须是相对路径，且不能包含 ..、根目录或 .jinn。现有伙伴配置未改动。`);
    }
    if (!paths.includes(normalized)) paths.push(normalized);
  }
  return paths;
}

/** Whether `filePath` is `root` itself or somewhere under it. */
function isInside(filePath: string, root: string): boolean {
  const rel = relative(root, filePath);
  return rel === "" || (rel !== ".." && !rel.startsWith("../") && !isAbsolute(rel));
}

export function mergePartner(existing: PartnerConfig | null, upsert: PartnerUpsert): PartnerConfig {
  // The prompt file is decided by the host for a new partner and kept for an existing one; never taken from the caller.
  const { id, promptFile: _promptFile, ...rest } = upsert;
  const changes = normalizePartnerChanges(suppliedFields(rest));

  if (!existing) {
    if (!NEW_PARTNER_ID.test(id)) {
      throw new Error(
        `伙伴 id「${id}」不合规：只能用小写字母、数字、- 和 _，以字母或数字开头，最长 49 个字符。现有伙伴配置未改动。`,
      );
    }
    if (changes.role === "boss") {
      throw new Error("只能有一个主 Agent（boss），它已经在了。新建的伙伴角色只能是 worker。现有伙伴配置未改动。");
    }
    const { name, role, runtime, description } = changes;
    if (!name || !role || !runtime || !description) {
      throw new Error("新建伙伴必须写明名称（name）、角色（role）、驱动（runtime）和职责（description）。现有伙伴配置未改动。");
    }
    return {
      id,
      name,
      role,
      runtime,
      description,
      model: null,
      allowedTools: null,
      defaultSkills: [],
      defaultCwd: null,
      acpCommand: null,
      acpMode: null,
      capabilities: [],
      resourcePoolId: null,
      readOnlyWorkspace: false,
      // A worker id can match the main persona filename. Existing prompt paths are preserved on update.
      promptFile: id === "jinn" ? "partners/jinn.worker.md" : `partners/${id}.md`,
      enabled: true,
      ...changes,
    };
  }

  if (changes.role !== undefined && changes.role !== existing.role) {
    // Fixed at creation: a change here would make a second boss, or demote the only one.
    throw new Error(`伙伴的角色在创建时就定下了（${existing.role}），不能改。现有伙伴配置未改动。`);
  }
  if (existing.id === "boss" && changes.enabled === false) throw new Error("主 Agent 不能停用。");
  const runtimeBoundaryChanged =
    (changes.runtime !== undefined && changes.runtime !== existing.runtime) ||
    (changes.acpCommand !== undefined && changes.acpCommand !== existing.acpCommand);
  return {
    ...existing,
    ...changes,
    ...(runtimeBoundaryChanged && changes.acpSignInPaths === undefined ? { acpSignInPaths: [], cliPresetId: null } : {}),
    id: existing.id,
  };
}

/**
 * The absolute path of a partner's prompt file, checked by real path: it has to be `~/.jinn/partners`
 * or somewhere under it, after symbolic links are followed. A name that leads anywhere else — up a
 * directory, or through a link out — is refused. The directory is created if it is missing.
 */
export function partnerPromptPath(homeDir: string, promptFile: string): string {
  const partnersDir = resolve(homeDir, "partners");
  mkdirSync(partnersDir, { recursive: true });
  // Older configurations stored a bare prompt filename. Resolve it inside the same
  // canonical partners directory, never grant access to the old home-root spelling.
  const legacyName = /^[a-zA-Z0-9_-]+\.md$/.test(promptFile);
  const target = resolve(legacyName ? partnersDir : homeDir, promptFile);
  const realRoot = realpathSync(partnersDir);
  const refusal = `伙伴提示词必须放在 ${partnersDir} 目录里，已拒绝访问：${promptFile}`;
  const parent = dirname(target);
  if (!existsSync(parent) || !isInside(realpathSync(parent), realRoot)) throw new Error(refusal);
  // The file itself may be a link planted to lead somewhere else.
  if (existsSync(target) && !isInside(realpathSync(target), realRoot)) throw new Error(refusal);
  return target;
}

/**
 * Whether a partners file holds what the store can work with: a list, every entry with an id and a role.
 * Throws for a file that parses but is not this, so it is treated as unreadable like one that does
 * not parse: backed up, reported, and never written over as if it had been a list.
 */
export function assertPartnerList(value: unknown): readonly PartnerConfig[] {
  const ok =
    Array.isArray(value) &&
    value.every(
      (partner) =>
        typeof partner === "object" &&
        partner !== null &&
        typeof (partner as Partial<PartnerConfig>).id === "string" &&
        typeof (partner as Partial<PartnerConfig>).role === "string",
    );
  if (!ok) throw new Error("not a partner list");
  return value as readonly PartnerConfig[];
}
