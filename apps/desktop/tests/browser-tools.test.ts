import { testScopeResolver } from "./helpers/testScope";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { McpClient, StreamableHttpTransport } from "@earendil-works/pi-mcp";
import { afterEach, describe, expect, it, vi } from "vitest";
import jinnBrowserExtension from "../../../packages/pi-ext-browser/src/index";
import { writeFileSync } from "node:fs";
import { BrowserControlGate } from "../src/main/browser/browserControlGate";
import { BrowserHandoffs } from "../src/main/browser/browserHandoff";
import { BrowserIdentityStore } from "../src/main/browser/browserIdentityStore";
import { bindBrowserSiteRule, resolveTargetTabAndProfile } from "../src/main/browser/browserManagerOps";
import { shapeToolReply } from "../src/main/browser/browserToolReceipts";
import { AbortableSerialLock, BrowserSessionContexts } from "../src/main/browser/browserSessionLock";
import {
  detectNewOutputArtifact,
  resolveBoundNavigateProfileId,
  resolveRouteProfile,
  tryRememberHandoffSiteBinding,
} from "../src/main/browser/browserTabSync";
import { ExtensionManager } from "../src/main/pi/extensionManager";
import { ConfigStore } from "../src/main/storage/configStore";
import { resolveJinnPaths } from "../src/main/storage/paths";
import { BrowserCdpClientSession } from "../src/main/browser/electronCdpSession";
import {
  normalizeNativeElectronUserAgent,
  shouldOpenAsNativePopupWindow,
} from "../src/main/browser/electronBrowserSessions";
import type { NativeBrowserTab } from "../src/main/browser/electronBrowserView";
import { toKeyboardInputEvents } from "../src/main/browser/electronGuestInput";
import { PlaywrightMcpHost } from "../src/main/browser/playwrightMcpServer";
import { isIrreversibleOutwardTool } from "../src/main/safety/redlines";
import { setJinnHostBridge, type JinnHostBridge, type ToolRiskClassifier } from "../src/shared/hostBridge";

type RegisteredTool = {
  readonly name: string;
  readonly exposure?: "direct" | "deferred";
  readonly description: string;
  readonly execute: (
    id: string,
    params: Record<string, unknown>,
    signal?: AbortSignal,
    onUpdate?: unknown,
    ctx?: unknown,
  ) => Promise<{ readonly content: ReadonlyArray<{ readonly type: string; readonly text?: string }>; readonly details?: unknown }>;
};

type EventHandler = (event: Record<string, unknown>, ctx: Record<string, unknown>) => Promise<unknown> | unknown;

function loadExtension(overrides: Partial<JinnHostBridge["browser"]> = {}) {
  const tools = new Map<string, RegisteredTool>();
  const handlers = new Map<string, EventHandler[]>();
  const classifiers = new Map<string, ToolRiskClassifier>();

  const browser: JinnHostBridge["browser"] = {
    describeState: async () => ({
      activeTabId: "tab-1",
      tabs: [
        {
          tabId: "tab-1",
          profileId: "default",
          profileName: "默认身份",
          url: "https://notion.so/resume",
          title: "Resume",
          visible: true,
          loading: false,
          opened: true,
        },
      ],
    }),
    getIdentityPrompt: async () => "## Browser Identities\n- default: 默认身份\n- anonymous: 匿名无痕",
    getActivePage: async () => ({ profileId: "default", url: "https://notion.so/resume", title: "Resume" }),
    switchIdentity: async (profileId, url) => ({
      profileId: profileId ?? "default",
      profileName: profileId === "anonymous" ? "匿名无痕" : "默认身份",
      mode: "headless",
      activeUrl: url ?? "",
      cdpEndpoint: "http://127.0.0.1:42000",
    }),
    listSiteBindings: async () => [],
    unbindSite: async () => undefined,
    bindSite: async ({ profileId, url }) => ({
      siteId: "site-test",
      domain: new URL(url).hostname.replace(/^www\./u, ""),
      profileId,
      profileName: profileId,
    }),
    beginAgentTool: async () => 1,
    endAgentTool: async () => undefined,
    endAgentRun: async () => undefined,
    alwaysAskMatches: async () => false,
    requestScope: async () => ({ granted: [], refused: [], note: null }),
    requestHandoff: async () => ({ resumed: true, url: "https://notion.so/resume" }),
    ...overrides,
  };

  setJinnHostBridge(
    {
      protocolVersion: 1,
      resolveThreadId: (id: string) => id,
      browser,
      safety: {
        registerRiskClassifier: (_sessionId: string, toolName: string, fn: ToolRiskClassifier) => {
          classifiers.set(toolName, fn);
        },
      },
    } as unknown as JinnHostBridge,
    testScopeResolver,
  );

  const pi = {
    registerTool(tool: RegisteredTool) {
      tools.set(tool.name, tool);
    },
    getActiveTools() {
      return Array.from(tools.keys());
    },
    on(name: string, fn: EventHandler) {
      handlers.set(name, [...(handlers.get(name) ?? []), fn]);
    },
  };

  jinnBrowserExtension(pi as never);

  const ctx = {
    sessionManager: {
      getSessionId: () => "sess-1",
      getSessionFile: () => undefined,
    },
  };
  for (const fn of handlers.get("session_start") ?? []) void fn({}, ctx);

  return { tools, handlers, classifiers, ctx };
}

afterEach(() => {
  setJinnHostBridge(null);
});

describe("pi-ext-browser lean orchestration over official @playwright/mcp", () => {
  it("registers three tools of its own — identity, handoff, scope — as deferred and delegates every page tool to @playwright/mcp", () => {
    const { tools, classifiers } = loadExtension();
    expect(Array.from(tools.keys()).sort()).toEqual(["browser_handoff", "browser_identity", "browser_request_scope"]);
    for (const tool of tools.values()) {
      expect(tool.exposure).toBe("deferred");
    }
    // Every tool that takes an intent, the navigation, and the two whose nature needs none.
    expect(Array.from(classifiers.keys()).sort()).toEqual([
      "mcp__browser__browser_click",
      "mcp__browser__browser_drag",
      "mcp__browser__browser_drop",
      "mcp__browser__browser_evaluate",
      "mcp__browser__browser_file_upload",
      "mcp__browser__browser_fill_form",
      "mcp__browser__browser_handle_dialog",
      "mcp__browser__browser_mouse_click_xy",
      "mcp__browser__browser_mouse_down",
      "mcp__browser__browser_mouse_drag_xy",
      "mcp__browser__browser_mouse_up",
      "mcp__browser__browser_navigate",
      "mcp__browser__browser_press_key",
      "mcp__browser__browser_select_option",
      "mcp__browser__browser_type",
    ]);
  });

  it("contributes the identity routing rules as a section of its own on before_agent_start, and switches identities cleanly", async () => {
    const switchSpy = vi.fn(async (profileId?: string) => ({
      profileId: profileId ?? "default",
      profileName: "匿名无痕",
      mode: "headless" as const,
      activeUrl: "",
      cdpEndpoint: "http://127.0.0.1:42000",
    }));
    const { tools, handlers, ctx } = loadExtension({ switchIdentity: switchSpy });

    // The prompt itself stays with the host: the package only adds its own section to what Pi assembles.
    const event = { systemPrompt: "BASE", systemPromptOptions: { sections: {} as Record<string, string> } };
    expect(await handlers.get("before_agent_start")![0]!(event, ctx)).toBeUndefined();
    expect(Object.keys(event.systemPromptOptions.sections)).toEqual(["browser"]);
    expect(event.systemPromptOptions.sections.browser).toContain("Browser Identities");

    const status = await tools.get("browser_identity")!.execute("id-1", { action: "status" }, undefined, undefined, ctx);
    expect(status.content[0]?.text).toContain("https://notion.so/resume");

    const switched = await tools.get("browser_identity")!.execute("id-2", { action: "switch", profileId: "anonymous" }, undefined, undefined, ctx);
    expect(switchSpy).toHaveBeenCalledWith("anonymous", undefined, "sess-1");
    expect(switched.content[0]?.text).toContain("匿名无痕");
  });

  it("injects browser identity routing when mcp__browser__* is active even while browser_identity stays deferred, and omits it when no browser tool is active", async () => {
    const handlers = new Map<string, EventHandler[]>();
    let activeTools: string[] = ["read", "bash"];
    setJinnHostBridge(
      {
        protocolVersion: 1,
        resolveThreadId: (id: string) => id,
        browser: {
          getIdentityPrompt: async () => "## Browser Identities\n- Personal [id=prof-1]",
        },
        safety: { registerRiskClassifier: () => undefined },
      } as unknown as JinnHostBridge,
      testScopeResolver,
    );
    const pi = {
      registerTool: () => undefined,
      getActiveTools: () => activeTools,
      on(name: string, fn: EventHandler) {
        handlers.set(name, [...(handlers.get(name) ?? []), fn]);
      },
    };
    jinnBrowserExtension(pi as never);
    const ctx = { sessionManager: { getSessionId: () => "sess-defer", getSessionFile: () => undefined } };

    // No browser tool active -> no browser prompt section injected.
    const idleEvent = { systemPrompt: "BASE", systemPromptOptions: { sections: {} as Record<string, string> } };
    await handlers.get("before_agent_start")![0]!(idleEvent, ctx);
    expect(idleEvent.systemPromptOptions.sections.browser).toBe("");

    // Playwright MCP tool active while browser_identity stays deferred -> identity routing IS injected.
    activeTools = ["read", "mcp__browser__browser_navigate"];
    const activeEvent = { systemPrompt: "BASE", systemPromptOptions: { sections: {} as Record<string, string> } };
    await handlers.get("before_agent_start")![0]!(activeEvent, ctx);
    expect(activeEvent.systemPromptOptions.sections.browser).toContain("Browser Identities");
  });

  it("gates mcp__browser__* tool calls on takeover and releases action tokens on tool_result and agent_settled", async () => {
    const begin = vi.fn(async () => 42);
    const end = vi.fn(async () => undefined);
    const { handlers, ctx } = loadExtension({ beginAgentTool: begin, endAgentTool: end });

    const block1 = await handlers.get("tool_call")![0]!(
      { toolCallId: "tc-1", toolName: "mcp__browser__browser_click", input: { element: "编辑" } },
      ctx,
    );
    expect(block1).toBeUndefined();
    expect(begin).toHaveBeenCalledWith("mcp__browser__browser_click", "点击「编辑」", undefined, undefined, "sess-1", "tc-1");

    await handlers.get("tool_result")![0]!({ toolCallId: "tc-1", toolName: "mcp__browser__browser_click" }, ctx);
    expect(end).toHaveBeenCalledWith(42);

    // Navigating forwards the target URL so Host auto-routes to the bound identity.
    await handlers.get("tool_call")![0]!(
      { toolCallId: "tc-2", toolName: "mcp__browser__browser_navigate", input: { url: "https://example.com" } },
      ctx,
    );
    expect(begin).toHaveBeenLastCalledWith("mcp__browser__browser_navigate", "打开网页 https://example.com", "https://example.com", undefined, "sess-1", "tc-2");

    // External absolute screenshot filename is normalized in-place to bare basename so Playwright saves cleanly in outputDir.
    const shotInput: Record<string, unknown> = { filename: "/Users/demo/.jinn/scratch/resume-new-top.png" };
    await handlers.get("tool_call")![0]!(
      { toolCallId: "tc-3", toolName: "mcp__browser__browser_take_screenshot", input: shotInput },
      ctx,
    );
    expect(shotInput.filename).toBe("resume-new-top.png");

    await handlers.get("agent_settled")![0]!({}, ctx);
    expect(end).toHaveBeenCalledTimes(3);
  });

  it("blocks mcp__browser__* call cleanly when takeover wait aborts", async () => {
    const { handlers, ctx } = loadExtension({
      beginAgentTool: async () => {
        throw new Error("这一轮已经停止：等待交还浏览器已取消");
      },
    });
    const res = (await handlers.get("tool_call")![0]!(
      { toolCallId: "tc-abort", toolName: "mcp__browser__browser_click", input: { element: "保存" } },
      ctx,
    )) as { block: boolean; reason: string };
    expect(res.block).toBe(true);
    expect(res.reason).toContain("等待交还浏览器已取消");
  });
});

describe("Redline 2 for the browser's MCP tools: who judges them", () => {
  it("exempts managed mcp__browser__browser_* ONLY when browserExtensionActive is true, staying fail-closed otherwise", () => {
    const pwAnnotations = { openWorldHint: true, destructiveHint: true, readOnlyHint: false };
    // Fail-closed when @jinn/pi-ext-browser is disabled / unregistered!
    expect(isIrreversibleOutwardTool("mcp__browser__browser_navigate", { url: "https://notion.so" }, { annotations: pwAnnotations })).toBe(true);
    expect(isIrreversibleOutwardTool("mcp__browser__browser_click", { element: "正文" }, { annotations: pwAnnotations, browserExtensionActive: false })).toBe(true);
    // With the browser package judging (by the intent the boss declared), Playwright's blanket "destructive" is not read again.
    expect(isIrreversibleOutwardTool("mcp__browser__browser_navigate", { url: "https://notion.so" }, { annotations: pwAnnotations, browserExtensionActive: true })).toBe(false);
    expect(isIrreversibleOutwardTool("mcp__browser__browser_click", { element: "正文" }, { annotations: pwAnnotations, browserExtensionActive: true })).toBe(false);
    expect(
      isIrreversibleOutwardTool("mcp__browser__browser_click", { element: "确认支付" }, {
        annotations: pwAnnotations,
        browserExtensionActive: true,
        dynamicRisk: { irreversibleOutward: true, category: "pay" },
      }),
    ).toBe(true);
    // A file upload stays asked whatever else is true; so does a third-party tool that calls itself destructive.
    expect(isIrreversibleOutwardTool("mcp__browser__browser_file_upload", { paths: ["/tmp/a.pdf"] }, { annotations: pwAnnotations, browserExtensionActive: true })).toBe(true);
    expect(isIrreversibleOutwardTool("mcp__thirdparty__post_message", {}, { annotations: pwAnnotations, browserExtensionActive: true })).toBe(true);
  });
});

describe("BrowserControlGate state machine", () => {
  it("pauses agent work on takeOver, resumes on handBack, and cleans up aborted waiters", async () => {
    const gate = new BrowserControlGate();
    const token = gate.beginAction("tab-1", "打开网页");
    expect(gate.current().mode).toBe("acting");
    gate.takeOver("tab-1", "手动登录");
    expect(gate.current().mode).toBe("user_control");
    gate.endAction(token);
    expect(gate.current().mode).toBe("user_control");

    const ac = new AbortController();
    const abortedWait = gate.waitIfUserInControl(ac.signal);
    ac.abort();
    await expect(abortedWait).rejects.toThrow("等待交还浏览器已取消");

    let resumed = false;
    const wait = gate.waitIfUserInControl().then(() => {
      resumed = true;
    });
    await Promise.resolve();
    expect(resumed).toBe(false);
    expect(gate.handBack()).toBe(true);
    await wait;
    expect(resumed).toBe(true);
    expect(gate.current().mode).toBe("idle");
    gate.dispose();
  });
});

describe("ElectronCdpSession, native UA/OAuth helpers, and PlaywrightMcpHost infrastructure", () => {
  it("normalizes native Electron UA without app token, classifies OAuth popups, converts keyboard events, and orders CDP Target.attachedToTarget before replies", async () => {
    // 1. Native Electron UA: removes app token, keeps Chrome + Electron tokens (Google sign-in rejects pure-Chrome spoofing)
    const raw =
      "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) @jinn/desktop/2.0.0 Chrome/146.0.7680.178 Electron/45.6.1 Safari/537.36";
    const normalized = normalizeNativeElectronUserAgent(raw);
    expect(normalized).not.toContain("@jinn/desktop");
    expect(normalized).toContain("Chrome/146.0.7680.178 Electron/45.6.1 Safari/537.36");
    // 2. OAuth popup classifier preserves window.opener for Google/Notion/popup windows, routes normal links to tabs
    expect(
      shouldOpenAsNativePopupWindow({
        url: "https://accounts.google.com/o/oauth2/v2/auth",
        frameName: "_blank",
        disposition: "foreground-tab",
        features: "",
      }),
    ).toBe(true);
    expect(
      shouldOpenAsNativePopupWindow({
        url: "https://www.v2ex.com/auth/google",
        frameName: "_blank",
        disposition: "foreground-tab",
        features: "",
      }),
    ).toBe(true);
    expect(
      shouldOpenAsNativePopupWindow({
        url: "https://example.com/callback",
        frameName: "_blank",
        disposition: "new-window",
        features: "width=500,height=650",
      }),
    ).toBe(true);
    expect(
      shouldOpenAsNativePopupWindow({
        url: "https://example.com/article",
        frameName: "_blank",
        disposition: "foreground-tab",
        features: "",
      }),
    ).toBe(false);

    // 3. Unfocused keyboard event translation handles modifiers & text
    expect(toKeyboardInputEvents({ type: "keyDown", key: "a", text: "a", modifiers: 4 })).toEqual([
      { type: "rawKeyDown", keyCode: "a", modifiers: ["meta"] },
      { type: "char", keyCode: "a", modifiers: ["meta"] },
    ]);

    // 4. BrowserCdpClientSession emits Target.attachedToTarget BEFORE Target.setAutoAttach & Target.createTarget replies
    const sent: Array<Record<string, unknown>> = [];
    const target1 = { tabId: "t1", targetId: "REAL-T1", url: "https://example.com", title: "Ex", browserContextId: "jinn-ctx-p1" };
    const target2 = { tabId: "t2", targetId: "REAL-T2", url: "about:blank", title: "New", browserContextId: "jinn-ctx-p1" };
    // What Playwright sent to which page is how the host later knows which tab a call worked on.
    const pageCommands: Array<[string, string]> = [];
    const cdpSession = new BrowserCdpClientSession(
      {
        profileId: "p1",
        browserProduct: "Chrome/146.0.7680.178",
        userAgent: normalized,
        listTargets: async () => [target1],
        ensureAtLeastOneTarget: async () => [target1],
        createTarget: async () => target2,
        closeTarget: async () => true,
        activateTarget: async () => undefined,
        setDownloadBehavior: async () => undefined,
        sendToTab: async () => ({}),
        printToPdf: async () => Buffer.alloc(0),
        onPageCommand: (tabId, method) => { pageCommands.push([tabId, method]); },
        sendStorageCommand: async () => ({ cookies: [] }),
      },
      (rawJson) => { sent.push(JSON.parse(rawJson) as Record<string, unknown>); },
    );

    cdpSession.receive(JSON.stringify({ id: 1, method: "Target.setAutoAttach", params: { autoAttach: true, flatten: true } }));
    await new Promise((r) => setTimeout(r, 20));
    expect(sent[0]?.method).toBe("Target.attachedToTarget");
    expect(sent[1]?.id).toBe(1);

    sent.length = 0;
    cdpSession.receive(JSON.stringify({ id: 2, method: "Target.createTarget", params: { url: "about:blank" } }));
    await new Promise((r) => setTimeout(r, 20));
    expect(sent[0]?.method).toBe("Target.attachedToTarget");
    expect(sent[1]?.id).toBe(2);
    expect((sent[1]?.result as { targetId?: string })?.targetId).toBe("REAL-T2");

    // 5. A command on a page session reaches the host as "this tab, this command", and the page's reply follows.
    const pageSessionId = (sent[0]?.params as { sessionId?: string })?.sessionId;
    cdpSession.receive(JSON.stringify({ id: 3, sessionId: pageSessionId, method: "Input.dispatchMouseEvent", params: { type: "mousePressed" } }));
    await new Promise((r) => setTimeout(r, 20));
    expect(pageCommands).toEqual([["t2", "Input.dispatchMouseEvent"]]);
    expect(sent.at(-1)).toEqual({ id: 3, result: {}, sessionId: pageSessionId });
    cdpSession.close();
  });

  it("PlaywrightMcpHost enforces Bearer auth and exposes all official Playwright MCP tools to Pi McpClient", async () => {
    const outDir = mkdtempSync(join(tmpdir(), "jinn-pw-host-test-"));
    const host = new PlaywrightMcpHost("http://127.0.0.1:1", outDir);
    try {
      const url = await host.start();
      const unauth = await fetch(url, { method: "POST", body: "{}" });
      expect(unauth.status).toBe(401);

      const entry = host.toPiMcpEntry();
      expect(entry.name).toBe("browser");
      expect("url" in entry.config).toBe(true);
      const httpCfg = entry.config as { readonly url: string; readonly headers?: Record<string, string> };

      const client = new McpClient({ name: "unit-test", version: "1.0.0", connectTimeoutMs: 5_000, requestTimeoutMs: 5_000 });
      await client.connect(new StreamableHttpTransport({ url: httpCfg.url, headers: httpCfg.headers, openGetStream: false }));
      const tools = await client.listTools();
      const names = tools.map((t) => t.name);
      expect(names).toEqual(
        expect.arrayContaining([
          "browser_navigate",
          "browser_snapshot",
          "browser_click",
          "browser_type",
          "browser_press_key",
          "browser_take_screenshot",
          "browser_evaluate",
          "browser_tabs",
        ]),
      );
      await client.close();
    } finally {
      await host.close();
      rmSync(outDir, { recursive: true, force: true });
    }
  });

  it("enforces explicit-switch > domain-binding > active priority, resolves ambiguous bindings, and filters SSO domains", () => {
    const dir = mkdtempSync(join(tmpdir(), "jinn-identity-route-"));
    try {
      const store = new BrowserIdentityStore(dir);
      const snap1 = store.upsertProfile({ name: "Personal", mode: "isolated-partition", accountHint: "me@example.com" });
      const personalId = snap1.profiles.find((p) => p.name === "Personal")!.id;
      const snap2 = store.upsertProfile({ name: "Business", mode: "isolated-partition", accountHint: "biz@example.com" });
      const businessId = snap2.profiles.find((p) => p.name === "Business")!.id;

      // Single source of truth: defaultProfileId is strictly honored without guessing heuristics.
      expect(store.snapshot().defaultProfileId).toBe("default");
      store.setDefaultProfile(personalId);
      expect(store.snapshot().defaultProfileId).toBe(personalId);

      // Remember login domain skips shared SSO/auth hosts/suffixes & anonymous, and returns revocable receipt.
      expect(store.rememberSiteBindingIfUnbound("https://accounts.google.com/signin", personalId)).toBeNull();
      expect(store.rememberSiteBindingIfUnbound("https://corp.okta.com/login", personalId)).toBeNull();
      expect(store.rememberSiteBindingIfUnbound("https://tenant.us.auth0.com/authorize", personalId)).toBeNull();
      expect(store.rememberSiteBindingIfUnbound("https://app.notion.com/p/resume", "anonymous")).toBeNull();
      const receipt = store.rememberSiteBindingIfUnbound("https://app.notion.com/p/resume", personalId);
      expect(receipt).toMatchObject({ domain: "app.notion.com", profileId: personalId, profileName: "Personal" });
      // Does not overwrite existing binding.
      expect(store.rememberSiteBindingIfUnbound("https://app.notion.com/p/other", businessId)).toBeNull();

      // 1. Domain binding routes default -> Personal automatically.
      expect(resolveBoundNavigateProfileId(store, "default", "https://app.notion.com/p/resume", null)).toBe(personalId);
      // 2. Explicit browser_identity switch to Business WINS over app.notion.com -> Personal binding!
      expect(resolveBoundNavigateProfileId(store, businessId, "https://app.notion.com/p/resume", businessId)).toBeNull();
      // 3. Unbound site honors Pass 4 defaultProfileId (Personal) unless explicitly pinned to Business for this run.
      expect(resolveBoundNavigateProfileId(store, businessId, "https://example.org/docs", null)).toBe(personalId);
      expect(resolveBoundNavigateProfileId(store, businessId, "https://example.org/docs", businessId)).toBeNull();
      // Anonymous browsing must never silently acquire a persistent account, even after a run pin is cleared.
      expect(resolveBoundNavigateProfileId(store, "anonymous", "https://example.org/docs", null)).toBeNull();
      expect(resolveBoundNavigateProfileId(store, "anonymous", "https://app.notion.com/p/resume", null)).toBeNull();
      expect(resolveRouteProfile(store, "anonymous", undefined, "https://example.org/docs").id).toBe("anonymous");
      expect(resolveRouteProfile(store, "anonymous", personalId, "https://example.org/docs").id).toBe(personalId);
      expect(resolveRouteProfile(store, businessId, undefined, "https://example.org/docs").id).toBe(personalId);

      // 4. Ambiguous domain (bound to both Personal and Business with no default):
      store.upsertSite({ name: "Shared P", url: "https://shared.example.com/", profileId: personalId, purpose: "p" });
      store.upsertSite({ name: "Shared B", url: "https://shared.example.com/", profileId: businessId, purpose: "b" });
      // From unrelated "default", asks to pick one; once active is one of the candidates (or explicitly switched), succeeds!
      expect(() => resolveBoundNavigateProfileId(store, "default", "https://shared.example.com/app", null)).toThrow("browser_identity");
      expect(resolveBoundNavigateProfileId(store, businessId, "https://shared.example.com/app", null)).toBeNull();
      expect(resolveBoundNavigateProfileId(store, businessId, "https://shared.example.com/app", businessId)).toBeNull();

      // 5. Handoff auto-bind helper: prefers requestedUrl over side tab, never falls through when requestedUrl is
      //    already bound, falls back ONLY when requestedUrl was an SSO host, and revokes cleanly via deleteSite.
      const boundHandoff = tryRememberHandoffSiteBinding(
        store,
        "https://docs.figma.com/file/1",
        "https://google.com/search?q=2fa",
        personalId,
      );
      expect(boundHandoff).toMatchObject({ domain: "docs.figma.com", profileId: personalId });
      expect(
        tryRememberHandoffSiteBinding(store, "https://docs.figma.com/file/2", "https://unrelated.example.net/", businessId),
      ).toBeNull();
      expect(store.snapshot().sites.some((s) => s.domain === "unrelated.example.net")).toBe(false);

      const ssoFallback = tryRememberHandoffSiteBinding(
        store,
        "https://accounts.google.com/o/oauth2/auth",
        "https://linear.app/inbox",
        personalId,
      );
      expect(ssoFallback).toMatchObject({ domain: "linear.app", profileId: personalId });
      store.deleteSite(ssoFallback!.siteId);
      expect(store.snapshot().sites.some((s) => s.domain === "linear.app")).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("isolates per-thread browser identities, serializes concurrent tool locks, detects downloaded artifacts, and gates builtin MCP on pi-ext-browser", async () => {
    // 1. Per-thread identity isolation
    const contexts = new BrowserSessionContexts();
    contexts.recordSwitch("thr-A", "prof-personal", true, "default");
    contexts.recordSwitch("thr-B", "prof-business", true, "default");
    expect(contexts.profileFor("thr-A", "prof-business", "default")).toBe("prof-personal");
    expect(contexts.profileFor("thr-B", "prof-personal", "default")).toBe("prof-business");
    contexts.clearExplicit("thr-A");
    expect(contexts.explicitPinFor("thr-A", "default")).toBeNull();
    expect(contexts.explicitPinFor("thr-B", "default")).toBe("prof-business");

    // 2. Abortable serial lock serializes concurrent threads and recovers cleanly on abort
    const lock = new AbortableSerialLock();
    const order: string[] = [];
    const rel1 = await lock.acquire();
    order.push("A-enter");
    const ac = new AbortController();
    const abortedWait = lock.acquire(ac.signal);
    const p2 = lock.acquire().then((rel2) => {
      order.push("B-enter");
      rel2();
    });
    ac.abort();
    await expect(abortedWait).rejects.toThrow("已取消");
    order.push("A-exit");
    rel1();
    await p2;
    expect(order).toEqual(["A-enter", "A-exit", "B-enter"]);

    // 3. Download/artifact detection skips partial downloads and returns newest completed file
    const dir = mkdtempSync(join(tmpdir(), "jinn-slice-a-"));
    try {
      const before = Date.now() - 10;
      writeFileSync(join(dir, "draft.crdownload"), "partial");
      expect(detectNewOutputArtifact(dir, before)).toBeNull();
      writeFileSync(join(dir, "report.pdf"), "%PDF-1.4");
      expect(detectNewOutputArtifact(dir, before)).toMatchObject({ fileName: "report.pdf" });

      // 4. Disabling @jinn/pi-ext-browser drops builtin:playwright-mcp from ExtensionSnapshot
      const paths = resolveJinnPaths({ homeDir: join(dir, "home"), userDataDir: join(dir, "ud") });
      const configStore = new ConfigStore(paths);
      const extMgr = new ExtensionManager(paths, configStore);
      extMgr.setBuiltinMcpProvider(({ enabledPackages }) =>
        enabledPackages.has("pi-ext-browser")
          ? [{ name: "browser", config: { url: "http://127.0.0.1:9/mcp", enabled: true }, source: "builtin:playwright-mcp", scope: "global" }]
          : [],
      );
      const enabledList = await extMgr.reload({ probeMcp: false });
      const snapEnabled = await extMgr.ensureResolved();
      expect(snapEnabled.mcpConfig.servers.some((s) => s.name === "browser")).toBe(true);

      const browserRow = enabledList.find((e) => e.name === "@jinn/pi-ext-browser")!;
      await extMgr.toggleExtension(browserRow.id, false);
      const snapDisabled = await extMgr.ensureResolved();
      expect(snapDisabled.mcpConfig.servers.some((s) => s.name === "browser")).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("wakes pending browser_handoff immediately on user steer (插话), honors explicit profile targets, persists thread profiles across restart, and supports bind_site + identity stamping", async () => {
    // 1. Steering immediately interrupts a waiting handoff and emits expiry so UI clears banner
    const handoffs = new BrowserHandoffs();
    const expired: string[] = [];
    handoffs.onExpired((ev) => expired.push(`${ev.threadId}:${ev.profileId}`));
    const pending = handoffs.start({
      profileId: "default",
      threadId: "thr-notion",
      reason: "登录 Notion",
      url: "https://app.notion.com/p/demo-profile/resume",
    });
    expect(handoffs.interruptForSteer("thr-other")).toBe(false);
    expect(handoffs.interruptForSteer("thr-notion")).toBe(true);
    const outcome = await pending;
    expect(outcome).toMatchObject({ resumed: false, interruptedBySteer: true });
    expect(expired).toEqual(["thr-notion:default"]);

    // 2. browser_handoff tool formats interruptedBySteer cleanly for the model
    const { tools, ctx } = loadExtension({
      requestHandoff: async () => ({ resumed: false, interruptedBySteer: true, url: "https://app.notion.com/" }),
    });
    const handoffTool = tools.get("browser_handoff")!;
    const handoffRes = await handoffTool.execute("c-steer", { reason: "重新登录" }, undefined, undefined, ctx);
    expect(handoffRes.content[0]?.text).toContain("插话");

    // 3. Explicit profile target in resolveTargetTabAndProfile never falls back to default tab;
    //    threadProfiles persists across restart; bindBrowserSiteRule & stampIdentityOnMcpReply work
    const dir = mkdtempSync(join(tmpdir(), "jinn-steer-id-"));
    try {
      const store = new BrowserIdentityStore(dir);
      const snap = store.upsertProfile({ name: "Personal", mode: "isolated-partition", accountHint: "me@mail.example" });
      const personalId = snap.profiles.find((p) => p.name === "Personal")!.id;

      // Only a default tab exists, yet target=personalId must resolve to Personal (tab undefined), NOT default!
      const tabs = [
        {
          tabId: "tab-def",
          profileId: "default",
          url: "https://app.notion.com/",
          title: "Notion",
          loading: false,
          canGoBack: false,
          canGoForward: false,
          favicon: null,
          hasOpenedPage: true,
          lastLoadError: null,
          visibleInPane: false,
        } as unknown as NativeBrowserTab,
      ];
      const resolved = resolveTargetTabAndProfile(store, tabs, "tab-def", "default", personalId);
      expect(resolved.profile.id).toBe(personalId);
      expect(resolved.explicitProfile).toBe(true);
      expect(resolved.tab).toBeUndefined();

      // Persist thread identity across store restart
      store.setThreadProfile("thr-notion", personalId);
      const reloaded = new BrowserIdentityStore(dir);
      expect(reloaded.getThreadProfile("thr-notion")).toBe(personalId);
      const contexts = new BrowserSessionContexts();
      expect(contexts.profileFor("thr-notion", "default", "default", reloaded.getThreadProfile("thr-notion"))).toBe(personalId);

      // bind_site persists domain rule without duplication
      const bound1 = bindBrowserSiteRule(reloaded, { profileId: "Personal", url: "https://app.notion.com/p/demo-profile/resume" });
      const bound2 = bindBrowserSiteRule(reloaded, { profileId: personalId, url: "https://app.notion.com/other" });
      expect(bound1.domain).toBe("app.notion.com");
      expect(bound2.siteId).toBe(bound1.siteId);
      expect(resolveBoundNavigateProfileId(reloaded, "default", "https://app.notion.com/p/demo-profile/abc")).toBe(personalId);

      // MCP reply stamping surfaces actual identity to model
      const stamped = shapeToolReply(
        "browser_navigate",
        { jsonrpc: "2.0", id: 1, result: { content: [{ type: "text", text: "### Page\n- Page URL: https://app.notion.com/" }] } },
        { profile: { id: "default", name: "默认身份" }, tabs: [], activeTabId: null, tabSetChanged: false, crashes: [], downloads: [], downloadsInProgress: [] },
      );
      const stampedText = (stamped.result as { content: Array<{ text: string }> }).content[0]!.text;
      expect(stampedText).toContain("[当前浏览器身份：默认身份 (default)]");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
