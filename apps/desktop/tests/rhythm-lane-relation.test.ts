
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createRhythmWake } from "../src/main/scheduler/rhythmWake";
import { openJinnDatabase } from "../src/main/storage/database";
import { resolveJinnPaths } from "../src/main/storage/paths";
import { JinnRepositories } from "../src/main/storage/repositories";
import type { RhythmRecord } from "../src/shared/domain";

/**
 * A rhythm's conversation is related to its rhythm by the `threads.rhythm_id` foreign key — never
 * by embedding the rhythm's id in the thread's id text. Ids name one entity; relations are columns.
 * The only database that ever carried the legacy `thr-rhy-` id text was cleaned up in place, by
 * hand; this repository carries no migration for it.
 */

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function rhythm(overrides: Partial<RhythmRecord> = {}): RhythmRecord {
  return {
    id: "rhy-lane",
    goalId: null,
    partnerId: "boss",
    title: "巡检",
    cronExpr: "0 * * * *",
    prompt: "check",
    enabled: true,
    lastRunAt: null,
    nextRunAt: null,
    consecutiveFailures: 0,
    lastError: null,
    dedupeKey: "rhy-lane",
    ...overrides,
  };
}

describe("the rhythm lane relation lives in a column, not in id text", () => {
  it("the wake creates the lane with a plain generated id plus the foreign key, and reuses it", async () => {
    const dir = mkdtempSync(join(tmpdir(), "jinn-lane-"));
    dirs.push(dir);
    const paths = resolveJinnPaths({ homeDir: dir, userDataDir: join(dir, "data") });
    const db = await openJinnDatabase(":memory:");
    try {
      const repos = new JinnRepositories(db.client);
      const sent: string[] = [];
      const wake = createRhythmWake({
        paths,
        repos,
        sessionHost: {
          isTurnRunning: () => false,
          sendMessage: async (input) => {
            sent.push(input.threadId);
          },
        },
      });

      await wake(rhythm());
      const lane = await repos.getThreadByRhythmId("rhy-lane");
      expect(lane).not.toBeNull();
      expect(lane?.rhythmId).toBe("rhy-lane");
      // A standard id: family prefix, time-ordered token, no rhythm marker inside.
      expect(lane?.id).toMatch(/^thr-[0-9a-z]{13}$/u);
      expect(sent).toEqual([lane?.id]);

      // A second run finds the same lane through the foreign key — no duplicate thread.
      await wake(rhythm());
      expect(sent).toHaveLength(2);
      expect(sent[1]).toBe(lane?.id);
      expect((await repos.listThreads()).length).toBe(1);
    } finally {
      db.close();
    }
  });

  it("a fresh rotation archives the previous session file into thread_session_segments before the thread moves on", async () => {
    const dir = mkdtempSync(join(tmpdir(), "jinn-lane-fresh-"));
    dirs.push(dir);
    const paths = resolveJinnPaths({ homeDir: dir, userDataDir: join(dir, "data") });
    const db = await openJinnDatabase(":memory:");
    try {
      const repos = new JinnRepositories(db.client);
      const wake = createRhythmWake({
        paths,
        repos,
        sessionHost: {
          isTurnRunning: () => false,
          sendMessage: async () => {},
        },
      });
      const fresh = rhythm({ id: "rhy-fresh", dedupeKey: "rhy-fresh", sessionMode: "fresh" });

      // The first wake creates the lane with its initial Pi session file on disk.
      await wake(fresh);
      const lane = await repos.getThreadByRhythmId("rhy-fresh");
      expect(lane).not.toBeNull();
      mkdirSync(paths.sessionsDir, { recursive: true });
      const firstPath = lane!.piSessionPath;
      writeFileSync(firstPath, '{"first":"run"}\n', "utf8");

      // The second wake rotates: the previous file is archived, the thread points at a new one.
      await wake(fresh);
      const rotated = await repos.getThreadByRhythmId("rhy-fresh");
      expect(rotated).not.toBeNull();
      expect(rotated!.id).toBe(lane!.id);
      expect(rotated!.piSessionPath).not.toBe(firstPath);
      const firstRotation = await repos.listThreadSessionSegments(lane!.id);
      expect(firstRotation.map((segment) => segment.sessionPath)).toEqual([firstPath]);
      expect(firstRotation.map((segment) => segment.generation)).toEqual([1]);

      // A third wake appends generation 2 — generation 1 is never duplicated.
      writeFileSync(rotated!.piSessionPath, '{"second":"run"}\n', "utf8");
      await wake(fresh);
      const secondRotation = await repos.listThreadSessionSegments(lane!.id);
      expect(secondRotation.map((segment) => segment.generation)).toEqual([1, 2]);
      expect(secondRotation.map((segment) => segment.sessionPath)).toEqual([firstPath, rotated!.piSessionPath]);
      expect(new Set(secondRotation.map((segment) => segment.sessionPath)).size).toBe(2);
    } finally {
      db.close();
    }
  });
});
