import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, test, vi } from "vitest";
import type { PermissionPolicy } from "@shared/domain";
import {
  alwaysAskRuleKey,
  alwaysAskRuleMatches,
  BROWSER_INTENT_FIELD,
  browserIntentOf,
  browserStepSubject,
  browserToolShortName,
  isAskedBrowserIntent,
  missingBrowserIntentText,
  needsBrowserIntent,
  alwaysAskRuleText,
  BROWSER_SCOPE_TOOL,
  scopeCardPayload,
  scopeOutcomeText,
  scopeRequestOf,
  SCOPABLE_INTENTS,
  siteOfUrl,
  BROWSER_STEP_FACTS_KEY,
  type BrowserScopeRequest,
  type BrowserStepFacts,
  type ToolRiskClassifier,
} from "@jinn/host-sdk";
import jinnBrowserExtension from "../../../packages/pi-ext-browser/src/index";
import { classifyPlaywrightMcpTool } from "../../../packages/pi-ext-browser/src/risk";
import { BrowserAlwaysAskStore } from "../src/main/browser/browserAlwaysAsk";
import { requestBrowserScope } from "../src/main/browser/browserScope";
import { argumentsForPlaywright, presentPlaywrightTools } from "../src/main/browser/playwrightToolSurface";
import { browserStepFactsOf } from "../src/main/pi/browserStepFacts";
import { whenSettled, type StartupCheck } from "../src/main/lifecycle/startupRecovery";
import { ApprovalService } from "../src/main/safety/approvalService";
import { permissionPolicyFilePath, updatePermissionPolicy } from "../src/main/safety/permissionPolicy";
import { evaluateSafetyToolCall, type InflightApprovedCall } from "../src/main/safety/toolEvaluator";
import { ConfigStore } from "../src/main/storage/configStore";
import { openJinnDatabase } from "../src/main/storage/database";
import { resolveJinnPaths } from "../src/main/storage/paths";
import { JinnRepositories } from "../src/main/storage/repositories";
import { setJinnHostBridge, type JinnHostBridge } from "../src/shared/hostBridge";
import { makeTempDir, safetyBridgeStub } from "./helpers/vaultTestKit";
import { OUTWARD_HELD_NOTE } from "../src/main/safety/approvalNotes";
import { setHostOwnBridge } from "../src/main/pi/hostOwnBridge";
import { testScopeResolver } from "./helpers/testScope";

/**
 * Approval in the browser: the boss says what a call is going to do, the person is asked about the
 * kinds that leave the machine or cannot be taken back, and a step the person said to always be asked
 * about is asked about whatever the boss calls it. Nothing is read off the page any more.
 */

const NOTION = { url: "https://www.notion.so/demo/Resume", title: "Resume — Notion" };
const CLICK = "mcp__browser__browser_click";
const tempDirs: string[] = [];

afterEach(() => {
  setJinnHostBridge(null);
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

const neverAsked: (facts: BrowserStepFacts) => Promise<boolean> = async () => false;
const classify = (toolName: string, input: Record<string, unknown>, alwaysAskMatches = neverAsked) =>
  classifyPlaywrightMcpTool(toolName, input, { page: NOTION, alwaysAskMatches });

describe("The intent a browser call declares", () => {
  test("is required from every tool that can change something, and from none that cannot", () => {
    for (const name of ["browser_snapshot", "browser_hover", "browser_take_screenshot", "browser_tabs", "browser_navigate", "browser_wait_for"]) {
      expect(needsBrowserIntent(`mcp__browser__${name}`), name).toBe(false);
    }
    for (const name of ["browser_click", "browser_type", "browser_press_key", "browser_evaluate", "browser_fill_form", "browser_drag", "browser_select_option", "browser_mouse_click_xy"]) {
      expect(needsBrowserIntent(`mcp__browser__${name}`), name).toBe(true);
    }
    // A tool this has never heard of is not assumed harmless.
    expect(needsBrowserIntent("mcp__browser__browser_something_new")).toBe(true);
    // Judged on what they are instead: handing the page a file, answering its own question.
    for (const name of ["browser_file_upload", "browser_drop", "browser_handle_dialog"]) {
      expect(needsBrowserIntent(`mcp__browser__${name}`), name).toBe(false);
    }
    expect(needsBrowserIntent("mcp__slack__post_message")).toBe(false);
    expect(browserToolShortName("mcp__browser__browser_click")).toBe("browser_click");
  });

  test("is one of the eight kinds or nothing; an unknown word is not an intent", () => {
    expect(browserIntentOf({ intent: "delete" })).toBe("delete");
    expect(browserIntentOf({ intent: "publish-now" })).toBeNull();
    expect(browserIntentOf({ intent: 3 })).toBeNull();
    expect(browserIntentOf({})).toBeNull();
    expect(["read", "edit"].some((intent) => isAskedBrowserIntent(intent as never))).toBe(false);
    expect(["send", "publish", "purchase", "delete", "share", "authorize"].every((intent) => isAskedBrowserIntent(intent as never))).toBe(true);
  });

  test("missing, is said in the words of the tool and of the kinds", () => {
    const text = missingBrowserIntentText(CLICK);
    expect(text).toContain("browser_click 没有写 intent");
    expect(text).toContain("delete=删除");
    expect(text).toContain("页面没有任何改动");
  });
});

describe("What a step is on, from the call itself", () => {
  test("is named for the card, and narrowed for the person's rules", () => {
    expect(browserStepSubject(CLICK, { element: "移到废纸篓", target: "e11" })).toEqual({ what: "点击「移到废纸篓」", control: "移到废纸篓" });
    expect(browserStepSubject(CLICK, { element: "删除前先  发送本节   的说明", target: "e3" }).what).toBe("点击「删除前先 发送本节 的说明」");
    expect(browserStepSubject("mcp__browser__browser_press_key", { key: "Enter" })).toEqual({ what: "按 Enter", control: "Enter" });
    expect(browserStepSubject("mcp__browser__browser_type", { element: "搜索", text: "notion pricing" })).toEqual({ what: "输入到「搜索」：notion pricing", control: "搜索" });
    expect(browserStepSubject("mcp__browser__browser_type", { element: "评论", submit: true }).what).toBe("输入到「评论」，并按回车提交");
    expect(browserStepSubject("mcp__browser__browser_evaluate", { function: "() => 1" })).toEqual({ what: "运行页面脚本" });
    expect(browserStepSubject("mcp__browser__browser_navigate", { url: "https://example.com/a" })).toEqual({ what: "打开网页 https://example.com/a" });
    expect(browserStepSubject("mcp__browser__browser_navigate", { url: `https://example.com/${"x".repeat(120)}` }).what).toHaveLength("打开网页 ".length + 61);
    expect(
      browserStepSubject("mcp__browser__browser_fill_form", {
        fields: [{ name: "搜索", type: "textbox", value: "x" }, { name: "评论", type: "textbox", value: "y" }],
      }).what,
    ).toBe("填写表单（搜索、评论）");
    expect(browserStepSubject("mcp__browser__browser_drag", { startElement: "任务卡", endElement: "已归档" })).toEqual({
      what: "拖动「任务卡」：任务卡 → 已归档",
      control: "任务卡",
    });
    expect(browserStepSubject(CLICK, { target: "e5" })).toEqual({ what: "点击页面" });
    expect(browserStepSubject("mcp__browser__browser_file_upload", { paths: ["/tmp/a.pdf"] })).toEqual({ what: "上传文件" });
    expect(browserStepSubject("mcp__browser__browser_file_upload", { paths: [] })).toEqual({ what: "取消文件选择" });
    // A call that only reads still reads as what it did, since every browser row now says that.
    expect(browserStepSubject("mcp__browser__browser_snapshot", {})).toEqual({ what: "读取页面结构" });
    expect(browserStepSubject("mcp__browser__browser_find", { text: "冻结" })).toEqual({ what: "查找「冻结」" });
    expect(browserStepSubject("mcp__browser__browser_tabs", { action: "select", index: 1 })).toEqual({ what: "切换标签页" });
    expect(browserStepSubject("mcp__browser__browser_handle_dialog", { accept: true })).toEqual({ what: "确认页面的提问" });
  });

  test("matches a rule by site and tool, and by control when the rule names one", () => {
    const facts: BrowserStepFacts = { site: "notion.so", tool: "browser_click", subject: "移到废纸篓" };
    expect(alwaysAskRuleMatches({ site: "notion.so", tool: "browser_click", subject: "移到 废纸篓 " }, facts)).toBe(true);
    expect(alwaysAskRuleMatches({ site: "notion.so", tool: "browser_click" }, facts)).toBe(true);
    // The words are looked for in the control's name: the boss words a control differently from one call to the next.
    expect(alwaysAskRuleMatches({ site: "notion.so", tool: "browser_click", subject: "废纸篓" }, facts)).toBe(true);
    expect(alwaysAskRuleMatches({ site: "notion.so", tool: "browser_click", subject: "恢复" }, facts)).toBe(false);
    expect(alwaysAskRuleMatches({ site: "notion.so", tool: "browser_click", subject: "归档" }, { ...facts, subject: "归档按钮" })).toBe(true);
    // A step with no control of its own is covered only by a rule that names none.
    expect(alwaysAskRuleMatches({ site: "notion.so", tool: "browser_evaluate", subject: "x" }, { site: "notion.so", tool: "browser_evaluate" })).toBe(false);
    expect(alwaysAskRuleMatches({ site: "linear.so", tool: "browser_click" }, facts)).toBe(false);
    expect(alwaysAskRuleKey({ site: "a", tool: "b", subject: " X  y " })).toBe(alwaysAskRuleKey({ site: "a", tool: "b", subject: "x y" }));
    expect(alwaysAskRuleKey({ site: "a", tool: "b", subject: " X  y " })).toBe(alwaysAskRuleKey({ site: "a", tool: "b", subject: "x y" }));
    expect(siteOfUrl("https://www.notion.so/x?y=1")).toBe("notion.so");
    expect(siteOfUrl("about:blank")).toBe("");
    // What a rule covers is said the way the step it came from was shown.
    expect(alwaysAskRuleText({ site: "notion.so", tool: "browser_click", subject: "移到废纸篓" })).toBe("notion.so · 点击「移到废纸篓」");
    expect(alwaysAskRuleText({ site: "notion.so", tool: "browser_evaluate" })).toBe("notion.so · 运行页面脚本");
    expect(alwaysAskRuleText({ site: "notion.so", tool: "browser_press_key", subject: "Enter" })).toBe("notion.so · 按 Enter");
  });
});

describe("Watch mode: four kinds of site where every step is asked about", () => {
  const bankPage = { getActivePage: async () => ({ profileId: "p", url: "https://mybank.example/transfer", title: "网银" }) };

  test("asks about an edit on a bank site, which is never asked anywhere else", async () => {
    const { classifiers } = loadBrowserPackage(neverAsked, bankPage);
    const [classifyClick] = classifiers.get(CLICK) ?? [];
    const onBank = await classifyClick!({ intent: "edit", element: "转账", target: "e1" });
    expect(onBank).toMatchObject({ irreversibleOutward: true, alwaysAsk: true, labelHint: "值守：银行或支付" });
    expect(onBank).not.toHaveProperty("grantSite");
    // The same click on an ordinary site is the boss's to do.
    const [classifyPlain] = (loadBrowserPackage(neverAsked).classifiers.get(CLICK) ?? []);
    expect(await classifyPlain!({ intent: "edit", element: "归档", target: "e1" })).toEqual({ irreversibleOutward: false });
  });

  test("a one-time grant cannot cover it: the scope request is refused with the reason", async () => {
    const { requestBrowserScope } = await import("../src/main/browser/browserScope");
    let asked = 0;
    const decision = await requestBrowserScope(
      {
        approvalService: {
          hasGrant: () => false,
          requestApproval: async () => {
            asked += 1;
            return { approvalId: "a", status: "approved" as const, note: null };
          },
        },
        threadIdOf: (id) => id,
        partnerIdOf: () => undefined,
        partnerOfThread: async () => undefined,
      },
      "sess-1",
      { sites: ["mybank.example"], categories: ["send", "delete"], reason: "用户说这个站点交给助手" },
    );
    expect(asked).toBe(0);
    expect(decision.granted).toEqual([]);
    expect(decision.refused).toEqual(["send", "delete"]);
    expect(decision.note).toContain("银行或支付");
    expect(decision.note).toContain("每一步都会先问你");
  });

  test("an email or social site is context, not a veto: an edit is the person's work and a task scope can cover sending", async () => {
    const emailPage = { getActivePage: async () => ({ profileId: "p", url: "https://mail.google.com/mail/u/0", title: "Gmail" }) };
    const { classifiers } = loadBrowserPackage(neverAsked, emailPage);
    const [classifyClick] = classifiers.get(CLICK) ?? [];
    expect(await classifyClick!({ intent: "edit", element: "归档" })).toEqual({ irreversibleOutward: false });
    expect(await classifyClick!({ intent: "send", element: "发送" })).toMatchObject({ irreversibleOutward: true, category: "send" });

    const grants: Array<{ threadId: string; profileId: string; sites: readonly string[]; categories: readonly string[] }> = [];
    const decision = await requestBrowserScope(
      {
        approvalService: {
          hasGrant: () => false,
          requestApproval: async () => ({ approvalId: "a", status: "approved" as const, note: null }),
        },
        threadIdOf: (id) => id,
        profileIdOf: async () => "profile-1",
        partnerIdOf: () => undefined,
        partnerOfThread: async () => undefined,
        scopeIdOf: () => "task:task-1",
        runIdOf: () => "run:run-1",
        mandates: { has: () => false, grant: (input) => { grants.push(input); } },
      },
      "sess-1",
      { sites: ["mail.google.com"], categories: ["send"], reason: "这单全权交给你", duration: "task" },
    );
    expect(decision.granted).toEqual(["send"]);
    expect(grants).toEqual([
      { threadId: "sess-1", scopeId: "task:task-1", profileId: "profile-1", sites: ["mail.google.com"], categories: ["send"] },
    ]);
  });
});

describe("Whether a browser call is asked about", () => {
  test("is the boss\'s word, not the page\'s: an edit is an edit whatever the control is called", async () => {
    // Both of these were held for approval when the words on the page decided.
    expect(await classify(CLICK, { element: "删除前先发送本节的说明文字块", target: "e3", intent: "edit" })).toEqual({ irreversibleOutward: false });
    expect(await classify("mcp__browser__browser_press_key", { key: "Enter", intent: "edit" })).toEqual({ irreversibleOutward: false });
  });

  test("is asked of the outward kinds, and the card says the kind, the site and the control", async () => {
    const deleted = await classify(CLICK, { element: "移到废纸篓", target: "e11", intent: "delete" });
    expect(deleted).toEqual({
      irreversibleOutward: true,
      category: "delete",
      labelHint: "删除",
      targetLabel: "notion.so · 点击「移到废纸篓」",
      actionSite: "notion.so",
    });
    expect(await classify("mcp__browser__browser_press_key", { key: "Enter", intent: "send" })).toMatchObject({ irreversibleOutward: true, category: "send", labelHint: "发送" });
    expect(await classify(CLICK, { element: "邀请成员", target: "e2", intent: "share" })).toMatchObject({ category: "share", labelHint: "分享或授权" });
    expect(await classify(CLICK, { element: "去结算", target: "e7", intent: "purchase" })).toMatchObject({ category: "purchase", labelHint: "支付或作出承诺" });
    expect(await classify(CLICK, { element: "继续用 Google 登录", target: "e9", intent: "authorize" })).toMatchObject({ category: "authorize", labelHint: "登录" });
  });

  test("is not guessed: a call with no intent is left to the host to hand back", async () => {
    expect(await classify(CLICK, { element: "移到废纸篓", target: "e11" })).toEqual({ irreversibleOutward: false });
    expect(await classify(CLICK, { element: "移到废纸篓", intent: "publish-now" })).toEqual({ irreversibleOutward: false });
  });

  test("is asked of a navigation only when the boss says the address itself does something", async () => {
    expect(await classify("mcp__browser__browser_navigate", { url: "https://notion.so/confirm" })).toEqual({ irreversibleOutward: false });
    expect(await classify("mcp__browser__browser_navigate", { url: "https://notion.so/confirm", intent: "delete" })).toMatchObject({ irreversibleOutward: true, category: "delete" });
  });

  test("is asked of handing the page a file, and of answering yes, whatever else is said", async () => {
    const upload = await classify("mcp__browser__browser_file_upload", { paths: ["/Users/demo/Desktop/resume.pdf"] });
    expect(upload).toMatchObject({ irreversibleOutward: true, category: "upload", labelHint: "上传文件" });
    // The full path, and nothing to "allow for the rest of the run": it names files, not a kind of action.
    expect(upload.targetLabel).toBe("notion.so · 交给页面（/Users/demo/Desktop/resume.pdf）");
    expect(upload).not.toHaveProperty("grantSite");
    expect(await classify("mcp__browser__browser_drop", { paths: ["/tmp/a.txt"] })).toMatchObject({ irreversibleOutward: true, category: "upload" });
    expect((await classify("mcp__browser__browser_drop", { element: "上传区", data: { "text/uri-list": "https://x" } })).targetLabel).toBe(
      "notion.so · 交给页面（数据（text/uri-list））",
    );
    // Only closing the file picker: nothing is handed over.
    expect(await classify("mcp__browser__browser_file_upload", { paths: [] })).toEqual({ irreversibleOutward: false });
    expect(await classify("mcp__browser__browser_drop", { element: "上传区" })).toEqual({ irreversibleOutward: false });
    expect(await classify("mcp__browser__browser_handle_dialog", { accept: true, promptText: "删除这一页？" })).toMatchObject({ irreversibleOutward: true, category: "dialog", labelHint: "确认页面的提问" });
    expect(await classify("mcp__browser__browser_handle_dialog", { accept: false })).toEqual({ irreversibleOutward: false });
  });

  test("is asked when the person said so, and then never offered to go unasked", async () => {
    const askedAbout = (facts: BrowserStepFacts) => Promise.resolve(facts.tool === "browser_click" && facts.subject === "归档");
    expect(await classify(CLICK, { element: "归档", target: "e4", intent: "edit" }, askedAbout)).toEqual({
      irreversibleOutward: true,
      alwaysAsk: true,
      labelHint: "你要求先问的操作",
      targetLabel: "notion.so · 点击「归档」",
      actionSite: "notion.so",
    });
    // An outward intent the person also listed: asked for both reasons, and still never waivable.
    expect(await classify(CLICK, { element: "归档", target: "e4", intent: "delete" }, askedAbout)).toMatchObject({ irreversibleOutward: true, alwaysAsk: true, category: "delete" });
    expect(await classify(CLICK, { element: "归档", target: "e4", intent: "delete" }, askedAbout)).not.toHaveProperty("grantSite");
    // A step the rule does not name is the boss's.
    expect(await classify(CLICK, { element: "取消归档", target: "e5", intent: "edit" }, askedAbout)).toEqual({ irreversibleOutward: false });
  });

  test("gates every page script as the scripts capability whatever it calls itself; finance/gov sites always ask", async () => {
    const [classifyScript] = (loadBrowserPackage(neverAsked, {
      getActivePage: async () => ({ profileId: "p", url: "https://mybank.example/transfer", title: "网银" }),
    }).classifiers.get("mcp__browser__browser_evaluate") ?? []);
    expect(await classifyScript!({ function: "() => document.title", intent: "read" })).toMatchObject({
      irreversibleOutward: true,
      alwaysAsk: true,
      capability: "scripts",
    });
    // A script runs as the page and can send as the page, so what it calls itself settles nothing:
    // on an ordinary site it is asked for the capability all the same.
    expect(await classify("mcp__browser__browser_evaluate", { function: "() => document.title", intent: "read" })).toMatchObject({
      irreversibleOutward: true,
      capability: "scripts",
      capabilitySite: "notion.so",
    });
    expect(await classify("mcp__browser__browser_evaluate", { function: "() => document.body.remove()", intent: "edit" })).toMatchObject({
      irreversibleOutward: true,
      capability: "scripts",
      capabilitySite: "notion.so",
    });
    // A script that says nothing about itself is asked about too.
    expect(await classify("mcp__browser__browser_evaluate", { function: "() => fetch('/api/send', { method: 'POST' })" })).toMatchObject({
      irreversibleOutward: true,
      capability: "scripts",
    });
  });

  test("takes a call that says it submits for a send, whatever it calls itself", async () => {
    expect(await classify("mcp__browser__browser_type", { element: "评论", text: "好", submit: true, intent: "edit" })).toMatchObject({
      irreversibleOutward: true,
      category: "send",
      labelHint: "发送",
      targetLabel: "notion.so · 输入到「评论」：好，并按回车提交",
    });
    expect(await classify("mcp__browser__browser_type", { element: "评论", text: "好", submit: true, intent: "read" })).toMatchObject({ category: "send" });
    // The same call without the submit is still the boss's to do.
    expect(await classify("mcp__browser__browser_type", { element: "搜索", text: "x", intent: "edit" })).toEqual({ irreversibleOutward: false });
    // A kind the person is already asked about is left as said.
    expect(await classify("mcp__browser__browser_type", { element: "评论", text: "好", submit: true, intent: "publish" })).toMatchObject({ category: "publish" });
    // Modifier+Enter shortcuts (Ctrl+Enter / Meta+Enter) submit forms and cannot be downgraded via intent: read/edit (20).
    expect(await classify("mcp__browser__browser_press_key", { key: "Meta+Enter", intent: "read" })).toMatchObject({
      irreversibleOutward: true,
      category: "send",
    });
    expect(await classify("mcp__browser__browser_press_key", { key: "Control+Enter", intent: "edit" })).toMatchObject({
      irreversibleOutward: true,
      category: "send",
    });
  });

  test("does not read a rule store that fails as 'no rule', and never turns it into a grant", async () => {
    const broken = async (): Promise<boolean> => {
      throw new Error("rule file unreadable");
    };
    const edit = await classify(CLICK, { element: "归档", intent: "edit" }, broken);
    expect(edit).toMatchObject({ irreversibleOutward: true, alwaysAsk: true, labelHint: "规则暂时无法读取，已改为先问" });
    expect(edit).not.toHaveProperty("grantSite");
    // An outward call is still asked, and still not offered as a run-long grant.
    const deleted = await classify(CLICK, { element: "移到废纸篓", intent: "delete" }, broken);
    expect(deleted).toMatchObject({ irreversibleOutward: true, category: "delete", alwaysAsk: true });
    expect(deleted).not.toHaveProperty("grantSite");
    // What cannot change anything is not held because a rule store failed.
    expect(await classify("mcp__browser__browser_snapshot", {}, broken)).toEqual({ irreversibleOutward: false });
    expect(await classify("mcp__browser__browser_hover", {}, broken)).toEqual({ irreversibleOutward: false });
  });

  test("does not take a page that could not be read for an ordinary site", async () => {
    const unknownPage = (toolName: string, input: Record<string, unknown>) =>
      classifyPlaywrightMcpTool(toolName, input, { page: { url: "", title: "" }, pageUnknown: true, alwaysAskMatches: neverAsked });
    expect(await unknownPage(CLICK, { element: "归档", intent: "edit" })).toMatchObject({
      irreversibleOutward: true,
      alwaysAsk: true,
      labelHint: "无法确认当前页面，已改为先问",
    });
    // Reading is still reading; a navigation names its own target.
    expect(await unknownPage("mcp__browser__browser_snapshot", {})).toEqual({ irreversibleOutward: false });
    expect(await unknownPage("mcp__browser__browser_navigate", { url: "https://notion.so/x" })).toEqual({ irreversibleOutward: false });
    // A script is asked about every time there: allowed for good or for one run means "on this
    // site", and on a page that could not be read the site is not known.
    expect(await unknownPage("mcp__browser__browser_evaluate", { function: "() => document.title", intent: "read" })).toMatchObject({
      irreversibleOutward: true,
      alwaysAsk: true,
      capability: "scripts",
      labelHint: "无法确认当前页面，已改为先问",
    });
  });

  test("carries what a task may be delegated for, and nothing a checkpoint owns", async () => {
    expect(await classify("mcp__browser__browser_file_upload", { paths: ["/tmp/a.pdf"] })).toMatchObject({
      mandateSite: "notion.so",
      mandateCategory: "upload",
    });
    expect(await classify(CLICK, { element: "发送", intent: "send" })).toMatchObject({ mandateSite: "notion.so", mandateCategory: "send" });
    expect(await classify(CLICK, { element: "继续用 Google 登录", intent: "authorize" })).toMatchObject({ mandateCategory: "authorize" });
    // Money, deletion, public publishing and sharing are checkpoints: no task mandate covers them.
    for (const [element, intent] of [
      ["去结算", "purchase"],
      ["移到废纸篓", "delete"],
      ["发布页面", "publish"],
      ["分享给外部", "share"],
    ] as const) {
      expect(await classify(CLICK, { element, intent })).not.toHaveProperty("mandateSite");
    }
  });
});

describe("A task scope", () => {
  test("names itself, and leaves the checkpoints out of what it asks for", () => {
    const request = scopeRequestOf({
      sites: ["notion.so", "linkedin.com"],
      categories: ["send", "purchase"],
      reason: "全权",
      duration: "task",
    });
    expect(request?.duration).toBe("task");
    const payload = scopeCardPayload(request!);
    expect(payload).toMatchObject({
      scopeCard: true,
      duration: "task",
      actionKind: "任务授权",
      sites: ["notion.so", "linkedin.com"],
    });
  });

  test("grants only the delegable kinds, and says what remains a checkpoint", async () => {
    const grants: Array<{ threadId: string; profileId: string; sites: readonly string[]; categories: readonly string[] }> = [];
    let askedCategories: readonly string[] = [];
    const decision = await requestBrowserScope(
      {
        approvalService: {
          hasGrant: () => false,
          requestApproval: async (request) => {
            askedCategories = (JSON.parse(request.payloadJson) as { categories: string[] }).categories;
            return { approvalId: "a", status: "approved" as const, note: null };
          },
        },
        threadIdOf: (id) => id,
        profileIdOf: async () => "profile-1",
        partnerIdOf: () => undefined,
        partnerOfThread: async () => undefined,
        scopeIdOf: () => "task:task-1",
        runIdOf: () => "run:run-1",
        mandates: {
          has: () => false,
          grant: (input) => {
            grants.push(input);
          },
        },
      },
      "sess-1",
      { sites: ["notion.so"], categories: ["send", "purchase"], reason: "全权", duration: "task" },
    );
    expect(askedCategories).toEqual(["send"]);
    expect(grants).toEqual([
      { threadId: "sess-1", scopeId: "task:task-1", profileId: "profile-1", sites: ["notion.so"], categories: ["send"] },
    ]);
    expect(decision.granted).toEqual(["send"]);
    expect(decision.refused).toEqual(["purchase"]);
    expect(decision.note).toContain("钱、删除");
  });

  test("filters finance and government sites one by one, and says which it refused", async () => {
    const askedSites: string[][] = [];
    const decision = await requestBrowserScope(
      {
        approvalService: {
          hasGrant: () => false,
          requestApproval: async (request) => {
            askedSites.push((JSON.parse(request.payloadJson) as { sites: string[] }).sites);
            return { approvalId: "a", status: "approved" as const, note: null };
          },
        },
        threadIdOf: (id) => id,
        profileIdOf: async () => "profile-1",
        partnerIdOf: () => undefined,
        partnerOfThread: async () => undefined,
        scopeIdOf: () => "task:task-1",
        runIdOf: () => "run:run-1",
        mandates: { has: () => false, grant: () => undefined },
      },
      "sess-1",
      { sites: ["notion.so", "mybank.example", "irs.gov"], categories: ["send"], reason: "把这几件事一起交给你", duration: "task" },
    );
    // Only the ordinary site is asked about; the bank and the tax portal are named as refused.
    expect(askedSites).toEqual([["notion.so"]]);
    expect(decision.granted).toEqual(["send"]);
    expect(decision.refusedSites).toEqual(["mybank.example", "irs.gov"]);
  });

  test("asks for page scripts on their own, for this run only, and never as a mandate", async () => {
    const grants: Array<{ threadId: string; profileId: string; sites: readonly string[]; categories: readonly string[] }> = [];
    let grantedForRun: readonly { site: string; category: string; profileId?: string }[] = [];
    const decision = await requestBrowserScope(
      {
        approvalService: {
          hasGrant: () => false,
          requestApproval: async (_request, options) => {
            grantedForRun = options?.grantsOnApprove ?? [];
            return { approvalId: "a", status: "approved" as const, note: null };
          },
        },
        threadIdOf: (id) => id,
        profileIdOf: async () => "profile-1",
        partnerIdOf: () => undefined,
        partnerOfThread: async () => undefined,
        scopeIdOf: () => "task:task-1",
        runIdOf: () => "run:run-1",
        mandates: {
          has: () => false,
          grant: (input) => {
            grants.push(input);
          },
        },
      },
      "sess-1",
      { sites: ["notion.so"], categories: [], scripts: true, reason: "要读页面里的数据", duration: "task" },
    );
    expect(decision.granted).toEqual([]);
    expect(grants).toEqual([]);
    expect(grantedForRun).toEqual([{ site: "notion.so", category: "scripts", profileId: "profile-1" }]);
  });

  test("does not grant a scope when its task changed while approval was waiting", async () => {
    let scope = "task:a";
    const grant = vi.fn();
    const decision = await requestBrowserScope({
      approvalService: { hasGrant: () => false, requestApproval: async () => {
        scope = "task:b";
        return { approvalId: "a", status: "approved" as const, note: null };
      } },
      threadIdOf: (id) => id, profileIdOf: () => "p", partnerIdOf: () => undefined,
      partnerOfThread: async () => undefined, scopeIdOf: () => scope, runIdOf: () => "run:1",
      mandates: { has: () => false, grant },
    }, "session", { sites: ["notion.so"], categories: ["send"], reason: "send", duration: "task" });
    expect(decision.granted).toEqual([]);
    expect(grant).not.toHaveBeenCalled();
    expect(decision.appNote).toContain("已变化");
  });

  test("does not ask again for what this task already delegated under this identity", async () => {
    let asked = 0;
    const decision = await requestBrowserScope(
      {
        approvalService: {
          hasGrant: () => true,
          requestApproval: async () => {
            asked += 1;
            return { approvalId: "a", status: "approved" as const, note: null };
          },
        },
        threadIdOf: (id) => id,
        profileIdOf: async () => "profile-1",
        partnerIdOf: () => undefined,
        partnerOfThread: async () => undefined,
        scopeIdOf: () => "task:task-1",
        runIdOf: () => "run:run-1",
        mandates: {
          has: (_threadId, scope) =>
            scope.profileId === "profile-1" && scope.site === "notion.so" && scope.category === "send",
          grant: () => undefined,
        },
      },
      "sess-1",
      { sites: ["notion.so"], categories: ["send"], reason: "继续做", duration: "task" },
    );
    expect(asked).toBe(0);
    expect(decision.granted).toEqual(["send"]);
    expect(decision.refused).toEqual([]);
  });

  test("a run scope asks for page scripts on their own, with no other kind", async () => {
    let card: Record<string, unknown> | null = null;
    let grantedForRun: readonly { site: string; category: string; profileId?: string }[] = [];
    const decision = await requestBrowserScope(
      {
        approvalService: {
          hasGrant: (_sessionId, scope) => scope.category !== "scripts",
          requestApproval: async (request, options) => {
            card = JSON.parse(request.payloadJson) as Record<string, unknown>;
            grantedForRun = options?.grantsOnApprove ?? [];
            return { approvalId: "a", status: "approved" as const, note: null };
          },
        },
        threadIdOf: (id) => id,
        profileIdOf: async () => "profile-1",
        partnerIdOf: () => undefined,
        partnerOfThread: async () => undefined,
      },
      "sess-1",
      { sites: ["notion.so"], categories: [], scripts: true, reason: "要读页面里的数据" },
    );
    expect(card).toMatchObject({ scopeCard: true, sites: ["notion.so"], categories: [], scripts: true });
    expect(grantedForRun).toEqual([{ site: "notion.so", category: "scripts", profileId: "profile-1" }]);
    expect(decision.granted).toEqual([]);
    expect(decision.refused).toEqual([]);
    expect(decision.scriptsGranted).toBe(true);
  });
});

describe("The consequence table", () => {
  const classifyOn = (url: string, toolName: string, input: Record<string, unknown>) =>
    classifyPlaywrightMcpTool(toolName, input, { page: { url, title: "" }, alwaysAskMatches: neverAsked });
  const BANK = "https://mybank.example/transfer";
  const GOV = "https://irs.gov/filing";
  const SHOP = "https://shop.example/checkout";

  test("never lets a consequence through unasked", async () => {
    const cases: ReadonlyArray<readonly [string, string, Record<string, unknown>]> = [
      [BANK, CLICK, { element: "转账", intent: "edit" }],
      [GOV, CLICK, { element: "提交申报", intent: "edit" }],
      [SHOP, CLICK, { element: "移到废纸篓", intent: "delete" }],
      [SHOP, CLICK, { element: "去结算", intent: "purchase" }],
      [SHOP, CLICK, { element: "邀请成员", intent: "share" }],
      [SHOP, CLICK, { element: "公开发布", intent: "publish" }],
      [SHOP, "mcp__browser__browser_press_key", { key: "Enter", intent: "send" }],
      [SHOP, "mcp__browser__browser_type", { element: "评论", text: "好", submit: true, intent: "edit" }],
      [SHOP, "mcp__browser__browser_file_upload", { paths: ["/tmp/resume.pdf"] }],
      [SHOP, "mcp__browser__browser_handle_dialog", { accept: true }],
      [SHOP, "mcp__browser__browser_evaluate", { function: "() => 1", intent: "edit" }],
      [SHOP, "mcp__browser__browser_navigate", { url: "https://shop.example/delete?token=1", intent: "delete" }],
    ];
    const missed: string[] = [];
    for (const [url, tool, input] of cases) {
      const result = await classifyOn(url, tool, input);
      if (!result.irreversibleOutward) missed.push(`${tool} ${JSON.stringify(input)}`);
    }
    expect(missed).toEqual([]);
  });

  test("asks about no more than one in ten ordinary steps", async () => {
    const ordinary: ReadonlyArray<readonly [string, Record<string, unknown>]> = [
      [CLICK, { element: "归档", intent: "edit" }],
      [CLICK, { element: "打开详情", intent: "read" }],
      ["mcp__browser__browser_type", { element: "搜索", text: "x", intent: "edit" }],
      ["mcp__browser__browser_fill_form", { fields: [{ name: "姓名", type: "textbox", value: "李" }], intent: "edit" }],
      ["mcp__browser__browser_select_option", { element: "排序", values: ["最新"], intent: "edit" }],
      ["mcp__browser__browser_press_key", { key: "Meta+k", intent: "edit" }],
      ["mcp__browser__browser_drag", { startElement: "卡片", endElement: "已归档", intent: "edit" }],
      ["mcp__browser__browser_hover", { element: "菜单" }],
      ["mcp__browser__browser_snapshot", {}],
      ["mcp__browser__browser_navigate", { url: "https://notion.so/page" }],
      ["mcp__browser__browser_wait_for", { text: "完成" }],
      ["mcp__browser__browser_file_upload", { paths: [] }],
      ["mcp__browser__browser_handle_dialog", { accept: false }],
    ];
    const asked = (await Promise.all(ordinary.map(([tool, input]) => classifyOn(NOTION.url, tool, input)))).filter(
      (result) => result.irreversibleOutward,
    );
    expect(asked.length / ordinary.length).toBeLessThanOrEqual(0.1);
  });
});

async function rig(
  alwaysAskMatches = neverAsked,
  browserMandates?: {
    has(threadId: string, scope: { readonly profileId: string; readonly site: string; readonly category: string }): boolean;
  },
  activePage: { readonly url: string; readonly profileId?: string } | null = { url: NOTION.url, profileId: "p" },
  policy: Partial<Omit<PermissionPolicy, "schemaVersion">> = {},
  /** The page the classifier judges; the one the browser is on unless a test moves it under a card. */
  judgedPage: { readonly url: string; readonly profileId?: string } = { url: NOTION.url, profileId: "p" },
) {
  const dir = mkdtempSync(join(tmpdir(), "jinn-intent-"));
  tempDirs.push(dir);
  const paths = resolveJinnPaths({ homeDir: join(dir, "home"), userDataDir: join(dir, "data") });
  const configStore = new ConfigStore(paths);
  configStore.ensureInitialized();
  updatePermissionPolicy(permissionPolicyFilePath(paths.homeDir), policy);
  const db = await openJinnDatabase(":memory:");
  const repos = new JinnRepositories(db.client);
  const approvalService = new ApprovalService(repos);
  const evaluate = (toolCallId: string, toolName: string, input: Record<string, unknown>, annotations?: { destructiveHint?: boolean; openWorldHint?: boolean; readOnlyHint?: boolean }) =>
    evaluateSafetyToolCall(
      {
        configStore,
        repos,
        approvalService,
        resolveThreadId: (id) => id,
        getAuthorizedWorkspaces: async () => [dir],
        riskClassifiersFor: () => registeredClassifiers(alwaysAskMatches, judgedPage),
        resolvePartnerId: () => undefined,
        browserMandates,
        getActiveBrowserPage: async () => activePage,
        isBuiltinBrowserMcpActive: () => true,
        inflightByCallId: new Map<string, InflightApprovedCall>(),
      },
      { sessionId: "sess-1", runKey: "run-0", toolCallId, toolName, input, cwd: dir, annotations },
    );
  return { approvalService, repos, evaluate, close: () => db.close() };
}

type Evaluate = (toolCallId: string, toolName: string, input: Record<string, unknown>, annotations?: { destructiveHint?: boolean; openWorldHint?: boolean; readOnlyHint?: boolean }) => Promise<{ allow: boolean; reason?: string }>;
interface Askable {
  readonly approvalService: ApprovalService;
  readonly repos: JinnRepositories;
  readonly evaluate: Evaluate;
  readonly close: () => void;
}

/** Runs a call that should be asked about, and gives what the person is shown on the card and the call waiting on it. */
async function askedToApprove(rig: Askable, toolCallId: string, toolName: string, input: Record<string, unknown>, annotations?: { destructiveHint?: boolean; openWorldHint?: boolean; readOnlyHint?: boolean }) {
  const waiting = rig.evaluate(toolCallId, toolName, input, annotations);
  const pending = await vi.waitFor(async () => {
    const all = await rig.approvalService.listPending();
    expect(all).toHaveLength(1);
    return all;
  });
  const settle = async (decision: "approved" | "denied", allowSameSite = false): Promise<{ allow: boolean; reason?: string }> => {
    await rig.approvalService.resolve(pending[0]!.id, decision, undefined, allowSameSite);
    return waiting;
  };
  return { payload: JSON.parse(pending[0]!.payloadJson) as Record<string, unknown>, settle, id: pending[0]!.id };
}

describe("The browser tools as the boss is given them", () => {
  const toolsList = {
    jsonrpc: "2.0",
    id: 3,
    result: {
      tools: [
        // As they come back from Playwright, in Playwright's own names; Pi puts `mcp__browser__` in front.
        { name: "browser_click", description: "Click an element.", inputSchema: { type: "object", properties: { element: { type: "string" } }, required: ["element"] } },
        { name: "browser_snapshot", description: "Snapshot.", inputSchema: { type: "object", properties: {} } },
        { name: "browser_navigate", description: "Go to a URL.", inputSchema: { type: "object", properties: { url: { type: "string" } }, required: ["url"] } },
        { name: "browser_file_upload", description: "Upload files.", inputSchema: { type: "object", properties: { paths: { type: "array" } } } },
        { name: "browser_run_code_unsafe", description: "Run anything.", inputSchema: { type: "object", properties: {} } },
      ],
    },
  };

  test("carry the intent field, required, where the call can change something", () => {
    const shown = presentPlaywrightTools(toolsList as never) as { result: { tools: Array<{ name: string; description: string; inputSchema: { required?: string[]; properties: Record<string, { enum?: string[] }> } }> } };
    expect(shown.result.tools.map((tool) => tool.name)).toEqual(["browser_click", "browser_snapshot", "browser_navigate", "browser_file_upload"]);
    const click = shown.result.tools[0]!;
    expect(click.inputSchema.required).toEqual(["intent", "element"]);
    expect(click.inputSchema.properties.intent!.enum?.slice(0, 3)).toEqual(["read", "edit", "send"]);
    expect(click.description).toContain("必须带 intent");
    expect(shown.result.tools[1]!.inputSchema.properties).toEqual({});
    // A navigation is reading by itself: the field is there for an address that does something, not demanded.
    expect(shown.result.tools[2]!.inputSchema.required).toEqual(["url"]);
    expect(shown.result.tools[2]!.inputSchema.properties.intent).toBeDefined();
    // A file handed to the page is asked about on its own; the boss is not asked for an intent as well.
    expect(Object.keys(shown.result.tools[3]!.inputSchema.properties)).toEqual(["paths"]);
    expect(shown.result.tools[3]!.inputSchema.required).toBeUndefined();
    expect(shown.result.tools[3]!.description).not.toContain("intent");
  });

  test("hand Playwright the call without it", () => {
    const args = { element: "移到废纸篓", target: "e11", [BROWSER_INTENT_FIELD]: "delete" };
    expect(argumentsForPlaywright(args)).toEqual({ element: "移到废纸篓", target: "e11" });
  });
});

type Hook = (event: Record<string, unknown>, ctx: { sessionManager: { getSessionId: () => string } }) => Promise<unknown>;

/** A tool as the package registers it with Pi; only what these tests call. */
interface RegisteredTool {
  readonly name: string;
  execute(id: string, params: Record<string, unknown>, signal: AbortSignal, onUpdate: unknown, ctx: unknown): Promise<{ content: ReadonlyArray<{ text: string }> }>;
}

/**
 * The browser package loaded the way Pi loads it, with the host's answers faked: what it registered
 * with the host (its classifiers) and the hooks it asked to be called.
 */
function loadBrowserPackage(
  alwaysAskMatches: (facts: BrowserStepFacts) => Promise<boolean>,
  browser: Partial<JinnHostBridge["browser"]> = {},
): {
  readonly classifiers: Map<string, readonly ToolRiskClassifier[]>;
  readonly hooks: ReadonlyMap<string, Hook>;
  readonly tools: ReadonlyMap<string, RegisteredTool>;
} {
  const classifiers = new Map<string, ToolRiskClassifier>();
  const hooks = new Map<string, Hook>();
  const tools = new Map<string, RegisteredTool>();
  setJinnHostBridge(
    {
      protocolVersion: 1,
      resolveThreadId: (id: string) => id,
      browser: {
        getActivePage: async () => ({ profileId: "p", ...NOTION }),
        alwaysAskMatches,
        beginAgentTool: async () => 1,
        endAgentTool: async () => undefined,
        requestScope: async () => ({ granted: [], refused: [], note: null }),
        ...browser,
      },
      safety: { registerRiskClassifier: (_sessionId: string, toolName: string, classifier: ToolRiskClassifier) => { classifiers.set(toolName, classifier); } },
    } as unknown as JinnHostBridge,
    testScopeResolver,
  );
  jinnBrowserExtension({
    registerTool: (tool: RegisteredTool) => { tools.set(tool.name, tool); },
    on: (name: string, handler: Hook) => { hooks.set(name, handler); },
  } as never);
  const session = { sessionManager: { getSessionId: () => "sess-1" } };
  void hooks.get("session_start")?.({}, session);
  return { classifiers: new Map(Array.from(classifiers, ([name, classifier]) => [name, [classifier]])), hooks, tools };
}

/** The classifiers the browser package registered for a session, judging the page the browser is on. */
function registeredClassifiers(
  alwaysAskMatches: (facts: BrowserStepFacts) => Promise<boolean>,
  page?: { readonly url: string; readonly profileId?: string },
): Map<string, readonly ToolRiskClassifier[]> {
  const browser: Partial<JinnHostBridge["browser"]> = page ? { getActivePage: async () => ({ title: "", profileId: "p", ...page }) } : {};
  return loadBrowserPackage(alwaysAskMatches, browser).classifiers;
}

describe("A save name the call gave as a path", () => {
  test("is kept as its last part, and the result says the name was changed", async () => {
    const { hooks } = loadBrowserPackage(async () => false);
    const toolCall = hooks.get("tool_call")!;
    const toolResult = hooks.get("tool_result")!;
    const ctx = { sessionManager: { getSessionId: () => "sess-save" } };
    const input: Record<string, unknown> = { scale: "css", filename: "/Users/someone/Desktop/季度报告.pdf" };
    await toolCall({ toolCallId: "save-1", toolName: "mcp__browser__browser_pdf_save", input }, ctx);
    expect(input.filename).toBe("季度报告.pdf");

    const result = (await toolResult(
      {
        toolCallId: "save-1",
        toolName: "mcp__browser__browser_pdf_save",
        content: [{ type: "text", text: "### Result\n- [Page as PDF](file:///tmp/artifacts/2026-12-08/季度报告.pdf)" }],
      },
      ctx,
    )) as { content: Array<{ type: string; text?: string }> } | undefined;
    expect(result?.content[0]?.text).toContain("保存文件名已改为「季度报告.pdf」");
    // The step also names the file it saved.
    const details = (result as { details?: Record<string, unknown> }).details ?? {};
    const facts = details[BROWSER_STEP_FACTS_KEY] as { savedFile?: string } | undefined;
    expect(facts?.savedFile).toContain("季度报告.pdf");

    // A name that is already a plain file name is left alone, and nothing is said.
    const plain: Record<string, unknown> = { scale: "css", filename: "report.png" };
    await toolCall({ toolCallId: "save-2", toolName: "mcp__browser__browser_take_screenshot", input: plain }, ctx);
    expect(plain.filename).toBe("report.png");
    const quiet = (await toolResult({ toolCallId: "save-2", toolName: "mcp__browser__browser_take_screenshot", content: [{ type: "text", text: "ok" }] }, ctx)) as { content?: Array<{ text?: string }> } | undefined;
    expect(quiet?.content?.[0]?.text ?? "").not.toContain("保存文件名已改为");
  });
});

describe("What the host does with a browser call", () => {
  test("hands back a call that came without its intent; nobody is asked", async () => {
    const { approvalService, evaluate, close } = await rig();
    try {
      const result = await evaluate("c1", CLICK, { element: "移到废纸篓", target: "e11" });
      expect(result.allow).toBe(false);
      expect(result.reason).toContain("browser_click 没有写 intent");
      expect(await approvalService.listPending()).toEqual([]);
    } finally {
      close();
    }
  });

  test("does not ask about reading or editing", async () => {
    const { approvalService, evaluate, close } = await rig();
    try {
      expect((await evaluate("c1", CLICK, { element: "删除前先发送本节", target: "e3", intent: "edit" })).allow).toBe(true);
      expect((await evaluate("c3", "mcp__browser__browser_type", { element: "搜索", text: "x", intent: "edit" })).allow).toBe(true);
      expect((await evaluate("c4", "mcp__browser__browser_snapshot", {})).allow).toBe(true);
      expect(await approvalService.listPending()).toEqual([]);
    } finally {
      close();
    }
  });

  test("asks about a call that says it submits, as a send", async () => {
    const host = await rig();
    try {
      const typed = await askedToApprove(host, "t1", "mcp__browser__browser_type", { element: "评论", text: "好", submit: true, intent: "edit" });
      expect(typed.payload).toMatchObject({
        actionKind: "发送",
        targetLabel: "notion.so · 输入到「评论」：好，并按回车提交",
        grantCategory: "send",
      });
      expect((await typed.settle("denied")).allow).toBe(false);
    } finally {
      host.close();
    }
  });

  test("asks, and offers no grant, when the person's rule store cannot be read", async () => {
    const broken = async (): Promise<boolean> => {
      throw new Error("rule file unreadable");
    };
    const host = await rig(broken);
    try {
      const edit = await askedToApprove(host, "f1", CLICK, { element: "归档", target: "e4", intent: "edit" });
      expect(edit.payload).toMatchObject({ actionKind: "规则暂时无法读取，已改为先问", alwaysAsk: true });
      expect(edit.payload).not.toHaveProperty("grantSite");
      expect((await edit.settle("approved")).allow).toBe(true);
    } finally {
      host.close();
    }
  });

  test("lets a delegated send and upload through, and still asks for a purchase", async () => {
    const host = await rig(neverAsked, {
      has: (_threadId, scope) => scope.site === "notion.so" && (scope.category === "send" || scope.category === "upload"),
    });
    try {
      expect((await host.evaluate("m1", "mcp__browser__browser_press_key", { key: "Enter", intent: "send" })).allow).toBe(true);
      expect((await host.evaluate("m2", "mcp__browser__browser_file_upload", { paths: ["/tmp/a.pdf"] })).allow).toBe(true);
      // The mandate does not reach a checkpoint: the person is still asked.
      const purchase = await askedToApprove(host, "m3", CLICK, { element: "去结算", intent: "purchase" });
      expect(purchase.payload.actionKind).toBe("支付或作出承诺");
      expect((await purchase.settle("denied")).allow).toBe(false);
    } finally {
      host.close();
    }
  });

  test("does not cover another site, an expired mandate, or a delete", async () => {
    const host = await rig(neverAsked, { has: () => false });
    try {
      const send = await askedToApprove(host, "n1", "mcp__browser__browser_press_key", { key: "Enter", intent: "send" });
      expect((await send.settle("denied")).allow).toBe(false);
    } finally {
      host.close();
    }
  });

  test("asks about every page script on its own; the run grant is not an outward action", async () => {
    const host = await rig();
    try {
      // A script that calls itself read-only is asked about like any other: it runs as the page.
      const first = await askedToApprove(host, "e0", "mcp__browser__browser_evaluate", { function: "() => document.title", intent: "read" });
      expect(first.payload).toMatchObject({ actionKind: "运行页面脚本", grantSite: "notion.so", grantCategory: "scripts" });
      expect((await first.settle("approved", true)).allow).toBe(true);

      // Allowed for the run: another script does not ask again, whatever it calls itself, and leaves no outward audit.
      expect((await host.evaluate("e1", "mcp__browser__browser_evaluate", { function: "() => document.body.remove()", intent: "edit" })).allow).toBe(true);
      expect((await host.evaluate("e2", "mcp__browser__browser_evaluate", { function: "() => 2", intent: "read" })).allow).toBe(true);
      expect(await host.approvalService.listPending()).toEqual([]);
      expect(await host.repos.listActionAudits()).toEqual([]);
    } finally {
      host.close();
    }
  });

  test("a script that says it will buy or send is that action too: scripts allowed for good cover none of it", async () => {
    // From the tool's input to whether anything runs: the host's decision is the only thing between
    // the two, and the count of what ran is what matters.
    const host = await rig(neverAsked, undefined, undefined, { allowCapabilities: ["scripts"] });
    const ran: string[] = [];
    const run = async (toolCallId: string, input: Record<string, unknown>): Promise<{ allow: boolean; reason?: string }> => {
      const verdict = await host.evaluate(toolCallId, "mcp__browser__browser_evaluate", input);
      if (verdict.allow) ran.push(String(input.function));
      return verdict;
    };
    /** A call that should be asked about, run through the same door as any other. */
    const asked = async (toolCallId: string, input: Record<string, unknown>) => {
      const waiting = run(toolCallId, input);
      const pending = await vi.waitFor(async () => {
        const all = await host.approvalService.listPending();
        expect(all).toHaveLength(1);
        return all;
      });
      const settle = async (decision: "approved" | "denied"): Promise<{ allow: boolean; reason?: string }> => {
        await host.approvalService.resolve(pending[0]!.id, decision, undefined, false);
        return waiting;
      };
      return { payload: JSON.parse(pending[0]!.payloadJson) as Record<string, unknown>, settle };
    };
    try {
      // A script that names no outward action: allowed for good, as the person asked.
      expect((await run("s0", { function: "() => document.title", intent: "read" })).allow).toBe(true);

      // A purchase by script is the person's own decision, every time. Until 2026-12-14 the allowance
      // for scripts let it through unasked: only the capability was looked at.
      const buying = await asked("s1", { function: "() => checkout.cart.pay()", intent: "purchase" });
      expect(buying.payload).toMatchObject({ actionKind: "支付或作出承诺", targetLabel: "notion.so · 运行页面脚本" });
      expect(buying.payload).not.toHaveProperty("grantSite");
      expect((await buying.settle("denied")).allow).toBe(false);
      expect(ran).toEqual(["() => document.title"]);

      // Approved once: it runs, and it leaves an outward record like any purchase.
      const again = await asked("s2", { function: "() => checkout.cart.pay()", intent: "purchase" });
      expect((await again.settle("approved")).allow).toBe(true);
      expect(ran).toHaveLength(2);
      expect(await host.repos.listActionAudits()).toHaveLength(1);

      // A send by script is a send: asked about, never covered by the allowance for scripts.
      const sending = await asked("s3", { function: "() => document.querySelector('form').submit()", intent: "send" });
      expect(sending.payload).toMatchObject({ actionKind: "发送", grantCategory: "send" });
      expect((await sending.settle("approved")).allow).toBe(true);
      expect(ran).toHaveLength(3);
    } finally {
      host.close();
    }
  });

  test("a script is stopped before anything runs when the person's rules forbid the action it names", async () => {
    const host = await rig(neverAsked, undefined, undefined, { allowCapabilities: ["scripts"], deny: ["browser_action:purchase"] });
    const ran: string[] = [];
    try {
      const verdict = await host.evaluate("d1", "mcp__browser__browser_evaluate", { function: "() => checkout.cart.pay()", intent: "purchase" });
      // The rule forbids the action, not the capability; it is the action that is looked at.
      expect(verdict.allow).toBe(false);
      expect(verdict.reason).toContain("权限策略已禁止此操作");
      if (verdict.allow) ran.push("pay");
      expect(ran).toEqual([]);
      expect(await host.approvalService.listPending()).toEqual([]);
    } finally {
      host.close();
    }
  });

  test("does not spend an answered card on a different page", async () => {
    // The classifier judged notion.so; by the time the person answers, the browser is on another site.
    const host = await rig(neverAsked, undefined, { url: "https://linear.app/issue/1", profileId: "p" });
    try {
      const sending = await askedToApprove(host, "r1", "mcp__browser__browser_press_key", { key: "Enter", intent: "send" });
      const result = await sending.settle("approved");
      expect(result.allow).toBe(false);
      expect(result.reason).toContain("页面或身份已经变了");
      // Nothing was dispatched, so nothing is left as a pending outward action.
      expect(await host.repos.listActionAudits()).toEqual([]);
      expect(await host.approvalService.listPending()).toEqual([]);
    } finally {
      host.close();
    }
  });

  test("asks about an outward intent with the kind, the site and the control; a kind allowed for the run goes unasked, a checkpoint never does", async () => {
    const host = await rig();
    try {
      const first = await askedToApprove(host, "s1", "mcp__browser__browser_press_key", { key: "Enter", intent: "send" });
      expect(first.payload).toMatchObject({
        actionKind: "发送",
        targetLabel: "notion.so · 按 Enter",
        grantSite: "notion.so",
        grantCategory: "send",
      });
      expect((await first.settle("approved", true)).allow).toBe(true);

      // The person allowed sending on this site for the run; another send is not asked again.
      expect((await host.evaluate("s2", "mcp__browser__browser_press_key", { key: "Meta+Enter", intent: "send" })).allow).toBe(true);

      // A delete is a checkpoint: it is not offered as a standing grant, and one approval covers one delete.
      const deleting = await askedToApprove(host, "d1", CLICK, { element: "移到废纸篓", target: "e11", intent: "delete" });
      expect(deleting.payload).toMatchObject({ actionKind: "删除" });
      expect(deleting.payload).not.toHaveProperty("grantSite");
      expect((await deleting.settle("approved", true)).allow).toBe(true);
    const again = await askedToApprove(host, "d2", CLICK, { element: "删除评论", target: "e12", intent: "delete" });
    expect((await again.settle("denied")).allow).toBe(false);
    expect(await host.approvalService.listPending()).toEqual([]);
    } finally {
      host.close();
    }
  });

  test("holds what was allowed beforehand too, until the last run's outward records are known", async () => {
    // A task lets the agent hand this site a file; the person lets it send there for the run.
    const host = await rig(neverAsked, { has: (_threadId, scope) => scope.site === "notion.so" && scope.category === "upload" });
    try {
      const first = await askedToApprove(host, "w0", "mcp__browser__browser_press_key", { key: "Enter", intent: "send" });
      expect((await first.settle("approved", true)).allow).toBe(true);
      const sentSoFar = (await host.repos.listActionAudits()).length;

      let settle: (count: number) => void = () => undefined;
      let fail: (reason: Error) => void = () => undefined;
      host.approvalService.holdOutwardUntil(whenSettled(new Promise<StartupCheck>((resolve, reject) => {
        settle = (count) => resolve({ ok: true, count });
        fail = reject;
      })));
      const SENT = { key: "Meta+Enter", intent: "send" };
      const HANDED = { paths: ["/tmp/a.pdf"] };
      const byGrant = host.evaluate("w1", "mcp__browser__browser_press_key", SENT);
      const byMandate = host.evaluate("w2", "mcp__browser__browser_file_upload", HANDED);
      await new Promise((r) => setTimeout(r, 30));
      // Not known yet what became of the last sitting's outward actions: neither allowance is a word on that.
      expect((await host.repos.listActionAudits()).length).toBe(sentSoFar);
      expect(await host.approvalService.listPending()).toEqual([]);

      // The check could not be finished: refused, with why — and nobody refused.
      fail(new Error("database is locked"));
      for (const result of [await byGrant, await byMandate]) {
        expect(result.allow).toBe(false);
        expect(result.reason).toContain("核对之前不放行");
        expect(result.stopped).toBe("blocked");
      }
      expect((await host.repos.listActionAudits()).length).toBe(sentSoFar);

      // Known: both allowances are worth what they say, and no lock from the held calls is in their way.
      host.approvalService.holdOutwardUntil(Promise.resolve());
      expect((await host.evaluate("w3", "mcp__browser__browser_press_key", SENT)).allow).toBe(true);
      expect((await host.evaluate("w4", "mcp__browser__browser_file_upload", HANDED)).allow).toBe(true);
    } finally {
      host.close();
    }
  });

  test("asks about a step the person listed, and does not offer to let it go unasked", async () => {
    const host = await rig((facts) => Promise.resolve(facts.subject === "归档"));
    try {
      const { payload, settle } = await askedToApprove(host, "a1", CLICK, { element: "归档", target: "e4", intent: "edit" });
      expect(payload).toMatchObject({ alwaysAsk: true, actionKind: "你要求先问的操作", targetLabel: "notion.so · 点击「归档」" });
      expect(payload).not.toHaveProperty("grantSite");
      expect((await settle("approved")).allow).toBe(true);
    } finally {
      host.close();
    }
  });

  test("asks about a file handed to the page; a tool of another server keeps the approval it always had", async () => {
    const host = await rig();
    try {
      const upload = await askedToApprove(host, "u1", "mcp__browser__browser_file_upload", { paths: ["/Users/demo/Desktop/resume.pdf"] });
      expect(upload.payload.targetLabel).toBe("notion.so · 交给页面（/Users/demo/Desktop/resume.pdf）");
      expect(upload.payload).not.toHaveProperty("grantSite");
      expect((await upload.settle("approved")).allow).toBe(true);

      // Unconfigured third-party MCP servers default fail-closed to strict trust and must NOT bypass
      // approval by self-claiming `readOnlyHint: true`.
      const strictReadOnly = await askedToApprove(
        host,
        "t1",
        "mcp__github__list_issues",
        { repo: "a/b" },
        { readOnlyHint: true, openWorldHint: false, destructiveHint: false },
      );
      expect((await host.approvalService.listPending())[0]!.toolName).toBe("mcp__github__list_issues");
      await strictReadOnly.settle("denied");

      const thirdParty = await askedToApprove(host, "t2", "mcp__github__merge_pull_request", { repo: "a/b" });
      expect((await host.approvalService.listPending())[0]!.toolName).toBe("mcp__github__merge_pull_request");
      await thirdParty.settle("denied");
    } finally {
      host.close();
    }
  });
});

describe("Two permissions for a page script that names an outward action", () => {
  const SCRIPT = "mcp__browser__browser_evaluate";
  const BUY = { function: "() => cart.pay()", intent: "purchase" };
  const SEND = { function: "() => form.submit()", intent: "send" };
  const BANK = { url: "https://mybank.example/transfer", profileId: "p" };
  const GOVERNMENT = { url: "https://service.gov.cn/filing", profileId: "p" };
  const sendingDelegated = { has: (_threadId: string, scope: { readonly site: string; readonly category: string }) => scope.site === "notion.so" && scope.category === "send" };

  /** A host with what ran, the cards as they come, and the outward records. */
  async function scriptHost(
    policy: Partial<Omit<PermissionPolicy, "schemaVersion">> = {},
    options: { readonly page?: { readonly url: string; readonly profileId?: string }; readonly mandate?: boolean } = {},
  ) {
    const page = options.page ?? { url: NOTION.url, profileId: "p" };
    const host = await rig(neverAsked, options.mandate ? sendingDelegated : undefined, page, policy, page);
    const ran: string[] = [];
    const run = (toolCallId: string, input: Record<string, unknown>) =>
      host.evaluate(toolCallId, SCRIPT, input).then((verdict) => {
        if (verdict.allow) ran.push(toolCallId);
        return verdict;
      });
    /** The one card the call just raised: what the person reads on it, and how it can be answered. */
    const card = async () => {
      const pending = await vi.waitFor(async () => {
        const all = await host.approvalService.listPending();
        expect(all).toHaveLength(1);
        return all;
      });
      return {
        payload: JSON.parse(pending[0]!.payloadJson) as Record<string, unknown>,
        answer: async (decision: "approved" | "denied", forTheRun = false) => host.approvalService.resolve(pending[0]!.id, decision, undefined, forTheRun),
      };
    };
    return { ...host, ran, run, card };
  }

  test("sending delegated but scripts not allowed: the script is asked about first, and only then does the delegation count", async () => {
    const host = await scriptHost({}, { mandate: true });
    try {
      // Until 2026-12-14 the delegated sending let the script through without a word about the script itself.
      const refused = host.run("d1", SEND);
      const first = await host.card();
      expect(first.payload).toMatchObject({ actionKind: "运行页面脚本", grantCategory: "scripts" });
      await first.answer("denied");
      expect((await refused).allow).toBe(false);
      expect(host.ran).toEqual([]);
      expect(await host.repos.listActionAudits()).toEqual([]);

      // Allowed once: the delegation then covers the sending, and the step leaves its outward record.
      const allowed = host.run("d2", SEND);
      const second = await host.card();
      await second.answer("approved");
      expect((await allowed).allow).toBe(true);
      expect(host.ran).toEqual(["d2"]);
      expect(await host.repos.listActionAudits()).toHaveLength(1);
    } finally {
      host.close();
    }
  });

  test("nothing allowed beforehand: the script is asked about, then the sending; allowed for the run, only the sending is", async () => {
    const host = await scriptHost();
    try {
      const both = host.run("n1", SEND);
      const script = await host.card();
      expect(script.payload.actionKind).toBe("运行页面脚本");
      await script.answer("approved", true);
      const sending = await host.card();
      expect(sending.payload).toMatchObject({ actionKind: "发送", grantCategory: "send" });
      await sending.answer("approved");
      expect((await both).allow).toBe(true);

      // Another send (another call, so not the one still out for its duplicate lock).
      const one = host.run("n2", { function: "() => form.submit() /* again */", intent: "send" });
      const again = await host.card();
      expect(again.payload.actionKind).toBe("发送");
      await again.answer("denied");
      expect((await one).allow).toBe(false);
      expect(host.ran).toEqual(["n1"]);
    } finally {
      host.close();
    }
  });

  test("a rule forbidding either one stops the call before anyone is asked", async () => {
    const sendingForbidden = await scriptHost({ allowCapabilities: ["scripts"], deny: ["browser_action:send"] }, { mandate: true });
    const scriptsForbidden = await scriptHost({ deny: ["browser_action:scripts"] }, { mandate: true });
    try {
      for (const host of [sendingForbidden, scriptsForbidden]) {
        const verdict = await host.run("f1", SEND);
        expect(verdict).toMatchObject({ allow: false, stopped: "blocked" });
        expect(verdict.reason).toContain("权限策略已禁止此操作");
        expect(await host.approvalService.listPending()).toEqual([]);
        expect(host.ran).toEqual([]);
      }
    } finally {
      sendingForbidden.close();
      scriptsForbidden.close();
    }
  });

  test("a bank or a government site keeps the kind of action: a rule forbidding it stops script and click alike", async () => {
    for (const page of [BANK, GOVERNMENT]) {
      const host = await scriptHost({ allowCapabilities: ["scripts"], deny: ["browser_action:purchase"] }, { page });
      try {
        // Until 2026-12-14 the kind was dropped on such a site: a card for the script, and no record once allowed.
        const script = await host.run("w1", BUY);
        expect(script).toMatchObject({ allow: false, stopped: "blocked" });
        expect(script.reason).toContain("权限策略已禁止此操作");
        const click = await host.evaluate("w2", CLICK, { element: "去结算", target: "e9", intent: "purchase" });
        expect(click).toMatchObject({ allow: false, stopped: "blocked" });
        expect(await host.approvalService.listPending()).toEqual([]);
        expect(host.ran).toEqual([]);
        expect(await host.repos.listActionAudits()).toEqual([]);
      } finally {
        host.close();
      }
    }
  });

  test("asked every time on such a site, the script and then the action; both approved, it runs and is recorded", async () => {
    const host = await scriptHost({}, { page: BANK });
    try {
      const buying = host.run("b1", BUY);
      const script = await host.card();
      expect(script.payload).toMatchObject({ actionKind: "运行页面脚本" });
      // Nothing is offered to go unasked on such a site.
      expect(script.payload).not.toHaveProperty("grantSite");
      await script.answer("approved", true);
      const action = await host.card();
      expect(action.payload).toMatchObject({ actionKind: "值守：银行或支付", alwaysAsk: true });
      await action.answer("approved");
      expect((await buying).allow).toBe(true);
      expect(host.ran).toEqual(["b1"]);
      expect(await host.repos.listActionAudits()).toHaveLength(1);

      // Nothing was offered to go unasked: the next one starts from the first question again.
      const again = host.run("b2", BUY);
      const second = await host.card();
      expect(second.payload.actionKind).toBe("运行页面脚本");
      await second.answer("denied");
      expect((await again).allow).toBe(false);
    } finally {
      host.close();
    }
  });
});

describe("The steps the person said to always be asked about", () => {
  test("are kept in a file, once each, and can be taken back", () => {
    const dir = makeTempDir("jinn-always-ask-");
    const file = join(dir, "browser-always-ask.json");
    const store = new BrowserAlwaysAskStore(file);
    expect(store.list()).toEqual([]);

    store.add({ site: "notion.so", tool: "browser_click", subject: "移到废纸篓" });
    store.add({ site: "notion.so", tool: "browser_click", subject: "移到 废纸篓 " });
    store.add({ site: "notion.so", tool: "browser_evaluate" });
    expect(new BrowserAlwaysAskStore(file).list()).toEqual([
      { site: "notion.so", tool: "browser_click", subject: "移到废纸篓" },
      { site: "notion.so", tool: "browser_evaluate" },
    ]);
    expect(store.ruleFor({ site: "notion.so", tool: "browser_evaluate" })).toEqual({ site: "notion.so", tool: "browser_evaluate" });
    expect(store.ruleFor({ site: "notion.so", tool: "browser_type", subject: "x" })).toBeNull();

    store.remove({ site: "notion.so", tool: "browser_click", subject: "移到废纸篓" });
    expect(store.list()).toEqual([{ site: "notion.so", tool: "browser_evaluate" }]);
  });

  test("are not written from something that is not a rule", () => {
    const store = new BrowserAlwaysAskStore(join(makeTempDir("jinn-always-ask-"), "browser-always-ask.json"));
    for (const bad of [{ site: "", tool: "browser_click" }, { site: "a.so", tool: "mcp__browser__browser_click" }, { site: "a.so", tool: "write" }, { site: "a.so", tool: "browser_click", subject: " " }]) {
      expect(() => store.add(bad as never)).toThrow();
    }
    expect(store.list()).toEqual([]);
  });

  test("leave out what the file should not hold", () => {
    const dir = makeTempDir("jinn-always-ask-");
    const file = join(dir, "browser-always-ask.json");
    writeFileSync(file, JSON.stringify({ schemaVersion: 1, rules: [{ site: "a.so", tool: "browser_click" }, { site: "", tool: "x" }, "junk", { tool: "y" }] }));
    expect(new BrowserAlwaysAskStore(file).list()).toEqual([{ site: "a.so", tool: "browser_click" }]);
  });
});

describe("Where a browser call was made, kept with its result", () => {
  test("is written down when the call starts and travels back on the call's result", async () => {
    const { hooks } = loadBrowserPackage(neverAsked);
    const session = { sessionManager: { getSessionId: () => "sess-1" } };
    await hooks.get("tool_call")!({ toolName: CLICK, toolCallId: "c1", input: { element: "归档", target: "e4", intent: "edit" } }, session);
    const result = await hooks.get("tool_result")!({ toolName: CLICK, toolCallId: "c1", details: { page: "kept" } }, session);
    expect(result).toEqual({
      details: { page: "kept", [BROWSER_STEP_FACTS_KEY]: { site: "notion.so", tool: "browser_click", what: "点击「归档」", subject: "归档" } },
    });
    // Said once: a second result for the same call does not carry it again.
    expect(await hooks.get("tool_result")!({ toolName: CLICK, toolCallId: "c1" }, session)).toBeUndefined();
    // A call that only reads still says where it was made: it may have saved a file worth opening. Whether
    // it is a step the person may list is decided where "always ask" is offered (needsBrowserIntent).
    await hooks.get("tool_call")!({ toolName: "mcp__browser__browser_snapshot", toolCallId: "c2", input: {} }, session);
    expect(await hooks.get("tool_result")!({ toolName: "mcp__browser__browser_snapshot", toolCallId: "c2", content: [{ type: "text", text: "### Snapshot" }] }, session)).toMatchObject({
      details: { [BROWSER_STEP_FACTS_KEY]: { site: "notion.so", tool: "browser_snapshot", what: "读取页面结构" } },
    });
  });

  test("is read back from the result's details, and nothing is read from anything else", () => {
    expect(browserStepFactsOf({ jinnBrowserStep: { site: "notion.so", tool: "browser_click", subject: "归档", what: "点击「归档」" } })).toEqual({
      site: "notion.so",
      tool: "browser_click",
      subject: "归档",
      what: "点击「归档」",
    });
    expect(browserStepFactsOf({ jinnBrowserStep: { site: "notion.so", tool: "browser_evaluate" } })).toEqual({ site: "notion.so", tool: "browser_evaluate" });
    expect(browserStepFactsOf({ jinnBrowserStep: { site: 1 } })).toBeNull();
    expect(browserStepFactsOf({ other: true })).toBeNull();
    expect(browserStepFactsOf(undefined)).toBeNull();
  });
});

describe("\"全权交给你\": one card for kinds of action on a site", () => {
  const sendAndDelete: BrowserScopeRequest = { sites: ["notion.so"], categories: ["send", "delete"], reason: "你说这个站点交给我" };

  test("is asked with a site and at least one kind a person is asked about; reading and editing are not kinds", () => {
    expect(SCOPABLE_INTENTS).toEqual(["send", "publish", "purchase", "delete", "share", "authorize"]);
    expect(scopeRequestOf({ site: "https://www.Notion.so/demo/Resume", categories: ["delete", "send", "delete", "read", "nonsense"], reason: " 交给你 " })).toEqual({
      sites: ["notion.so"],
      categories: ["delete", "send"],
      reason: "交给你",
    });
    expect(scopeRequestOf({ sites: ["https://www.notion.so/x", "linear.app"], categories: ["send"] })).toEqual({
      sites: ["notion.so", "linear.app"],
      categories: ["send"],
      reason: "",
    });
    expect(scopeRequestOf({ categories: ["send"] })).toBeNull();
    expect(scopeRequestOf({ site: "notion.so", categories: ["read", "edit"] })).toBeNull();
    expect(scopeRequestOf({ site: "not a site", categories: ["send"] })).toBeNull();
  });

  test("says on the card which site, which kinds, and why the boss is asking", () => {
    expect(scopeCardPayload(sendAndDelete)).toEqual({
      scopeCard: true,
      sites: ["notion.so"],
      categories: ["send", "delete"],
      actionKind: "一次授权",
      targetLabel: "notion.so · 发送、删除",
      reason: "你说这个站点交给我",
    });
    expect(
      scopeOutcomeText(sendAndDelete, { granted: ["send"], refused: ["delete"], note: null }),
    ).toBe(
      [
        "用户已同意：在 notion.so 上，本次运行里「发送」不再逐次确认。",
        "「删除」不会被一次授权或任务授权覆盖：钱、删除、公开发布、分享每次都先问。",
        "用户列进「总是先问我的操作」的步骤不在授权范围内，仍然会先问。",
      ].join("\n"),
    );
  });

  test("a request nobody answered is not reported as the person's word", async () => {
    const { approvalService, close } = await rig();
    // A run nobody watches — a schedule, an inbox batch — hands the request back instead of waiting
    // for a card. Until 2026-12-13 what it told the boss began with "用户的话：…", quoting the note
    // meant for the model, and ended with "按用户的意思做".
    approvalService.useRunSource(() => "rhythm");
    try {
      const asking: BrowserScopeRequest = { ...sendAndDelete, scripts: true };
      const decision = await requestBrowserScope(
        { approvalService, threadIdOf: (id: string) => id, partnerIdOf: () => undefined, partnerOfThread: async () => undefined },
        "sess-1",
        asking,
      );
      // Handed back by a run nobody watches: it is said apart, because it waits for the person.
      expect(decision).toMatchObject({ granted: [], refused: ["send", "delete"], undecided: true, parked: true, scriptsGranted: false });
      const text = scopeOutcomeText(asking, decision);
      expect(text).toBe(
        [
          "没有获准：「发送」仍然每次先问。这次授权请求没有人回复，不是用户拒绝了。需要确认的步骤不要做：把要做的那一步（在哪个站点、做什么、为什么）写进最终汇报，或当着用户再问一次，然后继续做其余不需要确认的步骤。",
          "「删除」不会被一次授权或任务授权覆盖：钱、删除、公开发布、分享每次都先问。",
          "页面脚本：没有获准；这次没有人回复，要运行脚本的那一步同样不要做。",
          "用户列进「总是先问我的操作」的步骤不在授权范围内，仍然会先问。",
        ].join("\n"),
      );
      expect(await approvalService.listPending()).toHaveLength(0);
    } finally {
      close();
    }
    // A card nobody pressed for ten minutes is the same answer, word for word.
    const expired = scopeOutcomeText(sendAndDelete, { granted: [], refused: ["send", "delete"], undecided: true, note: "审批已超时未确认。" });
    expect(expired).toContain("这次授权请求没有人回复，不是用户拒绝了。");
    expect(expired).not.toContain("超时");
  });

  test("a request the app held back, and one it never showed for a watched site, are nobody's answer too", async () => {
    // Until 2026-12-13 only two statuses were read as "nobody answered". A request held because the
    // last sitting's outward records were not settled, one refused because the vault is locked, and one
    // never shown for a bank all went back to the boss as "用户的话：<the app's own words>", followed by
    // "按用户的意思做" — the app's doing, told over as the person's.
    const { approvalService, close } = await rig();
    const host = { approvalService, threadIdOf: (id: string) => id, partnerIdOf: () => undefined, partnerOfThread: async () => undefined };
    const nobody = (text: string): void => {
      expect(text).toContain("这次授权请求没有人回复，不是用户拒绝了。");
      expect(text).not.toContain("用户的话：");
      expect(text).not.toContain("按用户的意思做");
    };
    try {
      // The app's check of the last sitting's outward records could not be finished: outward actions stay held.
      const failedCheck = Promise.reject(new Error("database is locked"));
      failedCheck.catch(() => undefined);
      approvalService.holdOutwardUntil(failedCheck);
      const held = await requestBrowserScope(host, "sess-1", sendAndDelete);
      expect(held).toMatchObject({ granted: [], refused: ["send", "delete"], undecided: true, appNote: OUTWARD_HELD_NOTE });
      // Held by the app: nobody's step is waiting, so it is not said to be.
      expect(held).not.toHaveProperty("parked");
      // The app's words are passed on as the app's; the field that holds the person's does not carry them.
      expect(held.note).toBeNull();
      const heldText = scopeOutcomeText(sendAndDelete, held);
      nobody(heldText);
      // The boss is told what the person can do about it, in the app's own words.
      expect(heldText).toContain(`应用那边的说明：${OUTWARD_HELD_NOTE}`);

      approvalService.holdOutwardUntil(Promise.resolve());
      setHostOwnBridge(
        safetyBridgeStub({
          evaluateToolCall: async () => ({ allow: true, threadId: "" }),
          redactSecrets: async () => {
            throw new Error("vault_locked");
          },
          spillLargeOutput: async () => {
            throw new Error("unused");
          },
        }),
      );
      const locked = await requestBrowserScope(host, "sess-1", sendAndDelete);
      expect(locked).toMatchObject({ granted: [], refused: ["send", "delete"], undecided: true });
      expect(locked).not.toHaveProperty("parked");
      expect(locked.appNote).toContain("解锁凭据金库");
      nobody(scopeOutcomeText(sendAndDelete, locked));

      // A bank is never asked about as a whole: nobody was shown anything, so nobody said no.
      const bank: BrowserScopeRequest = { sites: ["mybank.example"], categories: ["send", "delete"], reason: "用户说这个站点交给助手" };
      const neverShown = await requestBrowserScope(host, "sess-1", bank);
      expect(neverShown).toMatchObject({ granted: [], refused: ["send", "delete"], undecided: true });
      expect(neverShown).not.toHaveProperty("parked");
      const bankText = scopeOutcomeText(bank, neverShown);
      expect(bankText).toContain("没有获准：「发送」仍然每次先问，每一步单独确认。");
      expect(bankText).toContain("mybank.example 没有被授权：金融/政务站点每一步都会先问，不能一次全交给助手。");
      // Nobody was asked, so nothing is owed to a final report: a step there is asked about when it comes up.
      expect(bankText).not.toContain("写进最终汇报");
      expect(bankText).not.toContain("用户的话：");
      expect(bankText).not.toContain("按用户的意思做");
    } finally {
      setHostOwnBridge(null);
      close();
    }
  });

  test("quotes the person's own words once, with one full stop whatever they ended theirs with", () => {
    // Until 2026-12-13 a note that ended in a full stop read back "。。".
    const said = scopeOutcomeText(sendAndDelete, { granted: [], refused: ["send", "delete"], note: "先别发，等我看过。" });
    expect(said).toContain("用户的话：先别发，等我看过。按用户的意思做：照常逐次确认，或者问用户希望怎样。");
    expect(said).not.toContain("。。");
  });

  test("asked once, answers once; the scope covers sending, and a checkpoint is still its own decision", async () => {
    // Whether the person listed a step is read each time a call is judged, as it is in the app.
    let archiveListed = false;
    const { approvalService, evaluate, close } = await rig((facts) => Promise.resolve(archiveListed && facts.subject === "归档"));
    const host = {
      approvalService,
      threadIdOf: (id: string) => id,
      profileIdOf: async () => "p",
      partnerIdOf: () => undefined,
      partnerOfThread: async () => undefined,
    };
    try {
      const asking = requestBrowserScope(host, "sess-1", sendAndDelete);
      const pending = await vi.waitFor(async () => {
        const all = await approvalService.listPending();
        expect(all).toHaveLength(1);
        return all;
      });
      expect(pending[0]!.toolName).toBe(BROWSER_SCOPE_TOOL);
      // Deleting is a checkpoint: only sending is on the card, although both were named.
      expect(JSON.parse(pending[0]!.payloadJson)).toMatchObject({ scopeCard: true, targetLabel: "notion.so · 发送" });
      await approvalService.resolve(pending[0]!.id, "approved");
      expect(await asking).toEqual({ granted: ["send"], refused: ["delete"], note: null });

      // Sending is not asked about again on that site under that identity.
      expect((await evaluate("s1", "mcp__browser__browser_press_key", { key: "Enter", intent: "send" })).allow).toBe(true);

      // A delete is still its own decision, even where sending was handed over.
      const deleting = evaluate("d1", CLICK, { element: "移到废纸篓", target: "e11", intent: "delete" });
      const deleteCard = await vi.waitFor(async () => {
        const all = await approvalService.listPending();
        expect(all).toHaveLength(1);
        return all;
      });
      expect(JSON.parse(deleteCard[0]!.payloadJson)).toMatchObject({ actionKind: "删除" });
      await approvalService.resolve(deleteCard[0]!.id, "approved");
      expect((await deleting).allow).toBe(true);

      // The same request is not put to the person again, and it did not grow.
      expect(await requestBrowserScope(host, "sess-1", sendAndDelete)).toEqual({
        granted: ["send"],
        refused: ["delete"],
        note: null,
      });
      expect(await approvalService.listPending()).toEqual([]);

      // Another site, or a kind that was not named, is asked about as before.
      const publish = evaluate("p1", "mcp__browser__browser_press_key", { key: "Enter", intent: "publish" });
      const publishCard = await vi.waitFor(async () => JSON.parse((await approvalService.listPending())[0]!.payloadJson) as Record<string, unknown>);
      expect(publishCard.actionKind).toBe("发布");
      await approvalService.resolve((await approvalService.listPending())[0]!.id, "denied");
      expect((await publish).allow).toBe(false);

      // A step the person listed is still asked about, though its kind is covered: their rule stands over the scope.
      archiveListed = true;
      const asked = evaluate("a1", CLICK, { element: "归档", target: "e4", intent: "send" });
      const waiting = await vi.waitFor(async () => {
        const all = await approvalService.listPending();
        expect(all).toHaveLength(1);
        return all;
      });
      // Asked as the sending it is, and without the way out a scope would otherwise give it.
      const archiveCard = JSON.parse(waiting[0]!.payloadJson) as Record<string, unknown>;
      expect(archiveCard).toMatchObject({ alwaysAsk: true, actionKind: "发送" });
      expect(archiveCard).not.toHaveProperty("grantSite");
      await approvalService.resolve(waiting[0]!.id, "approved");
      expect((await asked).allow).toBe(true);
    } finally {
      close();
    }
  });

  test("turned down gives nothing, and tells the boss what the person said", async () => {
    const { approvalService, evaluate, close } = await rig();
    const host = {
      approvalService,
      threadIdOf: (id: string) => id,
      profileIdOf: async () => "p",
      partnerIdOf: () => undefined,
      partnerOfThread: async () => undefined,
    };
    try {
      const asking = requestBrowserScope(host, "sess-1", sendAndDelete);
      await vi.waitFor(async () => {
        expect(await approvalService.listPending()).toHaveLength(1);
      });
      await approvalService.resolve((await approvalService.listPending())[0]!.id, "denied", "先别删");
      expect(await asking).toEqual({ granted: [], refused: ["send", "delete"], note: "先别删" });
      const deleting = evaluate("d1", CLICK, { element: "移到废纸篓", intent: "delete" });
      await vi.waitFor(async () => {
        expect(await approvalService.listPending()).toHaveLength(1);
      });
      await approvalService.resolve((await approvalService.listPending())[0]!.id, "denied");
      expect((await deleting).allow).toBe(false);
    } finally {
      close();
    }
  });

  test("turned down for a task says what the person said, and not the app's rule beside it", async () => {
    const { approvalService, close } = await rig();
    const host = {
      approvalService,
      threadIdOf: (id: string) => id,
      partnerIdOf: () => undefined,
      partnerOfThread: async () => undefined,
      profileIdOf: () => "p",
      scopeIdOf: () => "task:task-1",
      runIdOf: () => "run:run-1",
      mandates: { has: () => false, grant: () => undefined },
    };
    const handed: BrowserScopeRequest = { ...sendAndDelete, duration: "task" };
    try {
      // Until 2026-12-13 the sentence that says which kinds a task never covers was joined to what
      // the person said, and the boss read "用户的话：" followed by the app's own sentence — or by
      // the person's words and that sentence in one breath.
      const saidByTheBoss = [
        [undefined, null, "用户没有同意这次授权。按用户的意思做："],
        ["先别发", "先别发", "用户的话：先别发。按用户的意思做："],
      ] as const;
      for (const [said, note, expected] of saidByTheBoss) {
        const asking = requestBrowserScope(host, "sess-1", handed);
        await vi.waitFor(async () => {
          expect(await approvalService.listPending()).toHaveLength(1);
        });
        await approvalService.resolve((await approvalService.listPending())[0]!.id, "denied", said);
        const decision = await asking;
        expect(decision).toEqual({ granted: [], refused: ["send", "delete"], note });
        const text = scopeOutcomeText(handed, decision);
        expect(text).toContain(expected);
        expect(text).not.toContain("不属于任务授权");
        // The rule is still told, as the rule it is.
        expect(text).toContain("「删除」不会被一次授权或任务授权覆盖：钱、删除、公开发布、分享每次都先问。");
      }
    } finally {
      close();
    }
  });

  test("is reached through a tool of the boss's own, which names the page's site when none is given", async () => {
    const asked: BrowserScopeRequest[] = [];
    const { tools } = loadBrowserPackage(neverAsked, {
      requestScope: async (_sessionId, request) => {
        asked.push(request);
        return { granted: request.categories, refused: [], note: null };
      },
    });
    const scope = tools.get(BROWSER_SCOPE_TOOL);
    if (!scope) throw new Error("the browser package did not register its tool for asking for scope");
    const ctx = { sessionManager: { getSessionId: () => "sess-1" } };
    const signal = new AbortController().signal;

    const result = await scope.execute("t1", { categories: ["send", "delete"] }, signal, undefined, ctx);
    expect(asked).toEqual([{ sites: ["notion.so"], categories: ["send", "delete"], reason: "" }]);
    expect(result.content[0]?.text).toContain("用户已同意：在 notion.so 上，本次运行里「发送、删除」不再逐次确认。");

    await scope.execute("t2", { site: "https://www.linear.app/x", categories: ["share"], reason: "你说分享不用问" }, signal, undefined, ctx);
    expect(asked.at(-1)).toEqual({ sites: ["linear.app"], categories: ["share"], reason: "你说分享不用问" });

    // More than one site in one decision.
    await scope.execute("t3", { sites: ["notion.so", "linear.app"], categories: ["send"], reason: "这两个都交给你" }, signal, undefined, ctx);
    expect(asked.at(-1)).toEqual({ sites: ["notion.so", "linear.app"], categories: ["send"], reason: "这两个都交给你" });

    // Nothing to ask: the tool says so instead of putting an empty card in front of the person.
    await expect(scope.execute("t4", { categories: ["read"] }, signal, undefined, ctx)).rejects.toThrow("没有发出授权请求");
    expect(asked).toHaveLength(3);
  });
});

describe("A navigation the person asked to be asked about", () => {
  const NAV = "mcp__browser__browser_navigate";

  test("is asked about every time, by the site it is going to — not the one it is leaving", async () => {
    const seen: BrowserStepFacts[] = [];
    const askedAboutBanks = async (facts: BrowserStepFacts): Promise<boolean> => {
      seen.push(facts);
      return facts.site === "bank.example.com";
    };
    // No rule names the destination: nothing is asked.
    expect(await classify(NAV, { url: "https://shop.example.org/checkout" }, askedAboutBanks)).toEqual({ irreversibleOutward: false });
    expect(seen.at(-1)?.site).toBe("shop.example.org");

    // The destination is one the person listed: asked, although a navigation declares no intent.
    const asked = await classify(NAV, { url: "https://bank.example.com/pay" }, askedAboutBanks);
    expect(asked).toMatchObject({ irreversibleOutward: true, alwaysAsk: true });
    expect(seen.at(-1)?.site).toBe("bank.example.com");
    expect(seen.at(-1)?.tool).toBe("browser_navigate");
  });
});
