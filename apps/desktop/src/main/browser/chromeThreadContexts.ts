import { chromium, type Browser, type BrowserContext, type Page } from "playwright";

interface ProfileConnection {
  readonly endpoint: string;
  readonly browser: Promise<Browser>;
  readonly ready: Map<string, BrowserContext>;
  readonly contexts: Map<string, Promise<BrowserContext>>;
}

/** The persistent profile is the login source. No agent backend is attached to its default context. */
export class ChromeThreadContexts {
  private readonly profiles = new Map<string, ProfileConnection>();
  private readonly targetIds = new WeakMap<Page, string>();

  has(profileId: string): boolean {
    return this.profiles.has(profileId);
  }

  hasOther(profileId: string, threadId: string): boolean {
    const profile = this.profiles.get(profileId);
    if (!profile) return false;
    return [...profile.contexts.keys()].some(id => id !== threadId && profile.ready.get(id)?.pages().length !== 0);
  }

  async ensure(profileId: string, endpoint: string, threadId: string): Promise<BrowserContext> {
    if (!threadId) throw new Error("无法确定网页所属对话，未打开浏览器。");
    let profile = this.profiles.get(profileId);
    if (!profile || profile.endpoint !== endpoint) {
      const browser = chromium.connectOverCDP(endpoint, { noDefaults: true, timeout: 15_000 });
      const entry: ProfileConnection = { browser, endpoint, ready: new Map(), contexts: new Map() };
      this.profiles.set(profileId, entry);
      const forget = (): void => {
        if (this.profiles.get(profileId) === entry) this.profiles.delete(profileId);
      };
      void browser.then(b => b.once("disconnected", forget), forget);
      profile = entry;
    }
    const { contexts, ready } = profile;
    const existing = contexts.get(threadId);
    if (existing) return existing;
    const pending = profile.browser.then(async browser => {
      const source = browser.contexts()[0];
      if (!source) throw new Error("浏览器身份尚未就绪，请重新打开网页。");
      // Copy the identity's login state in memory only. Subsequent writes stay local to this conversation.
      const context = await browser.newContext({ storageState: await source.storageState(), viewport: null });
      ready.set(threadId, context);
      context.once("close", () => { contexts.delete(threadId); ready.delete(threadId); });
      return context;
    });
    contexts.set(threadId, pending);
    try { return await pending; }
    catch (error) { contexts.delete(threadId); throw error; }
  }

  async targetId(page: Page): Promise<string> {
    const cached = this.targetIds.get(page);
    if (cached) return cached;
    const session = await page.context().newCDPSession(page);
    try {
      const { targetInfo } = await session.send("Target.getTargetInfo");
      this.targetIds.set(page, targetInfo.targetId);
      return targetInfo.targetId;
    } finally {
      if (!page.isClosed()) await session.detach();
    }
  }

  /** Playwright order is the order of browser_tabs indices, unlike /json/list's recency order. */
  async targets(profileId: string): Promise<Map<string, string>> {
    const targets = new Map<string, string>();
    for (const [threadId, context] of this.profiles.get(profileId)?.ready ?? []) {
      for (const page of context.pages()) {
        try { targets.set(await this.targetId(page), threadId); }
        catch (error) { if (!page.isClosed()) throw error; }
      }
    }
    return targets;
  }

  async release(threadId: string): Promise<void> {
    for (const { contexts } of this.profiles.values()) {
      const pending = contexts.get(threadId);
      if (pending) await (await pending).close();
    }
  }

  forget(profileId: string): void {
    this.profiles.delete(profileId);
  }
}
