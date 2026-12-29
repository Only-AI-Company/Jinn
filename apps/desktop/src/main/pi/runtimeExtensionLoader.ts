import { realpathSync, statSync } from "node:fs";
import { basename, isAbsolute, relative, resolve, sep } from "node:path";
import { createJiti } from "jiti";
import type { RuntimeCapabilitySet, RuntimeExtension, RuntimeExtensionContext, RuntimeExtensionHostServices, RuntimeExtensionModule, RuntimeMcpClient } from "@jinn/host-sdk";
import {
  HostFacetRefusedError,
  isOwnedMcpServer,
  isOwnedOAuthSlot,
  scopedSecretName,
  type HostFacet,
  type HostScope,
} from "@shared/hostBridge";
import { declaredScopeOf, extensionIdOf } from "./extensionGrants";
import { readPackageMeta } from "./extensionSources";
import { createRuntimeExtensionPartnerAdapter, isRuntimeExtensionKind } from "../partners/runtimeExtensionBridge";
import type { PartnerRuntimeAdapter } from "../partners/runtimeRegistry";

/**
 * Loads the Partner runtime extensions that enabled, host-authorized Pi Packages declare under
 * `jinn.runtimeExtension`. Vendor mappings stay in the declaring package. Host services are
 * restricted by package ownership before the adapter receives them.
 */
const moduleCache = new Map<string, { readonly mtimeMs: number; readonly extension: RuntimeExtension }>();
const CAPABILITY_KEYS: readonly (keyof RuntimeCapabilitySet)[] = [
  "discoverAgents", "discoverModels", "launch", "send", "read", "wait", "cancel",
  "attachments", "approvalHandoff", "streamingEvents",
];

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function hasOnlyKeys(value: Record<string, unknown>, allowed: readonly string[]): boolean {
  const keys = new Set(allowed);
  return Object.keys(value).every((key) => keys.has(key));
}

function validateRuntimeExtension(value: unknown): asserts value is RuntimeExtension {
  if (!isRecord(value)) throw new Error("工厂返回值不是对象。");
  if (!hasOnlyKeys(value, ["id", "displayName", "capabilities", "setup", "defaultServerId", "probe", "discover", "findThread", "launch", "send", "read", "wait", "cancel"])) {
    throw new Error("Runtime 声明包含未知字段。");
  }
  if (typeof value.id !== "string" || !isRuntimeExtensionKind(value.id)) throw new Error("Runtime ID 为空、格式无效或与内置 Runtime 冲突。");
  if (typeof value.displayName !== "string" || !value.displayName.trim()) throw new Error("Runtime 缺少 displayName。");
  const capabilities = value.capabilities;
  if (!isRecord(capabilities) || !hasOnlyKeys(capabilities, CAPABILITY_KEYS) || CAPABILITY_KEYS.some((key) => typeof capabilities[key] !== "boolean")) {
    throw new Error("Runtime capabilities 必须只包含契约字段，且完整声明为布尔值。");
  }
  for (const method of ["probe", "discover", "launch", "send", "read", "wait", "cancel"] as const) {
    if (typeof value[method] !== "function") throw new Error(`Runtime 缺少必需方法 ${method}。`);
  }
  if (value.findThread !== undefined && typeof value.findThread !== "function") throw new Error("Runtime findThread 必须是函数。");
  if (value.setup !== undefined) {
    if (!isRecord(value.setup) || !hasOnlyKeys(value.setup, ["fields", "status", "connect"]) || typeof value.setup.status !== "function" || (value.setup.connect !== undefined && typeof value.setup.connect !== "function")) {
      throw new Error("Runtime setup 必须提供 status，且 connect（若声明）必须是函数。");
    }
    if (value.setup.fields !== undefined) {
      if (!Array.isArray(value.setup.fields)) throw new Error("Runtime setup.fields 必须是数组。");
      const fieldKeys = new Set<string>();
      for (const field of value.setup.fields) {
        if (!isRecord(field) || !hasOnlyKeys(field, ["key", "label", "type", "required", "description", "placeholder"])) {
          throw new Error("Runtime setup.fields 包含无效字段或未知属性。");
        }
        if (typeof field.key !== "string" || !field.key.trim() || fieldKeys.has(field.key)) {
          throw new Error("Runtime setup.fields 的 key 必须非空且唯一。");
        }
        if (typeof field.label !== "string" || !field.label.trim()) throw new Error(`Runtime setup field「${field.key}」缺少 label。`);
        if (field.type !== "text" && field.type !== "password") throw new Error(`Runtime setup field「${field.key}」的 type 无效。`);
        if (typeof field.required !== "boolean") throw new Error(`Runtime setup field「${field.key}」的 required 必须是布尔值。`);
        for (const optionalText of ["description", "placeholder"] as const) {
          if (field[optionalText] !== undefined && typeof field[optionalText] !== "string") {
            throw new Error(`Runtime setup field「${field.key}」的 ${optionalText} 必须是字符串。`);
          }
        }
        fieldKeys.add(field.key);
      }
    }
  }
  if (value.defaultServerId !== undefined && (typeof value.defaultServerId !== "string" || !value.defaultServerId.trim())) {
    throw new Error("Runtime defaultServerId 必须是非空字符串。");
  }
}
/**
 * Builds the host-scoped runtime context for a Partner Runtime extension using the exact same
 * manifest-derived `HostScope` and ownership rules (`isOwnedMcpServer`, `isOwnedOAuthSlot`,
 * `scopedSecretName`) enforced by `HostBridge`. Never trusts an extension's self-reported id.
 */
export function createScopedRuntimeContext(
  scope: HostScope,
  mcp: RuntimeMcpClient,
  services: RuntimeExtensionHostServices,
): RuntimeExtensionContext {
  const facets = new Set<HostFacet>(scope.facets);
  const requireFacet = (facet: HostFacet): void => {
    if (!facets.has(facet)) throw new HostFacetRefusedError(facet, scope.extensionId);
  };
  const checkServer = (serverId: string): void => {
    requireFacet("mcp");
    if (!isOwnedMcpServer(scope, serverId)) throw new HostFacetRefusedError("mcp", scope.extensionId);
  };
  const checkSlot = (slotKey: string): string => {
    requireFacet("oauth");
    if (!isOwnedOAuthSlot(scope, slotKey)) throw new HostFacetRefusedError("oauth", scope.extensionId);
    return slotKey;
  };

  return {
    mcp: {
      listTools: (serverId, signal) => { checkServer(serverId); return mcp.listTools(serverId, signal); },
      callTool: (serverId, toolName, args, signal, options) => { checkServer(serverId); return mcp.callTool(serverId, toolName, args, signal, options); },
    },
    oauth: {
      startLogin: (spec) => {
        checkSlot(spec.slotKey);
        return services.oauth.startLogin(spec);
      },
      getValidAccessToken: (slotKey) => services.oauth.getValidAccessToken(checkSlot(slotKey)),
      listAccounts: async (prefix) => {
        requireFacet("oauth");
        if (prefix && !isOwnedOAuthSlot(scope, prefix)) throw new HostFacetRefusedError("oauth", scope.extensionId);
        return (await services.oauth.listAccounts(prefix)).filter((account) => isOwnedOAuthSlot(scope, account.slotKey));
      },
      logout: (slotKey) => services.oauth.logout(checkSlot(slotKey)),
    },
    secrets: {
      get: (name) => { requireFacet("secrets"); return services.secrets.get(scopedSecretName(scope, name)); },
      set: (name, value) => { requireFacet("secrets"); return services.secrets.set(scopedSecretName(scope, name), value); },
      delete: (name) => { requireFacet("secrets"); return services.secrets.delete(scopedSecretName(scope, name)); },
    },
  };
}

export async function loadDeclaredRuntimeExtensions(
  packageDirs: readonly string[],
  mcp: RuntimeMcpClient,
  services: RuntimeExtensionHostServices,
  isHostAuthorizedPackage: (packageDir: string) => boolean,
): Promise<readonly PartnerRuntimeAdapter[]> {
  const adapters: PartnerRuntimeAdapter[] = [];
  const jiti = createJiti(import.meta.url);
  for (const dir of packageDirs) {
    if (!isHostAuthorizedPackage(dir)) {
      console.warn(`[Jinn Extensions] ${basename(dir)} 声明了 Partner Runtime，但不在 Host 授权的内置扩展边界内；已拒绝授予运行时服务。`);
      continue;
    }
    const meta = readPackageMeta(dir);
    const declared = meta.runtimeExtensionPath;
    if (!declared) continue;
    let entry = resolve(dir, declared);
    let mtimeMs: number;
    let packageRoot: string;
    try {
      packageRoot = realpathSync(dir);
      entry = realpathSync(resolve(packageRoot, declared));
      const relativeEntry = relative(packageRoot, entry);
      if (!relativeEntry || relativeEntry === ".." || relativeEntry.startsWith(`..${sep}`) || isAbsolute(relativeEntry)) {
        console.warn(`[Jinn Extensions] 包 ${basename(dir)} 的运行时入口越出扩展目录：${declared}`);
        continue;
      }
      mtimeMs = statSync(entry).mtimeMs;
    } catch {
      console.warn(`[Jinn Extensions] 包 ${basename(dir)} 声明的运行时扩展文件不存在：${entry}`);
      continue;
    }
    const cached = moduleCache.get(entry);
    let extension = cached?.mtimeMs === mtimeMs ? cached.extension : null;
    if (!extension) {
      try {
        const mod = (await jiti.import(entry)) as unknown as RuntimeExtensionModule;
        const factory = typeof mod === "function" ? mod : typeof mod?.default === "function" ? mod.default : null;
        if (!factory) throw new Error("运行时扩展模块没有默认导出的工厂函数。");
        const candidate: unknown = factory();
        validateRuntimeExtension(candidate);
        extension = candidate;
        moduleCache.set(entry, { mtimeMs, extension });
      } catch (error) {
        console.warn(`[Jinn Extensions] 加载 ${basename(dir)} 的运行时扩展失败：`, error);
        continue;
      }
    }
    if (!extension) continue;
    const scope: HostScope = declaredScopeOf(packageRoot) ?? {
      extensionId: extensionIdOf(meta.name || basename(packageRoot)),
      facets: [],
    };
    const context = (): RuntimeExtensionContext => createScopedRuntimeContext(scope, mcp, services);
    adapters.push(createRuntimeExtensionPartnerAdapter(extension, context));
  }
  return adapters;
}