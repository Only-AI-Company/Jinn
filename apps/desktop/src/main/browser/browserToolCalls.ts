import { setTimeout as delay } from "node:timers/promises";
import type { BlobStore } from "../storage/blobStore";
import { classifyActionFailure, planActionRepair, repairFailedNote, repairedNote, targetArgumentsOf, withRepairedTarget } from "./browserActionRepair";
import type { BrowserRunMetricsRecorder } from "./browserRunMetrics";
import type { BrowserProfileView } from "@shared/browser";
import type { BrowserControlGate } from "./browserControlGate";
import type { BrowserHandoffs } from "./browserHandoff";
import type { BrowserIdentityStore } from "./browserIdentityStore";
import * as ops from "./browserManagerOps";
import type { PendingToolIntent } from "./browserManagerOps";
import { shapeToolReply } from "./browserToolReceipts";
import { pickPostToolFocusedTab } from "./browserPageDrive";
import { BrowserExecutionLocks, BrowserSessionContexts, PersonFirstSerialRunner } from "./browserSessionLock";
import * as tabSync from "./browserTabSync";
import type { BrowserDownloadReceipt } from "./browserTabSync";
import { DownloadLedger } from "./browserDownloadLedger";
import type { BrowserTabLike } from "./browserTabTypes";
import { browserSessionKey, type BrowserToolRuntime } from "./browserRuntime";
import type { JsonRpcMessage, PlaywrightMcpHost, PlaywrightToolCallInterceptor, PlaywrightToolExecute } from "./playwrightMcpServer";

/** Where the agent's next browser call goes when it does not say. */
export interface ToolRouting {
  readonly activeProfileId: string;
  readonly activeTabId: string | null;
  readonly threadId?: string;
}

/** A call moved something the person sees. */
export interface ToolCallActivity {
  /** The tab the call ended on, when it is clear which one. */
  readonly focusedTabId: string | null;
  /** The newest file the call saved to the output directory (a named screenshot, a PDF). */
  readonly savedFile: BrowserDownloadReceipt | null;
}

export interface BrowserToolCallsHost {
  readonly identityStore: BrowserIdentityStore;
  readonly runtime: BrowserToolRuntime;
  readonly controlGate: BrowserControlGate;
  readonly sessionContexts: BrowserSessionContexts;
  readonly outputDir: string;
  readonly profileOutputDir?: (profileId: string) => string;
  readonly mcpHost: () => PlaywrightMcpHost | null;
  readonly currentRouting: (threadId?: string) => ToolRouting;
  /** The identity the agent works on moved to `profileId`. */
  readonly onProfileChanged: (profileId: string) => void;
  readonly onActivity: (change: ToolCallActivity) => void;
  /** Writes oversized tool text into the host blob store so replies stay within budget. */
  readonly spillText?: BlobStore["spillText"];
  /** Counts what the browser did in each run. */
  readonly metrics: BrowserRunMetricsRecorder;
}

interface InFlightCall {
  readonly threadId?: string;
  profileId: string;
  readonly abort: AbortController;
  /** The first download this call has not been told of: everything finished from here on is its news. */
  readonly firstUnreported: number;
  aborted: boolean;
}

/** How long a call waits for a crashed page to come back: before it runs, and again after a crash under it. */
const CRASH_WAIT_MS = 15_000;
/** A crash is worth telling the agent about for this long; after that it is old news. */
const CRASH_REPORT_MAX_AGE_MS = 5 * 60_000;
const MCP_TOOL_PREFIX = "mcp__browser__";
/** The calls that work on a page whose process is gone: they are what bring it back or move on from it. */
const REVIVES_A_DEAD_PAGE = new Set(["browser_navigate", "browser_tabs"]);

const NO_REPLY: JsonRpcMessage = { jsonrpc: "2.0" };

/** The text a reply carries, for telling a completed reply from the same reply untouched. */
function replyTextOf(reply: JsonRpcMessage | null): string {
  const result = reply?.result as { readonly content?: unknown } | undefined;
  if (!result || !Array.isArray(result.content)) return "";
  return (result.content as ReadonlyArray<{ readonly text?: unknown }>)
    .map((part) => (typeof part?.text === "string" ? part.text : ""))
    .join("\n");
}

function shapedError(reply: JsonRpcMessage): boolean {
  const result = reply.result as { readonly isError?: unknown } | undefined;
  return result?.isError === true;
}
/** An initially empty accessibility tree on a real page can precede client-side rendering. */
function emptyPageSnapshot(reply: JsonRpcMessage | null): boolean {
  if (!reply || shapedError(reply)) return false;
  const text = replyTextOf(reply);
  return /^- Page URL: https?:\/\//mu.test(text) && /### Snapshot[ \t]*\n```yaml[ \t]*\n\s*```/u.test(text);
}

/** A page that stays crashed has nothing to work on; without this the call would wait a full action timeout. */
function deadPageReply(tab: BrowserTabLike): JsonRpcMessage {
  return {
    jsonrpc: "2.0",
    result: {
      isError: true,
      content: [
        {
          type: "text",
          text:
            "### Error\n" +
            `这个标签页的网页已崩溃，没有重新打开：「${tab.title}」${tab.url}。` +
            "用 browser_navigate 打开一个网址可以在原标签页继续，或请用户点「重新加载」。",
        },
      ],
    },
  };
}

function stripToolPrefix(toolName: string): string {
  return toolName.startsWith(MCP_TOOL_PREFIX) ? toolName.slice(MCP_TOOL_PREFIX.length) : toolName;
}

function sameTabs(before: readonly string[], after: readonly BrowserTabLike[]): boolean {
  return before.length === after.length && before.every((tabId) => after.some((tab) => tab.tabId === tabId));
}

/**
 * The agent's calls to the browser, one at a time.
 *
 * Each call waits for the person before it takes its turn, runs on the identity it belongs to, and is answered
 * with what only the host knows: a page that crashed and came back, files that finished downloading, and where
 * the page is now when Playwright itself had nothing to say.
 */
export class BrowserToolCalls {
  private readonly profileLocks = new BrowserExecutionLocks();
  private readonly pendingIntents: PendingToolIntent[] = [];
  /** Finished and ongoing downloads, and which of them no call has told the model about yet. */
  private readonly downloads = new Map<string, DownloadLedger>();
  private readonly inFlight = new Map<string, InFlightCall>();
  private stopping = 0;
  private dispatchGuard?: (intent: PendingToolIntent) => Promise<boolean>;

  setDispatchGuard(guard: (intent: PendingToolIntent) => Promise<boolean>): void {
    this.dispatchGuard = guard;
  }

  constructor(private readonly host: BrowserToolCallsHost) {}

  isBusy(): boolean {
    return this.profileLocks.isBusy();
  }

  /** Runs `work` in the turn a browser call would use: page moves the person asked for share that one turn. */
  exclusive<T>(work: () => Promise<T>): Promise<T> {
    return this.profileLocks.exclusive(work);
  }

  /** Person-owned inline input takes the same identity lock, not the global lifecycle lock. */
  async exclusiveProfile<T>(profileId: string, work: () => Promise<T>): Promise<T> {
    if (this.host.runtime.kind !== "chrome-profile") return this.exclusive(work);
    const release = await this.profileLocks.acquireProfile(profileId);
    try { return await work(); } finally { release(); }
  }

  /** Preview never queues behind an action or a lifecycle operation. */
  async tryPreview<T>(profileId: string, work: () => Promise<T>): Promise<T | null> {
    if (this.stopping || this.host.runtime.kind !== "chrome-profile") return null;
    const release = await this.profileLocks.tryAcquireProfile(profileId);
    if (!release) return null;
    try { return await work(); } finally { release(); }
  }

  /** Disable/close-all invalidates queued calls and cancels active calls before changing engines. */
  async stopAll<T>(work: () => Promise<T>): Promise<T> {
    this.stopping += 1;
    try {
      for (const intent of this.pendingIntents.splice(0)) this.host.controlGate.endAction(intent.token);
      for (const call of this.inFlight.values()) {
        call.aborted = true;
        call.abort.abort();
        this.host.runtime.stopTabs(call.profileId, call.threadId);
      }
      return await this.exclusive(work);
    } finally {
      this.stopping -= 1;
    }
  }

  /** Says what the agent is about to do, while the call itself may still be waiting for the person. */
  async begin(input: {
    readonly toolName: string;
    readonly actionLabel: string;
    readonly navigateUrl?: string;
    readonly signal?: AbortSignal;
    readonly threadId?: string;
    readonly sessionId?: string;
    readonly toolCallId?: string;
  }): Promise<number> {
    if (this.stopping > 0) throw new Error("浏览器正在关闭，本次操作没有执行。");
    if (input.signal?.aborted) throw new Error("已取消浏览器操作");
    const mcpToolName = stripToolPrefix(input.toolName);
    const routing = this.host.currentRouting(input.threadId);
    const targetProfileId = this.resolveTargetProfile(mcpToolName, input.navigateUrl, routing);
    if (!this.isBusy() && !this.host.controlGate.isUserInControl()) {
      this.host.sessionContexts.setProfile(routing.threadId, targetProfileId, this.defaultProfileId());
      if (routing.activeProfileId !== targetProfileId) this.host.onProfileChanged(targetProfileId);
    }
    const token = this.host.controlGate.beginAction(routing.activeTabId ?? targetProfileId, input.actionLabel, routing.threadId);
    this.pendingIntents.push({
      token,
      mcpToolName,
      actionLabel: input.actionLabel,
      navigateUrl: input.navigateUrl,
      threadId: routing.threadId,
      sessionId: input.sessionId,
      toolCallId: input.toolCallId,
      profileId: targetProfileId,
    });
    return token;
  }

  end(token: number): void {
    const idx = this.pendingIntents.findIndex((item) => item.token === token);
    if (idx >= 0) this.pendingIntents.splice(idx, 1);
    this.host.controlGate.endAction(token);
  }

  /** The person may have changed the page: queued pre-handoff actions must be replanned. */
  invalidatePendingProfile(profileId: string, threadId?: string): void {
    for (const intent of [...this.pendingIntents]) {
      if (intent.profileId === profileId && (!threadId || intent.threadId === threadId)) this.end(intent.token);
    }
  }

  /** A run was stopped or ended: what it announced, and the hand-off it asked for, go with it. */
  releaseThread(threadId: string, handoffs: BrowserHandoffs, options?: { readonly deferControlRelease?: boolean }): boolean {
    return ops.clearThreadIntentsAndHandoff(this.pendingIntents, this.host.controlGate, handoffs, threadId, options);
  }

  forgetConversation(threadId: string): void {
    for (const key of this.downloads.keys()) {
      if (key.endsWith("/" + encodeURIComponent(threadId))) this.downloads.delete(key);
    }
  }

  private downloadLedger(profileId?: string): DownloadLedger {
    const key = profileId ?? "";
    let ledger = this.downloads.get(key);
    if (!ledger) {
      ledger = new DownloadLedger();
      this.downloads.set(key, ledger);
    }
    return ledger;
  }

  downloadStarted(savePath: string, fileName: string, profileId?: string): void {
    this.downloadLedger(profileId).started(savePath, fileName);
  }

  downloadFinished(receipt: BrowserDownloadReceipt | null, savePath: string, profileId?: string): void {
    this.downloadLedger(profileId).finished(receipt, savePath);
  }

  /** A page of `profileId` died under a running call: the call is cut short and answered by the crash. */
  pageCrashed(profileId: string, threadId?: string): void {
    for (const call of this.inFlight.values()) {
      if (call.profileId !== profileId || (threadId && call.threadId !== threadId)) continue;
      call.aborted = true;
      call.abort.abort();
    }
  }

  /** The host's seat in `PlaywrightMcpHost`: every tool call from Pi passes through here. */
  readonly intercept: PlaywrightToolCallInterceptor = (toolName, args, signal, execute, sessionId) => this.run(toolName, args, signal, execute, sessionId);

  private async run(
    mcpToolName: string,
    args: Readonly<Record<string, unknown>>,
    signal: AbortSignal,
    execute: PlaywrightToolExecute,
    sessionId?: string,
  ): Promise<JsonRpcMessage> {
    const intent = this.findIntent(mcpToolName, sessionId);
    const rejected = (text: string): JsonRpcMessage => ({
      jsonrpc: "2.0",
      result: { isError: true, content: [{ type: "text", text }] },
    });
    const ownershipError = "浏览器调用已失效或无法唯一确认所属会话，本次操作没有执行。请重新读取当前页面，再决定下一步。";
    if (!intent) return rejected(ownershipError);
    const scope = browserSessionKey(intent.profileId, intent.threadId);
    const runner = new PersonFirstSerialRunner(this.host.controlGate, { acquire: s => this.profileLocks.acquireProfile(scope, s) });
    return runner.run(signal, async () => {
      const startedAt = Date.now();
      // Do not let a delayed request consume a newer announcement after the original was stopped.
      if (this.findIntent(mcpToolName, sessionId) !== intent) return rejected(ownershipError);
      this.pendingIntents.splice(this.pendingIntents.indexOf(intent), 1);
      if (mcpToolName === "browser_tabs" && args.isolatedContext !== undefined) {
        this.host.controlGate.endAction(intent.token);
        return rejected("每个对话已有独立的浏览器环境，请省略 isolatedContext 重新打开标签页。当前页面未变动。");
      }
      const navUrl = mcpToolName === "browser_navigate" && typeof args.url === "string" ? args.url : intent.navigateUrl;
      const routing = this.host.currentRouting(intent.threadId);
      const targetProfileId = this.resolveTargetProfile(mcpToolName, navUrl, routing);
      const profile = this.host.identityStore.findProfile(intent.profileId);
      if (!profile || targetProfileId !== intent.profileId) {
        this.host.controlGate.endAction(intent.token);
        this.host.metrics.noteTool(intent.threadId, mcpToolName, Date.now() - startedAt, true);
        return rejected("浏览器身份在等待期间发生变化，本次操作没有执行。请核对身份后重试。");
      }
      const call: InFlightCall = {
        threadId: intent.threadId,
        profileId: profile.id,
        abort: new AbortController(),
        firstUnreported: this.downloadLedger(scope).mark(),
        aborted: false,
      };
      // Stop reaches the page itself: loading stops, and the call is answered as cut short rather than
      // left running behind a turn that is already over.
      const stopThePage = (): void => {
        if (call.profileId) {
          call.aborted = true;
          this.host.runtime.stopTabs(call.profileId, call.threadId);
        }
      };
      signal.addEventListener("abort", stopThePage, { once: true });
      if (signal.aborted) stopThePage();
      const callSignal = AbortSignal.any([signal, call.abort.signal]);
      try {
        this.inFlight.set(scope, call);
        this.host.runtime.setActiveTool(profile.id, mcpToolName);
        this.host.sessionContexts.setProfile(intent?.threadId, profile.id, this.defaultProfileId());
        if (routing.activeProfileId !== profile.id) this.host.onProfileChanged(profile.id);
        const priorExitNotice = this.host.runtime.takeProcessExitNotice?.(profile.id) ?? "";
        this.host.metrics.noteCrashes(intent.threadId, priorExitNotice ? 1 : 0);
        const ensured = await this.host.runtime.ensureProfile(profile, intent.threadId);
        let activeCdpEndpoint = ensured.cdpEndpoint;
        const tabsBefore = this.host.runtime.listTabsForProfile(profile.id, intent.threadId).map((t) => t.tabId);
        let repairNote = "";
        const driveMark = this.host.runtime.markDrive(profile.id);
        await this.host.runtime.waitForCrashRecovery(profile.id, CRASH_WAIT_MS);
        if (callSignal.aborted) return rejected("浏览器操作已取消，尚未执行网页动作。");
        const checkDispatch = async (): Promise<boolean> => !callSignal.aborted
          && (!this.dispatchGuard || await this.dispatchGuard(intent).catch(() => false))
          && !callSignal.aborted;
        const guardError = "浏览器授权已失效或当前运行已结束，本次操作没有执行。请核对任务、身份与授权后重新发起。";
        if (!await checkDispatch()) return rejected(guardError);
        let reply: JsonRpcMessage | null = null;
        const deadPage = REVIVES_A_DEAD_PAGE.has(mcpToolName) ? undefined : this.host.runtime.crashedTab(profile.id, intent.threadId);
        if (deadPage) {
          reply = deadPageReply(deadPage);
        } else {
          try {
            reply = await ops.executeMcpWithReconnect({
              profile,
              cdpEndpoint: activeCdpEndpoint,
              mcpToolName,
              args,
              signal: callSignal,
              evictBackend: async (profileId) => {
                await this.host.runtime.evictProfile(profileId, intent.threadId);
              },
              ...(this.host.runtime.redialEndpoint
                ? { redialEndpoint: () => this.host.runtime.redialEndpoint!(profile, intent.threadId) }
                : {}),
              onEndpointChanged: (endpoint) => { activeCdpEndpoint = endpoint; },
              execute: async (target) => await checkDispatch() ? execute({ ...ensured, ...target }, callSignal) : rejected(guardError),
              onReconnect: () => this.host.metrics.noteReconnect(intent?.threadId),
            });
          } catch (error) {
            // A page that died under this call is the call's answer (below). Anything else is a real failure.
            if (!call.aborted) throw error;
            await this.host.runtime.waitForCrashRecovery(profile.id, CRASH_WAIT_MS);
          }
          // A call that was stopped is not repaired: the person asked for it to end.
          const repair = callSignal.aborted
            ? { reply, note: "" }
            : await this.repairAction(reply, mcpToolName, args, intent?.threadId, async (tool, toolArgs) =>
                await checkDispatch() ? execute(
                  { ...ensured, cdpEndpoint: activeCdpEndpoint },
                  callSignal,
                  { tool, arguments: toolArgs },
                ) : rejected(guardError),
              );
          reply = repair.reply;
          repairNote = repair.note;
          if (mcpToolName === "browser_snapshot" && !args.filename && !args.target && !callSignal.aborted
            && emptyPageSnapshot(reply)) {
            // Do not add latency to populated pages or repeat anything except this read.
            await delay(1_000, undefined, { signal: callSignal }).catch(() => undefined);
            if (!await checkDispatch()) {
              reply = rejected(guardError);
            } else {
              this.host.metrics.noteRepair(intent.threadId, "empty_snapshot");
              reply = await execute({ ...ensured, cdpEndpoint: activeCdpEndpoint }, callSignal)
                .catch(() => rejected("页面结构重新读取失败，请检查当前页面后再继续。"));
              repairNote = emptyPageSnapshot(reply)
                ? "页面结构暂为空，可能尚未完成渲染；不能据此判断页面没有内容。请按可观察条件等待或查看画面。"
                : shapedError(reply) ? "页面结构重新读取未成功。" : "初次页面结构为空，已等待渲染后重新读取。";
            }
          }
        }
        await this.host.runtime.afterTool(profile);
        this.inFlight.delete(scope);

        const downloads = await this.settledDownloads(call);
        const tabs = this.host.runtime.listTabsForProfile(profile.id, intent.threadId);
        const focusedTabId = pickPostToolFocusedTab(tabs, profile.id, reply ?? NO_REPLY, navUrl, {
          driven: this.host.runtime.drivenTabs(profile.id, driveMark),
          previous: routing.activeTabId,
        });
        const savedFile = tabSync.detectNewOutputArtifact(this.host.profileOutputDir?.(scope) ?? this.host.outputDir, startedAt);
        this.host.onActivity({ focusedTabId, savedFile });
        const crashes = this.host.runtime.takeCrashOutcomes(profile.id, CRASH_REPORT_MAX_AGE_MS, intent.threadId);
        const processExitNotice = this.host.runtime.takeProcessExitNotice?.(profile.id) ?? "";
        this.host.metrics.noteCrashes(intent?.threadId, crashes.length + (processExitNotice ? 1 : 0));
        const combinedNote = [priorExitNotice, processExitNotice, repairNote].filter(Boolean).join("\n\n");
        const shaped = shapeToolReply(mcpToolName, reply, {
          profile,
          tabs,
          activeTabId: focusedTabId,
          tabSetChanged: !sameTabs(tabsBefore, tabs),
          crashes,
          downloads: downloads.finished,
          downloadsInProgress: downloads.running,
          spillText: this.host.spillText,
          threadId: intent.threadId,
          savedFilePath: savedFile?.savePath ?? null,
          ...(combinedNote ? { note: combinedNote } : {}),
          processInterrupted: Boolean(processExitNotice),
          onTrim: (kind) => this.host.metrics.noteTrimmed(intent?.threadId, kind),
        });
        if (replyTextOf(reply) !== replyTextOf(shaped)) this.host.metrics.noteReceipt(intent?.threadId);
        this.host.metrics.noteTool(intent?.threadId, mcpToolName, Date.now() - startedAt, shapedError(shaped));
        return shaped;
      } finally {
        signal.removeEventListener("abort", stopThePage);
        if (call.profileId) this.host.runtime.setActiveTool(call.profileId, null);
        this.inFlight.delete(scope);
        this.host.controlGate.endAction(intent.token);
      }
    }, intent.profileId, intent.threadId);
  }

  /**
   * A failed action that the web produces on its own (a reference gone stale, two elements sharing a
   * name, an element under an overlay) is done again on the page as it is now, once. What is left is
   * the model's to deal with.
   */
  private async repairAction(
    reply: JsonRpcMessage | null,
    mcpToolName: string,
    args: Readonly<Record<string, unknown>>,
    threadId: string | undefined,
    runTool: (tool: string, toolArgs: Record<string, unknown>) => Promise<JsonRpcMessage>,
  ): Promise<{ reply: JsonRpcMessage | null; note: string }> {
    // Only a reply that failed is repaired: page text that happens to describe something missing is no error.
    if (!reply || !shapedError(reply) || targetArgumentsOf(mcpToolName, args).length === 0) return { reply, note: "" };
    const kind = classifyActionFailure(replyTextOf(reply));
    if (!kind) return { reply, note: "" };
    const fresh = await runTool("browser_snapshot", {}).catch(() => null);
    const plan = planActionRepair(mcpToolName, args, fresh ? replyTextOf(fresh) : "");
    if (!plan) return { reply, note: repairFailedNote(kind, false) };
    const repairedArgs = withRepairedTarget(mcpToolName, args, plan.ref);
    if (!repairedArgs) return { reply, note: "" };
    const retried = await runTool(mcpToolName.replace(/^mcp__browser__/u, ""), repairedArgs).catch(() => null);
    this.host.metrics.noteRepair(threadId, kind);
    if (!retried || shapedError(retried)) return { reply: retried ?? reply, note: repairFailedNote(kind) };
    return { reply: retried, note: repairedNote(kind) };
  }

  /** What the call has to tell about downloads: every one finished since any call last reported. */
  private settledDownloads(call: InFlightCall): Promise<{ finished: readonly BrowserDownloadReceipt[]; running: readonly string[] }> {
    return this.downloadLedger(browserSessionKey(call.profileId, call.threadId)).since(call.firstUnreported);
  }

  private findIntent(mcpToolName: string, sessionId?: string): PendingToolIntent | undefined {
    if (!sessionId) return undefined;
    const matches = this.pendingIntents.filter((item) => item.mcpToolName === mcpToolName && item.sessionId === sessionId);
    return matches.length === 1 ? matches[0] : undefined;
  }

  private defaultProfileId(): string {
    return this.host.identityStore.snapshot().defaultProfileId;
  }

  /** The identity a call works on: for a navigation, the identity bound to its site; otherwise the run's own. */
  private resolveTargetProfile(toolName: string, navigateUrl: string | undefined, routing: ToolRouting): string {
    const defaultId = this.defaultProfileId();
    const baseProfileId = this.host.sessionContexts.profileFor(
      routing.threadId,
      routing.activeProfileId,
      defaultId,
      this.host.identityStore.getThreadProfile(routing.threadId),
    );
    const explicitPin = this.host.sessionContexts.explicitPinFor(routing.threadId, defaultId);
    return (
      (toolName === "browser_navigate"
        ? tabSync.resolveBoundNavigateProfileId(this.host.identityStore, baseProfileId, navigateUrl, explicitPin)
        : null) ?? baseProfileId
    );
  }
}
