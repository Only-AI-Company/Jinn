/**
 * What the browser did during one run, counted as it happens.
 *
 * Every browser call runs under the turn that made it, and `run_telemetry` records that turn. What the
 * browser did — which tools, how long, what the host added to a reply, what the person was asked and how
 * the asking ended — is kept here per thread and taken once by the turn's recorder. A run that made no
 * browser calls leaves nothing, so the row stays as small as before.
 */

export interface BrowserToolStat {
  calls: number;
  ms: number;
  errors: number;
}

export interface BrowserRunMetrics {
  readonly tools: Record<string, BrowserToolStat>;
  /** Replies the host completed or corrected: the page after a click, files that finished, a page that crashed. */
  receipts: number;
  /** Returns shortened to the text budget, and pictures left out for size. */
  trimmedText: number;
  trimmedImages: number;
  /** Calls that had to start a new Playwright connection mid-run. */
  reconnects: number;
  /** Pages that crashed under a call. */
  crashes: number;
  /** Scope requests made ("一次授权"). */
  scopeRequests: number;
  /** Actions the host made work again by itself: stale references, shared names, an element under an overlay. */
  repairs: number;
  readonly handoffs: { requested: number; completed: number; declined: number; timedOut: number };
}

export interface HandoffTaken {
  readonly requested: boolean;
  readonly completed: boolean;
  readonly declined: boolean;
  readonly timedOut: boolean;
}

function emptyMetrics(): BrowserRunMetrics {
  return {
    tools: {},
    receipts: 0,
    trimmedText: 0,
    trimmedImages: 0,
    reconnects: 0,
    crashes: 0,
    scopeRequests: 0,
    repairs: 0,
    handoffs: { requested: 0, completed: 0, declined: 0, timedOut: 0 },
  };
}

interface MutableMetrics {
  tools: Map<string, BrowserToolStat>;
  metrics: Omit<BrowserRunMetrics, "tools">;
  touched: boolean;
}

export class BrowserRunMetricsRecorder {
  private readonly byThread = new Map<string, MutableMetrics>();

  private slot(threadId: string | undefined): MutableMetrics | null {
    if (!threadId) return null;
    const existing = this.byThread.get(threadId);
    if (existing) return existing;
    const created: MutableMetrics = { tools: new Map(), metrics: emptyMetrics(), touched: false };
    this.byThread.set(threadId, created);
    return created;
  }

  noteTool(threadId: string | undefined, tool: string, ms: number, failed: boolean): void {
    const slot = this.slot(threadId);
    if (!slot) return;
    const stat = slot.tools.get(tool) ?? { calls: 0, ms: 0, errors: 0 };
    stat.calls += 1;
    stat.ms += Math.max(0, Math.round(ms));
    if (failed) stat.errors += 1;
    slot.tools.set(tool, stat);
    slot.touched = true;
  }

  noteReceipt(threadId: string | undefined): void {
    const slot = this.slot(threadId);
    if (!slot) return;
    slot.metrics.receipts += 1;
    slot.touched = true;
  }

  noteTrimmed(threadId: string | undefined, kind: "text" | "image"): void {
    const slot = this.slot(threadId);
    if (!slot) return;
    if (kind === "text") slot.metrics.trimmedText += 1;
    else slot.metrics.trimmedImages += 1;
    slot.touched = true;
  }

  noteReconnect(threadId: string | undefined): void {
    const slot = this.slot(threadId);
    if (!slot) return;
    slot.metrics.reconnects += 1;
    slot.touched = true;
  }

  noteCrashes(threadId: string | undefined, count: number): void {
    if (count <= 0) return;
    const slot = this.slot(threadId);
    if (!slot) return;
    slot.metrics.crashes += count;
    slot.touched = true;
  }

  noteRepair(threadId: string | undefined, _kind: string): void {
    const slot = this.slot(threadId);
    if (!slot) return;
    slot.metrics.repairs += 1;
    slot.touched = true;
  }

  noteScopeRequest(threadId: string | undefined): void {
    const slot = this.slot(threadId);
    if (!slot) return;
    slot.metrics.scopeRequests += 1;
    slot.touched = true;
  }

  noteHandoff(threadId: string | undefined, taken: HandoffTaken): void {
    const slot = this.slot(threadId);
    if (!slot || !(taken.requested || taken.completed || taken.declined || taken.timedOut)) return;
    const handoffs = slot.metrics.handoffs;
    if (taken.requested) handoffs.requested += 1;
    if (taken.completed) handoffs.completed += 1;
    if (taken.declined) handoffs.declined += 1;
    if (taken.timedOut) handoffs.timedOut += 1;
    slot.touched = true;
  }

  /**
   * The account of the run in `threadId`, as JSON, and it is gone: the next run starts from nothing.
   * `extras` (approvals, unsupported commands) are recorded even when the browser itself did nothing.
   */
  takeJson(threadId: string | undefined, extras?: Readonly<Record<string, unknown>>): string {
    if (!threadId) return "";
    const slot = this.byThread.get(threadId);
    this.byThread.delete(threadId);
    const extraKeys = extras ? Object.values(extras).filter((value) => value !== undefined) : [];
    if (!slot?.touched && extraKeys.length === 0) return "";
    const metrics: BrowserRunMetrics = slot?.touched
      ? { ...slot.metrics, tools: Object.fromEntries(slot.tools) }
      : { ...emptyMetrics() };
    return JSON.stringify({ ...metrics, ...extras });
  }
}
