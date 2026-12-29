import type { BrowserTabLike } from "./browserTabTypes";
import type { JsonRpcMessage } from "./playwrightMcpServer";

/**
 * Which page a browser call worked on.
 *
 * Playwright's reply names the page only when its address or its title changed. A click that changed
 * neither comes back as nothing, and the host still has to say where the page is and which tab to
 * show. It cannot guess: with several tabs open, the last one in the list is as likely to be a page
 * the person left in the background as the one the call worked on. What Playwright did to which tab
 * passes through the relay, so the relay writes it down and a call reads back the part that is its own.
 */

/** One command Playwright sent to a page, kept for as long as a call may still ask about it. */
interface Drive {
  readonly profileId: string;
  readonly tabId: string;
  readonly weight: number;
  /** Its place in the order of commands: several can land in one millisecond. */
  readonly seq: number;
}

/**
 * How surely a command says "this call worked on this page". Reading a handle is something Playwright
 * also does for a page nobody is working on, whenever that page logs an object; acting on the page is
 * not. A higher number wins, and among equals the most recent wins.
 */
export function driveWeight(method: string, params: Readonly<Record<string, unknown>>): number {
  if (/^(Input|DOM|Accessibility)\./u.test(method)) return 3;
  if (
    method === "Page.navigate" ||
    method === "Page.reload" ||
    method === "Page.navigateToHistoryEntry" ||
    method === "Page.captureScreenshot" ||
    method === "Page.printToPDF" ||
    method === "Page.bringToFront"
  ) {
    return 3;
  }
  if (method === "Runtime.evaluate") return 2;
  if (method === "Runtime.callFunctionOn") return typeof params.objectId === "string" ? 1 : 2;
  return 0;
}

/** What the commands sent after `mark` say about the tabs of one identity: the most surely driven first. */
function drivenTabsOf(drives: readonly Drive[], profileId: string, mark: number): string[] {
  const best = new Map<string, { weight: number; seq: number }>();
  for (const drive of drives) {
    if (drive.profileId !== profileId || drive.seq <= mark) continue;
    const seen = best.get(drive.tabId);
    if (!seen || drive.weight > seen.weight || (drive.weight === seen.weight && drive.seq > seen.seq)) {
      best.set(drive.tabId, { weight: drive.weight, seq: drive.seq });
    }
  }
  return [...best.entries()]
    .sort((a, b) => b[1].weight - a[1].weight || b[1].seq - a[1].seq)
    .map(([tabId]) => tabId);
}

/** The page commands Playwright sent through the relay, by identity. */
export class PageDriveLog {
  private readonly drives: Drive[] = [];
  private seq = 0;

  constructor(private readonly capacity = 2_000) {}

  record(profileId: string, tabId: string, method: string, params: Readonly<Record<string, unknown>>): void {
    const weight = driveWeight(method, params);
    if (weight === 0) return;
    this.seq += 1;
    this.drives.push({ profileId, tabId, weight, seq: this.seq });
    if (this.drives.length > this.capacity) this.drives.splice(0, this.drives.length - this.capacity);
  }

  /** To be taken when a call begins: everything recorded after it is that call's. */
  mark(): number {
    return this.seq;
  }

  /** The tabs of `profileId` that took a command after `mark`, the most surely driven first. */
  drivenTabs(profileId: string, mark: number): string[] {
    return drivenTabsOf(this.drives, profileId, mark);
  }
}

/** The page Playwright's reply names: its current tab in a tab list, or the page section's address. */
export function extractPlaywrightCurrentUrl(reply: JsonRpcMessage): string | null {
  const result = reply.result as { readonly content?: ReadonlyArray<{ readonly text?: string }> } | undefined;
  if (!result || !Array.isArray(result.content)) return null;
  for (const part of result.content) {
    if (typeof part?.text !== "string") continue;
    const currentTab = /-\s+\d+:\s+\(current\)\s+\[[^\]]*\]\(([^)\s]+)\)/u.exec(part.text);
    if (currentTab?.[1]) return currentTab[1];
    const pageUrl = /-\s+Page URL:\s+(\S+)/u.exec(part.text);
    if (pageUrl?.[1]) return pageUrl[1];
  }
  return null;
}

export interface TabPickContext {
  /** The tabs that took a command while the call ran, the most surely driven first. */
  readonly driven: readonly string[];
  /** The tab the identity was on before the call: the one the person was looking at. */
  readonly previous: string | null;
}

/**
 * The tab a call ended on. What Playwright said comes first; then what it did; then where the identity
 * was before; the last tab in the list is only what is left when nothing else is known.
 */
export function pickPostToolFocusedTab(
  tabs: readonly BrowserTabLike[],
  profileId: string,
  reply: JsonRpcMessage,
  navUrl: string | undefined,
  context: TabPickContext,
): string | null {
  const live = tabs.filter((t) => t.profileId === profileId && !t.webContents.isDestroyed());
  if (live.length === 0) return null;
  const byId = (tabId: string | null | undefined): BrowserTabLike | undefined =>
    tabId ? live.find((t) => t.tabId === tabId) : undefined;
  const hint = extractPlaywrightCurrentUrl(reply) ?? navUrl ?? null;
  const hinted = hint
    ? (live.find((t) => t.url === hint) ?? live.find((t) => t.url !== "" && (t.url.startsWith(hint) || hint.startsWith(t.url))))
    : undefined;
  const driven = context.driven.map((tabId) => byId(tabId)).find((tab) => tab !== undefined);
  return (hinted ?? driven ?? byId(context.previous) ?? live.at(-1))?.tabId ?? null;
}
