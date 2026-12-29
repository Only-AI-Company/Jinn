import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { BrowserArtifacts, dayNameOf } from "../src/main/browser/browserArtifacts";
import { BrowserRunMetricsRecorder } from "../src/main/browser/browserRunMetrics";

const tempDirs: string[] = [];
function tempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}
afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

describe("Where browser artifacts go and how long they stay", () => {
  it("gives each day its own directory, named for the local date", () => {
    const root = tempDir("jinn-artifacts-");
    const artifacts = new BrowserArtifacts(root);
    const day = artifacts.dirFor(new Date(2026, 11, 8, 23, 30));
    expect(day).toBe(join(root, "2026-12-08"));
    expect(existsSync(day)).toBe(true);
    // The same date at the other end of the day is the same directory.
    expect(artifacts.dirFor(new Date(2026, 11, 8, 0, 5))).toBe(day);
    expect(dayNameOf(new Date(2026, 0, 31, 12))).toBe("2026-01-31");
  });

  it("removes day directories older than seven days and keeps the last seven and today's", () => {
    const root = tempDir("jinn-artifacts-sweep-");
    const artifacts = new BrowserArtifacts(root);
    const now = new Date(2026, 11, 8, 10, 0);
    for (const name of ["2026-12-02", "2026-12-01", "2026-11-30", "2026-08-15"]) {
      mkdirSync(join(root, name), { recursive: true });
      writeFileSync(join(root, name, "shot.png"), "x");
    }
    mkdirSync(join(root, "notes"), { recursive: true });
    writeFileSync(join(root, "notes", "keep.txt"), "keep");

    expect(artifacts.sweep(now)).toBe(3);
    expect(existsSync(join(root, "2026-12-02"))).toBe(true);
    expect(existsSync(join(root, "2026-12-01"))).toBe(false);
    expect(existsSync(join(root, "2026-11-30"))).toBe(false);
    expect(existsSync(join(root, "2026-08-15"))).toBe(false);
    // A directory that is not a day is not the sweeper's to remove.
    expect(existsSync(join(root, "notes", "keep.txt"))).toBe(true);
  });

  it("never removes the directory the run is writing to, however old its name", () => {
    const root = tempDir("jinn-artifacts-inuse-");
    const artifacts = new BrowserArtifacts(root);
    const old = artifacts.dirFor(new Date(2026, 10, 1));
    expect(artifacts.sweep(new Date(2026, 11, 8), old)).toBe(0);
    expect(existsSync(old)).toBe(true);
  });
});

describe("The browser's account of a run", () => {
  it("counts calls, time, failures, receipts, trims, reconnects, crashes, handoffs and scope requests per thread", () => {
    const recorder = new BrowserRunMetricsRecorder();
    recorder.noteTool("thr-1", "browser_click", 120, false);
    recorder.noteTool("thr-1", "browser_click", 80, false);
    recorder.noteTool("thr-1", "browser_snapshot", 40, true);
    recorder.noteReceipt("thr-1");
    recorder.noteTrimmed("thr-1", "text");
    recorder.noteTrimmed("thr-1", "image");
    recorder.noteReconnect("thr-1");
    recorder.noteCrashes("thr-1", 1);
    recorder.noteScopeRequest("thr-1");
    recorder.noteHandoff("thr-1", { requested: true, completed: false, declined: false, timedOut: false });
    recorder.noteHandoff("thr-1", { requested: false, completed: true, declined: false, timedOut: false });
    recorder.noteTool("thr-2", "browser_navigate", 10, false);

    const taken = JSON.parse(recorder.takeJson("thr-1")) as Record<string, unknown>;
    expect(taken).toMatchObject({
      tools: {
        browser_click: { calls: 2, ms: 200, errors: 0 },
        browser_snapshot: { calls: 1, ms: 40, errors: 1 },
      },
      receipts: 1,
      trimmedText: 1,
      trimmedImages: 1,
      reconnects: 1,
      crashes: 1,
      scopeRequests: 1,
      handoffs: { requested: 1, completed: 1, declined: 0, timedOut: 0 },
    });
    // Taken once: the next run of the same thread starts from nothing.
    expect(recorder.takeJson("thr-1")).toBe("");
    // Another thread's calls do not leak into this one.
    expect(recorder.takeJson("thr-2")).toContain("browser_navigate");
  });

  it("leaves nothing for a run that never touched the browser", () => {
    const recorder = new BrowserRunMetricsRecorder();
    expect(recorder.takeJson("thr-quiet")).toBe("");
    expect(recorder.takeJson(undefined)).toBe("");
    recorder.noteTool(undefined, "browser_click", 5, false);
    expect(recorder.takeJson("thr-quiet")).toBe("");
  });
});
