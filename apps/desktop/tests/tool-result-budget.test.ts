import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  decodedImageBytes,
  headOf,
  overTextBudget,
  OVERSIZE_HEAD_BYTES,
  oversizedImageNote,
  oversizedTextNote,
  setJinnHostBridge,
  tailOf,
  TOOL_IMAGE_BUDGET_BYTES,
  TOOL_TEXT_BUDGET_BYTES,
  utf8Bytes,
} from "@jinn/host-sdk";
import jinnSafetyExtension from "../../../packages/pi-ext-safety/src/index";
import { shapeToolReply, type ReplyContext } from "../src/main/browser/browserToolReceipts";
import type { NativeBrowserTab } from "../src/main/browser/electronBrowserView";
import { setHostOwnBridge } from "../src/main/pi/hostOwnBridge";
import { createPagedReadTool } from "../src/main/pi/pagedRead";
import { BlobStore } from "../src/main/storage/blobStore";
import { testScopeResolver } from "./helpers/testScope";
import { safetyBridgeStub } from "./helpers/vaultTestKit";

const tempDirs: string[] = [];
function tempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  setJinnHostBridge(null);
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

const PAGE: NativeBrowserTab = {
  tabId: "tab-1",
  profileId: "default",
  profileName: "默认",
  url: "https://example.com/long",
  title: "Long Page",
  isLoading: false,
  canGoBack: false,
  canGoForward: false,
  lastLoadError: null,
  hasOpenedPage: true,
  popoutWindow: null,
  webContents: {
    isDestroyed: () => false,
    getURL: () => "https://example.com/long",
    getTitle: () => "Long Page",
  },
} as unknown as NativeBrowserTab;

function replyCtx(overrides: Partial<ReplyContext> = {}): ReplyContext {
  return {
    profile: { id: "default", name: "默认" },
    tabs: [PAGE],
    activeTabId: "tab-1",
    tabSetChanged: false,
    crashes: [],
    downloads: [],
    downloadsInProgress: [],
    ...overrides,
  };
}

describe("Shared tool result budget", () => {
  it.each([-1, 0, 1])("enforces the inclusive byte budget at offset %i", offset => {
    const text = "页" + "x".repeat(TOOL_TEXT_BUDGET_BYTES - 3 + offset);
    expect(overTextBudget(text)).toBe(offset > 0);
  });

  it("measures UTF-8 bytes and cuts head/tail cleanly without splitting multi-byte characters", () => {
    const cjk = "中文段落测试内容".repeat(400); // 3200 chars = 9600 bytes
    expect(utf8Bytes(cjk)).toBe(3200 * 3);
    const h = headOf(cjk, 100);
    const t = tailOf(cjk, 100);
    expect(utf8Bytes(h)).toBeLessThanOrEqual(100);
    expect(utf8Bytes(t)).toBeLessThanOrEqual(100);
    expect(h.includes("\uFFFD")).toBe(false);
    expect(t.includes("\uFFFD")).toBe(false);
    expect(decodedImageBytes(Buffer.alloc(1024).toString("base64"))).toBe(1024);
  });

  it("formats oversized text notes cleanly with and without tail or saved file path", () => {
    const lines = Array.from({ length: 600 }, (_, i) => `line-${i}: ${"a".repeat(30)}`).join("\n");
    const withTail = oversizedTextNote(lines, { totalBytes: utf8Bytes(lines), filePath: "/tmp/full.txt" });
    expect(withTail).toContain("line-0:");
    expect(withTail).toContain("line-599:");
    expect(withTail).toContain("全文保存在：/tmp/full.txt");
    expect(withTail).toContain("用 read 分段读");
    expect(withTail.endsWith("]")).toBe(true);
    expect(overTextBudget(withTail)).toBe(false);

    const headOnly = oversizedTextNote(lines, {
      totalBytes: utf8Bytes(lines),
      filePath: "/tmp/snap.txt",
      keepTail: false,
      howToContinue: "用 browser_find 查找。",
    });
    expect(headOnly).toContain("line-0:");
    expect(headOnly).not.toContain("line-599:");
    expect(headOnly).toContain("只给了开头");
    expect(headOnly).toContain("用 browser_find 查找。");

    const oneLine = "z".repeat(20_000);
    const cutAdvice = oversizedTextNote(oneLine, { totalBytes: 20_000, filePath: "/tmp/one.json" });
    expect(cutAdvice).toContain("cut -c 1-6000");

    const unsaved = oversizedTextNote(lines, { totalBytes: utf8Bytes(lines), filePath: null });
    expect(unsaved).toContain("全文没能保存成文件");
    expect(unsaved).not.toContain('"null"');

    const imgNote = oversizedImageNote({ bytes: 2_100_000, filePath: "/tmp/a.png", howToShrink: "改用 jpeg" });
    expect(imgNote).toContain("2.0MB");
    expect(imgNote).toContain("文件在：/tmp/a.png");
    expect(imgNote).toContain("改用 jpeg");
    expect(imgNote.endsWith("]")).toBe(true);
  });
});

describe("Paged read tool stays within the shared budget (never re-spills)", () => {
  it("pages a large text file within 12KB and shrinks an oversized explicit limit", async () => {
    const dir = tempDir("jinn-paged-read-");
    const bigFile = join(dir, "big.txt");
    const lines = Array.from({ length: 500 }, (_, i) => `row-${String(i + 1).padStart(4, "0")}: ${"内容".repeat(25)}`).join("\n");
    writeFileSync(bigFile, lines, "utf8");
    expect(utf8Bytes(lines)).toBeGreaterThan(TOOL_TEXT_BUDGET_BYTES * 3);

    const readTool = createPagedReadTool(dir);
    const page1 = await readTool.execute("tc-1", { path: bigFile }, new AbortController().signal, undefined, {} as never);
    const text1 = page1.content.map((part) => (part.type === "text" ? part.text : "")).join("\n");
    expect(overTextBudget(text1)).toBe(false);
    expect(text1).toContain("row-0001:");

    const forced = await readTool.execute(
      "tc-2",
      { path: bigFile, offset: 1, limit: 9999 },
      new AbortController().signal,
      undefined,
      {} as never,
    );
    const textForced = forced.content.map((part) => (part.type === "text" ? part.text : "")).join("\n");
    expect(overTextBudget(textForced)).toBe(false);
  });

  it("reads a spilled blob file through the safety hook without spilling a second time", async () => {
    const dir = tempDir("jinn-no-respill-");
    const blobStore = new BlobStore(join(dir, "blobs"));
    let spillCalls = 0;

    const bridge = safetyBridgeStub({
      evaluateToolCall: async () => ({ allow: true, threadId: "thr-1" }),
      redactSecrets: async (text) => text,
      spillLargeOutput: async (label, content) => {
        spillCalls += 1;
        return blobStore.spillLargeOutput(label, content);
      },
    });
    setHostOwnBridge(bridge);
    setJinnHostBridge(bridge, testScopeResolver);

    const handlers = new Map<string, (event: unknown, ctx: unknown) => Promise<unknown>>();
    jinnSafetyExtension({
      on: (name: string, fn: (event: unknown, ctx: unknown) => Promise<unknown>) => handlers.set(name, fn),
      getAllTools: () => [],
    } as never);
    const hook = handlers.get("tool_result")!;
    const ctx = { sessionManager: { getSessionId: () => "sess-1", getSessionFile: () => null, getEntries: () => [] }, cwd: dir };

    const huge = Array.from({ length: 400 }, (_, i) => `item-${i}: ${"payload".repeat(12)}`).join("\n");
    const first = (await hook(
      { toolCallId: "tc-big", toolName: "bash", isError: false, content: [{ type: "text", text: huge }] },
      ctx,
    )) as { content: Array<{ type: string; text: string }> };
    expect(spillCalls).toBe(1);
    const pathMatch = /全文保存在：(\S+)/u.exec(first.content[0]!.text);
    expect(pathMatch?.[1]).toBeTruthy();

    const readTool = createPagedReadTool(dir);
    const readRes = await readTool.execute("tc-read", { path: pathMatch![1]! }, new AbortController().signal, undefined, {} as never);
    const second = await hook({ toolCallId: "tc-read", toolName: "read", isError: false, content: readRes.content }, ctx);
    expect(spillCalls).toBe(1);
    expect(second).toBeUndefined();
  });

  it("replaces oversized images and empty text results in the safety hook", async () => {
    const bridge = safetyBridgeStub({
      evaluateToolCall: async () => ({ allow: true, threadId: "thr-1" }),
      redactSecrets: async (text) => text,
      spillLargeOutput: async () => ({ blobPath: "/tmp/unused", totalBytes: 0 }),
    });
    setHostOwnBridge(bridge);
    setJinnHostBridge(bridge, testScopeResolver);

    const handlers = new Map<string, (event: unknown, ctx: unknown) => Promise<unknown>>();
    jinnSafetyExtension({
      on: (name: string, fn: (event: unknown, ctx: unknown) => Promise<unknown>) => handlers.set(name, fn),
      getAllTools: () => [],
    } as never);
    const hook = handlers.get("tool_result")!;
    const ctx = { sessionManager: { getSessionId: () => "sess-1", getSessionFile: () => null, getEntries: () => [] }, cwd: "/tmp" };

    const bigImg = Buffer.alloc(TOOL_IMAGE_BUDGET_BYTES + 4096).toString("base64");
    const imgRes = (await hook(
      { toolCallId: "tc-img", toolName: "read", isError: false, content: [{ type: "image", data: bigImg, mimeType: "image/png" }] },
      ctx,
    )) as { content: Array<{ type: string; text?: string }> };
    expect(imgRes.content[0]?.type).toBe("text");
    expect(imgRes.content[0]?.text).toContain("超过单次返回的上限");

    const emptyRes = (await hook(
      { toolCallId: "tc-empty", toolName: "bash", isError: false, content: [{ type: "text", text: "   " }] },
      ctx,
    )) as { content: Array<{ type: string; text?: string }> };
    expect(emptyRes.content[0]?.text).toContain("这一步执行完成，没有返回文字");
  });
});

describe("Browser reply budget in shapeToolReply", () => {
  it("masks before cutting either browser text part and omits unsafe previews if storage fails", () => {
    const secret = "sensitive-boundary-value";
    const text = "x".repeat(OVERSIZE_HEAD_BYTES - 9) + secret + "x".repeat(TOOL_TEXT_BUDGET_BYTES);
    const raw = { id: 1, result: { content: [{ type: "text", text }, { type: "text", text }] } };
    const store = new BlobStore(tempDir("jinn-boundary-"), value => value.replaceAll(secret, "[MASKED]"));
    const shaped = shapeToolReply("browser_evaluate", raw, replyCtx({
      spillText: store.spillText.bind(store),
    }));
    const parts = (shaped.result as { content: { text: string }[] }).content;
    expect(parts).toHaveLength(2);
    for (const part of parts) {
      expect(part.text).not.toContain("sensitive");
      expect(part.text).toContain("[MASKED]");
    }
    const blocked = shapeToolReply("browser_evaluate", raw, replyCtx({
      spillText: () => { throw new Error("locked"); },
    }));
    expect(JSON.stringify(blocked)).not.toContain("sensitive");
    expect(JSON.stringify(blocked)).toContain("未保存");
  });

  it("caps oversized browser_snapshot to head + saved path + browser_find advice while preserving stamp and downloads", () => {
    const dir = tempDir("jinn-snap-budget-");
    const blobStore = new BlobStore(join(dir, "blobs"));
    const tree = Array.from({ length: 500 }, (_, i) => `- link "Node ${i}" [ref=e${i}] ${"detail".repeat(6)}`).join("\n");
    const raw = {
      jsonrpc: "2.0",
      id: 1,
      result: { content: [{ type: "text", text: `### Snapshot\n\`\`\`yaml\n${tree}\n\`\`\`` }] },
    };
    const shaped = shapeToolReply(
      "browser_snapshot",
      raw,
      replyCtx({
        downloads: [{ fileName: "report.pdf", savePath: "/tmp/report.pdf", at: new Date(0).toISOString() }],
        spillText: blobStore.spillText.bind(blobStore),
      }),
    );
    const text = ((shaped.result as { content: Array<{ text: string }> }).content[0]?.text ?? "");
    expect(text.startsWith("[当前浏览器身份：默认 (default)]")).toBe(true);
    expect(text).toContain('link "Node 0"');
    expect(text).not.toContain('link "Node 499"');
    expect(text).toContain("browser_find");
    expect(text).toContain("全文保存在：");
    expect(text).toContain("已下载「report.pdf」");
    expect(overTextBudget(text)).toBe(false);
  });

  it("drops oversized screenshot image payloads and points to the saved file with shrink advice", () => {
    const hugeBase64 = Buffer.alloc(TOOL_IMAGE_BUDGET_BYTES + 100_000).toString("base64");
    const raw = {
      jsonrpc: "2.0",
      id: 2,
      result: {
        content: [
          { type: "text", text: "### Result\n- [Screenshot of full page](/tmp/playwright-mcp/page-full.png)" },
          { type: "image", data: hugeBase64, mimeType: "image/png" },
        ],
      },
    };
    const shaped = shapeToolReply("browser_take_screenshot", raw, replyCtx());
    const parts = (shaped.result as { content: Array<{ type: string; text?: string }> }).content;
    expect(parts.some((p) => p.type === "image")).toBe(false);
    expect(parts[1]?.type).toBe("text");
    expect(parts[1]?.text).toContain("文件在：/tmp/playwright-mcp/page-full.png");
    expect(parts[1]?.text).toContain("jpeg");
    expect(parts[1]?.text).toContain("fullPage");

    const smallBase64 = Buffer.alloc(4096).toString("base64");
    const smallRaw = {
      jsonrpc: "2.0",
      id: 3,
      result: {
        content: [
          { type: "text", text: "### Result\n- [Screenshot](/tmp/small.png)" },
          { type: "image", data: smallBase64, mimeType: "image/png" },
        ],
      },
    };
    expect(shapeToolReply("browser_take_screenshot", smallRaw, replyCtx())).toEqual(smallRaw);
  });
});
