import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import type { AssistantMessage } from "@earendil-works/pi-ai";
import { afterEach, describe, expect, it } from "vitest";
import type { ChatStreamEvent } from "../src/shared/chatStream";
import { foldSelfUpdateEntries, memoryReceiptToView, selfUpdateSinkFor, SELF_UPDATE_ENTRY } from "../src/main/memory/selfUpdateCards";
import { loadChatHistoryFromSessionFile } from "../src/main/pi/sessionHistory";

/** The cards of self-change: shown live, kept with the conversation's file, read back with its history. */

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const VIEW = {
  changeId: "mem-1",
  target: "boss_persona" as const,
  reason: "老板要求",
  added: ["说话简短。"],
  removed: [],
  status: "applied" as const,
  previousVersionId: "boss-1-abcd",
  at: "2026-12-05T00:00:00.000Z",
};

describe("self-update cards", () => {
  it("a receipt becomes a card whose lines are the entries added and taken away", () => {
    const view = memoryReceiptToView({
      changeId: "mem-2",
      target: "memory",
      mode: "applied",
      threadId: "t",
      reason: "测试",
      added: [{ id: "e2", kind: "rule", content: "新规则", scope: "global", source: "explicit_user", status: "active", reason: "r", evidenceThreadId: "t", evidenceCount: 1, createdAt: "2026-12-05T00:00:00.000Z", updatedAt: "2026-12-05T00:00:00.000Z" }],
      retracted: [{ id: "e1", kind: "rule", content: "旧规则", scope: "global", source: "explicit_user", status: "retracted", reason: "r", evidenceThreadId: "t", evidenceCount: 1, createdAt: "2026-12-05T00:00:00.000Z", updatedAt: "2026-12-05T00:00:00.000Z" }],
      superseded: [],
      previousVersionId: "v1",
    });
    expect(view).toMatchObject({ target: "memory", status: "applied", added: ["新规则"], removed: ["旧规则"], previousVersionId: "v1" });
  });

  it("the latest decision on a card wins, and a card never duplicated", () => {
    const folded = foldSelfUpdateEntries([
      { kind: "change", update: VIEW, threadId: "t" },
      { kind: "settled", changeId: "mem-1", status: "undone" },
      { kind: "settled", changeId: "mem-1", status: "applied" },
    ]);
    expect(folded).toEqual([{ ...VIEW, status: "applied" }]);
  });

  it("a conversation's history shows its cards as notices with the settled status, in place", () => {
    const dir = mkdtempSync(join(tmpdir(), "jinn-self-update-"));
    dirs.push(dir);
    const sm = SessionManager.create(dir, dir);
    sm.appendMessage({ role: "user", content: "以后说话简短", timestamp: 1 });
    sm.appendCustomEntry(SELF_UPDATE_ENTRY, { kind: "change", update: VIEW, threadId: "t" });
    sm.appendCustomEntry(SELF_UPDATE_ENTRY, { kind: "settled", changeId: "mem-1", status: "undone" });
    sm.appendMessage({ role: "assistant", content: [{ type: "text", text: "好。" }], api: "fake", provider: "fake", model: "fake", usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } }, stopReason: "stop", timestamp: 2 } satisfies AssistantMessage);

    const history = loadChatHistoryFromSessionFile(sm.getSessionFile()!, "老板");
    const card = history.find((message) => message.selfUpdate);
    expect(card).toMatchObject({ role: "system", authorName: "老板 人设", selfUpdate: { changeId: "mem-1", status: "undone" } });
    expect(history.indexOf(card!)).toBe(1);
  });

  it("the sink shows a card live, keeps it with the built session, and with a conversation that has only a file", async () => {
    const events: ChatStreamEvent[] = [];
    const appended: unknown[] = [];
    const dir = mkdtempSync(join(tmpdir(), "jinn-self-update-cold-"));
    dirs.push(dir);
    const sm = SessionManager.create(dir, dir);
    sm.appendMessage({ role: "user", content: "hi", timestamp: 1 });
    const sink = selfUpdateSinkFor(
      {
        sessionOf: (threadId) => (threadId === "warm" ? { sessionManager: { appendCustomEntry: (_type: string, data: unknown) => (appended.push(data), "id") } } : undefined),
        coldSessionOf: async (threadId) => (threadId === "cold" ? { sessionManager: SessionManager.open(sm.getSessionFile()!, dir) } : undefined),
      },
      (event) => events.push(event),
    );
    sink.post("warm", { kind: "change", update: VIEW, threadId: "warm" });
    sink.post("cold", { kind: "settled", changeId: "mem-1", status: "undone" });
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(events).toEqual([
      { type: "self_update", threadId: "warm", update: VIEW },
      { type: "self_update_settled", threadId: "cold", changeId: "mem-1", status: "undone", update: undefined },
    ]);
    expect(appended).toEqual([{ kind: "change", update: VIEW, threadId: "warm" }]);
    expect(SessionManager.open(sm.getSessionFile()!, dir).getEntries().at(-1)).toMatchObject({ type: "custom", customType: SELF_UPDATE_ENTRY });
  });

  it("a settled entry that brings the card's way back shows it on reload; anything else in the file is skipped", () => {
    const dir = mkdtempSync(join(tmpdir(), "jinn-self-update-applied-"));
    dirs.push(dir);
    const sm = SessionManager.create(dir, dir);
    sm.appendMessage({ role: "user", content: "hi", timestamp: 1 });
    sm.appendCustomEntry(SELF_UPDATE_ENTRY, { kind: "change", update: { ...VIEW, status: "proposal_open", previousVersionId: null }, threadId: "t" });
    sm.appendCustomEntry(SELF_UPDATE_ENTRY, { kind: "settled", changeId: "mem-1", status: "applied", update: { ...VIEW, status: "applied", previousVersionId: "boss-9-abcd" } });
    sm.appendCustomEntry(SELF_UPDATE_ENTRY, "not a card");
    sm.appendCustomEntry(SELF_UPDATE_ENTRY, { kind: "change", update: { changeId: "x", target: "elsewhere", added: "not a list" }, threadId: "t" });
    sm.appendCustomEntry(SELF_UPDATE_ENTRY, { kind: "settled", changeId: "mem-1", status: "applied", update: { changeId: "other" } });
    sm.appendCustomEntry(SELF_UPDATE_ENTRY, { kind: "settled", changeId: "mem-1", status: "applied", update: { ...VIEW, added: 7 } });
    expect(loadChatHistoryFromSessionFile(sm.getSessionFile()!, "老板").find((message) => message.selfUpdate)?.selfUpdate).toMatchObject({ status: "applied", previousVersionId: "boss-9-abcd" });
  });
});
