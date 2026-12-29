import { describe, expect, test } from "vitest";
import type { NativeBrowserTab } from "../src/main/browser/electronBrowserView";
import type { TabCrashReport } from "../src/main/browser/electronTabCrash";
import { RelayByteStreams, toElectronPrintOptions } from "../src/main/browser/electronPrintToPdf";
import { shapeToolReply, type ReplyContext } from "../src/main/browser/browserToolReceipts";
import type { JsonRpcMessage } from "../src/main/browser/playwrightMcpServer";

function tab(tabId: string, url: string, title: string): NativeBrowserTab {
  return {
    tabId,
    profileId: "p",
    url,
    title,
    webContents: { isDestroyed: () => false, getURL: () => url, getTitle: () => title },
  } as unknown as NativeBrowserTab;
}

const PAGE = tab("tab-1", "https://example.com/inbox", "Inbox");

function ctx(overrides: Partial<ReplyContext> = {}): ReplyContext {
  return {
    profile: { id: "p", name: "工作" },
    tabs: [PAGE],
    activeTabId: "tab-1",
    tabSetChanged: false,
    crashes: [],
    downloads: [],
    downloadsInProgress: [],
    ...overrides,
  };
}

const reply = (text: string, isError = false): JsonRpcMessage => ({
  jsonrpc: "2.0",
  id: 7,
  result: { content: [{ type: "text", text }], ...(isError ? { isError: true } : {}) },
});

const textOf = (shaped: JsonRpcMessage): string => {
  const content = (shaped.result as { content?: ReadonlyArray<{ text?: unknown }> } | undefined)?.content ?? [];
  return content.find((part) => typeof part.text === "string")?.text as string ?? "";
};

const flaggedError = (shaped: JsonRpcMessage): boolean =>
  (shaped.result as { isError?: unknown } | undefined)?.isError === true;

const crashed: TabCrashReport = {
  tab: PAGE,
  event: { reason: "oom", exitCode: 1, url: PAGE.url, outcome: "reopened" },
};

describe("A browser call's reply", () => {
  test("says where the page is when the action changed nothing Playwright reports", () => {
    const shaped = shapeToolReply("browser_click", reply(""), ctx());
    expect(textOf(shaped)).toBe("### Page\n- Page URL: https://example.com/inbox\n- Page Title: Inbox");
    expect(flaggedError(shaped)).toBe(false);
  });

  test("is left alone when Playwright already described the page", () => {
    const own = "### Page\n- Page URL: https://example.com/inbox\n- Page Title: Inbox";
    expect(shapeToolReply("browser_click", reply(own), ctx())).toEqual(reply(own));
  });

  test("is left alone when it failed", () => {
    const own = "### Error\nError: Ref e3 not found in the current page snapshot. Try capturing new snapshot.";
    const shaped = shapeToolReply("browser_click", reply(own, true), ctx());
    expect(textOf(shaped)).toBe(own);
    expect(flaggedError(shaped)).toBe(true);
  });

  test("keeps the image of a screenshot and adds nothing in front of it", () => {
    const own: JsonRpcMessage = {
      jsonrpc: "2.0",
      id: 7,
      result: {
        content: [
          { type: "text", text: "### Result\n- [Screenshot of viewport](/tmp/out/page-1.png)" },
          { type: "image", data: "AAAA", mimeType: "image/png" },
        ],
      },
    };
    expect(shapeToolReply("browser_take_screenshot", own, ctx())).toEqual(own);
  });

  test("names the identity only on the tools that read the page", () => {
    expect(textOf(shapeToolReply("browser_snapshot", reply("### Snapshot\n```yaml\n- button\n```"), ctx()))).toContain(
      "[当前浏览器身份：工作 (p)]",
    );
    expect(textOf(shapeToolReply("browser_click", reply(""), ctx()))).not.toContain("当前浏览器身份");
  });

  test("lists the tabs when the call opened or closed one", () => {
    const second = tab("tab-2", "https://example.com/other", "Other");
    const shaped = shapeToolReply("browser_click", reply(""), ctx({ tabs: [PAGE, second], tabSetChanged: true }));
    expect(textOf(shaped)).toContain("### Open tabs\n- 0: (current) [Inbox](https://example.com/inbox)\n- 1: [Other](https://example.com/other)");
    expect(textOf(shapeToolReply("browser_tabs", reply("- 0: (current) [Other](https://example.com/other)"), ctx({ tabs: [], tabSetChanged: true, activeTabId: null })))).toContain(
      "No open tabs.",
    );
  });
});

describe("A download", () => {
  const download = { fileName: "report.csv", savePath: "/out/report.csv", at: "2026-12-08T00:00:00.000Z" };

  test("that finished under the call is reported with where the file is", () => {
    const shaped = shapeToolReply("browser_click", reply(""), ctx({ downloads: [download] }));
    expect(textOf(shaped)).toContain('### 下载\n- 已下载「report.csv」，保存在 "/out/report.csv"');
  });

  test("turns Playwright's navigation failure into the result", () => {
    const own = "### Error\nError: browserBackend.callTool: Download is starting\nCall log:\n  - navigating to \"https://example.com/report.csv\"";
    const shaped = shapeToolReply("browser_navigate", reply(own, true), ctx({ downloads: [download] }));
    expect(flaggedError(shaped)).toBe(false);
    expect(textOf(shaped)).not.toContain("Download is starting");
    expect(textOf(shaped)).toContain("已下载「report.csv」");
  });

  test("that Playwright failed on without any file saved stays a failure", () => {
    const own = "### Error\nError: browserBackend.callTool: Download is starting";
    const shaped = shapeToolReply("browser_navigate", reply(own, true), ctx());
    expect(flaggedError(shaped)).toBe(true);
  });

  test("still running is named as such", () => {
    const shaped = shapeToolReply("browser_click", reply(""), ctx({ downloadsInProgress: ["big.zip"] }));
    expect(textOf(shaped)).toContain("仍在下载：「big.zip」");
  });
});

describe("A page that crashed", () => {
  test("under the call, and it did not come back: the call fails and says how to move on", () => {
    const stopped: TabCrashReport = { tab: PAGE, event: { reason: "killed", exitCode: 2, url: PAGE.url, outcome: "stopped" } };
    const shaped = shapeToolReply("browser_click", null, ctx({ crashes: [stopped] }));
    expect(flaggedError(shaped)).toBe(true);
    expect(textOf(shaped)).toContain("这一步没有完成：页面在执行时崩溃了，没有重新打开。请用 browser_navigate");
  });

  test("under the call: the call fails and the crash stands in for its result", () => {
    const shaped = shapeToolReply("browser_click", null, ctx({ crashes: [crashed] }));
    expect(flaggedError(shaped)).toBe(true);
    const text = textOf(shaped);
    expect(text).toContain("### Error\n这一步没有完成：页面在执行时崩溃了，已经重新打开。");
    expect(text).toContain("已在原标签页重新打开：「Inbox」https://example.com/inbox");
    expect(text).toContain("登录状态还在");
  });

  test("earlier: the next call carries the news in front of its own result", () => {
    const shaped = shapeToolReply("browser_snapshot", reply("### Snapshot\n```yaml\n- button\n```"), ctx({ crashes: [crashed] }));
    const text = textOf(shaped);
    expect(text.startsWith("[当前浏览器身份：工作 (p)]\n### 页面崩溃\n")).toBe(true);
    expect(text).toContain("（内存不足）");
    expect(text).toContain("### 页面崩溃\n这个标签页的网页刚才崩溃了（内存不足）");
    expect(text.endsWith("### Snapshot\n```yaml\n- button\n```")).toBe(true);
    expect(flaggedError(shaped)).toBe(false);
  });

  test("that will not reopen says so, and how the person can retry", () => {
    const stopped: TabCrashReport = { tab: PAGE, event: { reason: "crashed", exitCode: 3, url: PAGE.url, outcome: "stopped" } };
    const shaped = shapeToolReply("browser_snapshot", reply("### Snapshot"), ctx({ crashes: [stopped] }));
    expect(textOf(shaped)).toContain("反复崩溃，没有再自动重新打开：「Inbox」https://example.com/inbox。");
    expect(textOf(shaped)).not.toContain("browser_navigate");
  });
});

describe("Printing a page to PDF through the relay", () => {
  test("maps what CDP sends onto what Electron takes, keeping the rest at CDP's defaults", () => {
    expect(
      toElectronPrintOptions({
        landscape: true,
        printBackground: true,
        scale: 0.8,
        paperWidth: 8.27,
        paperHeight: 11.69,
        marginTop: 0.4,
        marginBottom: 0.4,
        marginLeft: 0,
        marginRight: 0,
        pageRanges: "1-2",
        headerTemplate: "<b></b>",
        footerTemplate: "",
        displayHeaderFooter: false,
        preferCSSPageSize: true,
        generateTaggedPDF: true,
        generateDocumentOutline: false,
      }),
    ).toEqual({
      landscape: true,
      displayHeaderFooter: false,
      headerTemplate: "<b></b>",
      footerTemplate: "",
      printBackground: true,
      scale: 0.8,
      pageRanges: "1-2",
      preferCSSPageSize: true,
      generateTaggedPDF: true,
      generateDocumentOutline: false,
      pageSize: { width: 8.27, height: 11.69 },
      margins: { top: 0.4, bottom: 0.4, left: 0, right: 0 },
    });
  });

  test("leaves paper and margins to Electron when CDP sends none, and ignores malformed numbers", () => {
    const options = toElectronPrintOptions({ paperWidth: "wide", scale: -1, transferMode: "ReturnAsStream" });
    expect(options.pageSize).toBeUndefined();
    expect(options.margins).toBeUndefined();
    expect(options.scale).toBeUndefined();
  });

  test("drains in chunks until end of file, then forgets the stream", () => {
    const streams = new RelayByteStreams();
    const handle = streams.put(Buffer.from("hello world"));
    const first = streams.read(handle);
    expect(first).toEqual({ data: Buffer.from("hello world").toString("base64"), base64Encoded: true, eof: true });
    streams.close(handle);
    expect(() => streams.read(handle)).toThrow("No such stream");
  });
});
