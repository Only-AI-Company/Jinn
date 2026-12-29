import { useCallback, useEffect, useRef, useState } from "react";
import type { ApprovedToolGrant, ManagedExtensionInfo } from "@shared/domain";
import type { ExtensionConfigPanelSnapshot, HostToolMetadata, InboxSourceStatus } from "@shared/hostBridge";
import type { McpServerView, TelemetrySummary } from "@shared/ipc";
import { getJinnApi } from "@/lib/bridge";
import { setDynamicToolLabels } from "@/lib/labels";
import { useDomainRevision } from "@/lib/useDomainRevision";

/** One read source's state: previous data survives a failed refresh and says when it is stale. */
export interface SourceState<T> {
  readonly data: T;
  readonly loading: boolean;
  readonly loaded: boolean;
  readonly error: string | null;
  readonly stale: boolean;
}

interface Resource<T> {
  readonly state: SourceState<T>;
  reload(quiet?: boolean): Promise<boolean>;
  adopt(data: T): void;
}

function useResource<T>(initialData: T, loader: () => Promise<T>): Resource<T> {
  const [state, setState] = useState<SourceState<T>>({
    data: initialData,
    loading: true,
    loaded: false,
    error: null,
    stale: false,
  });
  const sequence = useRef(0);
  const loaderRef = useRef(loader);
  loaderRef.current = loader;
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);

  const reload = useCallback(async (quiet = false): Promise<boolean> => {
    const mine = ++sequence.current;
    if (!quiet) setState((prev) => ({ ...prev, loading: true }));
    try {
      const data = await loaderRef.current();
      if (!mounted.current || mine !== sequence.current) return false;
      setState({ data, loading: false, loaded: true, error: null, stale: false });
      return true;
    } catch (error) {
      if (!mounted.current || mine !== sequence.current) return false;
      const message = error instanceof Error ? error.message : String(error);
      setState((prev) => ({
        ...prev,
        loading: false,
        error: message,
        stale: prev.loaded || prev.data !== initialData,
      }));
      return false;
    }
  }, [initialData]);

  const adopt = useCallback((data: T): void => {
    sequence.current += 1;
    setState({ data, loading: false, loaded: true, error: null, stale: false });
  }, []);

  return { state, reload, adopt };
}

export interface SettingsSources {
  readonly extensions: Resource<readonly ManagedExtensionInfo[]>;
  readonly extensionConfigs: Resource<readonly ExtensionConfigPanelSnapshot[]>;
  readonly inboxSources: Resource<readonly InboxSourceStatus[]>;
  readonly toolGrants: Resource<readonly ApprovedToolGrant[]>;
  readonly mcpServers: Resource<readonly McpServerView[]>;
  readonly telemetry: Resource<TelemetrySummary | null>;
  readonly toolMetadata: Resource<readonly HostToolMetadata[]>;
  readonly reloadAssets: () => Promise<void>;
  readonly adoptExtensions: (next: readonly ManagedExtensionInfo[]) => Promise<void>;
}

const EMPTY_EXTENSIONS: readonly ManagedExtensionInfo[] = [];
const EMPTY_CONFIGS: readonly ExtensionConfigPanelSnapshot[] = [];
const EMPTY_SOURCES: readonly InboxSourceStatus[] = [];
const EMPTY_GRANTS: readonly ApprovedToolGrant[] = [];
const EMPTY_MCP: readonly McpServerView[] = [];
const EMPTY_TOOLS: readonly HostToolMetadata[] = [];

/** Settings' independent per-domain reads. A failure in one source never turns another into "empty". */
export function useSettingsSources(): SettingsSources {
  const extensions = useResource<readonly ManagedExtensionInfo[]>(EMPTY_EXTENSIONS, () => {
    const api = getJinnApi();
    if (!api) return Promise.reject(new Error("桌面服务暂不可用"));
    return api.settings.listExtensions();
  });
  const extensionConfigs = useResource<readonly ExtensionConfigPanelSnapshot[]>(EMPTY_CONFIGS, () => {
    const api = getJinnApi();
    if (!api) return Promise.reject(new Error("桌面服务暂不可用"));
    return api.settings.listExtensionConfigs();
  });
  const inboxSources = useResource<readonly InboxSourceStatus[]>(EMPTY_SOURCES, () => {
    const api = getJinnApi();
    if (!api) return Promise.reject(new Error("桌面服务暂不可用"));
    return api.inbox.listSources();
  });
  const toolGrants = useResource<readonly ApprovedToolGrant[]>(EMPTY_GRANTS, () => {
    const api = getJinnApi();
    if (!api) return Promise.reject(new Error("桌面服务暂不可用"));
    return api.approvals.listToolGrants();
  });
  const mcpServers = useResource<readonly McpServerView[]>(EMPTY_MCP, () => {
    const api = getJinnApi();
    if (!api) return Promise.reject(new Error("桌面服务暂不可用"));
    return api.settings.listMcpServers();
  });
  const telemetry = useResource<TelemetrySummary | null>(null, () => {
    const api = getJinnApi();
    if (!api) return Promise.reject(new Error("桌面服务暂不可用"));
    return api.settings.getTelemetrySummary();
  });
  const toolMetadata = useResource<readonly HostToolMetadata[]>(EMPTY_TOOLS, async () => {
    const api = getJinnApi();
    if (!api) throw new Error("桌面服务暂不可用");
    const next = await api.settings.listToolMetadata();
    setDynamicToolLabels(next);
    return next;
  });

  const reloadAssets = useCallback(async (): Promise<void> => {
    await Promise.all([
      extensions.reload(true),
      extensionConfigs.reload(true),
      inboxSources.reload(true),
      toolMetadata.reload(true),
      mcpServers.reload(true),
      toolGrants.reload(true),
    ]);
  }, [extensions, extensionConfigs, inboxSources, toolMetadata, mcpServers, toolGrants]);

  const adoptExtensions = useCallback(async (next: readonly ManagedExtensionInfo[]): Promise<void> => {
    extensions.adopt(next);
    await reloadAssets();
  }, [extensions, reloadAssets]);

  useEffect(() => {
    void Promise.all([
      extensions.reload(),
      extensionConfigs.reload(),
      inboxSources.reload(),
      toolGrants.reload(),
      mcpServers.reload(),
      telemetry.reload(),
      toolMetadata.reload(),
    ]);
    // Each source's loader is stable through a ref; mount is the only initial read.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useDomainRevision(["extensions"], () => reloadAssets());

  return {
    extensions,
    extensionConfigs,
    inboxSources,
    toolGrants,
    mcpServers,
    telemetry,
    toolMetadata,
    reloadAssets,
    adoptExtensions,
  };
}
