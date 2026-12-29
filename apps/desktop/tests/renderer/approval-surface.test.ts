import { describe, expect, it } from "vitest";
import { describeApproval } from "@shared/approvalSubject";
import { approvalTitle, browserActionHeading, canAlwaysAllowTool, grantOf, scopeCardOf } from "@shared/approvalSurface";
import { stepLabel } from "@/components/domains/stepLabels";
import { formatToolLabel } from "@/lib/labels";

/**
 * How an approval reads. A browser one is named by what the boss said it was going to do — nobody
 * is asked to approve `mcp__browser__browser_click` — and what may be allowed to repeat is a kind
 * of action on a site.
 */

const CLICK = "mcp__browser__browser_click";
const browserCard = (payload: Record<string, unknown>): { readonly toolName: string; readonly payloadJson: string; readonly destructive: boolean } => ({
  toolName: CLICK,
  payloadJson: JSON.stringify(payload),
  destructive: true,
});

describe("A browser approval", () => {
  it("is named by the kind of action and by what it lands on; the shorthand stays out of sight", () => {
    const card = browserCard({
      element: "移到废纸篓",
      target: "e11",
      intent: "delete",
      actionKind: "删除",
      targetLabel: "notion.so · 点击「移到废纸篓」",
      grantSite: "notion.so",
      grantCategory: "delete",
    });
    expect(describeApproval(JSON.stringify({ element: "移到废纸篓", target: "e11", intent: "delete", actionKind: "删除", targetLabel: "notion.so · 点击「移到废纸篓」", grantSite: "notion.so", grantCategory: "delete" }))).toEqual({
      subject: { heading: "将删除", body: "notion.so · 点击「移到废纸篓」" },
      rest: JSON.stringify({ element: "移到废纸篓" }, null, 2),
    });
    expect(approvalTitle(card, formatToolLabel(CLICK))).toBe("浏览器：将删除");
    expect(browserActionHeading(card.payloadJson)).toBe("将删除");
    // What may be allowed to repeat: deleting on this site, not "the click tool".
    expect(grantOf(card.payloadJson)).toEqual({ site: "notion.so", category: "delete", label: "删除 · notion.so" });
  });

  it("shows the script when the action is one, under what it was called", () => {
    const card = browserCard({ function: '() => fetch("/api/send", { method: "POST" })', intent: "send", actionKind: "发送", targetLabel: "mail.example.com · 运行页面脚本" });
    const { subject, rest } = describeApproval(card.payloadJson);
    expect(subject).toEqual({ heading: "将发送", body: "mail.example.com · 运行页面脚本" });
    expect(rest).toContain("fetch(");
  });

  it("for a step the person listed says that the asking is their own rule, and offers nothing to allow", () => {
    const card = browserCard({ element: "归档", target: "e4", intent: "edit", actionKind: "你要求先问的操作", alwaysAsk: true, targetLabel: "notion.so · 点击「归档」" });
    expect(describeApproval(card.payloadJson).subject).toEqual({ heading: "你要求先问的操作", body: "notion.so · 点击「归档」" });
    expect(approvalTitle(card, "x")).toBe("浏览器：你要求先问的操作");
    expect(grantOf(card.payloadJson)).toBeNull();
  });

  it("for a step asked about because the page or the rules could not be read, says that reason as it is", () => {
    // "将" names what the step is about to do, and a reason is not a doing. Until 2026-12-13 the card
    // was titled "浏览器：将无法确认当前页面，已改为先问" over "运行页面脚本".
    for (const reason of ["无法确认当前页面，已改为先问", "规则暂时无法读取，已改为先问"]) {
      const card = browserCard({ function: "() => 1", intent: "send", actionKind: reason, alwaysAsk: true, targetLabel: "mail.example.com · 运行页面脚本" });
      expect(browserActionHeading(card.payloadJson)).toBe(reason);
      expect(approvalTitle(card, "x")).toBe(`浏览器：${reason}`);
    }
  });

  it("for a step asked about because the site is a watched one says that, as it is", () => {
    // Until 2026-12-14 the card was titled "浏览器：将值守：银行或支付": the reason read as a doing.
    const card = browserCard({ element: "转账记录", intent: "edit", actionKind: "值守：银行或支付", alwaysAsk: true, targetLabel: "icbc.com.cn · 点击「转账记录」" });
    expect(browserActionHeading(card.payloadJson)).toBe("值守：银行或支付");
    expect(approvalTitle(card, "x")).toBe("浏览器：值守：银行或支付");
  });

  it("never offers to always allow the tool", () => {
    expect(canAlwaysAllowTool({ ...browserCard({ actionKind: "删除" }), destructive: false })).toBe(false);
    // A tool of a server the person installed keeps the shortcut it always had.
    expect(canAlwaysAllowTool({ toolName: "mcp__docs__search", destructive: false })).toBe(true);
    expect(canAlwaysAllowTool({ toolName: "mcp__docs__search", destructive: true })).toBe(false);
  });

  it("is named by its tool when the host said nothing about the kind", () => {
    expect(approvalTitle({ toolName: "mcp__docs__search", payloadJson: "{}" }, "搜索文档")).toBe("搜索文档");
    expect(browserActionHeading("not json")).toBeNull();
  });

  it("reads the two kinds the browser added", () => {
    expect(grantOf(JSON.stringify({ grantSite: "shop.example.com", grantCategory: "purchase" }))?.label).toBe("支付或作出承诺 · shop.example.com");
    expect(grantOf(JSON.stringify({ grantSite: "notion.so", grantCategory: "authorize" }))?.label).toBe("登录 · notion.so");
    expect(grantOf(JSON.stringify({ grantSite: "notion.so", grantCategory: "scripts" }))?.label).toBe("运行页面脚本 · notion.so");
    expect(grantOf(JSON.stringify({ grantSite: "  ", grantCategory: "send" }))).toBeNull();
  });
});

describe("A request for scope in the browser", () => {
  const card = {
    toolName: "browser_request_scope",
    payloadJson: JSON.stringify({
      scopeCard: true,
      sites: ["notion.so"],
      categories: ["send", "delete"],
      actionKind: "一次授权",
      targetLabel: "notion.so · 发送、删除",
      reason: "你说这个站点交给你",
    }),
    destructive: false,
  };

  it("says which site and which kinds would go unasked, why the boss is asking, and what stays asked", () => {
    expect(describeApproval(card.payloadJson)).toEqual({
      subject: {
        heading: "一次授权：本次对话里，这些事不再逐次确认",
        body: [
          "notion.so · 发送、删除",
          "助手的话：你说这个站点交给你",
          "只在本次对话有效；钱、删除、公开发布、分享仍然每次先问。",
          "你列进「总是先问我的操作」的步骤不受影响，仍然会先问。",
        ].join("\n"),
      },
      rest: "",
    });
    expect(approvalTitle(card, "x")).toBe("浏览器：一次授权");
    expect(scopeCardOf(card.payloadJson)).toEqual({
      sites: ["notion.so"],
      categories: ["send", "delete"],
      duration: "run",
      scripts: false,
      reason: "你说这个站点交给你",
    });
  });

  it("reads several sites, a goal and the boundaries the person gave, and a task that includes page scripts", () => {
    const task = JSON.stringify({
      scopeCard: true,
      duration: "task",
      sites: ["linkedin.com", "jobs.example.com"],
      categories: ["send"],
      scripts: true,
      goal: "投递三份简历",
      constraints: "不动现有的个人资料",
      reason: "这单全权交给你",
    });
    expect(scopeCardOf(task)).toEqual({
      sites: ["linkedin.com", "jobs.example.com"],
      categories: ["send"],
      duration: "task",
      scripts: true,
      goal: "投递三份简历",
      constraints: "不动现有的个人资料",
      reason: "这单全权交给你",
    });
    expect(approvalTitle({ toolName: "browser_request_scope", payloadJson: task }, "x")).toBe("浏览器：任务授权");
  });

  it("has nothing else to allow — approving it is the whole decision — and never \"always allow this tool\"", () => {
    expect(grantOf(card.payloadJson)).toBeNull();
    expect(canAlwaysAllowTool(card)).toBe(false);
    expect(scopeCardOf(JSON.stringify({ actionKind: "删除" }))).toBeNull();
  });
});

describe("A browser step in the conversation", () => {
  it("is called by what it did there, in the boss's own words; other steps by their tool", () => {
    expect(stepLabel({ toolName: CLICK, browserStep: { site: "notion.so", tool: "browser_click", subject: "归档", what: "点击「归档」" } })).toBe("浏览器 · 点击「归档」");
    expect(stepLabel({ toolName: CLICK })).toBe("点击页面");
    expect(stepLabel({ toolName: "read" })).toBe("读取文件");
    // Opening a page is kept with the step too (the person may want to be asked before an address is opened).
    expect(stepLabel({ toolName: "mcp__browser__browser_navigate", browserStep: { site: "", tool: "browser_navigate", what: "打开网页 https://example.com/a" } })).toBe(
      "浏览器 · 打开网页 https://example.com/a",
    );
  });

  it("is never called by a name only the tool knows", () => {
    for (const [name, label] of [
      ["mcp__browser__browser_evaluate", "运行页面脚本"],
      ["mcp__browser__browser_snapshot", "读取页面"],
      ["mcp__browser__browser_take_screenshot", "截取页面画面"],
      ["mcp__browser__browser_file_upload", "上传文件"],
      ["mcp__browser__browser_something_new", "浏览器操作"],
    ] as const) {
      expect(formatToolLabel(name)).toBe(label);
    }
  });
});
