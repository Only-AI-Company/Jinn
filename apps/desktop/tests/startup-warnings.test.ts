import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";

import { drainStartupWarnings, onStartupWarning, readJsonFileSyncOrDefault, writeJsonFileSync } from "../src/main/storage/atomicJsonStore";
import { watchStartupWarnings } from "../src/main/startupWarnings";
import { AppNoticeBoard } from "../src/main/lifecycle/appNotices";

describe("Configuration warnings", () => {
  it("one warning that cannot be shown does not silence the ones after it", async () => {
    drainStartupWarnings();
    const dir = mkdtempSync(join(tmpdir(), "jinn-warnings-"));
    const file = join(dir, "config.json");
    const other = join(dir, "partners.json");
    writeJsonFileSync(file, { a: 1 });
    writeJsonFileSync(other, { a: 1 });
    const shown: string[] = [];
    const board = new AppNoticeBoard((notice) => shown.push(notice.title));
    board.markPageListening();
    const stop = watchStartupWarnings(board);
    try {
      writeFileSync(file, "{ not json");
      // Reading the same damaged file again is not reported twice.
      readJsonFileSyncOrDefault(file, {});
      writeFileSync(other, "{ not json either");
      readJsonFileSyncOrDefault(other, {});
      await new Promise((resolve) => setTimeout(resolve, 50));
      // One card per damaged file.
      expect(shown).toHaveLength(2);
    } finally {
      stop();
    }
  });

  it("is a card with a way to the backup, never a dialog that blocks the app", async () => {
    drainStartupWarnings();
    const dir = mkdtempSync(join(tmpdir(), "jinn-warnings-"));
    const file = join(dir, "config.json");
    writeJsonFileSync(file, { a: 1 });
    const notices: { title: string; body: string; action: string | null; actionLabel: string | null }[] = [];
    const board = new AppNoticeBoard((notice) => notices.push(notice));
    board.markPageListening();
    const stop = watchStartupWarnings(board);
    try {
      writeFileSync(file, "{ not json");
      readJsonFileSyncOrDefault(file, {});
      await new Promise((resolve) => setTimeout(resolve, 50));
      expect(notices).toHaveLength(1);
      expect(notices[0]?.action).toBe("open-data-dir");
      expect(notices[0]?.actionLabel).toBe("打开数据目录");
      expect(notices[0]?.body).toContain("数据目录");
    } finally {
      stop();
    }
  });

  it("keeps what was posted before the page could hear, and sends it once the page listens", () => {
    const delivered: string[] = [];
    const board = new AppNoticeBoard((notice) => delivered.push(notice.id));
    board.post({ title: "first", body: "", action: null, actionLabel: null });
    board.post({ title: "second", body: "", action: null, actionLabel: null });
    expect(delivered).toEqual([]);
    board.markPageListening();
    expect(delivered).toHaveLength(2);
    board.post({ title: "third", body: "", action: null, actionLabel: null });
    expect(delivered).toHaveLength(3);
    // Listening twice sends nothing twice.
    board.markPageListening();
    expect(delivered).toHaveLength(3);
  });

  it("a card posted while no page is up is kept for the next one, and not sent twice", () => {
    const shown: string[] = [];
    const board = new AppNoticeBoard((notice) => shown.push(notice.title));
    board.markPageListening();
    board.post({ title: "first", body: "", action: null, actionLabel: null });
    // The window was closed and is being made again.
    board.markPageGone();
    board.post({ title: "while away", body: "", action: null, actionLabel: null });
    expect(shown).toEqual(["first"]);
    board.markPageListening();
    expect(shown).toEqual(["first", "while away"]);
  });
});
