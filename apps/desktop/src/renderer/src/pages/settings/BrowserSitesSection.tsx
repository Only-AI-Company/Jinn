import { Bookmark, Plus } from "lucide-react";
import { useMemo, useState, type ReactElement } from "react";
import { toast } from "sonner";
import type { BrowserIdentitySnapshot, BrowserProfileView, BrowserSiteBindingView } from "@shared/browser";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { DeleteButton } from "@/components/ui/delete-button";
import { SearchInput } from "@/components/ui/search-input";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { getJinnApi } from "@/lib/bridge";
import type { SiteDraft } from "./BrowserIdentityDialogs";

export interface BrowserSitesSectionProps {
  readonly profiles: readonly BrowserProfileView[];
  readonly sites: readonly BrowserSiteBindingView[];
  readonly defaultProfileId: string;
  readonly profileMap: ReadonlyMap<string, BrowserProfileView>;
  readonly siteCountByProfile: ReadonlyMap<string, number>;
  readonly onSnapshotChange: (next: BrowserIdentitySnapshot) => void;
  readonly onRefreshProfiles: () => Promise<void>;
  readonly onOpenInWorkbench: (profile: BrowserProfileView, url?: string) => Promise<void>;
  readonly onEditSite: (draft: SiteDraft) => void;
}

type SiteKindFilter = "all" | "manual" | "bookmark";

export function BrowserSitesSection({
  profiles,
  sites,
  defaultProfileId,
  profileMap,
  siteCountByProfile,
  onSnapshotChange,
  onRefreshProfiles,
  onOpenInWorkbench,
  onEditSite,
}: BrowserSitesSectionProps): ReactElement {
  const [profileFilter, setProfileFilter] = useState("all");
  const [kindFilter, setKindFilter] = useState<SiteKindFilter>("all");
  const [siteQuery, setSiteQuery] = useState("");
  const [togglingId, setTogglingId] = useState<string | null>(null);

  const manualCount = useMemo(() => sites.filter((s) => !s.bookmarkOnly).length, [sites]);
  const bookmarkCount = sites.length - manualCount;

  const filteredSites = useMemo(() => {
    const q = siteQuery.trim().toLowerCase();
    return sites.filter((site) => {
      if (profileFilter !== "all" && site.profileId !== profileFilter) return false;
      if (kindFilter === "manual" && site.bookmarkOnly) return false;
      if (kindFilter === "bookmark" && !site.bookmarkOnly) return false;
      if (!q) return true;
      const pName = profileMap.get(site.profileId)?.name ?? "";
      return `${site.name} ${site.domain} ${site.purpose} ${site.folder ?? ""} ${pName}`.toLowerCase().includes(q);
    });
  }, [kindFilter, profileFilter, profileMap, siteQuery, sites]);

  const handleToggleRouting = async (site: BrowserSiteBindingView): Promise<void> => {
    const api = getJinnApi();
    if (!api || togglingId) return;
    setTogglingId(site.id);
    const nextEnabled = Boolean(site.excludedFromRouting);
    try {
      const next = await api.browser.setSiteRoutingEnabled(site.id, nextEnabled);
      onSnapshotChange(next);
      toast.success(
        nextEnabled ? `「${site.domain}」已恢复参与自动路由` : `「${site.domain}」已排除出自动路由（仍保留在列表中）`,
      );
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "切换路由开关失败，请重试；原有规则未受影响。");
    } finally {
      setTogglingId(null);
    }
  };

  return (
    <div className="space-y-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div>
          <h2 className="text-[14px] font-semibold">
            书签与网站路由（{sites.length} · 手工 {manualCount} / 书签 {bookmarkCount}）
          </h2>
          <p className="text-[11px] text-muted-foreground">
            打开网页时按身份优先级自动匹配精确子域与根域（含同步书签），未命中则走默认兜底身份；可随时排除单个书签。
          </p>
        </div>
        <Button
          size="sm"
          variant="surface"
          shape="pill"
          onClick={() =>
            onEditSite({
              name: "",
              url: "",
              profileId: defaultProfileId,
              purpose: "",
              isDefaultForDomain: false,
            })
          }
        >
          <Plus className="size-3.5 text-muted-foreground" />
          添加网站绑定
        </Button>
      </div>

      <div className="flex flex-wrap items-center gap-2">
        <Select value={profileFilter} onValueChange={setProfileFilter}>
          <SelectTrigger size="sm" className="h-8.5 w-40 rounded-full border-0 bg-surface-recessed px-3 text-xs shadow-none">
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            <SelectItem value="all">全部身份 ({sites.length})</SelectItem>
            {profiles.map((p) => (
              <SelectItem key={p.id} value={p.id}>
                {p.name} ({siteCountByProfile.get(p.id) ?? 0})
              </SelectItem>
            ))}
          </SelectContent>
        </Select>

        <Select value={kindFilter} onValueChange={(v) => setKindFilter(v as SiteKindFilter)}>
          <SelectTrigger size="sm" className="h-8.5 w-36 rounded-full border-0 bg-surface-recessed px-3 text-xs shadow-none">
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            <SelectItem value="all">全部来源 ({sites.length})</SelectItem>
            <SelectItem value="manual">手工规则 ({manualCount})</SelectItem>
            <SelectItem value="bookmark">同步书签 ({bookmarkCount})</SelectItem>
          </SelectContent>
        </Select>

        <SearchInput
          wrapperClassName="min-w-[180px]"
          value={siteQuery}
          onChange={(e) => setSiteQuery(e.target.value)}
          onClear={() => setSiteQuery("")}
          placeholder="搜索网站名称、域名、目录或用途..."
          aria-label="搜索网站路由规则"
        />
      </div>

      {filteredSites.length === 0 ? (
        <div className="rounded-2xl bg-surface-recessed/65 py-8 text-center text-xs text-muted-foreground">
          暂无匹配的网站或书签路由规则。点击上方「一键同步本机 Chrome」即可自动导入所有身份书签。
        </div>
      ) : (
        <div className="max-h-[420px] divide-y divide-border/70 overflow-y-auto rounded-2xl bg-surface-recessed/70">
          {filteredSites.map((site) => {
            const boundProfile = profileMap.get(site.profileId);
            const excluded = Boolean(site.excludedFromRouting);
            return (
              <div
                key={site.id}
                className={`flex flex-wrap items-center justify-between gap-3 px-4 py-3 ${excluded ? "opacity-60" : ""}`}
              >
                <div className="min-w-0 flex-1 space-y-0.5">
                  <div className="flex flex-wrap items-center gap-2">
                    {site.bookmarkOnly && <Bookmark className="size-3.5 shrink-0 text-muted-foreground" />}
                    <span className="truncate text-[13px] font-medium">{site.name}</span>
                    <span className="font-mono text-[11px] text-muted-foreground">{site.domain}</span>
                    <Badge variant="accent">{boundProfile?.name ?? site.profileId}</Badge>
                    {site.bookmarkOnly && <Badge variant="neutral">书签</Badge>}
                    {site.isDefaultForDomain && <Badge variant="success">默认域名路由</Badge>}
                    {excluded && <Badge variant="neutral">已排除路由</Badge>}
                  </div>
                  {(site.purpose || site.folder) && (
                    <div className="truncate text-[11px] text-muted-foreground">
                      {site.purpose || `书签目录：${site.folder}`}
                    </div>
                  )}
                </div>
                <div className="flex items-center gap-1.5">
                  <Button
                    size="xs"
                    variant="ghost"
                    disabled={togglingId === site.id}
                    onClick={() => void handleToggleRouting(site)}
                  >
                    {excluded ? "恢复路由" : "排除路由"}
                  </Button>
                  {boundProfile && (
                    <Button size="sm" variant="ghost" onClick={() => void onOpenInWorkbench(boundProfile, site.url)}>
                      打开
                    </Button>
                  )}
                  <Button
                    size="sm"
                    variant="ghost"
                    onClick={() =>
                      onEditSite({
                        id: site.id,
                        name: site.name,
                        url: site.url,
                        profileId: site.profileId,
                        purpose: site.purpose || (site.folder ? `来自书签目录：${site.folder}` : ""),
                        isDefaultForDomain: Boolean(site.isDefaultForDomain),
                      })
                    }
                  >
                    编辑
                  </Button>
                  <DeleteButton
                    size="sm"
                    label={`删除 ${site.name}`}
                    onConfirm={() => {
                      void getJinnApi()
                        ?.browser.deleteSite(site.id)
                        .then(async (next) => {
                          if (next) onSnapshotChange(next);
                          await onRefreshProfiles();
                          toast.success(`已移除「${site.name}」的路由条目`);
                        })
                        .catch((err: unknown) => {
                          toast.error(err instanceof Error ? err.message : `移除「${site.name}」失败，请重试。`);
                        });
                    }}
                  />
                </div>
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}
