import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { readLastUsageSnapshotFromSessionFile } from "../src/main/pi/sessionHistory";

const tempDirs: string[] = [];

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

describe("P6: cross-restart context usage snapshot and retrying stream phase", () => {
  it("restores the last assistant usage snapshot from Pi session JSONL without fabricating categories", () => {
    const dir = mkdtempSync(join(tmpdir(), "jinn-ctx-snap-"));
    tempDirs.push(dir);
    const sessionFile = join(dir, "session.jsonl");
    const lines = [
      JSON.stringify({ type: "session", version: 3, id: "s1", timestamp: "2026-12-23T00:00:00.000Z", cwd: dir }),
      JSON.stringify({
        type: "message",
        id: "m1",
        parentId: null,
        timestamp: "2026-12-23T00:01:00.000Z",
        message: { role: "user", content: [{ type: "text", text: "hi" }], timestamp: 1700000000000 },
      }),
      JSON.stringify({
        type: "message",
        id: "m2",
        parentId: "m1",
        timestamp: "2026-12-23T00:01:05.000Z",
        message: {
          role: "assistant",
          model: "claude-sonnet-4-5",
          content: [{ type: "text", text: "hello" }],
          usage: { input: 12000, output: 800, cacheRead: 98000, cacheWrite: 2000 },
          timestamp: 1700000005000,
        },
      }),
    ];
    writeFileSync(sessionFile, `${lines.join("\n")}\n`, "utf8");

    const snapshot = readLastUsageSnapshotFromSessionFile(sessionFile);
    expect(snapshot).not.toBeNull();
    expect(snapshot?.restoredSnapshot).toBe(true);
    expect(snapshot?.model).toBe("claude-sonnet-4-5");
    expect(snapshot?.categories).toEqual([]);
    expect(snapshot?.usage).toEqual({
      input: 12000,
      output: 800,
      cacheRead: 98000,
      cacheWrite: 2000,
    });
  });

  it("returns null when session JSONL is missing or has no assistant usage entries", () => {
    const dir = mkdtempSync(join(tmpdir(), "jinn-ctx-empty-"));
    tempDirs.push(dir);
    expect(readLastUsageSnapshotFromSessionFile(join(dir, "missing.jsonl"))).toBeNull();
    const emptyFile = join(dir, "empty.jsonl");
    writeFileSync(
      emptyFile,
      `${JSON.stringify({ type: "session", version: 3, id: "s2", timestamp: "2026-12-23T00:00:00.000Z", cwd: dir })}\n`,
      "utf8",
    );
    expect(readLastUsageSnapshotFromSessionFile(emptyFile)).toBeNull();
  });
});
