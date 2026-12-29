import { useAppStore } from "@/store/useAppStore";
import { Globe } from "lucide-react";
import { toast } from "sonner";
import type { ReactElement } from "react";
import { Button } from "@/components/ui/button";
import { getJinnApi } from "@/lib/bridge";

/**
 * Opens a page in a workbench tab and says so when it could not be opened. The tab stays, so the user
 * can correct the address and try again.
 */
export async function openWorkbenchPage(tabId: string, profileId: string, url?: string): Promise<void> {
  try {
    await getJinnApi()?.browser.openTab(tabId, profileId, url, useAppStore.getState().activeThreadId ?? undefined);
  } catch (error) {
    toast.error(error instanceof Error ? error.message : "网页没有打开。请检查网址后重试；标签页还在。");
  }
}

export interface BrowserStartPaneProps {
  readonly profileName: string;
  /** The identity's home page, when it has one. */
  readonly homeUrl: string | undefined;
  /** A menu or dialog is open over the browser and there was no freeze frame to show in its place. */
  readonly hidden: boolean;
  readonly onOpenHome: () => void;
}

/**
 * What a browser tab shows before it has opened a page — and what stands in for the page while a menu
 * covers it. The native view is not mounted until the first navigation, so this is really on screen.
 */
export function BrowserStartPane({ profileName, homeUrl, hidden, onOpenHome }: BrowserStartPaneProps): ReactElement {
  return (
    <div className="flex h-full flex-col items-center justify-center gap-2 p-6 text-center text-xs text-muted-foreground">
      {hidden ? (
        <p>网页暂时收起，关掉菜单或弹窗后恢复显示。</p>
      ) : (
        <>
          <Globe className="size-6 opacity-50" />
          <p>
            {homeUrl
              ? `「${profileName}」还没有打开网页。在上面输入网址，或打开它的首页。`
              : `「${profileName}」还没有打开网页，也没有设置首页。在上面输入网址，或在「设置 → 浏览器身份」里给它填一个首页。`}
          </p>
          {homeUrl && (
            <Button size="sm" variant="secondary" onClick={onOpenHome}>
              打开首页
            </Button>
          )}
        </>
      )}
    </div>
  );
}
