import { describe, expect, test } from "vitest";
import type { NativeBrowserTab } from "../src/main/browser/electronBrowserView";
import { PageDriveLog, pickPostToolFocusedTab } from "../src/main/browser/browserPageDrive";
import type { JsonRpcMessage } from "../src/main/browser/playwrightMcpServer";

/**
 * Which tab a browser call worked on. Playwright's reply names the page only when its address or title
 * changed; with several tabs open the host cannot take the last one in the list and call it the page.
 */

function tab(tabId: string, url: string, title: string): NativeBrowserTab {
  return {
    tabId,
    profileId: "p",
    url,
    title,
    webContents: { isDestroyed: () => false, getURL: () => url, getTitle: () => title },
  } as unknown as NativeBrowserTab;
}

const FILES = tab("files", "https://site.test/files", "Files");
const INBOX = tab("inbox", "https://site.test/inbox", "Inbox");

const reply = (text: string): JsonRpcMessage => ({ jsonrpc: "2.0", id: 1, result: { content: [{ type: "text", text }] } });
const nothing = (): JsonRpcMessage => ({ jsonrpc: "2.0" });

describe("The tab a call ended on", () => {
  test("is the one the reply names", () => {
    const own = reply("### Open tabs\n- 0: [Files](https://site.test/files)\n- 1: (current) [Inbox](https://site.test/inbox)\n### Page\n- Page URL: https://site.test/inbox");
    expect(pickPostToolFocusedTab([FILES, INBOX], "p", own, undefined, { driven: [], previous: "files" })).toBe("inbox");
    expect(pickPostToolFocusedTab([FILES, INBOX], "p", reply("### Page\n- Page URL: https://site.test/files"), undefined, { driven: [], previous: "inbox" })).toBe("files");
  });

  test("is the one Playwright acted on when it said nothing, not the last tab in the list", () => {
    // A click that changed neither the address nor the title; the other tab is one the person left open.
    expect(pickPostToolFocusedTab([INBOX, FILES], "p", nothing(), undefined, { driven: ["files"], previous: "inbox" })).toBe("files");
  });

  test("is a navigation's target even when the address moved on after it", () => {
    const redirected = tab("files", "https://login.site.test/session", "Sign in");
    expect(pickPostToolFocusedTab([INBOX, redirected], "p", nothing(), "https://site.test/files", { driven: ["files"], previous: "inbox" })).toBe("files");
  });

  test("falls back to where the identity was, then to the last tab, then to nothing", () => {
    expect(pickPostToolFocusedTab([INBOX, FILES], "p", nothing(), undefined, { driven: [], previous: "files" })).toBe("files");
    expect(pickPostToolFocusedTab([INBOX, FILES], "p", nothing(), undefined, { driven: [], previous: null })).toBe("files");
    expect(pickPostToolFocusedTab([INBOX, FILES], "p", nothing(), undefined, { driven: ["closed-tab"], previous: "gone" })).toBe("files");
    expect(pickPostToolFocusedTab([], "p", nothing(), undefined, { driven: [], previous: null })).toBeNull();
  });

  test("ignores a tab whose page is gone", () => {
    const dead = { ...FILES, webContents: { isDestroyed: () => true } } as unknown as NativeBrowserTab;
    expect(pickPostToolFocusedTab([dead, INBOX], "p", nothing(), undefined, { driven: ["files"], previous: "files" })).toBe("inbox");
  });
});

describe("What Playwright did to which tab", () => {
  test("ranks acting on a page above reading a handle from it", () => {
    const log = new PageDriveLog();
    const mark = log.mark();
    // The inbox page logged an object, which Playwright reads to show it: that is not work on the page.
    log.record("p", "inbox", "Runtime.callFunctionOn", { objectId: "console-obj", functionDeclaration: "function(){return this}" });
    // The files page was clicked.
    log.record("p", "files", "DOM.getContentQuads", { backendNodeId: 7 });
    expect(log.drivenTabs("p", mark)).toEqual(["files", "inbox"]);
  });

  test("takes the most recent of equals, even when they land in the same instant", () => {
    const log = new PageDriveLog();
    const mark = log.mark();
    log.record("p", "inbox", "Page.captureScreenshot", {});
    log.record("p", "files", "Page.captureScreenshot", {});
    expect(log.drivenTabs("p", mark)).toEqual(["files", "inbox"]);
  });

  test("keeps identities apart, leaves out what happened before the call, and writes down nothing passive", () => {
    const log = new PageDriveLog();
    log.record("p", "inbox", "Page.navigate", { url: "https://site.test/" });
    const mark = log.mark();
    log.record("p", "inbox", "Runtime.enable", {});
    log.record("p", "inbox", "Emulation.setFocusEmulationEnabled", {});
    log.record("p", "inbox", "Network.enable", {});
    expect(log.drivenTabs("p", mark)).toEqual([]);
    log.record("other", "inbox", "Page.navigate", { url: "https://site.test/" });
    expect(log.drivenTabs("p", mark)).toEqual([]);
    log.record("p", "files", "Runtime.evaluate", { expression: "document.title" });
    expect(log.drivenTabs("p", mark)).toEqual(["files"]);
    expect(log.drivenTabs("p", log.mark())).toEqual([]);
  });

  test("forgets what is old once the record is full", () => {
    const log = new PageDriveLog(3);
    const mark = log.mark();
    for (let n = 0; n < 5; n += 1) log.record("p", `tab-${n}`, "Input.insertText", { text: "x" });
    expect(log.drivenTabs("p", mark)).toEqual(["tab-4", "tab-3", "tab-2"]);
  });
});
