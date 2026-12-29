import type { BrowserProfileView } from "@shared/browser";
import type { BrowserTabLike } from "./browserTabTypes";
import type { TabCrashReport } from "./electronTabCrash";

export type BrowserRuntimeMode = "chrome-profile" | "electron-legacy";

export function browserSessionKey(profileId: string, threadId?: string): string {
  return threadId ? profileId + "/" + encodeURIComponent(threadId) : profileId;
}

export interface BrowserRuntimeTarget {
  readonly threadId?: string;
  readonly contextGetter?: import("./playwrightMcpBackend").ContextGetter;
  readonly profileId: string;
  readonly cdpEndpoint: string;
}

/**
 * What `BrowserToolCalls` needs from whichever page engine is running: the Electron bridge
 * (`electron-legacy`) or real headless Chrome profiles (`chrome-profile`). The approval, intent,
 * locking, receipt and artifact rules stay above this line and never branch on the engine.
 */
export interface BrowserToolRuntime {
  readonly kind: BrowserRuntimeMode;
  /** Makes sure the identity's engine is ready and returns the CDP endpoint its Playwright backend uses. */
  ensureProfile(profile: BrowserProfileView, threadId?: string): Promise<BrowserRuntimeTarget>;
  listTabsForProfile(profileId: string, threadId?: string): readonly BrowserTabLike[];
  stopTabs(profileId: string, threadId?: string): void;
  waitForCrashRecovery(profileId: string, timeoutMs: number): Promise<void>;
  /** A page whose renderer is currently dead, when the engine can tell; Chrome reports crashes differently. */
  crashedTab(profileId: string, threadId?: string): BrowserTabLike | undefined;
  takeCrashOutcomes(profileId: string, maxAgeMs: number, threadId?: string): readonly TabCrashReport[];
  markDrive(profileId: string): number;
  drivenTabs(profileId: string, mark: number): readonly string[];
  setActiveTool(profileId: string, toolName: string | null): void;
  evictProfile(profileId: string, threadId?: string): Promise<void>;
  /** Called after every completed tool call so engines with asynchronous tab lists can refresh state. */
  afterTool(profile: BrowserProfileView): Promise<void>;
  /** Optional: reports a Chrome process exit observed since the previous tool call (reported once). */
  takeProcessExitNotice?(profileId: string): string | null;
  /** Optional: gets a fresh endpoint after a dropped CDP connection so the read-only call can be retried. */
  redialEndpoint?(profile: BrowserProfileView, threadId?: string): Promise<string>;
}
