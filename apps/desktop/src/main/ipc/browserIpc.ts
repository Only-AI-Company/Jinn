import { dialog } from "electron";
import type { BrowserProfileUpsertInput, BrowserSiteUpsertInput, ChromeSyncOptions } from "@shared/browser";
import type { BrowserAlwaysAskRule } from "@shared/hostBridge";
import type { BrowserManualInput, BrowserViewportRect } from "@shared/ipc";
import type { DualProfileBrowserManager } from "../browser/browserManager";
import type { BrowserMandateStore } from "../storage/browserMandateStore";
import { defaultSystemChromeDir } from "../browser/chromeSyncService";
import type { TrustedIpcHandle } from "./trustedHandle";

export interface BrowserIpcDeps {
  readonly browserManager: DualProfileBrowserManager;
  /** Where whole-task delegations live; the conversation can take one back here. */
  readonly mandates: BrowserMandateStore;
}

/**
 * Browser IPC: the identities and their sites, the steps the person said to always be asked about,
 * and the embedded view's own controls. The page tools themselves are not here — they are Playwright's
 * MCP tools, which the boss calls and the main process answers.
 */
export function registerBrowserIpcHandlers(deps: BrowserIpcDeps, handle: TrustedIpcHandle): void {
  const browser = deps.browserManager;
  handle("jinn:browser:listProfiles", () => browser.listProfiles());
  handle("jinn:browser:getIdentitySnapshot", () => browser.getIdentitySnapshot());
  handle("jinn:browser:upsertProfile", (_event, input: BrowserProfileUpsertInput) =>
    browser.upsertProfile(input),
  );
  handle("jinn:browser:setDefaultProfile", (_event, profileId: string) =>
    browser.setDefaultProfile(profileId),
  );
  handle("jinn:browser:deleteProfile", (_event, profileId: string) =>
    browser.deleteProfile(profileId),
  );
  handle("jinn:browser:upsertSite", (_event, input: BrowserSiteUpsertInput) =>
    browser.upsertSite(input),
  );
  handle("jinn:browser:deleteSite", (_event, siteId: string) =>
    browser.deleteSite(siteId),
  );
  handle("jinn:browser:reorderProfiles", (_event, orderedProfileIds: readonly string[]) =>
    browser.reorderProfiles(orderedProfileIds),
  );
  handle("jinn:browser:setSiteRoutingEnabled", (_event, siteId: string, enabled: boolean) =>
    browser.setSiteRoutingEnabled(siteId, enabled),
  );
  handle("jinn:browser:listAlwaysAskRules", () => browser.listAlwaysAskRules());
  handle("jinn:browser:addAlwaysAskRule", (_event, rule: BrowserAlwaysAskRule) => browser.addAlwaysAskRule(rule));
  handle("jinn:browser:removeAlwaysAskRule", (_event, rule: BrowserAlwaysAskRule) => browser.removeAlwaysAskRule(rule));
  handle("jinn:browser:listMandates", (_event, threadId?: string) => deps.mandates.list(threadId));
  handle("jinn:browser:revokeMandate", (_event, threadId: string, site?: string, scopeId?: string, profileId?: string) =>
    deps.mandates.revoke(threadId, site, scopeId, profileId),
  );
  handle("jinn:browser:pickChromeDirectory", async () => {
    const res = await dialog.showOpenDialog({
      title: "选择本机 Google Chrome 数据目录",
      defaultPath: browser.getIdentitySnapshot().authorizedChromeDir || defaultSystemChromeDir(),
      properties: ["openDirectory"],
    });
    if (res.canceled || res.filePaths.length === 0) return null;
    const picked = res.filePaths[0]!;
    browser.setAuthorizedChromeDir(picked);
    return picked;
  });
  handle("jinn:browser:syncFromChrome", (_event, options?: ChromeSyncOptions) =>
    browser.syncFromChrome(options),
  );
  handle(
    "jinn:browser:openTab",
    async (_event, tabId: string, profileId: string, url?: string, threadId?: string): Promise<void> => {
      await browser.openTab(tabId, profileId, url, threadId);
    },
  );
  handle("jinn:browser:closeTab", (_event, tabId: string) => browser.closeTab(tabId));
  handle("jinn:browser:setActiveTab", (_event, tabId: string) => browser.setActiveTab(tabId));
  handle("jinn:browser:getLiveState", () => browser.getLiveState());
  handle("jinn:browser:getPreview", (_event, profileId: string, tabId: string) => browser.getPreview(profileId, tabId));
  handle("jinn:browser:sendManualInput", (_event, profileId: string, tabId: string, input: BrowserManualInput) =>
    browser.sendManualInput(profileId, tabId, input),
  );
  handle(
    "jinn:browser:setViewport",
    (_event, tabId: string | null, bounds: BrowserViewportRect | null, profileId?: string) => {
      browser.setViewport(tabId, bounds, profileId);
    },
  );
  handle("jinn:browser:goBack", (_event, tabIdOrProfileId: string) =>
    browser.goBack(tabIdOrProfileId),
  );
  handle("jinn:browser:goForward", (_event, tabIdOrProfileId: string) =>
    browser.goForward(tabIdOrProfileId),
  );
  handle("jinn:browser:reload", (_event, tabIdOrProfileId: string) =>
    browser.reload(tabIdOrProfileId),
  );
  handle("jinn:browser:stopLoading", (_event, tabIdOrProfileId: string) =>
    browser.stopLoading(tabIdOrProfileId),
  );
  handle("jinn:browser:openDevTools", (_event, tabIdOrProfileId: string) =>
    browser.openDevTools(tabIdOrProfileId),
  );
  handle("jinn:browser:openExternal", (_event, url: string) =>
    browser.openExternal(url),
  );
  handle("jinn:browser:openArtifact", (_event, path: string) => browser.openArtifact(path));
  handle("jinn:browser:revealArtifact", (_event, path: string) => browser.revealArtifact(path));
  handle("jinn:browser:loginIdentity", (_event, profileId?: string, url?: string) => browser.loginIdentity(profileId, url));
  handle("jinn:browser:takeOver", (_event, tabIdOrProfileId?: string, reason?: string) => browser.takeOver(tabIdOrProfileId, reason));
  handle("jinn:browser:handBack", (_event, tabIdOrProfileId?: string) => browser.handBack(tabIdOrProfileId));
  handle("jinn:browser:popOut", (_event, tabIdOrProfileId?: string) => browser.popOut(tabIdOrProfileId));
  handle("jinn:browser:dock", (_event, tabIdOrProfileId?: string) => browser.dock(tabIdOrProfileId));
  handle("jinn:browser:declineHandoff", (_event, threadId?: string) => browser.declineHandoff(threadId));
  handle("jinn:browser:clearSession", (_event, profileId: string) =>
    browser.clearProfileSession(profileId),
  );
  handle("jinn:browser:completeHandoff", (_event, profileId: string) =>
    browser.completeHandoff(profileId),
  );
  handle("jinn:browser:setOverlayActive", (_event, active: boolean) =>
    browser.setOverlayActive(active),
  );
}
