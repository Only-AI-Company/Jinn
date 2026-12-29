import type { ReactElement } from "react";
import type { BrowserProfileMode, BrowserProfileView } from "@shared/browser";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogBody,
  DialogContent,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Textarea } from "@/components/ui/textarea";
import { useOverlayGuard } from "@/store/overlayRegistry";

export interface ProfileDraft {
  readonly id?: string;
  readonly builtIn: boolean;
  readonly name: string;
  readonly mode: BrowserProfileMode;
  readonly accountHint: string;
}

export interface SiteDraft {
  readonly id?: string;
  readonly name: string;
  readonly url: string;
  readonly profileId: string;
  readonly purpose: string;
  readonly isDefaultForDomain: boolean;
}

interface BrowserIdentityDialogsProps {
  readonly profiles: readonly BrowserProfileView[];
  readonly profileDraft: ProfileDraft | null;
  readonly siteDraft: SiteDraft | null;
  readonly saving: boolean;
  readonly onProfileDraftChange: (draft: ProfileDraft | null) => void;
  readonly onSiteDraftChange: (draft: SiteDraft | null) => void;
  readonly onSaveProfile: () => Promise<void>;
  readonly onSaveSite: () => Promise<void>;
}

export function BrowserIdentityDialogs({
  profiles,
  profileDraft,
  siteDraft,
  saving,
  onProfileDraftChange,
  onSiteDraftChange,
  onSaveProfile,
  onSaveSite,
}: BrowserIdentityDialogsProps): ReactElement {
  const anyOpen = Boolean(profileDraft || siteDraft);

  useOverlayGuard(anyOpen);

  return (
    <>
      <Dialog
        open={Boolean(profileDraft)}
        onOpenChange={(open) => {
          if (!open && !saving) onProfileDraftChange(null);
        }}
      >
        <DialogContent className="sm:max-w-md">
          <DialogHeader>
            <DialogTitle>{profileDraft?.id ? "编辑浏览器身份" : "新建浏览器身份"}</DialogTitle>
          </DialogHeader>
          {profileDraft && (
            <DialogBody className="space-y-3">
              <label className="block space-y-1 text-xs">
                <span className="text-muted-foreground">身份名称</span>
                <Input
                  size="sm"
                  value={profileDraft.name}
                  onChange={(e) => onProfileDraftChange({ ...profileDraft, name: e.target.value })}
                  placeholder="例如：Business / Personal"
                />
              </label>
              <label className="block space-y-1 text-xs">
                <span className="text-muted-foreground">账号备注（不存密码，仅用于区分）</span>
                <Input
                  size="sm"
                  value={profileDraft.accountHint}
                  onChange={(e) => onProfileDraftChange({ ...profileDraft, accountHint: e.target.value })}
                  placeholder="例如：name@gmail.com · 商业站点与后台"
                />
              </label>
              {!profileDraft.builtIn && (
                <label className="block space-y-1 text-xs">
                  <span className="text-muted-foreground">隔离模式</span>
                  <Select
                    value={profileDraft.mode}
                    onValueChange={(v) => onProfileDraftChange({ ...profileDraft, mode: v as BrowserProfileMode })}
                  >
                    <SelectTrigger size="sm" className="w-full">
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                      <SelectItem value="isolated-partition">独立隔离环境（推荐，持久保存登录态）</SelectItem>
                      <SelectItem value="anonymous">匿名无痕（不保存登录态）</SelectItem>
                    </SelectContent>
                  </Select>
                </label>
              )}
            </DialogBody>
          )}
          <DialogFooter className="border-t border-border pt-3">
            <Button size="sm" variant="ghost" disabled={saving} onClick={() => onProfileDraftChange(null)}>
              取消
            </Button>
            <Button
              size="sm"
              variant="default"
              disabled={saving || !profileDraft?.name.trim()}
              onClick={() => void onSaveProfile()}
            >
              {saving ? "保存中..." : "保存身份"}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <Dialog
        open={Boolean(siteDraft)}
        onOpenChange={(open) => {
          if (!open && !saving) onSiteDraftChange(null);
        }}
      >
        <DialogContent className="sm:max-w-md">
          <DialogHeader>
            <DialogTitle>{siteDraft?.id ? "编辑网站绑定" : "添加网站绑定"}</DialogTitle>
          </DialogHeader>
          {siteDraft && (
            <DialogBody className="space-y-3">
              <label className="block space-y-1 text-xs">
                <span className="text-muted-foreground">网站名称</span>
                <Input
                  size="sm"
                  value={siteDraft.name}
                  onChange={(e) => onSiteDraftChange({ ...siteDraft, name: e.target.value })}
                  placeholder="例如：Google Search Console"
                />
              </label>
              <label className="block space-y-1 text-xs">
                <span className="text-muted-foreground">网址</span>
                <Input
                  size="sm"
                  value={siteDraft.url}
                  onChange={(e) => onSiteDraftChange({ ...siteDraft, url: e.target.value })}
                  placeholder="例如：https://search.google.com/search-console"
                />
              </label>
              <label className="block space-y-1 text-xs">
                <span className="text-muted-foreground">绑定身份</span>
                <Select
                  value={siteDraft.profileId}
                  onValueChange={(v) => onSiteDraftChange({ ...siteDraft, profileId: v })}
                >
                  <SelectTrigger size="sm" className="w-full">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    {profiles.map((p) => (
                      <SelectItem key={p.id} value={p.id}>
                        {p.name}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </label>
              <label className="block space-y-1 text-xs">
                <span className="text-muted-foreground">用途与使用时机</span>
                <Textarea
                  rows={2}
                  value={siteDraft.purpose}
                  onChange={(e) => onSiteDraftChange({ ...siteDraft, purpose: e.target.value })}
                  placeholder="例如：查看商业站点的搜索收录与点击数据"
                />
              </label>
              <label className="flex cursor-pointer items-center gap-2 text-xs text-muted-foreground">
                <input
                  type="checkbox"
                  checked={siteDraft.isDefaultForDomain}
                  onChange={(e) => onSiteDraftChange({ ...siteDraft, isDefaultForDomain: e.target.checked })}
                  className="size-3.5 rounded border-border accent-primary"
                />
                <span>设为该域名的默认路由（同域名绑定多个身份时优先走此身份）</span>
              </label>
            </DialogBody>
          )}
          <DialogFooter className="border-t border-border pt-3">
            <Button size="sm" variant="ghost" disabled={saving} onClick={() => onSiteDraftChange(null)}>
              取消
            </Button>
            <Button
              size="sm"
              variant="default"
              disabled={saving || !siteDraft?.name.trim() || !siteDraft?.url.trim() || !siteDraft?.purpose.trim()}
              onClick={() => void onSaveSite()}
            >
              {saving ? "保存中..." : "保存绑定"}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </>
  );
}
