import { describe, expect, it } from "vitest";
import type { SelfUpdateView } from "../src/shared/hostBridge";
import { undoSelfUpdate, type UndoableVersion } from "../src/main/memory/selfUpdateUndo";

/** Undo by card: the latest change to the memory goes back; an earlier one is refused, not reverted wholesale. */

const card = (previousVersionId: string | null): SelfUpdateView => ({
  changeId: "mem-1",
  target: "memory",
  reason: "测试",
  added: ["新规则"],
  removed: [],
  status: "applied",
  previousVersionId,
  at: "2026-12-05T00:00:00.000Z",
});

function memoryWith(versions: readonly UndoableVersion[]) {
  const restored: string[] = [];
  return { restored, view: () => ({ versions }), restore: (versionId: string) => (restored.push(versionId), {}) };
}

const version = (versionId: string, previousVersionId: string | null, priorContentVersionId: string | null = previousVersionId): UndoableVersion => ({
  versionId,
  previousVersionId,
  priorContentVersionId,
});
const noPersona = { undo: async () => null };

describe("undoSelfUpdate", () => {
  it("the latest change is put back and the card says so, with no way back left on it", async () => {
    const memory = memoryWith([version("v2", "v1")]);
    expect(await undoSelfUpdate(memory, noPersona, card("v1"))).toMatchObject({ status: "undone", previousVersionId: null });
    expect(memory.restored).toEqual(["v1"]);
  });

  it("an earlier change is refused and nothing is restored", async () => {
    const memory = memoryWith([version("v3", "v2"), version("v2", "v1", "v0")]);
    await expect(undoSelfUpdate(memory, noPersona, card("v0"))).rejects.toThrow(/不是最近的一次记忆改动/);
    expect(memory.restored).toEqual([]);
  });

  it("after B is undone on top of A, A is the last change and can be undone", async () => {
    // a = before A, b = before B (previous a); r = the restore of b, which points before b to a.
    const memory = memoryWith([version("r", "b", "a"), version("b", "a", "a"), version("a", null, null)]);
    expect(await undoSelfUpdate(memory, noPersona, card("a"))).toMatchObject({ status: "undone" });
    expect(memory.restored).toEqual(["a"]);
  });

  it("a card with no earlier version has no undo", async () => {
    expect(await undoSelfUpdate(memoryWith([version("v2", "v1")]), noPersona, card(null))).toBeNull();
  });
});
