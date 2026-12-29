import type { BrowserDownloadReceipt } from "./browserTabSync";

interface OngoingDownload {
  readonly fileName: string;
  /** The number the next finished download takes; one that began after `mark` carries a number past it. */
  readonly beganAt: number;
  readonly done: Promise<void>;
  readonly finish: () => void;
}

/** Finished downloads kept beyond what a call may still report; what was reported is let go past this. */
const KEPT_REPORTED = 200;
/** A small download finishes while the call that asked for it is still being answered. */
export const DOWNLOAD_GRACE_MS = 5_000;

/**
 * Which finished downloads no call has told the model about yet.
 *
 * A call reports everything finished since the last report, whoever started it: a slow download that
 * ends between two calls is told by the second, as the first said it would be. The count of
 * reported downloads is the cursor, so the fifty-first is reported as surely as the first.
 */
export class DownloadLedger {
  private readonly graceMs: number;
  private readonly finishedDownloads: { readonly seq: number; readonly receipt: BrowserDownloadReceipt }[] = [];
  private readonly downloading = new Map<string, OngoingDownload>();
  private nextSeq = 1;
  private reportedSeq = 0;

  /** `graceMs` is how long a call waits for a download that began under it; tests shorten it. */
  constructor(graceMs = DOWNLOAD_GRACE_MS) {
    this.graceMs = graceMs;
  }

  /** Taken when a call begins: the first download not yet reported, which this call reports from. */
  mark(): number {
    return this.reportedSeq + 1;
  }

  started(savePath: string, fileName: string): void {
    let finish = (): void => undefined;
    const done = new Promise<void>((resolve) => { finish = resolve; });
    this.downloading.set(savePath, { fileName, beganAt: this.nextSeq, done, finish });
  }

  /** `receipt` is `null` when the download did not end in a saved file. */
  finished(receipt: BrowserDownloadReceipt | null, savePath: string): void {
    const ongoing = this.downloading.get(savePath);
    this.downloading.delete(savePath);
    ongoing?.finish();
    if (!receipt) return;
    this.finishedDownloads.push({ seq: this.nextSeq++, receipt });
    // Only what was already reported may go; what waits to be told stays, however many there are.
    // `-1` when everything was reported: then all of it may go, but for what is kept for show.
    const found = this.finishedDownloads.findIndex((item) => item.seq > this.reportedSeq);
    const firstUnreported = found === -1 ? this.finishedDownloads.length : found;
    const keepFrom = Math.max(0, firstUnreported - KEPT_REPORTED);
    if (keepFrom > 0) this.finishedDownloads.splice(0, keepFrom);
  }

  /**
   * What a call that began at `mark` reports: downloads that began under it get a moment to finish.
   * Calling it reports them: the next call starts from here.
   */
  async since(mark: number): Promise<{ readonly finished: readonly BrowserDownloadReceipt[]; readonly running: readonly string[] }> {
    const beganUnderCall = [...this.downloading.values()].filter((d) => d.beganAt >= mark);
    if (beganUnderCall.length > 0) {
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, this.graceMs);
        void Promise.all(beganUnderCall.map((d) => d.done)).then(() => { clearTimeout(timer); resolve(); });
      });
    }
    const fresh = this.finishedDownloads.filter((item) => item.seq >= mark);
    this.reportedSeq = fresh.at(-1)?.seq ?? this.reportedSeq;
    return { finished: fresh.map((item) => item.receipt), running: [...this.downloading.values()].map((d) => d.fileName) };
  }
}
