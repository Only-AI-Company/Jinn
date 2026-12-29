import { randomUUID } from "node:crypto";
import { chmod, copyFile, link, lstat, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { LogicalValue, RuntimeClient } from "@eidos.space/eidos-file";
import type {
  AssetApi,
  AssetCheckResult,
  AssetDiscovery,
  AssetFieldDefinition,
  AssetFieldKind,
  AssetInput,
  AssetLinkRecord,
  AssetLinkView,
  AssetPatch,
  AssetRecord,
  AssetSchema,
  AssetSearchInput,
  AssetType,
  AssetTypeDefinition,
  AssetUpdatedBy,
  AssetValue,
  AssetWriteResult,
  RegisterAssetTypeInput,
} from "../../host-sdk/src/assetContract";
import {
  assertNoPlaintextSecretInText,
  assertSafeAssetAttribute,
  validateOpenLocator,
} from "./credentialGuard";
import {
  ASSET_FIELDS,
  ASSET_LINKS_TABLE,
  ASSET_SCHEMA_VERSION,
  ASSET_TYPES_TABLE,
  ASSETS_TABLE,
  createV2Schema,
  eidosCtx,
  fieldByName,
  generateUuidV7,
  isV1Schema,
  isV2Schema,
  LINK_FIELDS,
  loadEidosSchema,
  mergeFieldDefs,
  migrateV1FileToV2,
  openEidosRuntime,
  parseTypeDefinitionRow,
  tableByName,
  TYPE_FIELDS,
  type AssetColumnName,
  type EidosSchema,
  type LinkColumnName,
  type TypeColumnName,
} from "./eidosV2Schema";

const FIELD_KINDS: readonly AssetFieldKind[] = ["text", "number", "checkbox", "date", "url"];
const CHECK_RESULTS: readonly AssetCheckResult[] = ["ok", "unreachable", "stale", "unknown"];
const UPDATED_BY_VALUES: readonly AssetUpdatedBy[] = ["user", "agent", "system"];
const STALE_LOCK_GRACE_MS = 1_500;
const ORPHAN_LOCK_NO_OWNER_MS = 10_000;

const normalized = (value: string): string => value.normalize("NFKC").toLocaleLowerCase().trim();
const isNotFound = (error: unknown): boolean =>
  typeof error === "object" && error !== null && "code" in error && error.code === "ENOENT";
const delay = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

function isPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException | null)?.code;
    // EPERM means the process exists under another user; only ESRCH proves it is dead.
    return code === "EPERM";
  }
}

function bounded(value: unknown, name: string, max: number, empty = false): string {
  if (
    typeof value !== "string" ||
    (!empty && !value.trim()) ||
    Buffer.byteLength(value) > max ||
    value.includes("\0")
  ) {
    throw new Error(`${name} 不合法或超出长度限制`);
  }
  return value;
}

function normalizeTypeKey(raw: unknown): string {
  if (raw === undefined || raw === null || (typeof raw === "string" && !raw.trim())) {
    return "resource";
  }
  const clean = bounded(raw, "资产类型", 64).trim().toLowerCase().replace(/[\s-]+/g, "_");
  if (!/^[a-z][a-z0-9_]{0,47}$/u.test(clean)) {
    throw new Error(`资产类型标识「${String(raw).slice(0, 40)}」必须是 ASCII 小写字母开头的字母/数字/下划线`);
  }
  return clean;
}

function normalizeRelationKey(raw: unknown): string {
  const clean = bounded(raw, "关系类型", 64).trim().toLowerCase().replace(/[\s-]+/g, "_");
  if (!/^[a-z][a-z0-9_]{0,47}$/u.test(clean)) {
    throw new Error(`关系类型「${String(raw).slice(0, 40)}」必须是 ASCII 小写字母开头的字母/数字/下划线`);
  }
  return clean;
}

function fieldKey(key: unknown): string {
  if (typeof key !== "string" || !/^[a-z][a-z0-9_]{0,47}$/u.test(key)) {
    throw new Error("属性标识必须是 ASCII 小写字母、数字或下划线");
  }
  return key;
}

function fieldKind(value: unknown): value is AssetFieldKind {
  return FIELD_KINDS.some((k) => k === value);
}

function listValue(value: unknown, label: string): readonly string[] | undefined {
  if (value === undefined) return undefined;
  if (!Array.isArray(value) || value.length > 60) throw new Error(`${label}须为最多 60 项的列表`);
  return [...new Set(value.map((v) => bounded(v, label, 200, true).trim()).filter(Boolean))];
}

function attributeValues(raw: unknown): Readonly<Record<string, AssetValue>> | undefined {
  if (raw === undefined) return undefined;
  if (!raw || typeof raw !== "object" || Array.isArray(raw) || Object.keys(raw).length > 100) {
    throw new Error("资产属性必须为最多 100 项的键值对象");
  }
  const pairs = Object.entries(raw).map(([key, value]) => {
    fieldKey(key);
    if (
      value !== null &&
      typeof value !== "boolean" &&
      !(typeof value === "number" && Number.isFinite(value)) &&
      !(typeof value === "string" && Buffer.byteLength(value) <= 4096)
    ) {
      throw new Error(`无效属性 ${key}`);
    }
    assertSafeAssetAttribute(key, value);
    return [key, value] as const;
  });
  return Object.fromEntries(pairs);
}

function validateKnownFieldHints(
  attributes: Readonly<Record<string, AssetValue>> | undefined,
  fields: readonly AssetFieldDefinition[],
): void {
  if (!attributes) return;
  const byKey = new Map(fields.map((f) => [f.key, f]));
  for (const [key, value] of Object.entries(attributes)) {
    if (value === null) continue;
    const hint = byKey.get(key);
    if (!hint) continue; // Open attributes: unknown keys are preserved without error!
    if (hint.kind === "number" && typeof value !== "number") {
      throw new Error(`资产属性 ${key} 期望数字类型`);
    }
    if (hint.kind === "checkbox" && typeof value !== "boolean") {
      throw new Error(`资产属性 ${key} 期望布尔类型`);
    }
    if ((hint.kind === "text" || hint.kind === "date" || hint.kind === "url") && typeof value !== "string") {
      throw new Error(`资产属性 ${key} 期望字符串类型`);
    }
    if (hint.kind === "date" && typeof value === "string") {
      if (!/^\d{4}-\d{2}-\d{2}/u.test(value) || !Number.isFinite(Date.parse(value))) {
        throw new Error(`日期属性 ${key} 须为 YYYY-MM-DD（或 ISO 日期）`);
      }
    }
    if (hint.kind === "url" && typeof value === "string") {
      validateOpenLocator("website", value);
    }
  }
}

function parseJsonSafe<T>(raw: LogicalValue | undefined, fallback: T): T {
  if (typeof raw !== "string" || !raw.trim()) return fallback;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

interface StoredAssetRow {
  readonly rowId: string;
  readonly record: AssetRecord;
}

interface StoredTypeRow {
  readonly rowId: string;
  readonly def: AssetTypeDefinition;
}

interface StoredLinkRow {
  readonly rowId: string;
  readonly link: AssetLinkRecord;
}

export function validateInput(raw: AssetInput): Required<Pick<AssetInput, "type" | "key" | "name" | "locator" | "content" | "source" | "observedAt" | "updatedBy">> &
  Pick<AssetInput, "aliases" | "tags" | "attributes" | "projectKey" | "lastCheckedAt" | "checkResult"> {
  if (!raw || typeof raw !== "object") throw new Error("需要资产记录");
  const type = normalizeTypeKey(raw.type);
  const rawKey = raw.key?.trim();
  const key = rawKey
    ? bounded(rawKey, "资产标识", 300).trim().toLowerCase()
    : `${type}-${randomUUID().slice(0, 12)}`;
  if (!/^[a-z0-9][a-z0-9._:/-]*$/u.test(key)) {
    throw new Error("资产标识须为稳定的 ASCII key（字母/数字开头，仅含字母/数字/._:/-）");
  }
  const locator = validateOpenLocator(type, raw.locator);
  const name = bounded(raw.name, "名称", 500).trim();
  const content = bounded(raw.content ?? "", "资料", 128 * 1024, true);
  assertNoPlaintextSecretInText(content, "资源资料");
  const source = bounded(raw.source, "来源", 4096).trim();
  const observedAt = raw.observedAt ?? new Date().toISOString();
  if (!Number.isFinite(Date.parse(observedAt))) throw new Error("日期不合法");
  const lastCheckedAt = raw.lastCheckedAt ?? null;
  if (lastCheckedAt !== null && !Number.isFinite(Date.parse(lastCheckedAt))) {
    throw new Error("检测时间不合法");
  }
  const checkResult = raw.checkResult ?? null;
  if (checkResult !== null && !CHECK_RESULTS.includes(checkResult)) {
    throw new Error("检测结果状态不合法");
  }
  const updatedBy: AssetUpdatedBy = raw.updatedBy && UPDATED_BY_VALUES.includes(raw.updatedBy) ? raw.updatedBy : "agent";
  return {
    type,
    key,
    name,
    locator,
    content,
    source,
    observedAt,
    lastCheckedAt,
    checkResult,
    updatedBy,
    aliases: listValue(raw.aliases, "别名"),
    tags: listValue(raw.tags, "标签"),
    attributes: attributeValues(raw.attributes),
    ...(raw.projectKey?.trim() ? { projectKey: bounded(raw.projectKey, "项目标识", 300).trim().toLowerCase() } : {}),
  };
}

/**
 * Eidos v2 Open Personal Asset Service.
 *
 * - Unified 3-table storage (`assets`, `asset_types`, `asset_links`) inside `~/.jinn/assets/inventory.eidos`.
 * - Automatic lossless v1 -> v2 migration with backup, `_id` preservation, and full validation.
 * - Open autonomous type registration, alias resolution, type merging, and `"resource"` fallback.
 * - Minimal governance: no `candidate / observed / confirmed` approval gates; Agent can add/update/link freely within scope.
 * - PID-verified stale `.writer-lock` recovery + reader/writer separation.
 */
export class AssetService implements AssetApi {
  readonly file: string;
  readonly directory: string;

  constructor(directory: string) {
    this.directory = directory;
    this.file = join(directory, "inventory.eidos");
  }

  private async ensureDirectory(): Promise<void> {
    await mkdir(this.directory, { recursive: true, mode: 0o700 });
    const stat = await lstat(this.directory);
    if (
      !stat.isDirectory() ||
      stat.isSymbolicLink() ||
      (stat.mode & 0o077) !== 0 ||
      (process.getuid && stat.uid !== process.getuid())
    ) {
      throw new Error("资产目录必须为当前用户的私有目录");
    }
  }

  private async tryCleanStaleLock(lockDir: string): Promise<boolean> {
    try {
      const ownerPath = join(lockDir, "owner.json");
      let owner: { readonly pid?: number; readonly acquiredAt?: string } | null = null;
      try {
        owner = JSON.parse(await readFile(ownerPath, "utf8")) as { pid?: number; acquiredAt?: string };
      } catch {
        // Missing or unreadable owner.json: only clean if lock directory is old enough.
        const lockStat = await lstat(lockDir);
        if (Date.now() - lockStat.mtimeMs > ORPHAN_LOCK_NO_OWNER_MS) {
          await rm(lockDir, { recursive: true, force: true });
          return true;
        }
        return false;
      }
      const acquiredMs = owner.acquiredAt ? Date.parse(owner.acquiredAt) : 0;
      const ageMs = acquiredMs > 0 ? Date.now() - acquiredMs : STALE_LOCK_GRACE_MS + 1;
      if (typeof owner.pid === "number" && !isPidAlive(owner.pid) && ageMs >= STALE_LOCK_GRACE_MS) {
        await rm(lockDir, { recursive: true, force: true });
        return true;
      }
      return false;
    } catch {
      return false;
    }
  }

  private async acquireWriterLock(promptOnly: boolean): Promise<string> {
    const lock = join(this.directory, ".writer-lock");
    const deadline = Date.now() + 5_000;
    for (;;) {
      try {
        await mkdir(lock, { mode: 0o700 });
        await writeFile(
          join(lock, "owner.json"),
          JSON.stringify({ pid: process.pid, acquiredAt: new Date().toISOString() }),
          { mode: 0o600 },
        ).catch(() => undefined);
        return lock;
      } catch (error) {
        if (typeof error !== "object" || error === null || !("code" in error) || error.code !== "EEXIST") {
          throw error;
        }
        const cleaned = await this.tryCleanStaleLock(lock);
        if (cleaned) continue;
        if (promptOnly || Date.now() >= deadline) {
          throw new Error("资产库正在被其他写入操作占用；请稍后重试。");
        }
        await delay(50);
      }
    }
  }

  private async ensureInitializedAndMigrated(promptOnly: boolean): Promise<boolean> {
    let exists = true;
    try {
      const stat = await lstat(this.file);
      if (!stat.isFile() || stat.isSymbolicLink() || (stat.mode & 0o077) !== 0) {
        throw new Error("资产文件不是安全的私有普通文件");
      }
    } catch (error) {
      if (!isNotFound(error)) throw error;
      exists = false;
    }
    if (!exists) {
      if (promptOnly) return false;
      const temp = join(this.directory, `.init-${randomUUID()}.eidos`);
      let initial: RuntimeClient | undefined;
      try {
        initial = await openEidosRuntime(temp, true, false);
        await chmod(temp, 0o600);
        await createV2Schema(initial);
        const report = await initial.validate({ level: "full", diagnosticsLimit: 30 }, eidosCtx());
        if (!report.valid) throw new Error("初始资产文件校验失败");
        await initial.close(eidosCtx());
        initial = undefined;
        await link(temp, this.file);
      } finally {
        if (initial) await initial.close(eidosCtx()).catch(() => undefined);
        await rm(temp, { force: true }).catch(() => undefined);
      }
      return true;
    }

    // Check if an existing file is v1 and needs lossless v2 migration.
    let probe: RuntimeClient | undefined;
    let needsV1Migration = false;
    try {
      probe = await openEidosRuntime(this.file, false, true);
      const schema = await loadEidosSchema(probe);
      if (isV2Schema(schema)) {
        needsV1Migration = false;
      } else if (isV1Schema(schema)) {
        needsV1Migration = true;
      } else {
        throw new Error("资产文件结构不受支持（既非 v1 也非 v2 资产库）。");
      }
    } finally {
      if (probe) await probe.close(eidosCtx()).catch(() => undefined);
    }

    if (needsV1Migration) {
      if (promptOnly) return false;
      await migrateV1FileToV2(this.file);
    }
    return true;
  }

  private async withRuntime<T>(
    operation: (runtime: RuntimeClient) => Promise<T>,
    write: boolean,
    backup = false,
    promptOnly = false,
  ): Promise<T> {
    await this.ensureDirectory();
    const lock = await this.acquireWriterLock(promptOnly);
    let runtime: RuntimeClient | undefined;
    let hasOperationError = false;
    try {
      const ready = await this.ensureInitializedAndMigrated(promptOnly);
      if (!ready) throw new Error("资产文件不存在");
      if (backup) {
        const destination = join(this.directory, `inventory-before-schema-${randomUUID()}.eidos`);
        try {
          await copyFile(this.file, destination);
          await chmod(destination, 0o600);
        } catch (error) {
          await rm(destination, { force: true }).catch(() => undefined);
          throw error;
        }
      }
      runtime = await openEidosRuntime(this.file, false, !write);
      try {
        return await operation(runtime);
      } catch (error) {
        hasOperationError = true;
        throw error;
      }
    } finally {
      if (runtime) {
        try {
          await runtime.close(eidosCtx());
        } catch (closeError) {
          if (!hasOperationError) throw closeError;
        }
      }
      await rm(lock, { recursive: true, force: true }).catch(() => undefined);
    }
  }

  private async loadTypes(runtime: RuntimeClient, schema: EidosSchema): Promise<StoredTypeRow[]> {
    const table = tableByName(schema, ASSET_TYPES_TABLE);
    const fieldIds = TYPE_FIELDS.map((name) => fieldByName(schema, table, name).id);
    const rows: StoredTypeRow[] = [];
    let cursor: string | undefined;
    do {
      const page = await runtime.queryRows(
        { tableId: table.id, query: {}, projection: { fields: fieldIds, resolveRelations: [] }, limit: 200, ...(cursor ? { cursor } : {}) },
        eidosCtx(),
      );
      for (const row of page.rows) {
        const parsed = parseTypeDefinitionRow(row);
        rows.push({ rowId: parsed.rowId, def: parsed.def });
      }
      cursor = page.nextCursor ?? undefined;
    } while (cursor);
    return rows;
  }

  private resolveCanonicalType(
    rawType: string,
    types: readonly StoredTypeRow[],
  ): { readonly canonical: string; readonly matched: StoredTypeRow | undefined } {
    const clean = normalized(rawType);
    const byKey = new Map(types.map((t) => [t.def.typeKey, t]));
    let hit = byKey.get(clean);
    if (!hit) {
      hit = types.find((t) => t.def.aliases.some((alias) => normalized(alias) === clean));
    }
    if (!hit) {
      return { canonical: normalizeTypeKey(rawType), matched: undefined };
    }
    // Follow mergedInto chain safely (guarded against cycles).
    const visited = new Set<string>();
    let current: StoredTypeRow = hit;
    while (current.def.mergedInto && !visited.has(current.def.typeKey)) {
      visited.add(current.def.typeKey);
      const next = byKey.get(current.def.mergedInto);
      if (!next) break;
      current = next;
    }
    return { canonical: current.def.typeKey, matched: current };
  }

  private async ensureTypeExists(
    runtime: RuntimeClient,
    schema: EidosSchema,
    types: StoredTypeRow[],
    rawType: string,
  ): Promise<{ readonly typeRow: StoredTypeRow; readonly registeredNewType: boolean }> {
    const resolved = this.resolveCanonicalType(rawType, types);
    if (resolved.matched) {
      return { typeRow: resolved.matched, registeredNewType: false };
    }
    const typeKey = resolved.canonical;
    const now = new Date().toISOString();
    const typesTable = tableByName(schema, ASSET_TYPES_TABLE);
    const cols: Record<TypeColumnName, string> = {
      TypeKey: typeKey,
      Label: typeKey,
      Description: `自动登记的个人资产类型（${typeKey}）`,
      AliasesJson: "[]",
      LocatorKind: "any",
      FieldsJson: "[]",
      Builtin: "false",
      MergedInto: "",
      SchemaVersion: String(ASSET_SCHEMA_VERSION),
      CreatedAt: now,
      UpdatedAt: now,
    };
    const values: Record<string, LogicalValue> = {};
    for (const col of TYPE_FIELDS) {
      values[fieldByName(schema, typesTable, col).id] = cols[col];
    }
    const { revision } = await runtime.getSnapshot({}, eidosCtx());
    const res = await runtime.mutateRows(
      {
        tableId: typesTable.id,
        expectedRevision: revision,
        changes: [{ kind: "create", clientKey: `type-${typeKey}`, values }],
      },
      eidosCtx(),
    );
    const rowId = res.created[0]?.rowId ?? typeKey;
    const created: StoredTypeRow = {
      rowId,
      def: {
        typeKey,
        label: typeKey,
        description: cols.Description,
        aliases: [],
        locatorKind: "any",
        fields: [],
        builtin: false,
        mergedInto: null,
        createdAt: now,
        updatedAt: now,
      },
    };
    types.push(created);
    return { typeRow: created, registeredNewType: true };
  }

  private async loadLinks(runtime: RuntimeClient, schema: EidosSchema): Promise<StoredLinkRow[]> {
    const table = tableByName(schema, ASSET_LINKS_TABLE);
    const fieldIds = LINK_FIELDS.map((name) => fieldByName(schema, table, name).id);
    const out: StoredLinkRow[] = [];
    let cursor: string | undefined;
    do {
      const page = await runtime.queryRows(
        { tableId: table.id, query: {}, projection: { fields: fieldIds, resolveRelations: [] }, limit: 200, ...(cursor ? { cursor } : {}) },
        eidosCtx(),
      );
      for (const row of page.rows) {
        const [linkId, fromAssetId, toAssetId, relation, note, createdAt] = row.values;
        if (typeof fromAssetId !== "string" || typeof toAssetId !== "string" || typeof relation !== "string") continue;
        out.push({
          rowId: row.id,
          link: {
            id: typeof linkId === "string" && linkId ? linkId : row.id,
            fromAssetId,
            toAssetId,
            relation,
            ...(typeof note === "string" && note ? { note } : {}),
            createdAt: typeof createdAt === "string" && createdAt ? createdAt : new Date().toISOString(),
          },
        });
      }
      cursor = page.nextCursor ?? undefined;
    } while (cursor);
    return out;
  }

  private async loadAllAssets(
    runtime: RuntimeClient,
    schema: EidosSchema,
    revision: string,
    types: readonly StoredTypeRow[],
    links: readonly StoredLinkRow[],
  ): Promise<StoredAssetRow[]> {
    const table = tableByName(schema, ASSETS_TABLE);
    const fieldIds = ASSET_FIELDS.map((name) => fieldByName(schema, table, name).id);
    const rawRows: StoredAssetRow[] = [];
    let cursor: string | undefined;
    do {
      const page = await runtime.queryRows(
        { tableId: table.id, query: {}, projection: { fields: fieldIds, resolveRelations: [] }, limit: 200, ...(cursor ? { cursor } : {}) },
        eidosCtx(),
      );
      if (page.revision !== revision) throw new Error("资产库已变化，请重试");
      for (const row of page.rows) {
        const [
          assetIdVal,
          name,
          key,
          typeKey,
          locator,
          content,
          aliasesJson,
          tagsJson,
          attributesJson,
          source,
          observedAt,
          lastCheckedAt,
          checkResult,
          updatedAt,
          updatedBy,
        ] = row.values;
        const id = typeof assetIdVal === "string" && assetIdVal.trim() ? assetIdVal.trim() : row.id;
        const resolvedType = this.resolveCanonicalType(typeof typeKey === "string" ? typeKey : "resource", types).canonical;
        const obsIso = typeof observedAt === "string" && observedAt ? observedAt : new Date().toISOString();
        const updIso = typeof updatedAt === "string" && updatedAt ? updatedAt : obsIso;
        const cr =
          typeof checkResult === "string" && CHECK_RESULTS.includes(checkResult as AssetCheckResult)
            ? (checkResult as AssetCheckResult)
            : null;
        const by: AssetUpdatedBy =
          typeof updatedBy === "string" && UPDATED_BY_VALUES.includes(updatedBy as AssetUpdatedBy)
            ? (updatedBy as AssetUpdatedBy)
            : "agent";
        rawRows.push({
          rowId: row.id,
          record: {
            id,
            ref: `asset:${id}`,
            revision,
            type: resolvedType,
            key: typeof key === "string" ? key : `asset-${id}`,
            name: typeof name === "string" ? name : "",
            locator: typeof locator === "string" ? locator : "",
            content: typeof content === "string" ? content : "",
            aliases: parseJsonSafe<string[]>(aliasesJson, []),
            tags: parseJsonSafe<string[]>(tagsJson, []),
            attributes: parseJsonSafe<Record<string, AssetValue>>(attributesJson, {}),
            source: typeof source === "string" ? source : "",
            observedAt: obsIso,
            lastCheckedAt: typeof lastCheckedAt === "string" && lastCheckedAt ? lastCheckedAt : null,
            checkResult: cr,
            updatedAt: updIso,
            updatedBy: by,
          },
        });
      }
      cursor = page.nextCursor ?? undefined;
    } while (cursor);

    const byId = new Map(rawRows.map((r) => [r.record.id, r.record]));
    // Hydrate `projectId` / `projectName` from `belongs_to` intra-asset links to `project` assets.
    return rawRows.map((entry) => {
      const projLink = links.find(
        (l) => l.link.fromAssetId === entry.record.id && l.link.relation === "belongs_to" && byId.get(l.link.toAssetId)?.type === "project",
      );
      if (!projLink) return entry;
      const proj = byId.get(projLink.link.toAssetId);
      return {
        rowId: entry.rowId,
        record: {
          ...entry.record,
          projectId: projLink.link.toAssetId,
          ...(proj?.name ? { projectName: proj.name } : {}),
        },
      };
    });
  }

  private hydrateLinksFor(
    assetId: string,
    allAssets: readonly StoredAssetRow[],
    allLinks: readonly StoredLinkRow[],
  ): readonly AssetLinkView[] {
    const byId = new Map(allAssets.map((a) => [a.record.id, a.record]));
    const out: AssetLinkView[] = [];
    for (const { link } of allLinks) {
      if (link.fromAssetId === assetId) {
        const peer = byId.get(link.toAssetId);
        out.push({
          ...link,
          direction: "outgoing",
          peerAssetId: link.toAssetId,
          peerRef: `asset:${link.toAssetId}`,
          ...(peer ? { peerName: peer.name, peerType: peer.type } : {}),
        });
      } else if (link.toAssetId === assetId) {
        const peer = byId.get(link.fromAssetId);
        out.push({
          ...link,
          direction: "incoming",
          peerAssetId: link.fromAssetId,
          peerRef: `asset:${link.fromAssetId}`,
          ...(peer ? { peerName: peer.name, peerType: peer.type } : {}),
        });
      }
    }
    return out;
  }

  private encodeAssetRowValues(
    schema: EidosSchema,
    record: {
      readonly id: string;
      readonly name: string;
      readonly key: string;
      readonly type: string;
      readonly locator: string;
      readonly content: string;
      readonly aliases: readonly string[];
      readonly tags: readonly string[];
      readonly attributes: Readonly<Record<string, AssetValue>>;
      readonly source: string;
      readonly observedAt: string;
      readonly lastCheckedAt: string | null;
      readonly checkResult: AssetCheckResult | null;
      readonly updatedAt: string;
      readonly updatedBy: AssetUpdatedBy;
    },
  ): Record<string, LogicalValue> {
    const table = tableByName(schema, ASSETS_TABLE);
    // Strip null-valued attributes on persistence so `null` deletes an attribute cleanly.
    const cleanAttrs: Record<string, AssetValue> = {};
    for (const [k, v] of Object.entries(record.attributes)) {
      if (v !== null) cleanAttrs[k] = v;
    }
    const cols: Record<AssetColumnName, string> = {
      AssetId: record.id,
      Name: record.name,
      Key: record.key,
      TypeKey: record.type,
      Locator: record.locator,
      Content: record.content,
      AliasesJson: JSON.stringify(record.aliases),
      TagsJson: JSON.stringify(record.tags),
      AttributesJson: JSON.stringify(cleanAttrs),
      Source: record.source,
      ObservedAt: record.observedAt,
      LastCheckedAt: record.lastCheckedAt ?? "",
      CheckResult: record.checkResult ?? "",
      UpdatedAt: record.updatedAt,
      UpdatedBy: record.updatedBy,
    };
    const values: Record<string, LogicalValue> = {};
    for (const col of ASSET_FIELDS) {
      values[fieldByName(schema, table, col).id] = cols[col];
    }
    return values;
  }

  private async upsertProjectLink(
    runtime: RuntimeClient,
    schema: EidosSchema,
    allAssets: readonly StoredAssetRow[],
    allLinks: readonly StoredLinkRow[],
    fromAssetId: string,
    projectKeyOrId: string,
  ): Promise<void> {
    const target = allAssets.find(
      (a) =>
        a.record.type === "project" &&
        (a.record.key === projectKeyOrId.toLowerCase() || a.record.id === projectKeyOrId),
    );
    if (!target) throw new Error(`关联项目不存在（${projectKeyOrId}）`);
    if (target.record.id === fromAssetId) throw new Error("资产不能关联自身");

    const linksTable = tableByName(schema, ASSET_LINKS_TABLE);
    const existing = allLinks.filter(
      (l) => l.link.fromAssetId === fromAssetId && l.link.relation === "belongs_to",
    );
    if (existing.some((l) => l.link.toAssetId === target.record.id)) return;

    const { revision } = await runtime.getSnapshot({}, eidosCtx());
    const changes: Parameters<RuntimeClient["mutateRows"]>[0]["changes"] = [
      ...existing.map((l) => ({ kind: "delete" as const, rowId: l.rowId })),
      {
        kind: "create" as const,
        clientKey: `link-${generateUuidV7()}`,
        values: (() => {
          const linkId = generateUuidV7();
          const cols: Record<LinkColumnName, string> = {
            LinkId: linkId,
            FromAssetId: fromAssetId,
            ToAssetId: target.record.id,
            Relation: "belongs_to",
            Note: "",
            CreatedAt: new Date().toISOString(),
          };
          const vals: Record<string, LogicalValue> = {};
          for (const col of LINK_FIELDS) {
            vals[fieldByName(schema, linksTable, col).id] = cols[col];
          }
          return vals;
        })(),
      },
    ];
    await runtime.mutateRows({ tableId: linksTable.id, expectedRevision: revision, changes }, eidosCtx());
  }

  async types(): Promise<readonly AssetType[]> {
    const defs = await this.listTypeDefinitions();
    return defs.filter((d) => !d.mergedInto).map((d) => d.typeKey);
  }

  async listTypeDefinitions(): Promise<readonly AssetTypeDefinition[]> {
    return this.withRuntime(async (runtime) => {
      const schema = await loadEidosSchema(runtime);
      const types = await this.loadTypes(runtime, schema);
      return types.map((t) => t.def).sort((a, b) => Number(b.builtin) - Number(a.builtin) || a.typeKey.localeCompare(b.typeKey));
    }, false);
  }

  async registerType(input: RegisterAssetTypeInput): Promise<AssetTypeDefinition> {
    const typeKey = normalizeTypeKey(input.typeKey);
    const aliases = listValue(input.aliases ?? [], "别名") ?? [];
    const fields = (input.fields ?? []).map((f) => {
      fieldKey(f.key);
      if (!fieldKind(f.kind)) throw new Error(`不支持的属性类型 ${f.kind}`);
      return { key: f.key, kind: f.kind, ...(f.label ? { label: bounded(f.label, "字段标签", 80) } : {}) };
    });
    const label = input.label ? bounded(input.label, "类型名称", 120).trim() : typeKey;
    const description = input.description ? bounded(input.description, "类型说明", 500).trim() : "";
    const locatorKind = input.locatorKind ?? "any";

    return this.withRuntime(async (runtime) => {
      const schema = await loadEidosSchema(runtime);
      const types = await this.loadTypes(runtime, schema);
      const typesTable = tableByName(schema, ASSET_TYPES_TABLE);
      const now = new Date().toISOString();
      const existing = types.find((t) => t.def.typeKey === typeKey);
      const { revision } = await runtime.getSnapshot({}, eidosCtx());

      if (existing) {
        const mergedAliases = Array.from(new Set([...existing.def.aliases, ...aliases]));
        const mergedFields = mergeFieldDefs(existing.def.fields, fields);
        const cols: Record<TypeColumnName, string> = {
          TypeKey: existing.def.typeKey,
          Label: input.label ? label : existing.def.label,
          Description: input.description !== undefined ? description : existing.def.description,
          AliasesJson: JSON.stringify(mergedAliases),
          LocatorKind: input.locatorKind ?? existing.def.locatorKind,
          FieldsJson: JSON.stringify(mergedFields),
          Builtin: existing.def.builtin ? "true" : "false",
          MergedInto: existing.def.mergedInto ?? "",
          SchemaVersion: String(ASSET_SCHEMA_VERSION),
          CreatedAt: existing.def.createdAt,
          UpdatedAt: now,
        };
        const values: Record<string, LogicalValue> = {};
        for (const col of TYPE_FIELDS) values[fieldByName(schema, typesTable, col).id] = cols[col];
        await runtime.mutateRows(
          { tableId: typesTable.id, expectedRevision: revision, changes: [{ kind: "update", rowId: existing.rowId, values }] },
          eidosCtx(),
        );
        return {
          ...existing.def,
          label: cols.Label,
          description: cols.Description,
          aliases: mergedAliases,
          locatorKind: input.locatorKind ?? existing.def.locatorKind,
          fields: mergedFields,
          updatedAt: now,
        };
      }

      const cols: Record<TypeColumnName, string> = {
        TypeKey: typeKey,
        Label: label,
        Description: description,
        AliasesJson: JSON.stringify(aliases),
        LocatorKind: locatorKind,
        FieldsJson: JSON.stringify(fields),
        Builtin: "false",
        MergedInto: "",
        SchemaVersion: String(ASSET_SCHEMA_VERSION),
        CreatedAt: now,
        UpdatedAt: now,
      };
      const values: Record<string, LogicalValue> = {};
      for (const col of TYPE_FIELDS) values[fieldByName(schema, typesTable, col).id] = cols[col];
      await runtime.mutateRows(
        { tableId: typesTable.id, expectedRevision: revision, changes: [{ kind: "create", clientKey: `type-${typeKey}`, values }] },
        eidosCtx(),
      );
      return {
        typeKey,
        label,
        description,
        aliases,
        locatorKind,
        fields,
        builtin: false,
        mergedInto: null,
        createdAt: now,
        updatedAt: now,
      };
    }, true);
  }

  async mergeTypes(input: {
    readonly fromTypeKey: string;
    readonly intoTypeKey: string;
  }): Promise<{ readonly mergedCount: number; readonly target: AssetTypeDefinition }> {
    const fromKey = normalizeTypeKey(input.fromTypeKey);
    const intoKey = normalizeTypeKey(input.intoTypeKey);
    if (fromKey === intoKey) throw new Error("来源类型与目标类型相同，无需合并");

    return this.withRuntime(async (runtime) => {
      const schema = await loadEidosSchema(runtime);
      const types = await this.loadTypes(runtime, schema);
      const fromRow = types.find((t) => t.def.typeKey === fromKey);
      if (!fromRow) throw new Error(`未找到待合并的资产类型「${fromKey}」`);
      const { typeRow: targetRow } = await this.ensureTypeExists(runtime, schema, types, intoKey);
      if (targetRow.def.typeKey === fromRow.def.typeKey) {
        throw new Error("来源类型与目标规范类型相同，无需合并");
      }

      const snap = await runtime.getSnapshot({}, eidosCtx());
      const links = await this.loadLinks(runtime, schema);
      const assets = await this.loadAllAssets(runtime, schema, snap.revision, types, links);
      const toMigrate = assets.filter((a) => a.record.type === fromKey);
      const now = new Date().toISOString();

      if (toMigrate.length > 0) {
        const assetsTable = tableByName(schema, ASSETS_TABLE);
        const typeColId = fieldByName(schema, assetsTable, "TypeKey").id;
        const updColId = fieldByName(schema, assetsTable, "UpdatedAt").id;
        const { revision } = await runtime.getSnapshot({}, eidosCtx());
        await runtime.mutateRows(
          {
            tableId: assetsTable.id,
            expectedRevision: revision,
            changes: toMigrate.map((a) => ({
              kind: "update",
              rowId: a.rowId,
              values: { [typeColId]: targetRow.def.typeKey, [updColId]: now },
            })),
          },
          eidosCtx(),
        );
      }

      const typesTable = tableByName(schema, ASSET_TYPES_TABLE);
      const nextTargetAliases = Array.from(
        new Set([...targetRow.def.aliases, fromRow.def.typeKey, ...fromRow.def.aliases]),
      );
      const nextTargetFields = mergeFieldDefs(targetRow.def.fields, fromRow.def.fields);
      const { revision } = await runtime.getSnapshot({}, eidosCtx());

      const buildTypeValues = (def: AssetTypeDefinition): Record<string, LogicalValue> => {
        const cols: Record<TypeColumnName, string> = {
          TypeKey: def.typeKey,
          Label: def.label,
          Description: def.description,
          AliasesJson: JSON.stringify(def.aliases),
          LocatorKind: def.locatorKind,
          FieldsJson: JSON.stringify(def.fields),
          Builtin: def.builtin ? "true" : "false",
          MergedInto: def.mergedInto ?? "",
          SchemaVersion: String(ASSET_SCHEMA_VERSION),
          CreatedAt: def.createdAt,
          UpdatedAt: now,
        };
        const vals: Record<string, LogicalValue> = {};
        for (const col of TYPE_FIELDS) vals[fieldByName(schema, typesTable, col).id] = cols[col];
        return vals;
      };

      const nextTargetDef: AssetTypeDefinition = {
        ...targetRow.def,
        aliases: nextTargetAliases,
        fields: nextTargetFields,
        updatedAt: now,
      };
      const nextFromDef: AssetTypeDefinition = {
        ...fromRow.def,
        mergedInto: targetRow.def.typeKey,
        updatedAt: now,
      };
      await runtime.mutateRows(
        {
          tableId: typesTable.id,
          expectedRevision: revision,
          changes: [
            { kind: "update", rowId: targetRow.rowId, values: buildTypeValues(nextTargetDef) },
            { kind: "update", rowId: fromRow.rowId, values: buildTypeValues(nextFromDef) },
          ],
        },
        eidosCtx(),
      );

      return { mergedCount: toMigrate.length, target: nextTargetDef };
    }, true, true);
  }

  /** Lightweight counts for prompt assembly; never initializes or blocks on an active writer. */
  async promptCounts(): Promise<Record<string, number> | null> {
    try {
      await lstat(this.file);
    } catch (error) {
      if (isNotFound(error)) return null;
      throw error;
    }
    try {
      return await this.withRuntime(
        async (runtime) => {
          const schema = await loadEidosSchema(runtime);
          const snap = await runtime.getSnapshot({}, eidosCtx());
          const types = await this.loadTypes(runtime, schema);
          const assets = await this.loadAllAssets(runtime, schema, snap.revision, types, []);
          const counts: Record<string, number> = {};
          for (const item of assets) {
            counts[item.record.type] = (counts[item.record.type] ?? 0) + 1;
          }
          return counts;
        },
        false,
        false,
        true,
      );
    } catch {
      return null;
    }
  }

  async search(input: AssetSearchInput): Promise<readonly AssetRecord[]> {
    return (await this.discover(input)).records;
  }

  async discover(input: AssetSearchInput): Promise<AssetDiscovery> {
    const query = bounded(input.query ?? "", "查询", 2000, true).trim();
    const limit = Math.min(100, Math.max(1, Math.floor(input.limit ?? 30)));
    const offset = Math.floor(input.offset ?? 0);
    if (!Number.isFinite(limit) || !Number.isSafeInteger(offset) || offset < 0) {
      throw new Error("分页参数无效");
    }
    if (input.checkResult !== undefined && !CHECK_RESULTS.includes(input.checkResult)) {
      throw new Error("检测状态无效");
    }
    const tags = listValue(input.tags, "标签")?.map(normalized);
    const filters = attributeValues(input.attributes);
    const words = normalized(query).split(/[\s,，、;；]+/u).filter(Boolean).slice(0, 40);

    return this.withRuntime(async (runtime) => {
      const schema = await loadEidosSchema(runtime);
      const snap = await runtime.getSnapshot({}, eidosCtx());
      if (input.expectedRevision && input.expectedRevision !== snap.revision) {
        throw new Error("资产库已变化，请从第一页重新查询");
      }
      const types = await this.loadTypes(runtime, schema);
      const links = await this.loadLinks(runtime, schema);
      const allAssets = await this.loadAllAssets(runtime, schema, snap.revision, types, links);

      const requestedType =
        input.type !== undefined ? this.resolveCanonicalType(input.type, types).canonical : undefined;

      // Active canonical types + alias matching as scoring hints (never silently stripping words from text matching!).
      const activeTypeDefs = types
        .filter((t) => !t.def.mergedInto)
        .map((t) => t.def)
        .sort((a, b) => Number(b.builtin) - Number(a.builtin) || a.typeKey.localeCompare(b.typeKey));

      const hintedTypes = new Set(
        activeTypeDefs
          .filter((def) =>
            words.some(
              (w) =>
                w === def.typeKey ||
                normalized(def.label) === w ||
                def.aliases.some((alias) => normalized(alias) === w),
            ),
          )
          .map((d) => d.typeKey),
      );

      const counts: Record<string, number> = {};
      const ranked: { record: AssetRecord; score: number }[] = [];

      for (const { record } of allAssets) {
        counts[record.type] = (counts[record.type] ?? 0) + 1;
        if (requestedType && record.type !== requestedType) continue;
        if (input.checkResult && record.checkResult !== input.checkResult) continue;
        if (input.projectId && record.projectId !== input.projectId) continue;
        if (tags?.some((tag) => !record.tags?.some((x) => normalized(x) === tag))) continue;
        if (filters && Object.entries(filters).some(([k, v]) => record.attributes?.[k] !== v)) continue;

        if (words.length === 0) {
          ranked.push({ record, score: 1 });
          continue;
        }

        const identity = normalized([record.name, record.key, record.locator, record.id, ...(record.aliases ?? [])].join(" "));
        const metadata = normalized(
          [
            record.type,
            record.content,
            record.projectName ?? "",
            ...(record.tags ?? []),
            ...Object.values(record.attributes ?? {})
              .filter((v) => v !== null)
              .map(String),
          ].join(" "),
        );
        let score = 0;
        for (const w of words) {
          if (identity.includes(w)) score += 5;
          else if (metadata.includes(w)) score += 2;
          else if (hintedTypes.has(record.type)) score += 1;
        }
        if (identity.includes(normalized(query))) score += 8;
        if (score <= 0) continue;
        ranked.push({ record, score });
      }

      ranked.sort(
        (a, b) =>
          b.score - a.score ||
          b.record.updatedAt.localeCompare(a.record.updatedAt) ||
          a.record.key.localeCompare(b.record.key) ||
          a.record.id.localeCompare(b.record.id),
      );

      const records = ranked.slice(offset, offset + limit).map((x) => x.record);
      return {
        revision: snap.revision,
        totalRecords: allAssets.length,
        counts,
        typeDefinitions: activeTypeDefs,
        matched: ranked.length,
        complete: true,
        nextOffset: offset + limit < ranked.length ? offset + limit : null,
        records,
        ...(!records.length
          ? {
              suggestedQuery: allAssets.length
                ? "没有匹配记录，不代表资产库为空。清空 query 枚举全部，或换更简短的名称/地址关键词。"
                : "当前资产库没有记录。",
            }
          : {}),
      };
    }, false);
  }

  async schema(type: AssetType): Promise<AssetSchema> {
    return this.withRuntime(async (runtime) => {
      const schema = await loadEidosSchema(runtime);
      const snap = await runtime.getSnapshot({}, eidosCtx());
      const types = await this.loadTypes(runtime, schema);
      const resolved = this.resolveCanonicalType(type, types);
      return {
        revision: snap.revision,
        type: resolved.canonical,
        ...(resolved.matched ? { definition: resolved.matched.def } : {}),
        fields: resolved.matched?.def.fields ?? [],
      };
    }, false);
  }

  async defineField(input: {
    readonly type: AssetType;
    readonly expectedRevision: string;
    readonly field: AssetFieldDefinition;
  }): Promise<AssetSchema> {
    const key = fieldKey(input.field.key);
    if (!fieldKind(input.field.kind)) throw new Error("不支持的属性类型");
    return this.withRuntime(async (runtime) => {
      const snap = await runtime.getSnapshot({}, eidosCtx());
      if (snap.revision !== input.expectedRevision) {
        throw new Error("资产结构版本已变化，请重新读取");
      }
      const schema = await loadEidosSchema(runtime);
      const types = await this.loadTypes(runtime, schema);
      const { typeRow } = await this.ensureTypeExists(runtime, schema, types, input.type);
      const existing = typeRow.def.fields.find((f) => f.key === key);
      if (existing && existing.kind !== input.field.kind) {
        throw new Error("已有属性的类型不可直接覆盖");
      }
      const nextFields = existing ? typeRow.def.fields : [...typeRow.def.fields, { key, kind: input.field.kind }];
      const typesTable = tableByName(schema, ASSET_TYPES_TABLE);
      const now = new Date().toISOString();
      const { revision } = await runtime.getSnapshot({}, eidosCtx());
      await runtime.mutateRows(
        {
          tableId: typesTable.id,
          expectedRevision: revision,
          changes: [
            {
              kind: "update",
              rowId: typeRow.rowId,
              values: {
                [fieldByName(schema, typesTable, "FieldsJson").id]: JSON.stringify(nextFields),
                [fieldByName(schema, typesTable, "UpdatedAt").id]: now,
              },
            },
          ],
        },
        eidosCtx(),
      );
      const nextRev = (await runtime.getSnapshot({}, eidosCtx())).revision;
      return {
        revision: nextRev,
        type: typeRow.def.typeKey,
        definition: { ...typeRow.def, fields: nextFields, updatedAt: now },
        fields: nextFields,
      };
    }, true);
  }

  async getById(id: string): Promise<AssetRecord | null> {
    const cleanId = bounded(id, "资产 ID", 120).trim().replace(/^asset:/iu, "");
    return this.withRuntime(async (runtime) => {
      const schema = await loadEidosSchema(runtime);
      const snap = await runtime.getSnapshot({}, eidosCtx());
      const types = await this.loadTypes(runtime, schema);
      const links = await this.loadLinks(runtime, schema);
      const all = await this.loadAllAssets(runtime, schema, snap.revision, types, links);
      const hit = all.find((a) => a.record.id === cleanId || a.rowId === cleanId);
      if (!hit) return null;
      return { ...hit.record, links: this.hydrateLinksFor(hit.record.id, all, links) };
    }, false);
  }

  async getByKey(key: string): Promise<AssetRecord | null> {
    const cleanKey = bounded(key, "资产标识", 300).trim().toLowerCase();
    return this.withRuntime(async (runtime) => {
      const schema = await loadEidosSchema(runtime);
      const snap = await runtime.getSnapshot({}, eidosCtx());
      const types = await this.loadTypes(runtime, schema);
      const links = await this.loadLinks(runtime, schema);
      const all = await this.loadAllAssets(runtime, schema, snap.revision, types, links);
      const hit = all.find((a) => a.record.key === cleanKey);
      if (!hit) return null;
      return { ...hit.record, links: this.hydrateLinksFor(hit.record.id, all, links) };
    }, false);
  }

  /** Supports both `get(id)` (new) and `get(type, id)` (legacy). */
  async get(typeOrId: string, id?: string): Promise<AssetRecord | null> {
    const target = id !== undefined ? id : typeOrId;
    const byId = await this.getById(target);
    if (byId) return byId;
    return this.getByKey(target);
  }

  async add(raw: AssetInput): Promise<AssetWriteResult> {
    const input = validateInput(raw);
    return this.withRuntime(async (runtime) => {
      const schema = await loadEidosSchema(runtime);
      const types = await this.loadTypes(runtime, schema);
      const { typeRow, registeredNewType } = await this.ensureTypeExists(runtime, schema, types, input.type);
      const canonicalType = typeRow.def.typeKey;
      validateKnownFieldHints(input.attributes, typeRow.def.fields);

      const snap = await runtime.getSnapshot({}, eidosCtx());
      const links = await this.loadLinks(runtime, schema);
      const all = await this.loadAllAssets(runtime, schema, snap.revision, types, links);

      const existingByKey = all.find((a) => a.record.key === input.key);
      if (existingByKey) {
        if (existingByKey.record.locator !== input.locator) {
          throw new Error(
            `稳定标识「${input.key}」已对应不同资源地址（${existingByKey.record.locator}）；请使用 asset_update 更新原记录（id=${existingByKey.record.id}）。`,
          );
        }
        return {
          status: "existing",
          record: { ...existingByKey.record, links: this.hydrateLinksFor(existingByKey.record.id, all, links) },
        };
      }

      const existingByLocator = all.find(
        (a) => a.record.type === canonicalType && a.record.locator === input.locator,
      );
      if (existingByLocator) {
        return {
          status: "existing",
          record: { ...existingByLocator.record, links: this.hydrateLinksFor(existingByLocator.record.id, all, links) },
        };
      }

      const assetId = generateUuidV7();
      const now = new Date().toISOString();
      const assetsTable = tableByName(schema, ASSETS_TABLE);
      const values = this.encodeAssetRowValues(schema, {
        id: assetId,
        name: input.name,
        key: input.key,
        type: canonicalType,
        locator: input.locator,
        content: input.content,
        aliases: input.aliases ?? [],
        tags: input.tags ?? [],
        attributes: input.attributes ?? {},
        source: input.source,
        observedAt: input.observedAt,
        lastCheckedAt: input.lastCheckedAt ?? null,
        checkResult: input.checkResult ?? null,
        updatedAt: now,
        updatedBy: input.updatedBy,
      });

      const { revision } = await runtime.getSnapshot({}, eidosCtx());
      await runtime.mutateRows(
        {
          tableId: assetsTable.id,
          expectedRevision: revision,
          changes: [{ kind: "create", clientKey: assetId, values }],
        },
        eidosCtx(),
      );

      if (input.projectKey) {
        const refreshedSnap = await runtime.getSnapshot({}, eidosCtx());
        const refreshedLinks = await this.loadLinks(runtime, schema);
        const refreshedAssets = await this.loadAllAssets(runtime, schema, refreshedSnap.revision, types, refreshedLinks);
        await this.upsertProjectLink(runtime, schema, refreshedAssets, refreshedLinks, assetId, input.projectKey);
      }

      const finalSnap = await runtime.getSnapshot({}, eidosCtx());
      const finalLinks = await this.loadLinks(runtime, schema);
      const finalAssets = await this.loadAllAssets(runtime, schema, finalSnap.revision, types, finalLinks);
      const created = finalAssets.find((a) => a.record.id === assetId);
      if (!created) throw new Error("资产已提交，但暂未取得读取回执；请按 key 查询，勿盲目重试");
      return {
        status: "created",
        record: { ...created.record, links: this.hydrateLinksFor(assetId, finalAssets, finalLinks) },
        ...(registeredNewType ? { registeredNewType: true } : {}),
      };
    }, true);
  }

  /**
   * Patches any asset by immutable `id` + `expectedRevision` (no `candidate` lock!).
   * Supports partial updates to type, name, locator, content, source, aliases, tags, open attributes,
   * project link, and objective check status (`lastCheckedAt`, `checkResult`).
   */
  async patch(request: AssetPatch): Promise<AssetRecord> {
    const targetId = bounded(request.id, "资产 ID", 120).trim().replace(/^asset:/iu, "");
    const p = request.patch;
    return this.withRuntime(async (runtime) => {
      const schema = await loadEidosSchema(runtime);
      const snap = await runtime.getSnapshot({}, eidosCtx());
      if (snap.revision !== request.expectedRevision) {
        throw new Error("资产版本已变化，请重新读取后再修改");
      }
      const types = await this.loadTypes(runtime, schema);
      const links = await this.loadLinks(runtime, schema);
      const all = await this.loadAllAssets(runtime, schema, snap.revision, types, links);
      const hit = all.find((a) => a.record.id === targetId || a.rowId === targetId);
      if (!hit) throw new Error("资产不存在");

      const old = hit.record;
      const nextRawType = p.type ?? old.type;
      const { typeRow } = await this.ensureTypeExists(runtime, schema, types, nextRawType);
      const nextType = typeRow.def.typeKey;

      const mergedAttributes =
        p.attributes !== undefined ? { ...(old.attributes ?? {}), ...p.attributes } : old.attributes;
      const validated = validateInput({
        type: nextType,
        key: old.key,
        name: p.name ?? old.name,
        locator: p.locator ?? old.locator,
        content: p.content ?? old.content,
        source: p.source ?? old.source,
        aliases: p.aliases !== undefined ? p.aliases : old.aliases,
        tags: p.tags !== undefined ? p.tags : old.tags,
        attributes: mergedAttributes,
        observedAt: old.observedAt,
        lastCheckedAt: p.lastCheckedAt !== undefined ? p.lastCheckedAt : old.lastCheckedAt,
        checkResult: p.checkResult !== undefined ? p.checkResult : old.checkResult,
        updatedBy: p.updatedBy ?? "agent",
        projectKey: p.projectKey,
      });
      validateKnownFieldHints(validated.attributes, typeRow.def.fields);

      const sameLocator = all.find(
        (a) => a.record.id !== old.id && a.record.type === nextType && a.record.locator === validated.locator,
      );
      if (sameLocator) {
        throw new Error(`资源地址「${validated.locator}」已由其他资产登记（id=${sameLocator.record.id}），不可重复维护`);
      }

      const now = new Date().toISOString();
      const assetsTable = tableByName(schema, ASSETS_TABLE);
      const values = this.encodeAssetRowValues(schema, {
        id: old.id,
        name: validated.name,
        key: old.key,
        type: nextType,
        locator: validated.locator,
        content: validated.content,
        aliases: validated.aliases ?? [],
        tags: validated.tags ?? [],
        attributes: validated.attributes ?? {},
        source: validated.source,
        observedAt: old.observedAt,
        lastCheckedAt: validated.lastCheckedAt ?? null,
        checkResult: validated.checkResult ?? null,
        updatedAt: now,
        updatedBy: validated.updatedBy,
      });

      const curRev = (await runtime.getSnapshot({}, eidosCtx())).revision;
      await runtime.mutateRows(
        {
          tableId: assetsTable.id,
          expectedRevision: curRev,
          changes: [{ kind: "update", rowId: hit.rowId, values }],
        },
        eidosCtx(),
      );

      if (validated.projectKey) {
        const refreshedSnap = await runtime.getSnapshot({}, eidosCtx());
        const refreshedLinks = await this.loadLinks(runtime, schema);
        const refreshedAssets = await this.loadAllAssets(runtime, schema, refreshedSnap.revision, types, refreshedLinks);
        await this.upsertProjectLink(runtime, schema, refreshedAssets, refreshedLinks, old.id, validated.projectKey);
      }

      const finalSnap = await runtime.getSnapshot({}, eidosCtx());
      const finalLinks = await this.loadLinks(runtime, schema);
      const finalAssets = await this.loadAllAssets(runtime, schema, finalSnap.revision, types, finalLinks);
      const updated = finalAssets.find((a) => a.record.id === old.id);
      if (!updated) throw new Error("资产已提交，但暂未取得读取回执");
      return { ...updated.record, links: this.hydrateLinksFor(old.id, finalAssets, finalLinks) };
    }, true);
  }

  /** Transition alias kept for existing IPC/HostBridge callers; delegates directly to `patch`. */
  async patchCandidate(request: AssetPatch): Promise<AssetRecord> {
    return this.patch(request);
  }

  async update(request: {
    readonly type?: AssetType;
    readonly id: string;
    readonly expectedRevision: string;
    readonly data: AssetInput;
  }): Promise<AssetRecord> {
    return this.patch({
      type: request.type ?? request.data.type,
      id: request.id,
      expectedRevision: request.expectedRevision,
      patch: {
        type: request.data.type,
        name: request.data.name,
        locator: request.data.locator,
        content: request.data.content,
        source: request.data.source,
        aliases: request.data.aliases,
        tags: request.data.tags,
        attributes: request.data.attributes,
        projectKey: request.data.projectKey,
        lastCheckedAt: request.data.lastCheckedAt,
        checkResult: request.data.checkResult,
        updatedBy: request.data.updatedBy ?? "user",
      },
    });
  }

  async remove(input: { readonly id: string; readonly expectedRevision?: string }): Promise<boolean> {
    const targetId = bounded(input.id, "资产 ID", 120).trim().replace(/^asset:/iu, "");
    return this.withRuntime(async (runtime) => {
      const schema = await loadEidosSchema(runtime);
      const snap = await runtime.getSnapshot({}, eidosCtx());
      if (input.expectedRevision && snap.revision !== input.expectedRevision) {
        throw new Error("资产版本已变化，请重新读取后再删除");
      }
      const types = await this.loadTypes(runtime, schema);
      const links = await this.loadLinks(runtime, schema);
      const all = await this.loadAllAssets(runtime, schema, snap.revision, types, links);
      const hit = all.find((a) => a.record.id === targetId || a.rowId === targetId);
      if (!hit) return false;

      // Cascade delete any intra-asset links referencing this asset.
      const relatedLinks = links.filter(
        (l) => l.link.fromAssetId === hit.record.id || l.link.toAssetId === hit.record.id,
      );
      if (relatedLinks.length > 0) {
        const linksTable = tableByName(schema, ASSET_LINKS_TABLE);
        const { revision } = await runtime.getSnapshot({}, eidosCtx());
        await runtime.mutateRows(
          {
            tableId: linksTable.id,
            expectedRevision: revision,
            changes: relatedLinks.map((l) => ({ kind: "delete", rowId: l.rowId })),
          },
          eidosCtx(),
        );
      }

      const assetsTable = tableByName(schema, ASSETS_TABLE);
      const { revision } = await runtime.getSnapshot({}, eidosCtx());
      await runtime.mutateRows(
        {
          tableId: assetsTable.id,
          expectedRevision: revision,
          changes: [{ kind: "delete", rowId: hit.rowId }],
        },
        eidosCtx(),
      );
      return true;
    }, true);
  }

  /** Creates or returns an intra-Asset link (strictly asset -> asset; cross-module links belong in owning domains). */
  async link(input: {
    readonly fromAssetId: string;
    readonly toAssetId: string;
    readonly relation: string;
    readonly note?: string;
  }): Promise<AssetLinkRecord> {
    const fromId = bounded(input.fromAssetId, "来源资产 ID", 120).trim().replace(/^asset:/iu, "");
    const toId = bounded(input.toAssetId, "目标资产 ID", 120).trim().replace(/^asset:/iu, "");
    if (fromId === toId) throw new Error("资产不能关联自身");
    const relation = normalizeRelationKey(input.relation);
    const note = input.note ? bounded(input.note, "关联备注", 500, true).trim() : "";
    if (note) assertNoPlaintextSecretInText(note, "关联备注");

    return this.withRuntime(async (runtime) => {
      const schema = await loadEidosSchema(runtime);
      const snap = await runtime.getSnapshot({}, eidosCtx());
      const types = await this.loadTypes(runtime, schema);
      const links = await this.loadLinks(runtime, schema);
      const all = await this.loadAllAssets(runtime, schema, snap.revision, types, links);

      const fromAsset = all.find((a) => a.record.id === fromId);
      const toAsset = all.find((a) => a.record.id === toId);
      if (!fromAsset) throw new Error(`来源资产不存在（${fromId}）`);
      if (!toAsset) throw new Error(`目标资产不存在（${toId}）`);

      const existing = links.find(
        (l) => l.link.fromAssetId === fromId && l.link.toAssetId === toId && l.link.relation === relation,
      );
      if (existing) return existing.link;

      const linkId = generateUuidV7();
      const now = new Date().toISOString();
      const linksTable = tableByName(schema, ASSET_LINKS_TABLE);
      const cols: Record<LinkColumnName, string> = {
        LinkId: linkId,
        FromAssetId: fromId,
        ToAssetId: toId,
        Relation: relation,
        Note: note,
        CreatedAt: now,
      };
      const values: Record<string, LogicalValue> = {};
      for (const col of LINK_FIELDS) values[fieldByName(schema, linksTable, col).id] = cols[col];
      await runtime.mutateRows(
        {
          tableId: linksTable.id,
          expectedRevision: snap.revision,
          changes: [{ kind: "create", clientKey: `link-${linkId}`, values }],
        },
        eidosCtx(),
      );
      return { id: linkId, fromAssetId: fromId, toAssetId: toId, relation, ...(note ? { note } : {}), createdAt: now };
    }, true);
  }

  async unlink(input: {
    readonly linkId?: string;
    readonly fromAssetId?: string;
    readonly toAssetId?: string;
    readonly relation?: string;
  }): Promise<boolean> {
    return this.withRuntime(async (runtime) => {
      const schema = await loadEidosSchema(runtime);
      const snap = await runtime.getSnapshot({}, eidosCtx());
      const links = await this.loadLinks(runtime, schema);
      const id = input.linkId?.trim();
      const from = input.fromAssetId?.trim().replace(/^asset:/iu, "").trim();
      const to = input.toAssetId?.trim().replace(/^asset:/iu, "").trim();
      const rel = input.relation?.trim() ? normalizeRelationKey(input.relation) : undefined;
      if (id ? input.fromAssetId !== undefined || input.toAssetId !== undefined || input.relation !== undefined
        : input.linkId !== undefined || !from || !to || !rel) {
        throw new Error("请单独提供关联 ID，或同时提供来源、目标和关系类型。未删除任何关联。");
      }
      const matches = links.filter(({ link, rowId }) => id
        ? link.id === id || rowId === id
        : link.fromAssetId === from && link.toAssetId === to && link.relation === rel);
      if (matches.length > 1) throw new Error("匹配多条关联，请核实唯一关联 ID 后重试。未删除任何关联。");
      if (matches.length === 0) return false;
      const linksTable = tableByName(schema, ASSET_LINKS_TABLE);
      await runtime.mutateRows(
        {
          tableId: linksTable.id,
          expectedRevision: snap.revision,
          changes: matches.map((m) => ({ kind: "delete", rowId: m.rowId })),
        },
        eidosCtx(),
      );
      return true;
    }, true);
  }

  async listLinks(assetId: string): Promise<readonly AssetLinkRecord[]> {
    const cleanId = bounded(assetId, "资产 ID", 120).trim().replace(/^asset:/iu, "");
    return this.withRuntime(async (runtime) => {
      const schema = await loadEidosSchema(runtime);
      const links = await this.loadLinks(runtime, schema);
      return links
        .filter((l) => l.link.fromAssetId === cleanId || l.link.toAssetId === cleanId)
        .map((l) => l.link);
    }, false);
  }

  async upgradeSchema(): Promise<boolean> {
    return this.withRuntime(
      async (runtime) => (await runtime.validate({ level: "full", diagnosticsLimit: 30 }, eidosCtx())).valid,
      true,
      false,
    );
  }

  async validate(): Promise<boolean> {
    return this.withRuntime(
      async (runtime) => (await runtime.validate({ level: "full", diagnosticsLimit: 30 }, eidosCtx())).valid,
      false,
    );
  }
}
