import { createRequire } from "node:module";
import type { Terminal as HeadlessTerminalType } from "@xterm/headless";

const require = createRequire(import.meta.url);
const { Terminal: HeadlessTerminal } = require("@xterm/headless") as typeof import("@xterm/headless");

const DEFAULT_SCROLLBACK_LINES = 2_000;

export interface CleanTerminalTail {
  readonly text: string;
  readonly lines: readonly string[];
  readonly totalLines: number;
  readonly truncated: boolean;
}

/**
 * Official `@xterm/headless` virtual terminal grid maintained in Main process.
 *
 * Serializes `write`, `resize`, and `readTail` on one chain and settles pending writes cleanly
 * on `dispose()` so concurrent close/stop calls never access a disposed buffer or strand `flush()`.
 */
export class HeadlessTerminalBuffer {
  private readonly term: HeadlessTerminalType;
  private writeChain: Promise<void> = Promise.resolve();
  private readonly pendingResolvers = new Set<() => void>();
  private disposed = false;

  constructor(cols: number, rows: number, scrollback = DEFAULT_SCROLLBACK_LINES) {
    this.term = new HeadlessTerminal({
      allowProposedApi: true,
      cols: Math.max(20, Math.round(cols)),
      rows: Math.max(8, Math.round(rows)),
      scrollback,
      convertEol: false,
    });
  }

  write(chunk: string): Promise<void> {
    if (this.disposed || !chunk) return this.writeChain;
    const next = this.writeChain.then(
      () =>
        new Promise<void>((resolve) => {
          if (this.disposed) {
            resolve();
            return;
          }
          const finish = (): void => {
            this.pendingResolvers.delete(finish);
            resolve();
          };
          this.pendingResolvers.add(finish);
          try {
            this.term.write(chunk, finish);
          } catch {
            finish();
          }
        }),
    );
    this.writeChain = next.catch(() => undefined);
    return next;
  }

  resize(cols: number, rows: number): void {
    if (this.disposed) return;
    const c = Math.max(20, Math.round(cols));
    const r = Math.max(8, Math.round(rows));
    this.writeChain = this.writeChain
      .then(() => {
        if (!this.disposed) this.term.resize(c, r);
      })
      .catch(() => undefined);
  }

  async flush(): Promise<void> {
    await this.writeChain;
  }

  /** Reads clean plain-text lines from the active xterm buffer, trimming trailing empty rows. */
  async readTail(maxLines = 120): Promise<CleanTerminalTail> {
    await this.writeChain;
    if (this.disposed) {
      return { text: "", lines: [], totalLines: 0, truncated: false };
    }
    const buffer = this.term.buffer.active;
    const rawLines: string[] = [];
    for (let i = 0; i < buffer.length; i += 1) {
      const line = buffer.getLine(i);
      if (!line) continue;
      const text = line.translateToString(true);
      if (line.isWrapped && rawLines.length > 0) {
        rawLines[rawLines.length - 1] += text;
      } else {
        rawLines.push(text);
      }
    }
    while (rawLines.length > 0 && rawLines[rawLines.length - 1] === "") {
      rawLines.pop();
    }
    const clamped = Math.max(1, Math.min(1_000, Math.round(maxLines)));
    const truncated = rawLines.length > clamped;
    const slice = truncated ? rawLines.slice(rawLines.length - clamped) : rawLines;
    return {
      text: slice.join("\n"),
      lines: slice,
      totalLines: rawLines.length,
      truncated,
    };
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    for (const resolve of Array.from(this.pendingResolvers)) {
      resolve();
    }
    this.pendingResolvers.clear();
    try {
      this.term.dispose();
    } catch {
      // Ignore already disposed instance
    }
  }
}
