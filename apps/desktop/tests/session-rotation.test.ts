import type { SessionManager } from "@earendil-works/pi-coding-agent";
import { describe, expect, it } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openJinnDatabase } from "../src/main/storage/database";
import { JinnRepositories } from "../src/main/storage/repositories";
import type { ThreadRecord } from "../src/shared/domain";
import {
  buildSessionHandoff,
  SESSION_HANDOFF_MARKER,
  SESSION_ROTATION_SOFT_LIMIT_BYTES,
  sessionFileNeedsRotation,
} from "../src/main/pi/sessionRotation";

describe("Pi session rotation helpers", () => {
  it("uses a small injected threshold to exercise the rotation decision", () => {
    const testThresholdBytes = 4;
    expect(sessionFileNeedsRotation(testThresholdBytes - 1, testThresholdBytes)).toBe(false);
    expect(sessionFileNeedsRotation(testThresholdBytes, testThresholdBytes)).toBe(true);
    expect(sessionFileNeedsRotation(testThresholdBytes + 1, testThresholdBytes)).toBe(true);
    expect(sessionFileNeedsRotation(Number.NaN, testThresholdBytes)).toBe(false);
    expect(SESSION_ROTATION_SOFT_LIMIT_BYTES).toBe(10 * 1024 * 1024);
  });

  it("preserves Pi's compact summary and the retained branch after its boundary", () => {
    const manager = {
      getBranch: () => [
        { id: "old", type: "message", message: { role: "user", content: "old user text" } },
        { id: "summary-boundary", type: "message", message: { role: "assistant", content: [{ type: "text", text: "recent assistant text" }] } },
        { id: "tool", type: "message", message: { role: "toolResult", content: [{ type: "text", text: "secret tool output" }] } },
        { id: "last", type: "message", message: { role: "user", content: [{ type: "text", text: "latest user text" }, { type: "image", data: "ignored" }] } },
      ],
    } as unknown as Pick<SessionManager, "getBranch">;

    const handoff = buildSessionHandoff("compacted earlier context", manager, "summary-boundary");

    expect(handoff).toContain(SESSION_HANDOFF_MARKER);
    expect(handoff).toContain("compacted earlier context");
    expect(handoff).toContain("recent assistant text");
    expect(handoff).toContain("latest user text");
    expect(handoff).not.toContain("old user text");
    expect(handoff).not.toContain("secret tool output");
    expect(handoff).not.toContain("ignored");
  });

  it("falls back to bounded recent user and assistant text when Pi gives no retained boundary", () => {
    const manager = {
      getBranch: () => [
        { id: "u0", type: "message", message: { role: "user", content: "too old" } },
        { id: "a1", type: "message", message: { role: "assistant", content: "answer one" } },
        { id: "u2", type: "message", message: { role: "user", content: "latest" } },
      ],
    } as unknown as Pick<SessionManager, "getBranch">;

    const handoff = buildSessionHandoff("summary", manager, null, 2);

    expect(handoff).toContain("answer one");
    expect(handoff).toContain("latest");
    expect(handoff).not.toContain("too old");
  });
  it("commits an archived segment and new active generation atomically, rejecting stale pointers", async () => {
    const directory = mkdtempSync(join(tmpdir(), "jinn-session-rotation-"));
    const database = await openJinnDatabase(join(directory, "jinn-v2.sqlite"));
    try {
      const repos = new JinnRepositories(database.client);
      const thread: ThreadRecord = {
        id: "thr-rotation",
        title: "rotation",
        partnerId: "boss",
        goalId: null,
        workspacePath: null,
        workspacePaths: [],
        piSessionPath: "/sessions/old.jsonl",
        state: "idle",
        pinned: false,
        updatedAt: "2026-12-22T00:00:00.000Z",
      };
      await repos.upsertThread(thread);

      expect(await repos.beginThreadSessionRotation(thread.id, "/sessions/old.jsonl", 1)).toBe(false);
      expect(await repos.beginThreadSessionRotation(thread.id, "/sessions/old.jsonl", 0)).toBe(true);
      expect(await repos.commitThreadSessionRotation({
        threadId: thread.id,
        oldPath: "/sessions/old.jsonl",
        newPath: "/sessions/next.jsonl",
        oldGeneration: 0,
        newGeneration: 1,
        archivedAt: "2026-12-22T00:01:00.000Z",
      })).toBe(true);
      expect(await repos.getThread(thread.id)).toMatchObject({
        piSessionPath: "/sessions/next.jsonl",
        sessionStatus: "ready",
        sessionGeneration: 1,
      });
      expect(await repos.listThreadSessionSegments(thread.id)).toEqual([
        { sessionPath: "/sessions/old.jsonl", generation: 0 },
      ]);
      expect(await repos.commitThreadSessionRotation({
        threadId: thread.id,
        oldPath: "/sessions/old.jsonl",
        newPath: "/sessions/duplicate.jsonl",
        oldGeneration: 0,
        newGeneration: 1,
        archivedAt: "2026-12-22T00:02:00.000Z",
      })).toBe(false);
    } finally {
      database.close();
      rmSync(directory, { recursive: true, force: true });
    }
  });
});
