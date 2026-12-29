import { useCallback, useEffect, useRef, useState } from "react";
import { toast } from "sonner";
import type { ManagedExtensionInfo } from "@shared/domain";
import type { ManagedExtensionDetail, PluginUpdateCheck } from "@shared/pluginManagement";
import { getJinnApi } from "@/lib/bridge";
import { formatExtensionDisplayName } from "@/lib/labels";

export type PluginFilter = "all" | "enabled" | "disabled" | "error" | "update";

export interface PluginManagement {
  readonly query: string;
  readonly filter: PluginFilter;
  readonly updates: ReadonlySet<string>;
  readonly updateCheck: PluginUpdateCheck | null;
  readonly checking: boolean;
  readonly updatingId: string | null;
  readonly detail: ManagedExtensionDetail | null;
  readonly detailLoading: boolean;
  setQuery(value: string): void;
  setFilter(value: PluginFilter): void;
  openDetail(id: string): Promise<void>;
  closeDetail(): void;
  checkUpdates(): Promise<void>;
  update(id?: string): Promise<void>;
  uninstall(ext: ManagedExtensionInfo): Promise<void>;
  deleteLocal(ext: ManagedExtensionInfo): Promise<void>;
  openLocal(ext: ManagedExtensionInfo): Promise<void>;
  retryInstall(ext: ManagedExtensionInfo): Promise<void>;
}

/**
 * Everything the plugins section does beyond showing the listing: searching, checking for updates,
 * opening the detail page, updating, uninstalling and opening or deleting a local extension file.
 * The listing itself stays with the page that owns it.
 */
export function usePluginManagement(options: {
  readonly extensions: readonly ManagedExtensionInfo[];
  readonly onExtensionsChanged: (next: readonly ManagedExtensionInfo[]) => Promise<void>;
}): PluginManagement {
  const [query, setQuery] = useState("");
  const [filter, setFilter] = useState<PluginFilter>("all");
  const [updateCheck, setUpdateCheck] = useState<PluginUpdateCheck | null>(null);
  const [checking, setChecking] = useState(false);
  const [updatingId, setUpdatingId] = useState<string | null>(null);
  const [detailId, setDetailId] = useState<string | null>(null);
  const [detail, setDetail] = useState<ManagedExtensionDetail | null>(null);
  const [detailLoading, setDetailLoading] = useState(false);
  /** Which read is the current one: closing the detail makes an in-flight answer stale. */
  const detailRequest = useRef(0);

  const loadDetail = useCallback(async (id: string): Promise<void> => {
    const api = getJinnApi();
    if (!api) return;
    const request = ++detailRequest.current;
    setDetailLoading(true);
    try {
      const next = await api.settings.getExtensionDetail(id);
      if (detailRequest.current === request) setDetail(next);
    } catch (err) {
      if (detailRequest.current !== request) return;
      setDetail(null);
      setDetailId(null);
      toast.error(err instanceof Error ? err.message : "读取插件详情失败；列表未改动。");
    } finally {
      if (detailRequest.current === request) setDetailLoading(false);
    }
  }, []);

  // A toggle or an update changes the row under the detail: read it again for the same id.
  useEffect(() => {
    if (detailId) void loadDetail(detailId);
  }, [detailId, options.extensions, loadDetail]);

  const openDetail = useCallback(async (id: string): Promise<void> => {
    setDetail(null);
    setDetailLoading(true);
    setDetailId(id);
  }, []);

  const closeDetail = useCallback((): void => {
    detailRequest.current += 1;
    setDetailId(null);
    setDetail(null);
    setDetailLoading(false);
  }, []);

  const checkUpdates = async (): Promise<void> => {
    const api = getJinnApi();
    if (!api) return;
    setChecking(true);
    try {
      const result = await api.settings.checkPluginUpdates();
      setUpdateCheck(result);
      if (result.offline) toast.info("离线模式，未检查更新。");
      else if (result.updates.length === 0) toast.success("所有插件都是最新版本。");
      else toast.success(`发现 ${result.updates.length} 个可更新的插件。`);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "检查更新失败；插件保持原样。");
    } finally {
      setChecking(false);
    }
  };

  const update = async (id?: string): Promise<void> => {
    const api = getJinnApi();
    if (!api) return;
    setUpdatingId(id ?? "all");
    try {
      const result = await api.settings.updatePlugins(id);
      await options.onExtensionsChanged(result.extensions);
      setUpdateCheck((current) =>
        current ? { ...current, updates: id ? current.updates.filter((entry) => entry.id !== id) : [] } : current,
      );
      const last = result.messages.at(-1);
      if (result.ok) toast.success(last ?? (id ? "更新完成，已重新加载。" : "全部更新完成，已重新加载。"));
      else toast.error(last ?? "更新失败；原有版本仍在。");
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "更新失败；原有版本仍在。");
    } finally {
      setUpdatingId(null);
    }
  };

  const uninstall = async (ext: ManagedExtensionInfo): Promise<void> => {
    const api = getJinnApi();
    if (!api) return;
    // The row is about to go: close its detail before the listing changes under it.
    if (detailId === ext.id) closeDetail();
    try {
      const result = await api.settings.uninstallPackage(ext.id);
      await options.onExtensionsChanged(result.extensions);
      setUpdateCheck((current) =>
        current ? { ...current, updates: current.updates.filter((entry) => entry.id !== ext.id) } : current,
      );
      const warning = result.messages.some((message) => message.includes("未能") || message.includes("保留"));
      const show = warning ? toast.warning : toast.success;
      const label = formatExtensionDisplayName(ext);
      show(result.messages.at(-1) ?? `已卸载 ${label}`);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : `卸载 ${formatExtensionDisplayName(ext)} 失败；插件保持原样。`);
    }
  };

  const deleteLocal = async (ext: ManagedExtensionInfo): Promise<void> => {
    const api = getJinnApi();
    if (!api) return;
    if (detailId === ext.id) closeDetail();
    const label = formatExtensionDisplayName(ext);
    try {
      const result = await api.settings.deleteLocalExtension(ext.id);
      await options.onExtensionsChanged(result.extensions);
      toast.success(result.messages.at(-1) ?? `已删除 ${label}`);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : `删除 ${label} 失败；文件保持原样。`);
    }
  };

  const openLocal = async (ext: ManagedExtensionInfo): Promise<void> => {
    const api = getJinnApi();
    if (!api) return;
    try {
      await api.settings.openLocalExtension(ext.id);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "没能打开文件。");
    }
  };

  const retryInstall = async (ext: ManagedExtensionInfo): Promise<void> => {
    const api = getJinnApi();
    if (!api) return;
    const label = formatExtensionDisplayName(ext);
    try {
      const next = await api.settings.reloadExtensions();
      await options.onExtensionsChanged(next);
      toast.success(`已重试安装 ${label}。`);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : `重试 ${label} 失败；失败原因仍在卡片上。`);
    }
  };

  return {
    query,
    filter,
    updates: new Set(updateCheck?.updates.map((entry) => entry.id) ?? []),
    updateCheck,
    checking,
    updatingId,
    detail,
    detailLoading,
    setQuery,
    setFilter,
    openDetail,
    closeDetail,
    checkUpdates,
    update,
    uninstall,
    deleteLocal,
    openLocal,
    retryInstall,
  };
}
