/**
 * Open Personal Asset Contract (Eidos v2).
 *
 * Principles:
 * - Built-in types are starting defaults, never a closed enum (`AssetType = string`).
 * - Generic fallback type `"resource"` ensures reasonable personal resources are never blocked.
 * - Immutable `id` (UUIDv7) with canonical reference `asset:<id>` survives renames, retyping, and type merges.
 * - Minimal personal governance: no `candidate / observed / confirmed` approval workflow.
 * - `asset_links` stores strictly intra-Asset relationships (cross-module links use `ResourceRef` in owning domains).
 */

export const BUILTIN_ASSET_TYPES = [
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
  "resource",
] as const;

/** Kept as an alias of built-in defaults for callers that display starting suggestions. */
export const ASSET_TYPES = BUILTIN_ASSET_TYPES;

export type BuiltinAssetType = (typeof BUILTIN_ASSET_TYPES)[number];
export type AssetType = string;

/** Optional objective check status (never an approval gate). */
export type AssetCheckResult = "ok" | "unreachable" | "stale" | "unknown";
export type AssetUpdatedBy = "user" | "agent" | "system";
export type AssetLocatorKind = "url" | "path" | "domain" | "identifier" | "any";
export type AssetFieldKind = "text" | "number" | "checkbox" | "date" | "url";
export type AssetValue = string | number | boolean | null;

export interface AssetFieldDefinition {
  readonly key: string;
  readonly kind: AssetFieldKind;
  readonly label?: string;
}

export interface AssetTypeDefinition {
  readonly typeKey: string;
  readonly label: string;
  readonly description: string;
  readonly aliases: readonly string[];
  readonly locatorKind: AssetLocatorKind;
  readonly fields: readonly AssetFieldDefinition[];
  readonly builtin: boolean;
  readonly mergedInto: string | null;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface RegisterAssetTypeInput {
  readonly typeKey: string;
  readonly label?: string;
  readonly description?: string;
  readonly aliases?: readonly string[];
  readonly locatorKind?: AssetLocatorKind;
  readonly fields?: readonly AssetFieldDefinition[];
}

/** Intra-Asset relationship record stored in Eidos `asset_links` (never a cross-module global graph). */
export interface AssetLinkRecord {
  readonly id: string;
  readonly fromAssetId: string;
  readonly toAssetId: string;
  readonly relation: string;
  readonly note?: string;
  readonly createdAt: string;
}

export interface AssetLinkView extends AssetLinkRecord {
  readonly direction: "outgoing" | "incoming";
  readonly peerAssetId: string;
  readonly peerRef: string;
  readonly peerName?: string;
  readonly peerType?: string;
}

export interface AssetInput {
  /** Built-in or custom normalized ASCII type key; defaults to `"resource"` when omitted. */
  readonly type?: AssetType;
  /** Optional stable ASCII key; auto-generated when omitted. */
  readonly key?: string;
  readonly name: string;
  /** Concrete resource identity/location (URL, path, domain, bundle ID, ARN, config/device id), never a plaintext secret or narrative. */
  readonly locator: string;
  readonly content: string;
  readonly aliases?: readonly string[];
  readonly tags?: readonly string[];
  readonly attributes?: Readonly<Record<string, AssetValue>>;
  readonly source: string;
  readonly observedAt?: string;
  readonly lastCheckedAt?: string | null;
  readonly checkResult?: AssetCheckResult | null;
  readonly updatedBy?: AssetUpdatedBy;
  /** Optional project key (or project asset id) to link via `belongs_to` in `asset_links`. */
  readonly projectKey?: string;
}

export interface AssetRecord {
  /** Immutable global UUIDv7 identifier; canonical reference is `asset:${id}`. */
  readonly id: string;
  readonly ref: string;
  readonly revision: string;
  readonly type: AssetType;
  readonly key: string;
  readonly name: string;
  readonly locator: string;
  readonly content: string;
  readonly aliases?: readonly string[];
  readonly tags?: readonly string[];
  readonly attributes?: Readonly<Record<string, AssetValue>>;
  readonly source: string;
  readonly observedAt: string;
  readonly lastCheckedAt?: string | null;
  readonly checkResult?: AssetCheckResult | null;
  readonly updatedAt: string;
  readonly updatedBy: AssetUpdatedBy;
  readonly projectId?: string;
  readonly projectName?: string;
  readonly links?: readonly AssetLinkView[];
}

export interface AssetSearchInput {
  readonly query?: string;
  readonly type?: AssetType;
  readonly limit?: number;
  readonly offset?: number;
  readonly expectedRevision?: string;
  readonly checkResult?: AssetCheckResult;
  readonly projectId?: string;
  readonly tags?: readonly string[];
  readonly attributes?: Readonly<Record<string, AssetValue>>;
}

export interface AssetDiscovery {
  readonly revision: string;
  readonly totalRecords: number;
  readonly counts: Readonly<Record<string, number>>;
  readonly typeDefinitions: readonly AssetTypeDefinition[];
  readonly matched: number;
  readonly complete: boolean;
  readonly nextOffset: number | null;
  readonly records: readonly AssetRecord[];
  readonly suggestedQuery?: string;
}

export interface AssetSchema {
  readonly revision: string;
  readonly type: AssetType;
  readonly definition?: AssetTypeDefinition;
  readonly fields: readonly AssetFieldDefinition[];
}

export interface AssetPatch {
  /** Optional type (for backwards compatibility); asset is always located by immutable `id`. */
  readonly type?: AssetType;
  readonly id: string;
  readonly expectedRevision: string;
  readonly patch: Partial<
    Pick<
      AssetInput,
      | "type"
      | "name"
      | "content"
      | "source"
      | "locator"
      | "aliases"
      | "tags"
      | "attributes"
      | "projectKey"
      | "lastCheckedAt"
      | "checkResult"
      | "updatedBy"
    >
  >;
}

export interface AssetWriteResult {
  readonly status: "created" | "existing";
  readonly record: AssetRecord;
  /** True when `add()` autonomously registered a brand-new asset type in `asset_types`. */
  readonly registeredNewType?: boolean;
}

export interface AssetApi {
  types(): Promise<readonly AssetType[]>;
  listTypeDefinitions(): Promise<readonly AssetTypeDefinition[]>;
  registerType(input: RegisterAssetTypeInput): Promise<AssetTypeDefinition>;
  mergeTypes(input: {
    readonly fromTypeKey: string;
    readonly intoTypeKey: string;
  }): Promise<{ readonly mergedCount: number; readonly target: AssetTypeDefinition }>;
  discover(input: AssetSearchInput): Promise<AssetDiscovery>;
  schema(type: AssetType): Promise<AssetSchema>;
  defineField(input: {
    readonly type: AssetType;
    readonly expectedRevision: string;
    readonly field: AssetFieldDefinition;
  }): Promise<AssetSchema>;
  patch(input: AssetPatch): Promise<AssetRecord>;
  /** Transition alias for `patch`; no longer restricts updates by verification state. */
  patchCandidate(input: AssetPatch): Promise<AssetRecord>;
  search(input: AssetSearchInput): Promise<readonly AssetRecord[]>;
  get(typeOrId: string, id?: string): Promise<AssetRecord | null>;
  getById(id: string): Promise<AssetRecord | null>;
  getByKey(key: string): Promise<AssetRecord | null>;
  add(input: AssetInput): Promise<AssetWriteResult>;
  update(input: {
    readonly type?: AssetType;
    readonly id: string;
    readonly expectedRevision: string;
    readonly data: AssetInput;
  }): Promise<AssetRecord>;
  remove(input: { readonly id: string; readonly expectedRevision?: string }): Promise<boolean>;
  link(input: {
    readonly fromAssetId: string;
    readonly toAssetId: string;
    readonly relation: string;
    readonly note?: string;
  }): Promise<AssetLinkRecord>;
  unlink(input: {
    readonly linkId?: string;
    readonly fromAssetId?: string;
    readonly toAssetId?: string;
    readonly relation?: string;
  }): Promise<boolean>;
  listLinks(assetId: string): Promise<readonly AssetLinkRecord[]>;
}
