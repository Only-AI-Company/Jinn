import {
  AlertTriangle,
  ArrowDown,
  ArrowUp,
  ExternalLink,
  FolderOpen,
  Globe,
  Loader2,
  Pencil,
  Plus,
  RefreshCw,
  Star,
} from "lucide-react";
import { useCallback, useEffect, useMemo, useState, type ReactElement } from "react";
import { toast } from "sonner";
import type { BrowserIdentitySnapshot, BrowserProfileMode, BrowserProfileView } from "@shared/browser";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { DeleteButton } from "@/components/ui/delete-button";
import { getJinnApi } from "@/lib/bridge";
import { useAppStore } from "@/store/useAppStore";
import { BrowserIdentityDialogs, type ProfileDraft, type SiteDraft } from "./BrowserIdentityDialogs";
import { BrowserAlwaysAskSection } from "./BrowserAlwaysAskSection";
import { BrowserMandatesSection } from "./BrowserMandatesSection";
import { BrowserSitesSection } from "./BrowserSitesSection";

const MODE_LABELS: Readonly<Record<BrowserProfileMode, string>> = {
  "isolated-partition": "独立隔离环境",
  anonymous: "匿名无痕",
  "chrome-cdp": "本机 Chrome",
};

function formatSyncTime(iso?: string): string {
  if (!iso) return "";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "";
  return d.toLocaleString("zh-CN", { month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit" });
}

export function BrowserIdentitiesTab(): ReactElement {
  const setPage = useAppStore((s) => s.setPage);
  const openBrowserTab = useAppStore((s) => s.openBrowserTab);
  const refreshBrowserProfiles = useAppStore((s) => s.refreshBrowserProfiles);

  const [snapshot, setSnapshot] = useState<BrowserIdentitySnapshot | null>(null);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState("");
  const [syncError, setSyncError] = useState("");
  const [chromeRuntime, setChromeRuntime] = useState(false);
  const [syncingTarget, setSyncingTarget] = useState<string | null>(null);

  const [profileModal, setProfileModal] = useState<ProfileDraft | null>(null);
  const [siteModal, setSiteModal] = useState<SiteDraft | null>(null);
  const [confirmClearId, setConfirmClearId] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);

  const loadSnapshot = useCallback(async (): Promise<void> => {
    const api = getJinnApi();
    if (!api) return;
    setLoadError("");
    try {
      const [snapshotResult, live] = await Promise.all([
        api.browser.getIdentitySnapshot(),
        api.browser.getLiveState().catch(() => null),
      ]);
      setSnapshot(snapshotResult);
      setChromeRuntime(live?.runtime === "chrome-profile");
    } catch (err) {
      setLoadError(err instanceof Error ? err.message : "读取浏览器身份配置失败，原有数据未受影响。");
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void loadSnapshot();
  }, [loadSnapshot]);

  const profiles = useMemo(() => {
    const indexed = (snapshot?.profiles ?? []).map((profile, index) => ({ profile, index }));
    indexed.sort((a, b) => {
      const aRank = typeof a.profile.priority === "number" ? a.profile.priority : Number.MAX_SAFE_INTEGER;
      const bRank = typeof b.profile.priority === "number" ? b.profile.priority : Number.MAX_SAFE_INTEGER;
      return aRank - bRank || a.index - b.index;
    });
    return indexed.map((item) => item.profile);
  }, [snapshot]);
  const sites = snapshot?.sites ?? [];
  const defaultProfileId = snapshot?.defaultProfileId ?? "default";

  const profileMap = useMemo(() => new Map(profiles.map((p) => [p.id, p])), [profiles]);
  const routableProfiles = useMemo(() => profiles.filter((p) => p.mode !== "anonymous"), [profiles]);
  const siteCountByProfile = useMemo(() => {
    const counts = new Map<string, number>();
    for (const s of sites) counts.set(s.profileId, (counts.get(s.profileId) ?? 0) + 1);
    return counts;
  }, [sites]);

  const openInWorkbench = async (profile: BrowserProfileView, url?: string): Promise<void> => {
    setPage("chat");
    await openBrowserTab(profile.id, url);
  };

  const openForLogin = async (profile: BrowserProfileView): Promise<void> => {
    try {
      const api = getJinnApi();
      if (!api) return;
      const firstSite = sites.find((s) => !s.bookmarkOnly && s.profileId === profile.id && /^https?:\/\//i.test(s.url));
      const live = await api.browser.getLiveState().catch(() => null);
      if (live?.runtime === "chrome-profile") {
        setChromeRuntime(true);
        await api.browser.loginIdentity(profile.id, firstSite?.url);
        setPage("chat");
        const state = useAppStore.getState();
        const existing = state.workbenchTabs.find((tab) => tab.kind === "browser" && tab.profileId === profile.id);
        if (existing) {
          state.setActiveWorkbenchTab(existing.id);
          state.setWorkbenchOpen(true);
        } else {
          await openBrowserTab(profile.id);
        }
        toast.info(`已打开「${profile.name}」专属独立 Chrome 登录窗口（不是你的日常 Chrome）；完成后在右侧面板点「交给 Agent 继续」，或直接关闭窗口结束。`);
        return;
      }
      setPage("chat");
      await openBrowserTab(profile.id, firstSite?.url);
      toast.info(`已在右侧内置浏览器打开「${profile.name}」隔离分区，可直接访问站点完成登录并永久保存。`);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "打开浏览器登录窗口失败，请重试；日常浏览器未受影响。");
    }
  };

  const handleSyncChrome = async (profileId?: string, chromeDirOverride?: string): Promise<void> => {
    const api = getJinnApi();
    if (!api || syncingTarget) return;
    if (!chromeDirOverride && !snapshot?.authorizedChromeDir) {
      await handlePickChromeDir();
      return;
    }
    setSyncError("");
    setSyncingTarget(profileId ?? "all");
    try {
      const res = await api.browser.syncFromChrome({
        ...(profileId ? { profileId } : {}),
        ...(chromeDirOverride ? { chromeDir: chromeDirOverride } : {}),
        syncBookmarks: true,
      });
      setSnapshot(res.snapshot);
      await refreshBrowserProfiles();
      const totalAdded = res.profiles.reduce((n, p) => n + p.bookmarksAdded, 0);
      const totalUpdated = res.profiles.reduce((n, p) => n + p.bookmarksUpdated, 0);
      const warnCount = res.profiles.reduce((n, p) => n + p.warnings.length, 0);
      const summary = `已同步 ${res.profiles.length} 个身份的名称与书签（新增 ${totalAdded} / 更新 ${totalUpdated} 条书签；Jinn 已有登录态完全保留）`;
      if (warnCount > 0) toast.warning(`${summary}；有 ${warnCount} 项辅助信息被跳过。`);
      else toast.success(summary);
    } catch (err) {
      const msg = err instanceof Error ? err.message : "同步本机 Chrome 失败，请重试；你的日常 Chrome 与现有配置未受影响。";
      setSyncError(msg);
      toast.error(msg);
    } finally {
      setSyncingTarget(null);
    }
  };

  const handlePickChromeDir = async (): Promise<void> => {
    const api = getJinnApi();
    if (!api || syncingTarget) return;
    const picked = await api.browser.pickChromeDirectory();
    if (!picked) return;
    await handleSyncChrome(undefined, picked);
  };

  const handleMovePriority = async (profileId: string, delta: -1 | 1): Promise<void> => {
    const api = getJinnApi();
    if (!api) return;
    const ids = routableProfiles.map((p) => p.id);
    const idx = ids.indexOf(profileId);
    const targetIdx = idx + delta;
    if (idx < 0 || targetIdx < 0 || targetIdx >= ids.length) return;
    const nextIds = [...ids];
    [nextIds[idx], nextIds[targetIdx]] = [nextIds[targetIdx]!, nextIds[idx]!];
    try {
      const next = await api.browser.reorderProfiles(nextIds);
      setSnapshot(next);
      await refreshBrowserProfiles();
      toast.success("已更新身份匹配优先级");
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "调整优先级失败，请重试；原有顺序未改动。");
    }
  };

  const handleSaveProfile = async (): Promise<void> => {
    const api = getJinnApi();
    if (!api || !profileModal || !profileModal.name.trim() || saving) return;
    setSaving(true);
    try {
      const next = await api.browser.upsertProfile({
        id: profileModal.id,
        name: profileModal.name.trim(),
        mode: profileModal.mode,
        accountHint: profileModal.accountHint.trim() || undefined,
      });
      setSnapshot(next);
      setProfileModal(null);
      await refreshBrowserProfiles();
      toast.success("浏览器身份已保存");
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "保存身份失败");
    } finally {
      setSaving(false);
    }
  };

  const handleSaveSite = async (): Promise<void> => {
    const api = getJinnApi();
    if (!api || !siteModal || saving) return;
    setSaving(true);
    try {
      const next = await api.browser.upsertSite({
        id: siteModal.id,
        name: siteModal.name.trim(),
        url: siteModal.url.trim(),
        profileId: siteModal.profileId,
        purpose: siteModal.purpose.trim(),
        isDefaultForDomain: siteModal.isDefaultForDomain,
      });
      setSnapshot(next);
      setSiteModal(null);
      await refreshBrowserProfiles();
      toast.success("网站路由规则已保存");
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "保存网站绑定失败");
    } finally {
      setSaving(false);
    }
  };

  if (loading) {
    return (
      <div className="rounded-2xl bg-surface-recessed/65 p-6 text-center text-xs text-muted-foreground">
        正在读取浏览器身份与站点路由...
      </div>
    );
  }

  return (
    <div className="space-y-6">
      {loadError && (
        <div className="rounded-xl border border-destructive/40 bg-destructive/10 p-3 text-xs text-destructive">
          {loadError}
        </div>
      )}

      {/* One-Click Chrome Sync Card */}
      <div className="flex flex-wrap items-center justify-between gap-3 rounded-2xl bg-surface-recessed/70 p-5">
        <div className="min-w-0 flex-1 space-y-1">
          <div className="flex flex-wrap items-center gap-2">
            <h2 className="text-[14px] font-semibold">本机 Chrome 一键同步</h2>
            {snapshot?.lastChromeSyncAt && (
              <Badge variant="neutral">上次同步：{formatSyncTime(snapshot.lastChromeSyncAt)}</Badge>
            )}
          </div>
          <p className="text-[11px] leading-relaxed text-muted-foreground">
            仅在你授权本机 Chrome 目录后，只读同步 Chrome 的身份名称与书签，用于按优先级路由；不读取 Chrome 的 Cookie 数据库，不干扰日常 Chrome，也不会改动 Jinn 已有身份与登录态。
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <Button size="sm" variant="default" disabled={syncingTarget !== null} onClick={() => void handleSyncChrome()}>
            {syncingTarget === "all" ? <Loader2 className="size-3.5 animate-spin" /> : <RefreshCw className="size-3.5" />}
            {snapshot?.authorizedChromeDir ? "同步身份与书签" : "授权并同步"}
          </Button>
          <Button size="sm" variant="outline" disabled={syncingTarget !== null} onClick={() => void handlePickChromeDir()}>
            <FolderOpen className="size-3.5" />
            {snapshot?.authorizedChromeDir ? "更换 Chrome 目录" : "选择 Chrome 目录"}
          </Button>
        </div>
      </div>

      {syncError && (
        <div className="flex items-start gap-2.5 rounded-xl border border-destructive/40 bg-destructive/10 p-3 text-xs text-destructive">
          <AlertTriangle className="mt-0.5 size-4 shrink-0" />
          <div className="space-y-1">
            <p className="font-medium">同步未完成</p>
            <p className="leading-relaxed">{syncError}</p>
          </div>
        </div>
      )}

      {/* Profiles Section (Priority Ordered) */}
      <div className="space-y-3">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div>
            <h2 className="text-[14px] font-semibold">浏览器身份与匹配优先级（{profiles.length}）</h2>
            <p className="text-[11px] text-muted-foreground">
              Agent 打开网页时会按下方 #1 → #2 → #3 优先级依次匹配对应身份的书签与绑定站点，都未命中再走「默认兜底」身份。
            </p>
          </div>
          <Button
            size="sm"
            variant="surface"
            shape="pill"
            onClick={() =>
              setProfileModal({ builtIn: false, name: "", mode: "isolated-partition", accountHint: "" })
            }
          >
            <Plus className="size-3.5 text-muted-foreground" />
            新建身份
          </Button>
        </div>

        <div className="grid gap-3 lg:grid-cols-2">
          {profiles.map((profile) => {
            const isDefault = profile.id === defaultProfileId;
            const boundCount = siteCountByProfile.get(profile.id) ?? 0;
            const signedInDomains = Array.from(new Set(profile.signedInDomains ?? [])).sort();
            const priorityIdx = routableProfiles.findIndex((p) => p.id === profile.id);
            const canMoveUp = priorityIdx > 0;
            const canMoveDown = priorityIdx >= 0 && priorityIdx < routableProfiles.length - 1;
            return (
              <div
                key={profile.id}
                className="flex flex-col justify-between gap-3.5 rounded-2xl bg-surface-recessed/70 p-4"
              >
                <div className="space-y-1.5">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div className="flex items-center gap-2">
                      {priorityIdx >= 0 && (
                        <Badge variant="accent" className="font-mono text-[10px]">
                          #{priorityIdx + 1}
                        </Badge>
                      )}
                      <Globe className="size-4 text-primary" />
                      <h3 className="text-[14px] font-semibold">{profile.name}</h3>
                    </div>
                    <div className="flex min-w-0 flex-wrap items-center justify-end gap-1">
                      {priorityIdx >= 0 && (
                        <>
                          <Button
                            size="icon-sm"
                            variant="ghost"
                            aria-label={`提高 ${profile.name} 优先级`}
                            title="提高匹配优先级"
                            disabled={!canMoveUp}
                            onClick={() => void handleMovePriority(profile.id, -1)}
                          >
                            <ArrowUp className="size-3.5" />
                          </Button>
                          <Button
                            size="icon-sm"
                            variant="ghost"
                            aria-label={`降低 ${profile.name} 优先级`}
                            title="降低匹配优先级"
                            disabled={!canMoveDown}
                            onClick={() => void handleMovePriority(profile.id, 1)}
                          >
                            <ArrowDown className="size-3.5" />
                          </Button>
                        </>
                      )}
                      {isDefault && <Badge variant="success">默认兜底</Badge>}
                      {profile.mode === "isolated-partition" &&
                        (signedInDomains.length > 0 ? (
                          <Badge variant="success" title={signedInDomains.join("、")}>
                            在 Jinn 登录过 {signedInDomains.length} 站
                          </Badge>
                        ) : (
                          <Badge variant="warning">未在 Jinn 登录</Badge>
                        ))}
                      <Badge variant="neutral">{MODE_LABELS[profile.mode]}</Badge>
                    </div>
                  </div>
                  {profile.accountHint && <p className="text-xs text-muted-foreground">{profile.accountHint}</p>}
                  <div className="font-mono text-[11px] text-muted-foreground">
                    ID：{profile.id} · 书签/规则 {boundCount} 条
                    {signedInDomains.length > 0
                      ? ` · 登录过：${signedInDomains.slice(0, 3).join("、")}${signedInDomains.length > 3 ? ` 等 ${signedInDomains.length} 站` : ""}`
                      : ""}
                    {profile.chromeProfileDir ? ` · Chrome: ${profile.chromeProfileDir}` : ""}
                    {profile.lastSyncedAt ? ` · 同步于 ${formatSyncTime(profile.lastSyncedAt)}` : ""}
                  </div>
                </div>

                <div className="flex flex-wrap items-center justify-between gap-2 pt-1">
                  <div className="flex flex-wrap items-center gap-1.5">
                    <Button size="sm" variant="default" className="h-7.5 rounded-full px-3 text-xs" onClick={() => void openForLogin(profile)}>
                      <ExternalLink className="size-3.5" />
                      {chromeRuntime
                        ? "登录此身份"
                        : profile.mode === "isolated-partition" && signedInDomains.length === 0
                          ? "去 Jinn 登录"
                          : "打开登录"}
                    </Button>
                    {profile.chromeProfileDir && (
                      <Button
                        size="sm"
                        variant="ghost"
                        className="h-7.5 rounded-full bg-background/85 px-3 text-xs font-medium hover:bg-background"
                        disabled={syncingTarget !== null}
                        onClick={() => void handleSyncChrome(profile.id)}
                      >
                        {syncingTarget === profile.id ? (
                          <Loader2 className="size-3.5 animate-spin" />
                        ) : (
                          <RefreshCw className="size-3.5" />
                        )}
                        同步
                      </Button>
                    )}
                    {!isDefault && (
                      <Button
                        size="sm"
                        variant="ghost"
                        onClick={async () => {
                          try {
                            const next = await getJinnApi()?.browser.setDefaultProfile(profile.id);
                            if (next) setSnapshot(next);
                            await refreshBrowserProfiles();
                            toast.success(`已将「${profile.name}」设为默认兜底身份`);
                          } catch (err) {
                            toast.error(err instanceof Error ? err.message : "设置默认身份失败，请重试；原有设置未改动。");
                          }
                        }}
                      >
                        <Star className="size-3.5" />
                        设为默认
                      </Button>
                    )}
                    <Button
                      size="icon-sm"
                      variant="ghost"
                      aria-label={`编辑 ${profile.name}`}
                      onClick={() =>
                        setProfileModal({
                          id: profile.id,
                          builtIn: Boolean(profile.builtIn),
                          name: profile.name,
                          mode: profile.mode,
                          accountHint: profile.accountHint ?? "",
                        })
                      }
                    >
                      <Pencil className="size-3.5" />
                    </Button>
                  </div>

                  <div className="flex items-center gap-1.5">
                    {confirmClearId === profile.id ? (
                      <>
                        <Button
                          size="xs"
                          variant="destructive"
                          onClick={async () => {
                            try {
                              await getJinnApi()?.browser.clearSession(profile.id);
                              setConfirmClearId(null);
                              await loadSnapshot();
                              toast.success(`已清除「${profile.name}」的 Cookie 与缓存`);
                            } catch (err) {
                              toast.error(err instanceof Error ? err.message : "清除会话失败，请重试；账号数据未损坏。");
                            }
                          }}
                        >
                          确认清除
                        </Button>
                        <Button size="xs" variant="ghost" onClick={() => setConfirmClearId(null)}>
                          取消
                        </Button>
                      </>
                    ) : (
                      <Button size="xs" variant="ghost" onClick={() => setConfirmClearId(profile.id)}>
                        清会话
                      </Button>
                    )}
                    {profile.mode !== "anonymous" && (!profile.builtIn || routableProfiles.length > 1) && (
                      <DeleteButton
                        size="sm"
                        label={`删除 ${profile.name}`}
                        onConfirm={() => {
                          void getJinnApi()
                            ?.browser.deleteProfile(profile.id)
                            .then(async (next) => {
                              if (next) setSnapshot(next);
                              await refreshBrowserProfiles();
                              toast.success(`已删除身份「${profile.name}」`);
                            })
                            .catch((err: unknown) => {
                              toast.error(err instanceof Error ? err.message : `删除身份「${profile.name}」失败，请重试。`);
                            });
                        }}
                      />
                    )}
                  </div>
                </div>
              </div>
            );
          })}
        </div>
      </div>

      <BrowserAlwaysAskSection />

      <BrowserMandatesSection />

      <BrowserSitesSection
        profiles={profiles}
        sites={sites}
        defaultProfileId={defaultProfileId}
        profileMap={profileMap}
        siteCountByProfile={siteCountByProfile}
        onSnapshotChange={setSnapshot}
        onRefreshProfiles={refreshBrowserProfiles}
        onOpenInWorkbench={openInWorkbench}
        onEditSite={setSiteModal}
      />

      <BrowserIdentityDialogs
        profiles={profiles}
        profileDraft={profileModal}
        siteDraft={siteModal}
        saving={saving}
        onProfileDraftChange={setProfileModal}
        onSiteDraftChange={setSiteModal}
        onSaveProfile={handleSaveProfile}
        onSaveSite={handleSaveSite}
      />
    </div>
  );
}
