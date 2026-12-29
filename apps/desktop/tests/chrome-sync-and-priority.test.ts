import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { BrowserControlGate } from "../src/main/browser/browserControlGate";
import { BrowserHandoffs } from "../src/main/browser/browserHandoff";
import { BrowserIdentityStore } from "../src/main/browser/browserIdentityStore";
import {
  isDisconnectedCdpMcpReply,
  reconcileBrowserIdentitiesOnStartup,
  settleHandBackHandoff,
} from "../src/main/browser/browserManagerOps";
import { resolveBoundNavigateProfileId } from "../src/main/browser/browserTabSync";
import { registrableRootDomain, rootDomainFamilyMatches } from "../src/main/browser/browserUrl";
import { discoverChromeProfiles, extractChromeBookmarks, syncFromSystemChrome } from "../src/main/browser/chromeSyncService";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    rmSync(dir, { recursive: true, force: true });
  }
});

function writeBookmarkFile(profileDir: string, barChildren: readonly Record<string, unknown>[]): void {
  writeFileSync(
    join(profileDir, "Bookmarks"),
    JSON.stringify({
      version: 1,
      roots: {
        bookmark_bar: { name: "书签栏", type: "folder", children: barChildren },
        other: { name: "其他书签", type: "folder", children: [] },
        synced: { name: "移动设备书签", type: "folder", children: [] },
      },
    }),
    "utf8",
  );
}

describe("Browser identities, factual login status, and explicit Chrome sync", () => {
  it("refuses to read Chrome before the user explicitly authorizes a Chrome directory", async () => {
    const root = makeTempDir("jinn-chrome-unauth-");
    const store = new BrowserIdentityStore(root);
    await expect(syncFromSystemChrome(store)).rejects.toThrow(/尚未授权本机 Chrome 目录/u);
  });

  it("syncs ONLY profile names and bookmarks, never reads Chrome Cookies, and never retires the default identity", async () => {
    const root = makeTempDir("jinn-chrome-sync-");
    const chromeDir = join(root, "GoogleChrome");
    const userDataDir = join(root, "jinn-userdata");
    const isolatedRoot = join(userDataDir, "jinn", "chrome-profiles");

    const defDir = join(chromeDir, "Default");
    const bizDir = join(chromeDir, "Profile 1");
    const sysDir = join(chromeDir, "System Profile");
    mkdirSync(defDir, { recursive: true });
    mkdirSync(join(bizDir, "Network"), { recursive: true });
    mkdirSync(sysDir, { recursive: true });

    writeFileSync(
      join(chromeDir, "Local State"),
      JSON.stringify({
        profile: {
          info_cache: {
            Default: { name: "Personal", user_name: "me@mail.example" },
            "Profile 1": { name: "Business", user_name: "biz@mail.example" },
            "System Profile": { name: "System" },
          },
        },
      }),
      "utf8",
    );

    writeBookmarkFile(defDir, [
      { type: "url", name: "GitHub Docs", url: "https://docs.github.com/en" },
      { type: "url", name: "个人 Gmail", url: "https://mail.google.com/mail/u/0/" },
      { type: "url", name: "Shared Tool", url: "https://shared-tool.io/personal" },
      { type: "url", name: "Chrome 设置", url: "chrome://settings" },
      { type: "url", name: "Google SSO", url: "https://accounts.google.com/signin" },
    ]);
    writeBookmarkFile(bizDir, [
      {
        type: "folder",
        name: "商业后台",
        children: [
          { type: "url", name: "Google AdSense", url: "https://adsense.google.com/adsense/u/0/home" },
          { type: "url", name: "Search Console", url: "https://search.google.com/search-console" },
          { type: "url", name: "Shared Tool Biz", url: "https://shared-tool.io/biz" },
        ],
      },
    ]);

    // Plant unreadable dummy Cookies files inside Chrome profiles: Chrome sync must never open them.
    writeFileSync(join(defDir, "Cookies"), "NOT_A_VALID_SQLITE_DB", "utf8");
    writeFileSync(join(bizDir, "Network", "Cookies"), "NOT_A_VALID_SQLITE_DB", "utf8");

    const discovered = discoverChromeProfiles(chromeDir);
    expect(discovered.map((p) => `${p.dirName}:${p.name}`)).toEqual(["Default:Personal", "Profile 1:Business"]);
    expect(extractChromeBookmarks(defDir, "Default")).toHaveLength(3);

    const store = new BrowserIdentityStore(userDataDir);
    const preSnap = store.upsertProfile({
      name: "Personal",
      mode: "isolated-partition",
      accountHint: "me@mail.example",
      chromeProfileDir: "Default",
    });
    const prePersonal = preSnap.profiles.find((p) => p.name === "Personal")!;
    const existingJinnCookiesPath = join(isolatedRoot, prePersonal.id, "Default", "Cookies");
    mkdirSync(join(isolatedRoot, prePersonal.id, "Default"), { recursive: true });
    writeFileSync(existingJinnCookiesPath, "EXISTING_JINN_COOKIES_MUST_SURVIVE", "utf8");

    const res = await syncFromSystemChrome(store, { chromeDir });
    expect(res.profiles).toHaveLength(2);
    expect(res.profiles.every((p) => p.warnings.length === 0)).toBe(true);

    const personal = res.snapshot.profiles.find((p) => p.name === "Personal")!;
    const business = res.snapshot.profiles.find((p) => p.name === "Business")!;
    expect(personal.id).toBe(prePersonal.id);
    expect(personal.chromeProfileDir).toBe("Default");
    expect(personal.accountHint).toBe("me@mail.example");
    expect(business.chromeProfileDir).toBe("Profile 1");
    expect(business.accountHint).toBe("biz@mail.example");

    // Existing Jinn isolated Cookies remain untouched.
    expect(readFileSync(existingJinnCookiesPath, "utf8")).toBe("EXISTING_JINN_COOKIES_MUST_SURVIVE");

    // Default built-in identity stays present and remains the default until the user changes or deletes it.
    expect(res.snapshot.defaultProfileId).toBe("default");
    expect(res.snapshot.profiles.some((p) => p.id === "default")).toBe(true);

    // Exclude one bookmark, add a manual site, delete a Chrome bookmark, and re-sync only Personal.
    const sharedPersonalSite = res.snapshot.sites.find((s) => s.profileId === personal.id && s.domain === "shared-tool.io")!;
    store.setSiteRoutingEnabled(sharedPersonalSite.id, false);
    store.upsertSite({ name: "手工站点", url: "https://manual.example.com/", profileId: personal.id, purpose: "手工" });
    writeBookmarkFile(defDir, [
      { type: "url", name: "GitHub 改名了", url: "https://docs.github.com/en" },
      { type: "url", name: "Shared Tool", url: "https://shared-tool.io/personal" },
    ]);

    const res2 = await syncFromSystemChrome(store, { chromeDir, profileId: personal.id });
    expect(res2.profiles).toHaveLength(1);
    expect(res2.profiles[0]).toMatchObject({
      profileId: personal.id,
      bookmarksAdded: 0,
      bookmarksUpdated: 1,
      bookmarksRemoved: 1,
    });
    expect(res2.snapshot.sites.some((s) => s.domain === "manual.example.com" && !s.bookmarkOnly)).toBe(true);
    expect(res2.snapshot.sites.find((s) => s.id === sharedPersonalSite.id)?.excludedFromRouting).toBe(true);
  });

  it("keeps excludedFromRouting and bookmarkOnly when an existing site or bookmark is edited", () => {
    const root = makeTempDir("jinn-site-edit-flags-");
    const store = new BrowserIdentityStore(root);
    const manual = store.upsertSite({
      name: "手工站点",
      url: "https://manual.example.com/",
      profileId: "default",
      purpose: "手工绑定",
    });
    const site = manual.sites.find((item) => item.domain === "manual.example.com")!;
    store.setSiteRoutingEnabled(site.id, false);
    const edited = store.upsertSite({
      id: site.id,
      name: "手工站点（改名）",
      url: "https://manual.example.com/",
      profileId: "default",
      purpose: "仍应排除路由",
    });
    expect(edited.sites.find((item) => item.id === site.id)?.excludedFromRouting).toBe(true);

    store.replaceSyncedBookmarks("default", [
      { bookmarkKey: "Default|https://book.example.com/", name: "Bookmark", url: "https://book.example.com/", domain: "book.example.com", folder: "书签栏" },
    ]);
    const bookmark = store.snapshot().sites.find((item) => item.bookmarkOnly && item.domain === "book.example.com")!;
    const editedBookmark = store.upsertSite({
      id: bookmark.id,
      name: "Bookmark（改名）",
      url: "https://book.example.com/",
      profileId: "default",
      purpose: "编辑书签名称",
    });
    const after = editedBookmark.sites.find((item) => item.id === bookmark.id);
    expect(after?.bookmarkOnly).toBe(true);
    expect(after?.bookmarkKey).toBe(bookmark.bookmarkKey);
  });

  it("keeps the default identity alive when adding new identities and on startup reconcile; only explicit delete removes it", async () => {
    const root = makeTempDir("jinn-keep-default-");
    const store = new BrowserIdentityStore(root);
    const created = store.upsertProfile({ name: "工作号", mode: "isolated-partition", accountHint: "work@company.example" });
    const workId = created.profiles.find((p) => p.name === "工作号")!.id;
    expect(created.profiles.some((p) => p.id === "default")).toBe(true);
    expect(created.defaultProfileId).toBe("default");

    await reconcileBrowserIdentitiesOnStartup(store);
    const afterReconcile = store.snapshot();
    expect(afterReconcile.profiles.some((p) => p.id === "default")).toBe(true);
    expect(afterReconcile.defaultProfileId).toBe("default");

    // Only explicit user deletion removes "default".
    const afterDelete = store.deleteProfile("default");
    expect(afterDelete.profiles.some((p) => p.id === "default")).toBe(false);
    expect(afterDelete.defaultProfileId).toBe(workId);
    // Reloading from disk respects the user's explicit deletion.
    const reloaded = new BrowserIdentityStore(root).snapshot();
    expect(reloaded.profiles.some((p) => p.id === "default")).toBe(false);
  });

  it("reports factual login status in the model prompt from completed handoffs and manual site bindings", async () => {
    const root = makeTempDir("jinn-factual-login-");
    const store = new BrowserIdentityStore(root);
    const s1 = store.upsertProfile({ name: "Personal", mode: "isolated-partition", accountHint: "me@mail.example" });
    const personalId = s1.profiles.find((p) => p.name === "Personal")!.id;
    const s2 = store.upsertProfile({ name: "Business", mode: "isolated-partition", accountHint: "biz@mail.example" });
    const businessId = s2.profiles.find((p) => p.name === "Business")!.id;

    // Before any handoff or manual binding, prompt states neither has logged into sites in Jinn.
    const beforePrompt = store.formatForModelPrompt(personalId);
    expect(beforePrompt).toContain("尚未在 Jinn 登录过站点");
    expect(beforePrompt).not.toContain("在 Jinn 里登录过：");

    // Completing a handoff records the factual domain on that identity and routes future visits there.
    const handoffs = new BrowserHandoffs();
    const controlGate = new BrowserControlGate();
    const wait = handoffs.start({ profileId: personalId, threadId: "t1", reason: "登录 Notion", url: "https://www.notion.so/login" });
    const settled = settleHandBackHandoff({
      identityStore: store,
      handoffs,
      controlGate,
      profileId: personalId,
      currentUrl: "https://www.notion.so/demo/workspace",
    });
    await wait;
    expect(settled.resumed).toBe(true);

    // Manual binding on Business also appears as a factual site in the prompt.
    store.upsertSite({ name: "Linear", url: "https://linear.app/team", profileId: businessId, purpose: "研发排期" });

    const afterPrompt = store.formatForModelPrompt(personalId);
    expect(afterPrompt).toContain("在 Jinn 里登录过：notion.so");
    expect(afterPrompt).toContain("在 Jinn 里登录过：linear.app");
    expect(resolveBoundNavigateProfileId(store, "default", "https://app.notion.com/p/page", null)).toBe(personalId);
    expect(resolveBoundNavigateProfileId(store, "default", "https://linear.app/issues", null)).toBe(businessId);

    // Clearing profile session wipes recorded handoff domains cleanly.
    store.clearSignedInDomains(personalId);
    expect(store.snapshot().profiles.find((p) => p.id === personalId)?.signedInDomains).toBeUndefined();
  });

  it("tells the model where the files it saved are, so a screenshot or export can be referred to later", () => {
    const root = makeTempDir("jinn-artifact-prompt-");
    const store = new BrowserIdentityStore(root);
    const created = store.upsertProfile({ name: "工作号", mode: "isolated-partition" });
    const workId = created.profiles.find((p) => p.name === "工作号")!.id;
    const files = [
      { path: "/tmp/jinn/artifacts/2026-12-08/Jinn-验收临时页.pdf", at: "2026-12-08T12:00:00.000Z" },
      { path: "/tmp/jinn/artifacts/2026-12-08/notion-7-todo (2).png", at: "2026-12-08T11:59:00.000Z" },
    ];
    const prompt = store.formatForModelPrompt(workId, files);
    expect(prompt).toContain("最近保存的文件");
    expect(prompt).toContain("/tmp/jinn/artifacts/2026-12-08/Jinn-验收临时页.pdf");
    expect(prompt).toContain("保留 7 天");
    // With nothing saved, the section is not there at all.
    expect(store.formatForModelPrompt(workId)).not.toContain("最近保存的文件");
  });

  it("routes by Profile Priority across exact subdomains, registrable roots, product aliases, and default fallback", () => {
    expect(registrableRootDomain("app.notion.com")).toBe("notion.com");
    expect(registrableRootDomain("a.b.example.co.uk")).toBe("example.co.uk");
    expect(rootDomainFamilyMatches("app.notion.com", "notion.so")).toBe(true);
    expect(rootDomainFamilyMatches("mail.google.com", "adsense.google.com")).toBe(false);

    const root = makeTempDir("jinn-priority-route-");
    const store = new BrowserIdentityStore(root);
    const p1 = store.upsertProfile({ name: "Personal", mode: "isolated-partition", accountHint: "me@mail.example" });
    const personalId = p1.profiles.find((p) => p.name === "Personal")!.id;
    const p2 = store.upsertProfile({ name: "Business", mode: "isolated-partition", accountHint: "biz@mail.example" });
    const businessId = p2.profiles.find((p) => p.name === "Business")!.id;

    store.replaceSyncedBookmarks(businessId, [
      { bookmarkKey: "b1", name: "AdSense", url: "https://adsense.google.com/adsense/u/0/home", domain: "adsense.google.com", folder: "商业" },
      { bookmarkKey: "b2", name: "GSC", url: "https://search.google.com/search-console", domain: "search.google.com", folder: "商业" },
      { bookmarkKey: "b3", name: "Shared Biz", url: "https://shared-tool.io/biz", domain: "shared-tool.io", folder: "商业" },
    ]);
    store.replaceSyncedBookmarks(personalId, [
      { bookmarkKey: "p1", name: "Notion", url: "https://www.notion.so/demo", domain: "notion.so", folder: "个人" },
      { bookmarkKey: "p2", name: "Gmail", url: "https://mail.google.com/mail/u/0/", domain: "mail.google.com", folder: "个人" },
      { bookmarkKey: "p3", name: "GitHub Docs", url: "https://docs.github.com/en", domain: "docs.github.com", folder: "个人" },
      { bookmarkKey: "p4", name: "Shared Personal", url: "https://shared-tool.io/me", domain: "shared-tool.io", folder: "个人" },
    ]);

    store.reorderProfiles([businessId, personalId, "default"]);
    store.setDefaultProfile(personalId);

    expect(store.resolveRouteForUrl("https://adsense.google.com/adsense/u/0/pub-1/home")).toMatchObject({
      status: "resolved",
      profile: { id: businessId },
    });
    expect(store.resolveRouteForUrl("https://mail.google.com/mail/u/0/#inbox")).toMatchObject({
      status: "resolved",
      profile: { id: personalId },
    });
    expect(resolveBoundNavigateProfileId(store, "default", "https://app.notion.com/p/demo-profile/resume", null)).toBe(personalId);
    expect(resolveBoundNavigateProfileId(store, "default", "https://github.com/demo/jinn", null)).toBe(personalId);

    const docsRoute = store.resolveRouteForUrl("https://docs.google.com/document/d/1");
    expect(docsRoute).toMatchObject({ status: "resolved", profile: { id: personalId } });
    expect(docsRoute.status === "resolved" ? docsRoute.matchedSite : null).toBeUndefined();
    expect(resolveBoundNavigateProfileId(store, personalId, "https://shared-tool.io/dashboard", null)).toBe(businessId);

    store.reorderProfiles([personalId, businessId, "default"]);
    expect(resolveBoundNavigateProfileId(store, businessId, "https://shared-tool.io/dashboard", null)).toBe(personalId);

    const sharedPersonal = store.snapshot().sites.find((s) => s.profileId === personalId && s.domain === "shared-tool.io")!;
    store.setSiteRoutingEnabled(sharedPersonal.id, false);
    expect(resolveBoundNavigateProfileId(store, personalId, "https://shared-tool.io/dashboard", null)).toBe(businessId);
  });

  it("detects CDP reconnect replies and reports actionable errors for missing Chrome directories", async () => {
    expect(
      isDisconnectedCdpMcpReply({
        result: { isError: true, content: [{ text: "Error: browserBackend.callTool: Target page, context or browser has been closed" }] },
      }),
    ).toBe(true);
    expect(isDisconnectedCdpMcpReply({ result: { isError: true, content: [{ text: "Error: Tab 1 not found" }] } })).toBe(false);
    expect(
      isDisconnectedCdpMcpReply({ result: { isError: false, content: [{ text: "Target page, context or browser has been closed" }] } }),
    ).toBe(false);

    const root = makeTempDir("jinn-chrome-missing-");
    const store = new BrowserIdentityStore(root);
    const partDir = join(root, "Partitions", "jinn-agent-browser");
    mkdirSync(partDir, { recursive: true });
    writeFileSync(join(partDir, "Cookies"), "KEEP_ME", "utf8");
    await expect(syncFromSystemChrome(store, { chromeDir: join(root, "does-not-exist") })).rejects.toThrow(
      /未找到本机 Chrome 数据目录.*未受影响/u,
    );
    expect(existsSync(join(partDir, "Cookies"))).toBe(true);
  });
});
