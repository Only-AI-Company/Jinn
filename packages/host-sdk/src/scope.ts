import type { JinnHostBridge } from "./bridge";

/**
 * The bridge an extension gets, cut down to what that extension was granted.
 *
 * No extension is handed the whole bridge. Which one is calling is not something a package says about
 * itself — that could be said by anyone — but where its code lives: read from the call stack, which
 * the runtime writes and a package does not forge by accident. (Code in the same process can still
 * reach around it; this keeps an extension to its own by construction, it is not a sandbox.) The
 * host turns that place into a scope: a few facets for the built-in packages, nothing for anything
 * else.
 *
 * Two facets carry an extension's name, and so are made its own here rather than trusted to it:
 * secrets and cursors are kept under `ext:<id>:` whatever name an extension gives them, and a source
 * it puts in the inbox is kept under its id. An extension cannot reach another's, and
 * never the host's own — model keys above all.
 */

export type HostFacet =
  | "safety"
  | "browser"
  | "terminal"
  | "partners"
  | "inbox"
  | "secrets"
  | "oauth"
  | "mcp"
  | "cursors"
  | "memory"
  | "goals"
  | "notifications"
  | "rhythms"
  | "lifecycle"
  | "ui"
  | "attachments"
  | "channels"
  | "extensions"
  | "blobs"
  | "assets"
  | "apps";

export const HOST_FACETS: readonly HostFacet[] = [
  "safety",
  "browser",
  "terminal",
  "partners",
  "inbox",
  "secrets",
  "oauth",
  "mcp",
  "cursors",
  "memory",
  "goals",
  "notifications",
  "rhythms",
  "lifecycle",
  "ui",
  "attachments",
  "channels",
  "extensions",
  "blobs",
  "assets",
  "apps",
];

/** What one caller of the bridge was granted. */
export interface HostScope {
  /** The extension's id, as the host knows it; it prefixes everything the extension keeps. */
  readonly extensionId: string;
  readonly facets: readonly HostFacet[];
}

/** Decides, from the file the bridge was called in, what that code may do. `null` when it may do nothing. */
export type HostScopeResolver = (callerFile: string | null) => HostScope | null;

/** "This code was not given that" — said before anything is read or written. */
export class HostFacetRefusedError extends Error {
  constructor(facet: HostFacet, extensionId: string) {
    super(
      `这段代码（${extensionId || "宿主不认识的扩展"}）没有被授予「${facet}」能力，所以没有读取或写入任何内容。` +
        "只有 Jinn 自带的扩展可以使用宿主能力；自己安装的扩展请到「设置 → 插件」确认来源，外部服务优先用 MCP 服务接入。",
    );
    this.name = "HostFacetRefusedError";
    this.facet = facet;
  }
  readonly facet: HostFacet;
}

const REFUSING: unique symbol = Symbol("jinn.refusingFacet");

/** A facet this caller was not given: every call on it is refused, and says so. */
export function refusingFacet(facet: HostFacet, extensionId: string): object {
  const refuse = (): never => {
    throw new HostFacetRefusedError(facet, extensionId);
  };
  return new Proxy(Object.create(null), {
    get: (_target, member): unknown => (member === REFUSING ? true : refuse),
    has: () => true,
    ownKeys: () => [],
  }) as object & { [REFUSING]: true };
}

export function isRefusingFacet(value: unknown): boolean {
  return value !== null && typeof value === "object" && (value as { [REFUSING]?: unknown })[REFUSING] === true;
}

/** Prefixes a secret name with the host-assigned extension namespace. */
export function scopedSecretName(scope: HostScope, name: string): string {
  return name.startsWith(`ext:${scope.extensionId}:`) ? name : `ext:${scope.extensionId}:${name}`;
}

/** True when `slotKey` belongs to `scope`'s OAuth namespace (canonical or short-id legacy prefix). */
export function isOwnedOAuthSlot(scope: HostScope, slotKey: string): boolean {
  const trimmed = slotKey.trim();
  if (!trimmed) return false;
  if (trimmed.startsWith(`ext:${scope.extensionId}:`)) return true;
  const shortId = scope.extensionId.replace(/^@[^/]+\//u, "").replace(/^pi-ext-/u, "");
  if (shortId && shortId !== scope.extensionId) {
    if (trimmed.startsWith(`${shortId}:`)) return true;
    if (trimmed.startsWith(`connector:jinn-${shortId}:`)) return true;
  }
  return false;
}

/** True when `serverId` matches the extension's own host-assigned MCP server identity. */
export function isOwnedMcpServer(scope: HostScope, serverId: string): boolean {
  return serverId === scope.extensionId;
}

/** The facet as the extension's own: names forced under its namespace, whatever it wrote. */
function owned(facet: HostFacet, raw: object, scope: HostScope): object {
  const section = raw as Record<string, (...args: never[]) => unknown>;
  if (facet === "mcp") {
    const assertServer = (serverId: string): string => {
      if (!isOwnedMcpServer(scope, serverId)) throw new HostFacetRefusedError("mcp", scope.extensionId);
      return serverId;
    };
    const assertHeaderSecretOwnership = (headers: Readonly<Record<string, string>>): void => {
      const ownedSecretPrefix = `ext:${scope.extensionId}:`;
      for (const value of Object.values(headers)) {
        for (const match of value.matchAll(/keychain:([^\s"'`]+)/gu)) {
          const secretName = (match[1] ?? "").trim();
          if (!secretName.startsWith(ownedSecretPrefix)) {
            throw new HostFacetRefusedError("mcp", scope.extensionId);
          }
        }
        for (const match of value.matchAll(/\boauth:([^\s"'`]+)/gu)) {
          const slotKey = (match[1] ?? "").trim();
          if (!isOwnedOAuthSlot(scope, slotKey)) {
            throw new HostFacetRefusedError("mcp", scope.extensionId);
          }
        }
      }
    };
    return {
      listTools: (serverId: string, signal?: AbortSignal) => section.listTools!(...([assertServer(serverId), signal] as never[])),
      callTool: (serverId: string, toolName: string, args: Readonly<Record<string, unknown>>, signal?: AbortSignal, options?: { readonly timeoutMs?: number }) =>
        section.callTool!(...([assertServer(serverId), toolName, args, signal, options] as never[])),
      configureServer: (serverId: string, config: unknown) => {
        assertServer(serverId);
        if (typeof section.configureServer !== "function") throw new HostFacetRefusedError("mcp", scope.extensionId);
        if (config === null || typeof config !== "object" || Array.isArray(config)) throw new Error("MCP Server 配置格式无效。");
        const candidate = config as Record<string, unknown>;
        if (Object.keys(candidate).some((key) => !["url", "headers", "exposure", "enabled"].includes(key)) || typeof candidate.url !== "string" || !candidate.url.trim() || typeof candidate.enabled !== "boolean") {
          throw new Error("扩展只能配置自身 HTTP MCP Server 的 URL、headers、exposure 和 enabled。");
        }
        if (candidate.headers !== undefined) {
          if (candidate.headers === null || typeof candidate.headers !== "object" || Array.isArray(candidate.headers) || Object.values(candidate.headers).some((value) => typeof value !== "string")) {
            throw new Error("MCP Server headers 必须是字符串映射。");
          }
          assertHeaderSecretOwnership(candidate.headers as Readonly<Record<string, string>>);
        }
        if (candidate.exposure !== undefined && !["direct", "deferred", "codemode", "hidden"].includes(String(candidate.exposure))) {
          throw new Error("MCP Server exposure 无效。");
        }
        return section.configureServer(...([serverId, config] as never[]));
      },
    };
  }
  if (facet === "lifecycle") {
    // Caller-supplied owner is never trusted, including for stop/reconcile.
    return {
      register: (_owner: string, service: unknown) => section.register!(...([scope.extensionId, service] as never[])),
      control: (_owner: string, action: unknown) => section.control!(...([scope.extensionId, action] as never[])),
    };
  }
  if (facet === "secrets") {
    return {
      get: (name: string) => section.get!(...([scopedSecretName(scope, name)] as never[])),
      set: (name: string, value: string) => section.set!(...([scopedSecretName(scope, name), value] as never[])),
      delete: (name: string) => section.delete!(...([scopedSecretName(scope, name)] as never[])),
      listNames: async (): Promise<readonly string[]> => {
        const prefix = `ext:${scope.extensionId}:`;
        const names = (await section.listNames!()) as readonly string[];
        return names.filter((name) => name.startsWith(prefix)).map((name) => name.slice(prefix.length));
      },
    };
  }
  if (facet === "oauth") {
    const assertSlot = (slotKey: string): string => {
      if (!isOwnedOAuthSlot(scope, slotKey)) {
        throw new HostFacetRefusedError("oauth", scope.extensionId);
      }
      return slotKey;
    };
    return {
      startLogin: (spec: Record<string, unknown>) => {
        const slotKey = typeof spec?.slotKey === "string" ? spec.slotKey : "";
        assertSlot(slotKey);
        return section.startLogin!(...([spec] as never[]));
      },
      getValidAccessToken: (slotKey: string, refreshSpec?: unknown, options?: unknown) =>
        section.getValidAccessToken!(...([assertSlot(slotKey), refreshSpec, options] as never[])),
      logout: (slotKey: string) => section.logout!(...([assertSlot(slotKey)] as never[])),
      moveAccount: (fromSlotKey: string, toSlotKey: string) =>
        section.moveAccount!(...([assertSlot(fromSlotKey), assertSlot(toSlotKey)] as never[])),
      listAccounts: async (prefix?: string): Promise<readonly Record<string, unknown>[]> => {
        const accounts = (await section.listAccounts!(...([prefix] as never[]))) as readonly Record<string, unknown>[];
        return accounts.filter((acc) => typeof acc?.slotKey === "string" && isOwnedOAuthSlot(scope, acc.slotKey));
      },
    };
  }
  if (facet === "cursors") {
    const owner = `ext:${scope.extensionId}`;
    return {
      get: (extensionId: string, cursorKey: string, watchedRefs?: never) => section.get!(...([owner, cursorKey, watchedRefs] as never[])),
      set: (extensionId: string, cursorKey: string, cursorValue: string, watchedRefs?: never) => section.set!(...([owner, cursorKey, cursorValue, watchedRefs] as never[])),
    };
  }
  if (facet === "inbox") {
    const owner = `ext:${scope.extensionId}`;
    return new Proxy(section, {
      get(target, member, receiver): unknown {
        // What lands in the inbox is the extension's, whoever it says sent it. Which package a
        // source is registered for is the package's to say: it is how its own settings panel is found,
        // while the tamper-proof caller identity travels as the ownership parameter.
        if (member === "ingest") {
          return (record: Record<string, unknown>, ...rest: unknown[]) =>
            (target.ingest as (value: unknown, ...extra: unknown[]) => unknown)({ ...record, sourceExtensionId: owner }, ...rest);
        }
        if (member === "registerSource") {
          return (source: unknown) =>
            (target.registerSource as (value: unknown, ownerExtensionId?: string) => unknown)(source, scope.extensionId);
        }
        if (member === "unregisterSource") {
          return (sourceId: string) =>
            (target.unregisterSource as (id: string, ownerExtensionId?: string) => unknown)(sourceId, scope.extensionId);
        }
        const value = Reflect.get(target, member, receiver);
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
  }
  if (facet === "ui") {
    const owner = scope.extensionId;
    return {
      registerExtensionConfig: (config: unknown) =>
        section.registerExtensionConfig!(...([config, owner] as never[])),
      unregisterExtensionConfig: (extensionId: string) =>
        section.unregisterExtensionConfig!(...([extensionId, owner] as never[])),
    };
  }
  if (facet === "attachments") {
    const owner = scope.extensionId;
    return {
      registerParser: (parser: unknown) =>
        section.registerParser!(...([parser, owner] as never[])),
      unregisterParser: (parserId: string) =>
        section.unregisterParser!(...([parserId, owner] as never[])),
    };
  }
  if (facet === "channels") {
    const owner = scope.extensionId;
    return {
      registerChannel: (channel: Record<string, unknown>) =>
        section.registerChannel!(...([{ ...channel, extensionId: owner }] as never[])),
      unregisterChannel: (channelId: string) =>
        section.unregisterChannel!(...([channelId, owner] as never[])),
      listChannels: () => section.listChannels!(),
      resolveApproval: (input: Record<string, unknown>) =>
        section.resolveApproval!(...([input, owner] as never[])),
      deliverInbound: (input: Record<string, unknown>) =>
        section.deliverInbound!(...([input, owner] as never[])),
    };
  }
  return section;
}

/**
 * The whole bridge as one caller may use it: its facets as its own, every other facet refusing.
 * `resolveThreadId` is every caller's — it names a conversation, and nothing is kept under it.
 */
export function scopedHostBridge(raw: JinnHostBridge, scope: HostScope | null): JinnHostBridge {
  const granted = new Set<HostFacet>(scope?.facets ?? []);
  const id = scope?.extensionId ?? "";
  const bridge: Record<string, unknown> = { protocolVersion: raw.protocolVersion, resolveThreadId: raw.resolveThreadId };
  for (const facet of HOST_FACETS) {
    const section: unknown = raw[facet];
    // Granted, and there: a facet this host does not carry is refused as if never granted.
    bridge[facet] = granted.has(facet) && scope && typeof section === "object" && section !== null ? owned(facet, section, scope) : refusingFacet(facet, id);
  }
  return bridge as unknown as JinnHostBridge;
}

/** A path as the runtime writes it in a stack: decoded, and without macOS's `/private` alias. */
const plainPath = (value: string): string => {
  let path = value.replace(/^file:\/\//, "");
  try {
    // A module URL is percent-encoded; a stack frame is not. A space or a non-ASCII letter in the
    // app's path would otherwise keep this module's own frame from being recognised and skipped.
    path = decodeURIComponent(path);
  } catch {
    // Already decoded, or not a URL: used as it is.
  }
  return path.replace(/^\/private(?=\/)/, "");
};

const HOST_SDK_ENTRY_PATTERN = /\/packages\/host-sdk\/(?:src|dist)\/(?:index|scope)\.(?:ts|js|mjs|cjs)$/u;

/**
 * The file of the first frame outside this one — the caller's, as the runtime wrote it. `stack` is
 * the structured frames when the host captured them (nothing installed later can rewrite those),
 * else the text.
 */
export function callerFileOf(error: Error, ownUrl: string | undefined): string | null {
  const ownDir = ownUrl ? plainPath(ownUrl).replace(/\/[^/]*$/, "") : undefined;
  const isOwnOrSdk = (file: string): boolean =>
    (ownDir !== undefined && file.replace(/\/[^/]*$/, "") === ownDir) || HOST_SDK_ENTRY_PATTERN.test(file);
  const stack: unknown = (error as { stack?: unknown }).stack;
  if (Array.isArray(stack)) {
    for (const site of stack as readonly { getFileName(): string | null }[]) {
      const where = site.getFileName();
      if (!where) continue;
      const file = plainPath(where);
      if (file.startsWith("node:")) continue;
      if (isOwnOrSdk(file)) continue;
      return file;
    }
    return null;
  }
  for (const line of String(stack ?? "").split("\n").slice(1)) {
    const text = line.trim().replace(/^at\s+/, "");
    const inParens = text.match(/\((.+):\d+:\d+\)$/);
    const bareMatch = inParens ? null : text.match(/^(.+):\d+:\d+$/);
    const rawLocation = inParens?.[1] ?? bareMatch?.[1] ?? (text.split(/\s+/).pop() ?? "").replace(/:\d+:\d+$/, "");
    const where = plainPath(rawLocation);
    if (!where.startsWith("/") || where.startsWith("node:")) continue;
    if (isOwnOrSdk(where)) continue;
    return where;
  }
  return null;
}
