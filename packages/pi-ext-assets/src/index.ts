import { defineTool, type ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { getToolHostBridge, wrapUntrustedExternalData, overTextBudget, headOf, utf8Bytes } from "../../host-sdk/src/index";
import type {
  AssetCheckResult,
  AssetDiscovery,
  AssetInput,
  AssetPatch,
  AssetRecord,
  AssetSchema,
  AssetType,
} from "../../host-sdk/src/assetContract";

const openType = Type.String({
  description:
    "Asset type key (built-in defaults: project, domain, website, app, repository, file, data, infrastructure, service, channel, resource; or any custom ASCII key like config_profile, hardware_device, runbook — new types register automatically).",
});
const value = Type.Union([Type.String(), Type.Number(), Type.Boolean(), Type.Null()]);
const attributes = Type.Record(Type.String(), value);
const checkResultSchema = Type.Union([
  Type.Literal("ok"),
  Type.Literal("unreachable"),
  Type.Literal("stale"),
  Type.Literal("unknown"),
]);
const namespace = {
  name: "assets",
  aliases: ["资产", "资源", "台账", "成果", "登记", "项目", "域名", "配置", "设备", "APP", "asset"],
  description:
    "个人资产台账（用户与 Agent 共同拥有、依赖或产出的真实可用资源与成果：项目、仓库、网站、域名、APP、设备、配置、服务及其关联；不存文档正文）",
};

function summarize(record: AssetRecord) {
  const { id, ref, type, name, key, locator, checkResult, lastCheckedAt, projectId, projectName, content, updatedAt } = record;
  const locatorPreview = headOf(locator, 600);
  return {
    id,
    ref,
    type,
    name: headOf(name, 500),
    key,
    ...(checkResult ? { checkResult } : {}),
    ...(lastCheckedAt ? { lastCheckedAt } : {}),
    ...(projectId ? { projectId } : {}),
    ...(projectName ? { projectName: headOf(projectName, 300) } : {}),
    ...(locatorPreview === locator ? { locator } : { locatorPreview, locatorTruncated: true }),
    contentPreview: headOf(content, 240),
    updatedAt,
  };
}

const NO_MATCH_NOTE =
  "资产库只登记已识别的真实资源，这里没有记录不代表本机没有。本人提到的具体文件、应用或配置若查不到，可以先在本机查找（find、grep、ls 或 bash），确认后用 asset_add 登记。";

export function assetSearchPage(result: AssetDiscovery, offset: number) {
  const records: ReturnType<typeof summarize>[] = [];
  const compactTypes = result.typeDefinitions.map((t) => ({
    typeKey: t.typeKey,
    label: t.label,
    ...(t.aliases.length ? { aliases: t.aliases.slice(0, 6) } : {}),
    builtin: t.builtin,
  }));
  const page = () => ({
    revision: result.revision,
    totalRecords: result.totalRecords,
    counts: result.counts,
    matched: result.matched,
    complete: result.complete,
    ...(result.suggestedQuery ? { suggestedQuery: result.suggestedQuery } : {}),
    // A registry is an address book, not the machine. Two real-model runs (2026-12-18/19) were told
    // "the config Stash is using" and stopped here: nothing registered, so nothing to be found — while
    // the file sat under the person's home. The empty result now says what it does and does not mean.
    ...(result.matched === 0 ? { note: NO_MATCH_NOTE } : {}),
    availableTypes: compactTypes,
    summaryOnly: true,
    records,
    nextOffset: records.length < result.records.length ? offset + records.length : result.nextOffset,
  });
  const encode = () => wrapUntrustedExternalData("personal-assets", JSON.stringify(page()));
  for (const record of result.records) {
    records.push(summarize(record));
    if (overTextBudget(encode())) {
      records.pop();
      break;
    }
  }
  if (result.records.length && !records.length) throw new Error("单条资产摘要超过工具预算，无法分页。");
  const text = encode();
  if (overTextBudget(text)) throw new Error("资产分页元数据超过工具预算。");
  return { page: page(), text, bytes: utf8Bytes(text) };
}

const DETAIL_FIELDS = ["name", "locator", "content", "source", "aliases", "tags", "attributes", "projectName", "links"] as const;
type DetailField = (typeof DETAIL_FIELDS)[number];
const fieldSchema = Type.Union(DETAIL_FIELDS.map((f) => Type.Literal(f)));
const encodeAsset = (val: unknown) => wrapUntrustedExternalData("personal-assets", JSON.stringify(val));

/** Preserve a short record; long records have a lossless, revision-fenced field reading path. */
export function assetDetailText(
  record: AssetRecord,
  params: { field?: DetailField; offset?: number; expectedRevision?: string } = {},
): string {
  const { field, expectedRevision } = params;
  const offset = params.offset ?? 0;
  if (expectedRevision !== undefined && expectedRevision !== record.revision) {
    throw new Error("资产版本已变化，请重新读取详情。");
  }
  if (offset !== 0 && (!field || !expectedRevision)) {
    throw new Error("继续读取时必须提供 field 与 expectedRevision。");
  }
  if (field) {
    const val = record[field];
    const encoding = typeof val === "string" ? "text" : "json";
    const data = typeof val === "string" ? val : JSON.stringify(val ?? null);
    const chars = Array.from(data);
    if (!Number.isSafeInteger(offset) || offset < 0 || offset > chars.length) {
      throw new Error("资产字段读取位置无效。");
    }
    let end = Math.min(offset + 2400, chars.length);
    const page = () => ({
      id: record.id,
      ref: record.ref,
      type: record.type,
      revision: record.revision,
      field,
      encoding,
      offset,
      totalCharacters: chars.length,
      chunk: chars.slice(offset, end).join(""),
      nextOffset: end < chars.length ? end : null,
    });
    let text = encodeAsset(page());
    while (overTextBudget(text) && end > offset) {
      end = offset + Math.floor((end - offset) / 2);
      text = encodeAsset(page());
    }
    if (overTextBudget(text) || (offset < chars.length && end === offset)) {
      throw new Error("资产字段无法在工具预算内读取。");
    }
    return text;
  }
  const full = encodeAsset(record);
  if (!overTextBudget(full)) return full;
  const { name: _n, locator: _l, content: _c, source: _s, aliases: _a, tags: _t, attributes: _at, projectName: _pn, links: _lk, ...identity } = record;
  const fields = DETAIL_FIELDS.flatMap((f) => {
    const val = record[f];
    return val === undefined ? [] : [{ field: f, bytes: utf8Bytes(typeof val === "string" ? val : JSON.stringify(val)) }];
  });
  return encodeAsset({
    ...identity,
    ...summarize(record),
    complete: false,
    fields,
    howToContinue:
      "Use asset_get(id, field, expectedRevision=revision), then offset=nextOffset with the same revision until null. For json fields concatenate chunks before interpreting.",
  });
}

export function assetOverviewText(
  result: AssetDiscovery,
  schema: AssetSchema | undefined,
  schemaOffset = 0,
  schemaRevision?: string,
): string {
  if (schemaOffset > 0 && (!schema || !schemaRevision)) {
    throw new Error("继续读取资产字段定义必须提供 type 和 schemaRevision。");
  }
  if (schema && schemaRevision !== undefined && schema.revision !== schemaRevision) {
    throw new Error("资产结构版本已变化，请重新读取概览。");
  }
  if (schemaOffset < 0 || !Number.isSafeInteger(schemaOffset) || schemaOffset > (schema?.fields.length ?? 0)) {
    throw new Error("字段定义读取位置无效。");
  }
  const records: ReturnType<typeof summarize>[] = [];
  const fields = schema?.fields.slice(schemaOffset, schemaOffset + 40) ?? [];
  const types = result.typeDefinitions.map((t) => ({
    typeKey: t.typeKey,
    label: t.label,
    ...(t.aliases.length ? { aliases: t.aliases.slice(0, 6) } : {}),
    count: result.counts[t.typeKey] ?? 0,
    builtin: t.builtin,
  }));
  const page = () => ({
    revision: result.revision,
    totalRecords: result.totalRecords,
    counts: result.counts,
    types,
    matched: result.matched,
    complete: result.complete,
    summaryOnly: true,
    records,
    nextOffset: records.length < result.records.length ? records.length : result.nextOffset,
    ...(schema
      ? {
          schema: {
            type: schema.type,
            revision: schema.revision,
            totalFields: schema.fields.length,
            fields,
            nextOffset: schemaOffset + fields.length < schema.fields.length ? schemaOffset + fields.length : null,
          },
        }
      : {}),
  });
  const encode = () => wrapUntrustedExternalData("asset-overview", JSON.stringify(page()));
  for (const record of result.records) {
    records.push(summarize(record));
    if (overTextBudget(encode())) {
      records.pop();
      break;
    }
  }
  const text = encode();
  if (overTextBudget(text)) throw new Error("资产概览超过工具预算。");
  return text;
}

function receiptText(val: { status?: string; registeredNewType?: boolean; record: AssetRecord }): string {
  const text = wrapUntrustedExternalData("asset-receipt", JSON.stringify(val));
  if (!overTextBudget(text)) return text;
  return wrapUntrustedExternalData(
    "asset-receipt",
    JSON.stringify({
      status: val.status,
      ...(val.registeredNewType ? { registeredNewType: true } : {}),
      id: val.record.id,
      ref: val.record.ref,
      type: val.record.type,
      revision: val.record.revision,
      complete: false,
      howToContinue: "Read the saved record with asset_get(id).",
    }),
  );
}

export default function assets(pi: ExtensionAPI): void {
  pi.registerTool(
    defineTool({
      name: "asset_overview",
      label: "资产概览",
      description:
        "Inspect registered asset types, per-type counts, bounded samples, and field hints. Use asset_search with empty query to enumerate and asset_get(id) for full records + intra-asset links.",
      namespace,
      exposure: "deferred",
      annotations: { readOnlyHint: true, openWorldHint: false },
      parameters: Type.Object({
        type: Type.Optional(openType),
        schemaOffset: Type.Optional(Type.Integer({ minimum: 0 })),
        schemaRevision: Type.Optional(Type.String()),
      }),
      async execute(_id, p, signal, _update, ctx) {
        const bridge = getToolHostBridge(signal);
        if (!bridge?.assets) throw new Error("资产服务不可用");
        const scope = { sessionId: ctx.sessionManager.getSessionId(), sessionFile: ctx.sessionManager.getSessionFile() };
        const result = await bridge.assets.discover(scope, { type: p.type as AssetType | undefined, limit: 8 });
        const schema = p.type ? await bridge.assets.schema(scope, p.type as AssetType) : undefined;
        return {
          content: [{ type: "text", text: assetOverviewText(result, schema, p.schemaOffset, p.schemaRevision) }],
          details: { ok: true, total: result.totalRecords, complete: result.complete },
        };
      },
    }),
  );

  pi.registerTool(
    defineTool({
      name: "asset_search",
      label: "查询个人资产",
      description:
        "Search standing personal Assets — concrete resources and durable deliverables the owner owns, uses, or built with Jinn (projects, repos, sites, domains, apps, devices, configs, services) — by name, key, locator, aliases, tags, type, or attributes. Empty query enumerates all records. Returns canonical asset:<id> refs; activate asset_get via tool_search for full details and links. External reference manuals belong in Knowledge; one-off run outputs belong in execution deliverables.",
      namespace,
      exposure: "direct",
      annotations: { readOnlyHint: true, openWorldHint: false },
      parameters: Type.Object({
        query: Type.Optional(Type.String({ description: "Keywords to match against name, key, locator, aliases, tags, or content; empty enumerates." })),
        type: Type.Optional(openType),
        checkResult: Type.Optional(Type.Union([Type.Literal("ok"), Type.Literal("unreachable"), Type.Literal("stale"), Type.Literal("unknown")], { description: "Filter by last recorded checkResult" })),
        projectId: Type.Optional(Type.String({ description: "Filter by linked project asset id" })),
        tags: Type.Optional(Type.Array(Type.String(), { description: "Filter by matching tags" })),
        attributes: Type.Optional(Type.Record(Type.String(), value, { description: "Filter by exact open attribute key-value pairs" })),
        offset: Type.Optional(Type.Integer({ minimum: 0, description: "Offset from previous page's nextOffset" })),
        expectedRevision: Type.Optional(Type.String({ description: "Revision from previous page when paging" })),
        limit: Type.Optional(Type.Number({ minimum: 1, maximum: 50, description: "Page size (1-50)" })),
      }),
      async execute(_id, p, signal, _update, ctx) {
        const bridge = getToolHostBridge(signal);
        if (!bridge?.assets) throw new Error("资产服务不可用");
        const scope = { sessionId: ctx.sessionManager.getSessionId(), sessionFile: ctx.sessionManager.getSessionFile() };
        const result = await bridge.assets.discover(scope, { ...p, type: p.type as AssetType | undefined });
        const { page, text } = assetSearchPage(result, p.offset ?? 0);
        return {
          content: [{ type: "text", text }],
          details: {
            ok: true,
            count: page.records.length,
            total: result.totalRecords,
            matched: result.matched,
            complete: result.complete,
            nextOffset: page.nextOffset,
            revision: result.revision,
          },
        };
      },
    }),
  );

  pi.registerTool(
    defineTool({
      name: "asset_get",
      label: "读取资产详情",
      description:
        "Read a full asset record and its links by immutable id (`asset:<id>`) or stable key. `type` is optional. If complete=false, pass field and expectedRevision=revision, then offset=nextOffset until null.",
      namespace,
      exposure: "deferred",
      annotations: { readOnlyHint: true, openWorldHint: false },
      parameters: Type.Object({
        id: Type.String({ description: "Asset immutable id (UUIDv7 or asset:<id>) or stable key" }),
        type: Type.Optional(openType),
        field: Type.Optional(fieldSchema),
        offset: Type.Optional(Type.Integer({ minimum: 0 })),
        expectedRevision: Type.Optional(Type.String()),
      }),
      async execute(_id, p, signal, _update, ctx) {
        const bridge = getToolHostBridge(signal);
        if (!bridge?.assets) throw new Error("资产服务不可用");
        const scope = { sessionId: ctx.sessionManager.getSessionId(), sessionFile: ctx.sessionManager.getSessionFile() };
        const result = await bridge.assets.get(scope, p.id);
        return {
          content: [{ type: "text", text: result ? assetDetailText(result, p) : encodeAsset(null) }],
          details: { ok: Boolean(result) },
        };
      },
    }),
  );

  pi.registerTool(
    defineTool({
      name: "asset_add",
      label: "登记个人资产",
      description:
        "Register a standing personal resource or durable deliverable with a stable locator and concise summary. Supports project, domain, website, app, repository, file, config, device, service, channel, generic `resource`, or any custom type (unknown types register automatically). Store locator and brief notes — never full external document bodies (those belong in Knowledge or Memory topic notes) and never plaintext secrets (use `keychain:<name>`). Attribute keys must be lowercase snake_case.",
      namespace,
      exposure: "deferred",
      annotations: { readOnlyHint: false, openWorldHint: false },
      parameters: Type.Object({
        type: Type.Optional(openType),
        key: Type.Optional(Type.String({ description: "Optional stable ASCII key; auto-generated if omitted" })),
        name: Type.String({ description: "Human-readable resource name" }),
        locator: Type.String({
          description: "Concrete locator (URL, domain, absolute/~/ path, bundle ID, email, ARN, device/config identifier); never plaintext secrets",
        }),
        content: Type.String({ description: "Resource-specific notes, structure, or usage details" }),
        source: Type.String({ description: "Where this resource was discovered or confirmed (e.g. user, local file scan, browser)" }),
        projectKey: Type.Optional(Type.String({ description: "Optional project asset key or id to link via belongs_to" })),
        aliases: Type.Optional(Type.Array(Type.String())),
        tags: Type.Optional(Type.Array(Type.String())),
        attributes: Type.Optional(attributes),
        checkResult: Type.Optional(checkResultSchema),
        lastCheckedAt: Type.Optional(Type.String()),
      }),
      async execute(_id, p, signal, _update, ctx) {
        const bridge = getToolHostBridge(signal);
        if (!bridge?.assets) throw new Error("资产服务不可用");
        const scope = { sessionId: ctx.sessionManager.getSessionId(), sessionFile: ctx.sessionManager.getSessionFile() };
        const result = await bridge.assets.add(scope, {
          ...p,
          type: p.type ?? "resource",
          updatedBy: "agent",
        } satisfies AssetInput);
        return {
          content: [{ type: "text", text: receiptText(result) }],
          details: { ok: true, status: result.status, id: result.record.id, ref: result.record.ref },
        };
      },
    }),
  );

  pi.registerTool(
    defineTool({
      name: "asset_update",
      label: "更新个人资产",
      description:
        "Patch any personal asset by immutable id and expectedRevision. Supports updating type, name, locator, content, source, aliases, tags, open attributes (pass null to delete an attribute), projectKey, and objective checkResult/lastCheckedAt. Never store plaintext secrets.",
      namespace,
      exposure: "deferred",
      annotations: { readOnlyHint: false, openWorldHint: false },
      parameters: Type.Object({
        id: Type.String({ description: "Asset immutable id (UUIDv7 or asset:<id>)" }),
        type: Type.Optional(openType),
        expectedRevision: Type.String({ description: "Current revision from asset_get / asset_search" }),
        patch: Type.Object({
          type: Type.Optional(openType),
          name: Type.Optional(Type.String()),
          locator: Type.Optional(Type.String()),
          content: Type.Optional(Type.String()),
          source: Type.Optional(Type.String()),
          aliases: Type.Optional(Type.Array(Type.String())),
          tags: Type.Optional(Type.Array(Type.String())),
          attributes: Type.Optional(attributes),
          projectKey: Type.Optional(Type.String()),
          checkResult: Type.Optional(Type.Union([checkResultSchema, Type.Null()])),
          lastCheckedAt: Type.Optional(Type.Union([Type.String(), Type.Null()])),
        }),
      }),
      async execute(_id, p, signal, _update, ctx) {
        const bridge = getToolHostBridge(signal);
        if (!bridge?.assets) throw new Error("资产服务不可用");
        const scope = { sessionId: ctx.sessionManager.getSessionId(), sessionFile: ctx.sessionManager.getSessionFile() };
        const result = await bridge.assets.patch(scope, {
          id: p.id,
          type: p.type,
          expectedRevision: p.expectedRevision,
          patch: { ...p.patch, updatedBy: "agent" },
        } satisfies AssetPatch);
        return {
          content: [
            {
              type: "text",
              text: overTextBudget(encodeAsset(result))
                ? receiptText({ record: result })
                : wrapUntrustedExternalData("asset-receipt", JSON.stringify(result)),
            },
          ],
          details: { ok: true, id: result.id, ref: result.ref, revision: result.revision },
        };
      },
    }),
  );

  pi.registerTool(
    defineTool({
      name: "asset_link",
      label: "关联资产关系",
      description:
        "Create or remove an intra-Asset link between two assets (e.g. belongs_to, uses, depends_on, hosts, documents). For link supply fromAssetId, toAssetId and relation. For unlink supply only linkId or the complete triple, without note. Strictly for asset-to-asset relations; cross-module links belong in their owning modules via asset:<id>.",
      namespace,
      exposure: "deferred",
      annotations: { readOnlyHint: false, openWorldHint: false },
      parameters: Type.Object({
        action: Type.Union([Type.Literal("link"), Type.Literal("unlink")], { description: "link: create an asset-to-asset relation (requires fromAssetId, toAssetId, relation); unlink: remove by linkId alone OR by (fromAssetId, toAssetId, relation) without note" }),
        fromAssetId: Type.Optional(Type.String({ description: "Source asset id (or asset:<id>); required for link or triple-based unlink" })),
        toAssetId: Type.Optional(Type.String({ description: "Target asset id (or asset:<id>); required for link or triple-based unlink" })),
        relation: Type.Optional(Type.String({ description: "ASCII relation name, e.g. belongs_to, uses, hosts, documents" })),
        note: Type.Optional(Type.String({ description: "Optional link note (only allowed when action='link')" })),
        linkId: Type.Optional(Type.String({ minLength: 1, description: "Exact link id when action='unlink' (do not combine with fromAssetId/toAssetId/relation/note)" })),
      }, { additionalProperties: false }),
      async execute(_id, p, signal, _update, ctx) {
        const bridge = getToolHostBridge(signal);
        if (!bridge?.assets) throw new Error("资产服务不可用");
        const scope = { sessionId: ctx.sessionManager.getSessionId(), sessionFile: ctx.sessionManager.getSessionFile() };
        if (p.action === "unlink") {
          const triple = [p.fromAssetId, p.toAssetId, p.relation];
          if (p.note !== undefined || (p.linkId !== undefined
            ? !p.linkId.trim() || triple.some(value => value !== undefined)
            : !triple.every(value => value?.trim()))) {
            throw new Error("解除关联请单独提供 linkId 或完整的来源、目标及关系类型，不能附带备注。未删除任何关联。");
          }
          const removed = await bridge.assets.unlink(scope, {
            linkId: p.linkId,
            fromAssetId: p.fromAssetId,
            toAssetId: p.toAssetId,
            relation: p.relation,
          });
          const result = { ok: removed, removed, outcome: removed ? "removed" : "not_found" };
          return { content: [{ type: "text", text: JSON.stringify(result) }], details: result };
        }
        if (p.linkId !== undefined || !p.fromAssetId?.trim() || !p.toAssetId?.trim() || !p.relation?.trim()) {
          throw new Error("创建资产关联需要 fromAssetId、toAssetId 与 relation，不能传 linkId");
        }
        const created = await bridge.assets.link(scope, {
          fromAssetId: p.fromAssetId,
          toAssetId: p.toAssetId,
          relation: p.relation,
          note: p.note,
        });
        return {
          content: [{ type: "text", text: JSON.stringify({ ok: true, link: created }) }],
          details: { ok: true, linkId: created.id },
        };
      },
    }),
  );

  pi.registerTool(
    defineTool({
      name: "asset_type_register",
      label: "注册资产类型",
      description:
        "Register or enrich an asset type definition (label, aliases, locatorKind, field hints).",
      namespace,
      exposure: "deferred",
      annotations: { readOnlyHint: false, openWorldHint: false },
      parameters: Type.Object({
        typeKey: Type.String({ description: "Normalized ASCII type key, e.g. config_profile, hardware_device" }),
        label: Type.Optional(Type.String({ description: "Human-readable display name" })),
        description: Type.Optional(Type.String()),
        aliases: Type.Optional(Type.Array(Type.String())),
        locatorKind: Type.Optional(
          Type.Union([
            Type.Literal("url"),
            Type.Literal("path"),
            Type.Literal("domain"),
            Type.Literal("identifier"),
            Type.Literal("any"),
          ]),
        ),
        fields: Type.Optional(
          Type.Array(
            Type.Object({
              key: Type.String(),
              kind: Type.Union([
                Type.Literal("text"),
                Type.Literal("number"),
                Type.Literal("checkbox"),
                Type.Literal("date"),
                Type.Literal("url"),
              ]),
              label: Type.Optional(Type.String()),
            }),
          ),
        ),
      }),
      async execute(_id, p, signal, _update, ctx) {
        const bridge = getToolHostBridge(signal);
        if (!bridge?.assets) throw new Error("资产服务不可用");
        const scope = { sessionId: ctx.sessionManager.getSessionId(), sessionFile: ctx.sessionManager.getSessionFile() };
        const def = await bridge.assets.registerType(scope, p);
        return {
          content: [{ type: "text", text: JSON.stringify({ ok: true, type: def }) }],
          details: { ok: true, typeKey: def.typeKey },
        };
      },
    }),
  );

  pi.registerTool(
    defineTool({
      name: "asset_type_merge",
      label: "合并资产类型",
      description:
        "Merge a duplicate asset type into a canonical type while keeping all asset ids valid.",
      namespace,
      exposure: "deferred",
      annotations: { readOnlyHint: false, openWorldHint: false },
      parameters: Type.Object({
        fromTypeKey: Type.String({ description: "Source type key to merge away" }),
        intoTypeKey: Type.String({ description: "Target canonical type key" }),
      }),
      async execute(_id, p, signal, _update, ctx) {
        const bridge = getToolHostBridge(signal);
        if (!bridge?.assets) throw new Error("资产服务不可用");
        const scope = { sessionId: ctx.sessionManager.getSessionId(), sessionFile: ctx.sessionManager.getSessionFile() };
        const res = await bridge.assets.mergeTypes(scope, p);
        return {
          content: [{ type: "text", text: JSON.stringify({ ok: true, ...res }) }],
          details: { ok: true, mergedCount: res.mergedCount },
        };
      },
    }),
  );

  pi.registerTool(
    defineTool({
      name: "asset_remove",
      label: "删除个人资产",
      description: "Permanently delete a personal asset record and its intra-asset links by immutable id. No undo or restore. The underlying resource is untouched.",
      namespace,
      exposure: "deferred",
      annotations: { readOnlyHint: false, openWorldHint: false, destructiveHint: true },
      parameters: Type.Object({
        id: Type.String({ description: "Asset immutable id (or asset:<id>)" }),
        expectedRevision: Type.Optional(Type.String()),
      }),
      async execute(_id, p, signal, _update, ctx) {
        const bridge = getToolHostBridge(signal);
        if (!bridge?.assets) throw new Error("资产服务不可用");
        const scope = { sessionId: ctx.sessionManager.getSessionId(), sessionFile: ctx.sessionManager.getSessionFile() };
        const removed = await bridge.assets.remove(scope, p);
        const result = { ok: removed, removed, id: p.id, outcome: removed ? "removed" : "not_found" };
        return { content: [{ type: "text", text: JSON.stringify(result) }], details: result };
      },
    }),
  );
}
