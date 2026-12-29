import { randomBytes, randomUUID } from "node:crypto";
import { chmod, copyFile, rename, rm } from "node:fs/promises";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import {
  Runtime,
  cancellationPortFromSignal,
  type FieldDescriptor,
  type LogicalValue,
  type RuntimeClient,
  type SchemaChange,
  type TableDescriptor,
} from "@eidos.space/eidos-file";
import { NodeSqliteConnectionPort } from "@eidos.space/eidos-file/node-sqlite";
import type {
  AssetCheckResult,
  AssetFieldDefinition,
  AssetFieldKind,
  AssetLocatorKind,
  AssetTypeDefinition,
  AssetValue,
} from "../../host-sdk/src/assetContract";

export const ASSET_SCHEMA_VERSION = 2;

export const ASSETS_TABLE = "assets";
export const ASSET_TYPES_TABLE = "asset_types";
export const ASSET_LINKS_TABLE = "asset_links";

export const ASSET_FIELDS = [
  "AssetId",
  "Name",
  "Key",
  "TypeKey",
  "Locator",
  "Content",
  "AliasesJson",
  "TagsJson",
  "AttributesJson",
  "Source",
  "ObservedAt",
  "LastCheckedAt",
  "CheckResult",
  "UpdatedAt",
  "UpdatedBy",
] as const;
export type AssetColumnName = (typeof ASSET_FIELDS)[number];

export const TYPE_FIELDS = [
  "TypeKey",
  "Label",
  "Description",
  "AliasesJson",
  "LocatorKind",
  "FieldsJson",
  "Builtin",
  "MergedInto",
  "SchemaVersion",
  "CreatedAt",
  "UpdatedAt",
] as const;
export type TypeColumnName = (typeof TYPE_FIELDS)[number];

export const LINK_FIELDS = [
  "LinkId",
  "FromAssetId",
  "ToAssetId",
  "Relation",
  "Note",
  "CreatedAt",
] as const;
export type LinkColumnName = (typeof LINK_FIELDS)[number];

export interface BuiltinTypeSeed {
  readonly typeKey: string;
  readonly label: string;
  readonly description: string;
  readonly aliases: readonly string[];
  readonly locatorKind: AssetLocatorKind;
  readonly fields: readonly AssetFieldDefinition[];
}

export const BUILTIN_TYPE_SEEDS: readonly BuiltinTypeSeed[] = [
  {
    typeKey: "project",
    label: "项目实体",
    description: "独立项目、产品或业务线实体",
    aliases: ["projects", "product", "products", "项目", "产品"],
    locatorKind: "any",
    fields: [],
  },
  {
    typeKey: "domain",
    label: "域名",
    description: "注册域名与 DNS 主机名",
    aliases: ["domains", "域名"],
    locatorKind: "domain",
    fields: [
      { key: "registrar", kind: "text" },
      { key: "expires_on", kind: "date" },
      { key: "renewal_cost", kind: "number" },
      { key: "currency", kind: "text" },
    ],
  },
  {
    typeKey: "website",
    label: "网站",
    description: "公开或内部 Web 站点与落地页",
    aliases: ["websites", "site", "sites", "网站", "站点"],
    locatorKind: "url",
    fields: [
      { key: "deployment_url", kind: "url" },
      { key: "analytics_id", kind: "text" },
      { key: "search_console_id", kind: "text" },
    ],
  },
  {
    typeKey: "app",
    label: "应用",
    description: "桌面、移动端或轻应用",
    aliases: ["apps", "ios", "macos", "应用"],
    locatorKind: "identifier",
    fields: [
      { key: "bundle_id", kind: "text" },
      { key: "store_id", kind: "text" },
      { key: "store_url", kind: "url" },
      { key: "platform", kind: "text" },
    ],
  },
  {
    typeKey: "repository",
    label: "代码仓库",
    description: "Git 源码仓库或本地代码工程",
    aliases: ["repositories", "repo", "repos", "仓库", "源码", "代码"],
    locatorKind: "any",
    fields: [
      { key: "remote_url", kind: "url" },
      { key: "license", kind: "text" },
    ],
  },
  {
    typeKey: "file",
    label: "文件 / 配置",
    description: "本地文件、规则脚本、配置或文档资产",
    aliases: ["files", "config", "document", "doc", "文件", "配置", "文档"],
    locatorKind: "path",
    fields: [
      { key: "format", kind: "text" },
      { key: "version", kind: "text" },
    ],
  },
  {
    typeKey: "data",
    label: "数据资源",
    description: "数据库、数据集、导出文件或账本",
    aliases: ["database", "dataset", "数据库", "数据", "账本"],
    locatorKind: "any",
    fields: [],
  },
  {
    typeKey: "infrastructure",
    label: "基础设施 / 设备",
    description: "服务器、VPS、路由器、代理节点、云资源或硬件设备",
    aliases: ["server", "vps", "device", "hardware", "服务器", "基础设施", "设备"],
    locatorKind: "any",
    fields: [],
  },
  {
    typeKey: "service",
    label: "服务 / 接口",
    description: "第三方 SaaS、API 服务、托管平台或内部服务",
    aliases: ["services", "api", "saas", "服务"],
    locatorKind: "any",
    fields: [
      { key: "provider", kind: "text" },
      { key: "access_method", kind: "text" },
    ],
  },
  {
    typeKey: "channel",
    label: "渠道账号",
    description: "邮箱、社媒、发布渠道或外部身份账号",
    aliases: ["channels", "account", "渠道", "账号"],
    locatorKind: "identifier",
    fields: [],
  },
  {
    typeKey: "resource",
    label: "通用资源",
    description: "通用兜底资产类型，可容纳任意未归类的具体个人资源",
    aliases: ["resources", "generic", "other", "资源", "通用"],
    locatorKind: "any",
    fields: [],
  },
];

export const V1_ASSET_TABLES = [
  "project",
  "domain",
  "website",
  "app",
  "repository",
  "file",
  "data",
  "infrastructure",
  "service",
  "channel",
] as const;

export const eidosEnv = {
  clock: { nowInstant: () => new Date().toISOString(), nowMilliseconds: () => Date.now() },
  entropy: { randomBytes: (length: number) => randomBytes(length) },
};
export const eidosCtx = () => ({ requestId: randomUUID(), deadlineMilliseconds: 20_000 });
export const eidosFactory = () => ({ cancellation: cancellationPortFromSignal(), deadlineMilliseconds: 20_000 });

export interface EidosSchema {
  readonly tables: readonly TableDescriptor[];
  readonly fields: readonly FieldDescriptor[];
}

export async function openEidosRuntime(path: string, create: boolean, readOnly: boolean): Promise<RuntimeClient> {
  const conn = new NodeSqliteConnectionPort(new DatabaseSync(path, { readOnly }), { readOnly });
  try {
    const binding = create
      ? await Runtime.create(conn, eidosEnv, { title: "Jinn personal assets v2" }, eidosFactory())
      : await Runtime.open(conn, eidosEnv, readOnly ? "read" : "readwrite", eidosFactory());
    await binding.service.negotiate({ protocol: "eidos-runtime", versions: ["1.0"] }, eidosCtx());
    return binding.service;
  } catch (error) {
    conn.close();
    throw error;
  }
}

export async function loadEidosSchema(runtime: RuntimeClient): Promise<EidosSchema> {
  const snap = await runtime.getSnapshot({}, eidosCtx());
  const tables: TableDescriptor[] = [];
  const fields: FieldDescriptor[] = [];
  let cursor: string | undefined;
  do {
    const page = await runtime.getSchemaPage(
      { revision: snap.revision, limit: 200, ...(cursor ? { cursor } : {}) },
      eidosCtx(),
    );
    if (page.revision !== snap.revision || page.fileId !== snap.fileId) {
      throw new Error("资产结构发生变化，请重试");
    }
    for (const obj of page.objects) {
      if (obj.object === "table") tables.push(obj);
      if (obj.object === "field") fields.push(obj);
    }
    cursor = page.nextCursor ?? undefined;
  } while (cursor);
  return { tables, fields };
}

export async function mutateEidosSchema(runtime: RuntimeClient, change: SchemaChange): Promise<void> {
  const { revision } = await runtime.getSnapshot({}, eidosCtx());
  const plan = await runtime.preflightSchema({ change, expectedRevision: revision }, eidosCtx());
  if (plan.classification === "forbidden" || plan.classification === "explicit-lossy") {
    throw new Error("资产结构不兼容: " + JSON.stringify(plan.warnings));
  }
  await runtime.mutateSchema(
    { planToken: plan.planToken, expectedRevision: revision, actionsHash: plan.actionsHash },
    eidosCtx(),
  );
}

export function isV2Schema(schema: EidosSchema): boolean {
  const names = new Set(schema.tables.map((t) => t.name));
  return names.has(ASSETS_TABLE) && names.has(ASSET_TYPES_TABLE) && names.has(ASSET_LINKS_TABLE);
}

export function isV1Schema(schema: EidosSchema): boolean {
  const names = new Set(schema.tables.map((t) => t.name));
  return !names.has(ASSETS_TABLE) && V1_ASSET_TABLES.some((t) => names.has(t));
}

export function generateUuidV7(nowMs = Date.now()): string {
  const bytes = randomBytes(16);
  const ts = BigInt(nowMs);
  bytes[0] = Number((ts >> 40n) & 0xffn);
  bytes[1] = Number((ts >> 32n) & 0xffn);
  bytes[2] = Number((ts >> 24n) & 0xffn);
  bytes[3] = Number((ts >> 16n) & 0xffn);
  bytes[4] = Number((ts >> 8n) & 0xffn);
  bytes[5] = Number(ts & 0xffn);
  bytes[6] = ((bytes[6] ?? 0) & 0x0f) | 0x70;
  bytes[8] = ((bytes[8] ?? 0) & 0x3f) | 0x80;
  const hex = bytes.toString("hex");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`;
}

export function tableByName(schema: EidosSchema, name: string): TableDescriptor {
  const found = schema.tables.find((t) => t.name === name);
  if (!found) throw new Error(`缺少资产表 ${name}`);
  return found;
}

export function fieldByName(schema: EidosSchema, table: TableDescriptor, name: string): FieldDescriptor {
  const found = schema.fields.find((f) => f.tableId === table.id && f.name === name);
  if (!found) throw new Error(`缺少资产字段 ${table.name}.${name}`);
  return found;
}

/** Creates the 3-table Eidos v2 schema and seeds built-in asset types. */
export async function createV2Schema(
  runtime: RuntimeClient,
  extraFieldsByType?: ReadonlyMap<string, readonly AssetFieldDefinition[]>,
): Promise<void> {
  await mutateEidosSchema(runtime, {
    kind: "create-table",
    clientKey: ASSETS_TABLE,
    name: ASSETS_TABLE,
    position: "0",
    fields: ASSET_FIELDS.map((name, idx) => ({
      clientKey: name,
      name,
      kind: "text",
      position: String(idx),
      nullable: true,
    })),
    labelFieldClientKey: "Name",
  });
  await mutateEidosSchema(runtime, {
    kind: "create-table",
    clientKey: ASSET_TYPES_TABLE,
    name: ASSET_TYPES_TABLE,
    position: "1",
    fields: TYPE_FIELDS.map((name, idx) => ({
      clientKey: name,
      name,
      kind: "text",
      position: String(idx),
      nullable: true,
    })),
    labelFieldClientKey: "Label",
  });
  await mutateEidosSchema(runtime, {
    kind: "create-table",
    clientKey: ASSET_LINKS_TABLE,
    name: ASSET_LINKS_TABLE,
    position: "2",
    fields: LINK_FIELDS.map((name, idx) => ({
      clientKey: name,
      name,
      kind: "text",
      position: String(idx),
      nullable: true,
    })),
    labelFieldClientKey: "Relation",
  });

  const schema = await loadEidosSchema(runtime);
  const typesTable = tableByName(schema, ASSET_TYPES_TABLE);
  const now = new Date().toISOString();
  const changes = BUILTIN_TYPE_SEEDS.map((seed) => {
    const mergedFields = mergeFieldDefs(seed.fields, extraFieldsByType?.get(seed.typeKey) ?? []);
    const values: Record<string, LogicalValue> = {};
    const cols: Record<TypeColumnName, string> = {
      TypeKey: seed.typeKey,
      Label: seed.label,
      Description: seed.description,
      AliasesJson: JSON.stringify(seed.aliases),
      LocatorKind: seed.locatorKind,
      FieldsJson: JSON.stringify(mergedFields),
      Builtin: "true",
      MergedInto: "",
      SchemaVersion: String(ASSET_SCHEMA_VERSION),
      CreatedAt: now,
      UpdatedAt: now,
    };
    for (const col of TYPE_FIELDS) {
      values[fieldByName(schema, typesTable, col).id] = cols[col];
    }
    return { kind: "create" as const, clientKey: `type-${seed.typeKey}`, values };
  });

  const { revision } = await runtime.getSnapshot({}, eidosCtx());
  await runtime.mutateRows({ tableId: typesTable.id, expectedRevision: revision, changes }, eidosCtx());
}

export function mergeFieldDefs(
  base: readonly AssetFieldDefinition[],
  extra: readonly AssetFieldDefinition[],
): readonly AssetFieldDefinition[] {
  const byKey = new Map<string, AssetFieldDefinition>();
  for (const def of base) byKey.set(def.key, def);
  for (const def of extra) {
    if (!byKey.has(def.key)) byKey.set(def.key, def);
  }
  return Array.from(byKey.values());
}

const VALID_FIELD_KINDS = new Set<string>(["text", "number", "checkbox", "date", "url"]);
function isAssetFieldKind(value: string): value is AssetFieldKind {
  return VALID_FIELD_KINDS.has(value);
}

interface V1MigratedRow {
  readonly id: string;
  readonly type: string;
  readonly name: string;
  readonly key: string;
  readonly locator: string;
  readonly content: string;
  readonly source: string;
  readonly observedAt: string;
  readonly checkResult: AssetCheckResult | null;
  readonly lastCheckedAt: string | null;
  readonly aliases: readonly string[];
  readonly tags: readonly string[];
  readonly attributes: Readonly<Record<string, AssetValue>>;
  readonly projectId?: string;
}

/**
 * Losslessly migrates a v1 10-table `inventory.eidos` into v2 3-table format:
 *   1. Backs up original file to `inventory-before-v2-<ts>.eidos` (`0o600`).
 *   2. Reads every v1 row preserving its exact UUIDv7 `_id`, attributes, aliases, tags, and `Project` links.
 *   3. Builds a brand-new v2 file in a temp path, validates full Eidos integrity + row/ID/link parity.
 *   4. Atomically replaces `filePath`; any failure leaves the original v1 file untouched.
 */
export async function migrateV1FileToV2(filePath: string): Promise<{
  readonly backupPath: string;
  readonly migratedRecords: number;
  readonly migratedLinks: number;
}> {
  const dir = dirname(filePath);
  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  const backupPath = join(dir, `inventory-before-v2-${stamp}-${randomUUID().slice(0, 8)}.eidos`);
  await copyFile(filePath, backupPath);
  await chmod(backupPath, 0o600).catch(() => undefined);

  const v1Rows: V1MigratedRow[] = [];
  const customFieldsByType = new Map<string, AssetFieldDefinition[]>();

  let v1Runtime: RuntimeClient | undefined;
  try {
    v1Runtime = await openEidosRuntime(filePath, false, true);
    const v1Schema = await loadEidosSchema(v1Runtime);
    for (const typeName of V1_ASSET_TABLES) {
      const table = v1Schema.tables.find((t) => t.name === typeName);
      if (!table) continue;
      const tableFields = v1Schema.fields.filter((f) => f.tableId === table.id);
      const findField = (name: string) => tableFields.find((f) => f.name === name);
      const coreNames = ["Name", "Key", "Locator", "Content", "Source", "Verification", "ObservedAt"] as const;
      const coreIds = coreNames.map((n) => findField(n)?.id).filter((id): id is string => Boolean(id));
      if (coreIds.length !== coreNames.length) continue;

      const projectField = findField("Project");
      const aliasesField = findField("Aliases");
      const tagsField = findField("Tags");
      const attrFields = tableFields
        .filter((f) => f.systemRole === null && f.name.startsWith("attr_") && isAssetFieldKind(f.kind))
        .sort((a, b) => a.name.localeCompare(b.name));

      if (attrFields.length > 0) {
        customFieldsByType.set(
          typeName,
          attrFields.map((f) => ({ key: f.name.slice(5), kind: f.kind as AssetFieldKind })),
        );
      }

      const projFields = [
        ...coreIds,
        ...(projectField ? [projectField.id] : []),
        ...(aliasesField ? [aliasesField.id] : []),
        ...(tagsField ? [tagsField.id] : []),
        ...attrFields.map((f) => f.id),
      ];
      const projectColIdx = projectField ? coreIds.length : -1;
      const aliasesColIdx = aliasesField ? coreIds.length + (projectField ? 1 : 0) : -1;
      const tagsColIdx = tagsField ? coreIds.length + (projectField ? 1 : 0) + (aliasesField ? 1 : 0) : -1;
      const attrStartIdx =
        coreIds.length + (projectField ? 1 : 0) + (aliasesField ? 1 : 0) + (tagsField ? 1 : 0);

      let cursor: string | undefined;
      do {
        const page = await v1Runtime.queryRows(
          {
            tableId: table.id,
            query: {},
            projection: {
              fields: projFields,
              resolveRelations: projectField ? [projectField.id] : [],
            },
            limit: 100,
            ...(cursor ? { cursor } : {}),
          },
          eidosCtx(),
        );
        for (const row of page.rows) {
          const [name, key, locator, content, source, verification, observedAt] = row.values;
          const relItem =
            projectColIdx >= 0
              ? row.resolvedRelations?.find((x) => x.column === projectColIdx)?.items[0]
              : undefined;
          const rawAliases = aliasesColIdx >= 0 ? row.values[aliasesColIdx] : null;
          const rawTags = tagsColIdx >= 0 ? row.values[tagsColIdx] : null;
          const aliases =
            typeof rawAliases === "string" ? rawAliases.split("\n").map((s) => s.trim()).filter(Boolean) : [];
          const tags =
            typeof rawTags === "string" ? rawTags.split("\n").map((s) => s.trim()).filter(Boolean) : [];
          const attributes: Record<string, AssetValue> = {};
          for (let i = 0; i < attrFields.length; i += 1) {
            const val = row.values[attrStartIdx + i];
            if (val === null || typeof val === "string" || typeof val === "number" || typeof val === "boolean") {
              if (val !== null) attributes[attrFields[i]!.name.slice(5)] = val;
            }
          }
          const verified = verification === "confirmed" || verification === "observed";
          const obsIso = typeof observedAt === "string" && observedAt ? observedAt : new Date().toISOString();
          v1Rows.push({
            id: row.id,
            type: typeName,
            name: typeof name === "string" ? name : "",
            key: typeof key === "string" ? key : `asset-${row.id}`,
            locator: typeof locator === "string" ? locator : "",
            content: typeof content === "string" ? content : "",
            source: typeof source === "string" ? source : "migrated:v1",
            observedAt: obsIso,
            checkResult: verified ? "ok" : null,
            lastCheckedAt: verified ? obsIso : null,
            aliases,
            tags,
            attributes,
            ...(relItem?.id ? { projectId: relItem.id } : {}),
          });
        }
        cursor = page.nextCursor ?? undefined;
      } while (cursor);
    }
  } finally {
    if (v1Runtime) await v1Runtime.close(eidosCtx()).catch(() => undefined);
  }

  const tempPath = join(dir, `.migrate-v2-${randomUUID()}.eidos`);
  let v2Runtime: RuntimeClient | undefined;
  try {
    v2Runtime = await openEidosRuntime(tempPath, true, false);
    await chmod(tempPath, 0o600);
    await createV2Schema(v2Runtime, customFieldsByType);

    const v2Schema = await loadEidosSchema(v2Runtime);
    const assetsTable = tableByName(v2Schema, ASSETS_TABLE);
    const linksTable = tableByName(v2Schema, ASSET_LINKS_TABLE);
    const now = new Date().toISOString();

    // Insert all migrated assets in bounded batches, preserving exact original UUIDv7 `id` in `AssetId`.
    const BATCH = 50;
    for (let i = 0; i < v1Rows.length; i += BATCH) {
      const slice = v1Rows.slice(i, i + BATCH);
      const { revision } = await v2Runtime.getSnapshot({}, eidosCtx());
      await v2Runtime.mutateRows(
        {
          tableId: assetsTable.id,
          expectedRevision: revision,
          changes: slice.map((row) => {
            const cols: Record<AssetColumnName, string> = {
              AssetId: row.id,
              Name: row.name,
              Key: row.key,
              TypeKey: row.type,
              Locator: row.locator,
              Content: row.content,
              AliasesJson: JSON.stringify(row.aliases),
              TagsJson: JSON.stringify(row.tags),
              AttributesJson: JSON.stringify(row.attributes),
              Source: row.source,
              ObservedAt: row.observedAt,
              LastCheckedAt: row.lastCheckedAt ?? "",
              CheckResult: row.checkResult ?? "",
              UpdatedAt: row.observedAt || now,
              UpdatedBy: "system",
            };
            const values: Record<string, LogicalValue> = {};
            for (const col of ASSET_FIELDS) {
              values[fieldByName(v2Schema, assetsTable, col).id] = cols[col];
            }
            return { kind: "create" as const, clientKey: `mig-${row.id}`, values };
          }),
        },
        eidosCtx(),
      );
    }

    // Migrate v1 Project relations into intra-Asset `asset_links` (`belongs_to`).
    const allAssetIds = new Set(v1Rows.map((r) => r.id));
    const linkRows = v1Rows.filter((r) => r.projectId && allAssetIds.has(r.projectId));
    for (let i = 0; i < linkRows.length; i += BATCH) {
      const slice = linkRows.slice(i, i + BATCH);
      const { revision } = await v2Runtime.getSnapshot({}, eidosCtx());
      await v2Runtime.mutateRows(
        {
          tableId: linksTable.id,
          expectedRevision: revision,
          changes: slice.map((row) => {
            const linkId = generateUuidV7();
            const cols: Record<LinkColumnName, string> = {
              LinkId: linkId,
              FromAssetId: row.id,
              ToAssetId: row.projectId!,
              Relation: "belongs_to",
              Note: "",
              CreatedAt: row.observedAt || now,
            };
            const values: Record<string, LogicalValue> = {};
            for (const col of LINK_FIELDS) {
              values[fieldByName(v2Schema, linksTable, col).id] = cols[col];
            }
            return { kind: "create" as const, clientKey: `link-${linkId}`, values };
          }),
        },
        eidosCtx(),
      );
    }

    // Integrity check: Eidos full validation + exact row count parity before swapping!
    const report = await v2Runtime.validate({ level: "full", diagnosticsLimit: 30 }, eidosCtx());
    if (!report.valid) {
      throw new Error(`资产库 v2 迁移完整性校验失败: ${JSON.stringify(report.diagnostics.slice(0, 5))}`);
    }
    const countRes = await v2Runtime.aggregate(
      { tableId: assetsTable.id, items: [{ key: "total", op: "count-all" }] },
      eidosCtx(),
    );
    const migratedCount = Number(countRes.results[0] && "value" in countRes.results[0] ? countRes.results[0].value : -1);
    if (migratedCount !== v1Rows.length) {
      throw new Error(`资产库 v2 迁移记录数不一致：原 ${v1Rows.length} 条，迁移后 ${migratedCount} 条`);
    }

    await v2Runtime.close(eidosCtx());
    v2Runtime = undefined;

    await rename(tempPath, filePath);
    await chmod(filePath, 0o600).catch(() => undefined);
    return { backupPath, migratedRecords: v1Rows.length, migratedLinks: linkRows.length };
  } catch (error) {
    if (v2Runtime) await v2Runtime.close(eidosCtx()).catch(() => undefined);
    await rm(tempPath, { force: true }).catch(() => undefined);
    throw error;
  }
}

export function parseTypeDefinitionRow(row: {
  readonly id: string;
  readonly values: readonly LogicalValue[];
}): { readonly rowId: string; readonly schemaVersion: number; readonly def: AssetTypeDefinition } {
  const [
    typeKey,
    label,
    description,
    aliasesJson,
    locatorKind,
    fieldsJson,
    builtin,
    mergedInto,
    schemaVersionRaw,
    createdAt,
    updatedAt,
  ] = row.values;
  const schemaVersion = Number(schemaVersionRaw ?? ASSET_SCHEMA_VERSION);
  if (Number.isFinite(schemaVersion) && schemaVersion > ASSET_SCHEMA_VERSION) {
    throw new Error(
      `资产库版本（v${schemaVersion}）高于当前应用支持的版本（v${ASSET_SCHEMA_VERSION}），已拒绝打开以避免数据损坏；请升级 Jinn 后重试。`,
    );
  }
  const parseList = <T>(raw: LogicalValue | undefined, fallback: T): T => {
    if (typeof raw !== "string" || !raw.trim()) return fallback;
    try {
      return JSON.parse(raw) as T;
    } catch {
      return fallback;
    }
  };
  const validLocator = (v: unknown): AssetLocatorKind =>
    v === "url" || v === "path" || v === "domain" || v === "identifier" || v === "any" ? v : "any";

  return {
    rowId: row.id,
    schemaVersion: Number.isFinite(schemaVersion) ? schemaVersion : ASSET_SCHEMA_VERSION,
    def: {
      typeKey: typeof typeKey === "string" ? typeKey : "resource",
      label: typeof label === "string" && label.trim() ? label : String(typeKey ?? "resource"),
      description: typeof description === "string" ? description : "",
      aliases: parseList<string[]>(aliasesJson, []),
      locatorKind: validLocator(locatorKind),
      fields: parseList<AssetFieldDefinition[]>(fieldsJson, []),
      builtin: builtin === "true",
      mergedInto: typeof mergedInto === "string" && mergedInto.trim() ? mergedInto.trim() : null,
      createdAt: typeof createdAt === "string" && createdAt ? createdAt : new Date().toISOString(),
      updatedAt: typeof updatedAt === "string" && updatedAt ? updatedAt : new Date().toISOString(),
    },
  };
}
