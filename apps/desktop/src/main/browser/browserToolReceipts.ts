import {
  decodedImageBytes,
  overTextBudget,
  oversizedImageNote,
  oversizedTextNote,
  TOOL_IMAGE_BUDGET_BYTES,
} from "@jinn/host-sdk";
import type { BlobStore } from "../storage/blobStore";
import type { BrowserProfileView } from "@shared/browser";
import type { BrowserDownloadReceipt } from "./browserTabSync";
import type { BrowserTabLike } from "./browserTabTypes";
import { crashReasonText, type TabCrashReport } from "./electronTabCrash";
import type { JsonRpcMessage } from "./playwrightMcpServer";

/** The tools whose reply starts with the identity the page was worked on as. */
const IDENTITY_STAMP_TOOLS = new Set(["browser_navigate", "browser_snapshot", "browser_evaluate", "browser_tabs"]);

/** What a browser call caused, as the host saw it. Playwright reports page moves itself; the rest is the host's to tell. */
export interface ReplyContext {
  readonly profile: Pick<BrowserProfileView, "id" | "name">;
  /** Every tab of the identity, in creation order; `activeTabId` is the one the call ended on. */
  readonly tabs: readonly BrowserTabLike[];
  readonly activeTabId: string | null;
  /** A tab was opened or closed during the call. */
  readonly tabSetChanged: boolean;
  /** Crashes this identity had. Each is reported exactly once. */
  readonly crashes: readonly TabCrashReport[];
  readonly downloads: readonly BrowserDownloadReceipt[];
  /** File names of downloads that began but had not finished. */
  readonly downloadsInProgress: readonly string[];
  /** Writes oversized text to disk so the reply can point at the full file instead of sending it inline. */
  readonly spillText?: BlobStore["spillText"];
  readonly threadId?: string;
  /** New file saved by the call (for example a screenshot), used when an inline image is too large to send. */
  readonly savedFilePath?: string | null;
  /** Told when a part of the reply was shortened to the budget, for the run's account. */
  readonly onTrim?: (kind: "text" | "image") => void;
  /** What the host did to make a failed action work: said after the call's own result. */
  readonly note?: string;
  /** A Chrome process died during this call: retain evidence, but do not claim completion. */
  readonly processInterrupted?: boolean;
}

interface McpReplyBody {
  readonly isError: boolean;
  readonly text: string;
  readonly parts: ReadonlyArray<Record<string, unknown>>;
}

function bodyOf(reply: JsonRpcMessage): McpReplyBody | null {
  const result = reply.result as { isError?: unknown; content?: unknown } | undefined;
  if (!result || !Array.isArray(result.content)) return null;
  const parts = result.content as ReadonlyArray<Record<string, unknown>>;
  const text = parts.find((part) => typeof part.text === "string")?.text;
  return { isError: result.isError === true, text: typeof text === "string" ? text : "", parts };
}

function withText(reply: JsonRpcMessage, text: string, isError: boolean): JsonRpcMessage {
  const result = reply.result as Record<string, unknown>;
  const parts = [...(bodyOf(reply)?.parts ?? [])];
  const textIdx = parts.findIndex((part) => typeof part.text === "string");
  if (textIdx >= 0) parts[textIdx] = { ...parts[textIdx]!, type: "text", text };
  else parts.unshift({ type: "text", text });
  const { isError: _replaced, ...rest } = result;
  return { ...reply, result: { ...rest, content: parts, ...(isError ? { isError: true } : {}) } };
}

/** Playwright gives up on a navigation that only downloads after three seconds, and never sees the file on Electron. */
const DOWNLOAD_STARTING_RE = /^### Error\nError: [^\n]*Download is starting/mu;

/** Tells the agent what a crash means for its work: the page is back to how it looked when first opened. */
function crashSection(crashes: readonly TabCrashReport[]): string {
  const lines = crashes.map(({ tab, event }) => {
    const where = tab.url ? `${tab.title ? `「${tab.title}」` : ""}${tab.url}` : event.url || "一个标签页";
    const why = crashReasonText(event.reason);
    if (event.outcome === "reopened") {
      return (
        `这个标签页的网页刚才崩溃了（${why}），已在原标签页重新打开：${where}。` +
        "页面现在是你最初打开它时的样子：崩溃前填的内容和滚动位置都没了，登录状态还在。" +
        "崩溃前那几步的结果不可信，请重新读取页面后再继续。"
      );
    }
    const notReopened = event.outcome === "stopped" ? "反复崩溃，没有再自动重新打开" : "重新打开没有成功";
    return `这个标签页的网页崩溃了（${why}），${notReopened}：${where}。`;
  });
  return lines.length ? ["### 页面崩溃", ...lines].join("\n") : "";
}

const MOVE_ON = "请用 browser_navigate 打开一个网址继续，或请用户点「重新加载」。";

/** The reply to a call a crash cut short. */
function lostCallReply(id: JsonRpcMessage["id"], crashed: string, cameBack: boolean): JsonRpcMessage {
  return {
    jsonrpc: "2.0",
    id: id ?? null,
    result: {
      isError: true,
      content: [
        {
          type: "text",
          text: [
            "### Error",
            cameBack ? "这一步没有完成：页面在执行时崩溃了，已经重新打开。" : `这一步没有完成：页面在执行时崩溃了，没有重新打开。${MOVE_ON}`,
            crashed,
          ].filter(Boolean).join("\n"),
        },
      ],
    },
  };
}

function tabsSection(tabs: readonly BrowserTabLike[], activeTabId: string | null): string {
  if (tabs.length === 0) return ["### Open tabs", "No open tabs."].join("\n");
  return [
    "### Open tabs",
    ...tabs.map((tab, index) => `- ${index}: ${tab.tabId === activeTabId ? "(current) " : ""}[${tab.title}](${tab.url || "about:blank"})`),
  ].join("\n");
}

/** How many finished downloads one reply lists by name; the rest are counted. */
const DOWNLOADS_LISTED = 30;

function downloadsSection(ctx: ReplyContext): string {
  return [
    "### 下载",
    ...ctx.downloads.slice(-DOWNLOADS_LISTED).map((d) => `- 已下载「${d.fileName}」，保存在 "${d.savePath}"`),
    ...(ctx.downloads.length > DOWNLOADS_LISTED
      ? [`- 另有 ${ctx.downloads.length - DOWNLOADS_LISTED} 个较早的下载没有逐一列出，与上面这些保存在同一目录`]
      : []),
    ...ctx.downloadsInProgress.map((name) => `- 仍在下载：「${name}」，完成后会在下次调用时告诉你`),
  ].join("\n");
}

function stampIdentity(mcpToolName: string, reply: JsonRpcMessage, profile: Pick<BrowserProfileView, "id" | "name">): JsonRpcMessage {
  if (!IDENTITY_STAMP_TOOLS.has(mcpToolName)) return reply;
  const body = bodyOf(reply);
  if (!body) return reply;
  const header = `[当前浏览器身份：${profile.name} (${profile.id})]`;
  if (body.text.startsWith(header)) return reply;
  return withText(reply, `${header}\n${body.text}`, body.isError);
}

const SCREENSHOT_HOW_TO_SHRINK = '改用 type: "jpeg"、去掉 fullPage（只截当前视口），或只截单个元素（target）。';

function textBudgetAdvice(mcpToolName: string): { readonly keepTail?: boolean; readonly howToContinue?: string } {
  switch (mcpToolName) {
    case "browser_snapshot":
      return {
        keepTail: false,
        howToContinue: '按文字找元素用 browser_find（text 或 regex）；只读页面一块用 browser_snapshot { target: "e12" }，或用 depth 限制层数。',
      };
    case "browser_find":
      return { howToContinue: "用更精确的 text 或 regex，或传 maxResults 减少返回条数。" };
    case "browser_console_messages":
      return { howToContinue: '用 level: "error" 或 "warning" 只看严重消息。' };
    case "browser_evaluate":
      return { howToContinue: "让脚本只返回需要的字段或摘要，不要返回整棵 DOM。" };
    default:
      return {};
  }
}

function boundedText(ctx: ReplyContext, label: string, content: string): string {
  // Cutting plaintext first can split a credential beyond recognition.
  const unavailable = "返回过长，未保存全文或显示预览。请缩小读取范围后重试，原始页面不受影响。";
  if (!ctx.spillText) return unavailable;
  try {
    const saved = ctx.spillText(label, content, ctx.threadId);
    return oversizedTextNote(saved.text, {
      totalBytes: saved.totalBytes, filePath: saved.blobPath, ...textBudgetAdvice(label),
    });
  } catch {
    return unavailable;
  }
}

function imagePathFromText(text: string): string | null {
  const match = /\]\((file:\/\/)?([^)\n]+\.(?:png|jpe?g|webp))\)/iu.exec(text);
  if (!match?.[2]) return null;
  if (match[1]) {
    try { return decodeURIComponent(match[2]); } catch { return match[2]; }
  }
  return match[2];
}

function boundParts(
  mcpToolName: string,
  reply: JsonRpcMessage,
  primaryText: string,
  isError: boolean,
  ctx: ReplyContext,
): JsonRpcMessage {
  const body = bodyOf(reply);
  if (!body) return reply;
  const primaryIdx = body.parts.findIndex((part) => typeof part.text === "string");
  const screenshotPath = imagePathFromText(body.text) ?? ctx.savedFilePath ?? null;
  let changed = primaryText !== body.text || isError !== body.isError;
  const nextParts: Record<string, unknown>[] = [];
  for (let i = 0; i < body.parts.length; i += 1) {
    const part = body.parts[i]!;
    if (i === primaryIdx) {
      nextParts.push(primaryText === body.text ? part : { ...part, type: "text", text: primaryText });
      continue;
    }
    if (part.type === "image" && typeof part.data === "string") {
      const bytes = decodedImageBytes(part.data);
      if (bytes > TOOL_IMAGE_BUDGET_BYTES) {
        changed = true;
        ctx.onTrim?.("image");
        nextParts.push({
          type: "text",
          text: oversizedImageNote({ bytes, filePath: screenshotPath, howToShrink: SCREENSHOT_HOW_TO_SHRINK }),
        });
        continue;
      }
    }
    if (part.type === "text" && typeof part.text === "string" && overTextBudget(part.text)) {
      changed = true;
      ctx.onTrim?.("text");
      nextParts.push({ ...part, text: boundedText(ctx, mcpToolName, part.text) });
      continue;
    }
    nextParts.push(part);
  }
  if (primaryIdx < 0 && primaryText !== "") {
    changed = true;
    nextParts.unshift({ type: "text", text: primaryText });
  }
  if (!changed) return reply;
  const { isError: _replaced, ...rest } = reply.result as Record<string, unknown>;
  return { ...reply, result: { ...rest, content: nextParts, ...(isError ? { isError: true } : {}) } };
}

/**
 * Completes a Playwright MCP reply with what only the host knows, and keeps every reply within the
 * shared tool result budget.
 *
 * Playwright says nothing when an action changed neither the address nor the title, and on Electron never learns
 * of a download or a crash. The host adds where the page is now (the `### Page` format Playwright itself uses,
 * only when the reply would otherwise be empty), what became of a crashed page, and finished downloads.
 *
 * `reply` is null when a crash cut the call short; the crash report then stands in for its result.
 */
export function shapeToolReply(mcpToolName: string, reply: JsonRpcMessage | null, ctx: ReplyContext): JsonRpcMessage {
  const crashed = crashSection(ctx.crashes);
  const stamped = reply ? stampIdentity(mcpToolName, reply, ctx.profile) : null;
  const body = stamped ? bodyOf(stamped) : null;
  if (!stamped || !body) {
    const cameBack = ctx.crashes.length > 0 && ctx.crashes.every((crash) => crash.event.outcome === "reopened");
    return lostCallReply(stamped?.id, crashed, cameBack);
  }

  let isError = body.isError;
  // The host saved (or is saving) the file, so a download is the result, not a failure.
  const answeredByDownload =
    isError && (ctx.downloads.length > 0 || ctx.downloadsInProgress.length > 0) && DOWNLOAD_STARTING_RE.test(body.text);
  if (answeredByDownload) isError = false;
  if (ctx.processInterrupted) isError = true;

  const after: string[] = [];
  const live = ctx.tabs.find((t) => t.tabId === ctx.activeTabId && !t.webContents.isDestroyed());
  if ((answeredByDownload || body.text.trim() === "") && !isError && live) {
    after.push("### Page", `- Page URL: ${live.webContents.getURL() || live.url}`, `- Page Title: ${live.webContents.getTitle() || live.title}`);
  }
  if (ctx.note) after.push(ctx.note);
  if (ctx.processInterrupted) after.push("Chrome 在本次调用期间退出，操作结果未经确认。已返回的页面或下载信息仅作为证据；外部操作先只读核验，不要直接重试。");
  if (ctx.tabSetChanged && ctx.tabs.length !== 1) after.push(tabsSection(ctx.tabs, ctx.activeTabId));
  if (ctx.downloads.length > 0 || ctx.downloadsInProgress.length > 0) after.push(downloadsSection(ctx));

  // The identity stays the first line; the news goes right under it, ahead of the call's own result.
  const lines = body.text.split("\n");
  const stamp = lines[0]?.startsWith("[当前浏览器身份") ? `${lines[0]}\n` : "";
  const rawOwn = answeredByDownload ? "" : (stamp ? lines.slice(1).join("\n") : body.text).trim();
  const assemble = (own: string): string => [stamp + crashed, own, ...after].filter(Boolean).join("\n");
  let complete = assemble(rawOwn);
  if (overTextBudget(complete) && rawOwn.length > 0) {
    ctx.onTrim?.("text");
    complete = assemble(boundedText(ctx, mcpToolName, rawOwn));
  }
  return boundParts(mcpToolName, stamped, complete, isError, ctx);
}

