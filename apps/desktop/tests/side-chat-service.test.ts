import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ThreadRecord } from "@shared/domain";
import {
  deleteSideChatFileForThread,
  resolveSideChatFilePath,
  SideChatService,
} from "../src/main/pi/sideChatService";
import { resolveJinnPaths } from "../src/main/storage/paths";

const tempDirs: string[] = [];

function makeTempPaths() {
  const homeDir = mkdtempSync(join(tmpdir(), "jinn-side-chat-"));
  tempDirs.push(homeDir);
  return resolveJinnPaths({ homeDir });
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe("SideChatService (companion .side.json alongside session .jsonl)", () => {
  it("resolves companion .side.json next to piSessionPath and falls back cleanly", () => {
    expect(resolveSideChatFilePath("/tmp/sessions", "thr-1", "/tmp/sessions/2026_abc.jsonl")).toBe(
      "/tmp/sessions/2026_abc.side.json",
    );
    expect(resolveSideChatFilePath("/tmp/sessions", "thr-1", null)).toBe("/tmp/sessions/thr-1.side.json");
  });

  it("returns count 0 without creating files, creates isolated cards, supports follow-up, and cleans up on delete", async () => {
    const paths = makeTempPaths();
    const sessionPath = join(paths.sessionsDir, "2026-12-12_demo.jsonl");
    const thread = {
      id: "thr-demo",
      piSessionPath: sessionPath,
    } as unknown as ThreadRecord;

    const completeSimple = vi.fn().mockImplementation(async (_model, ctx: { messages: Array<{ content: string }> }) => {
      const prompt = ctx.messages[0]?.content ?? "";
      return {
        role: "assistant",
        content: [{ type: "text", text: prompt.includes("继续追问") ? "这是追问补充" : "这是简洁解释" }],
      };
    });

    const service = new SideChatService({
      paths,
      threads: { get: async () => thread } as never,
      configStore: { getConfig: () => ({ activeModel: { provider: "openai", modelId: "gpt-4o" } }) } as never,
      sessionHost: {
        ensureModelRuntime: async () => ({
          getModel: () => ({ id: "gpt-4o", provider: "openai" }),
          getAvailable: async () => [],
          completeSimple,
        }),
      } as never,
    });

    const sideFile = join(paths.sessionsDir, "2026-12-12_demo.side.json");
    expect(await service.count(thread.id)).toBe(0);
    expect(existsSync(sideFile)).toBe(false);

    // Card 1
    const card1 = await service.ask({
      threadId: thread.id,
      quote: "Seatbelt sandbox",
      contextSnippet: "OS kernel level enforcement",
      question: "解释一下",
    });
    expect(existsSync(sideFile)).toBe(true);
    expect(card1.turns).toHaveLength(2);
    expect(card1.turns[1]?.text).toBe("这是简洁解释");
    expect(await service.count(thread.id)).toBe(1);

    // Follow-up on Card 1
    const card1Updated = await service.ask({
      threadId: thread.id,
      cardId: card1.id,
      quote: card1.quote,
      question: "继续追问一下",
    });
    expect(card1Updated.id).toBe(card1.id);
    expect(card1Updated.turns).toHaveLength(4);
    expect(card1Updated.turns[3]?.text).toBe("这是追问补充");

    // Card 2 is isolated from Card 1
    const card2 = await service.ask({
      threadId: thread.id,
      quote: "FTS5",
      question: "这是什么",
    });
    expect(card2.id).not.toBe(card1.id);
    expect(await service.count(thread.id)).toBe(2);
    const secondCallPrompt = String(completeSimple.mock.calls[2]?.[1]?.messages?.[0]?.content ?? "");
    expect(secondCallPrompt).not.toContain("Seatbelt sandbox");

    // Removing cards deletes the companion file when empty
    await service.removeCard(thread.id, card1.id);
    expect(await service.count(thread.id)).toBe(1);
    await service.removeCard(thread.id, card2.id);
    expect(await service.count(thread.id)).toBe(0);
    expect(existsSync(sideFile)).toBe(false);

    // Deleting thread cleans up companion file
    await service.ask({ threadId: thread.id, quote: "temp", question: "q" });
    expect(existsSync(sideFile)).toBe(true);
    deleteSideChatFileForThread(paths, thread);
    expect(existsSync(sideFile)).toBe(false);
  });

  it("refuses to silently fall back to another provider when the requested or active model is unavailable (06)", async () => {
    const paths = makeTempPaths();
    const thread = {
      id: "thr-strict-model",
      piSessionPath: join(paths.sessionsDir, "strict.jsonl"),
    } as unknown as ThreadRecord;

    const completeSimple = vi.fn();
    const service = new SideChatService({
      paths,
      threads: { get: async () => thread } as never,
      configStore: { getConfig: () => ({ activeModel: { provider: "openai", modelId: "gpt-missing" } }) } as never,
      sessionHost: {
        ensureModelRuntime: async () => ({
          getModel: () => undefined,
          getAvailable: async () => [{ id: "claude-3-7", provider: "anthropic" }],
          completeSimple,
        }),
      } as never,
    });

    await expect(
      service.ask({
        threadId: thread.id,
        quote: "test quote",
        question: "explain this",
      }),
    ).rejects.toThrow(/openai\/gpt-missing/);
    expect(completeSimple).not.toHaveBeenCalled();
  });

  it("serializes concurrent asks without losing cards and never resurrects deleted cards or cleared/deleted threads (22)", async () => {
    const paths = makeTempPaths();
    let threadAlive = true;
    const thread = {
      id: "thr-race",
      piSessionPath: join(paths.sessionsDir, "race.jsonl"),
    } as unknown as ThreadRecord;

    let resolveFirst!: (text: string) => void;
    let resolveSecond!: (text: string) => void;
    let callIdx = 0;
    const completeSimple = vi.fn().mockImplementation(async () => {
      callIdx += 1;
      const idx = callIdx;
      const text = await new Promise<string>((resolve) => {
        if (idx === 1) resolveFirst = resolve;
        else if (idx === 2) resolveSecond = resolve;
        else resolve(`ans-${idx}`);
      });
      return { role: "assistant", content: [{ type: "text", text }] };
    });

    const service = new SideChatService({
      paths,
      threads: { get: async () => (threadAlive ? thread : null) } as never,
      configStore: { getConfig: () => ({ activeModel: { provider: "openai", modelId: "gpt-4o" } }) } as never,
      sessionHost: {
        ensureModelRuntime: async () => ({
          getModel: () => ({ id: "gpt-4o", provider: "openai" }),
          getAvailable: async () => [],
          completeSimple,
        }),
      } as never,
    });

    // Two concurrent asks returning out of order -> both cards must persist.
    const p1 = service.ask({ threadId: thread.id, quote: "Q1", question: "ask1" });
    const p2 = service.ask({ threadId: thread.id, quote: "Q2", question: "ask2" });
    await new Promise((r) => setTimeout(r, 10));
    resolveSecond("ans-2");
    await p2;
    resolveFirst("ans-1");
    const c1 = await p1;
    expect((await service.list(thread.id)).map((c) => c.quote).sort()).toEqual(["Q1", "Q2"]);

    // Follow-up in flight while card is removed -> late response must NOT resurrect card.
    let resolveLateCard!: (text: string) => void;
    completeSimple.mockImplementationOnce(async () => ({
      role: "assistant",
      content: [{ type: "text", text: await new Promise<string>((r) => { resolveLateCard = r; }) }],
    }));
    const lateCardAsk = service.ask({ threadId: thread.id, cardId: c1.id, quote: c1.quote, question: "late" });
    await new Promise((r) => setTimeout(r, 10));
    await service.removeCard(thread.id, c1.id);
    resolveLateCard("should-not-resurrect");
    await lateCardAsk;
    expect((await service.list(thread.id)).some((c) => c.id === c1.id)).toBe(false);

    // Ask in flight while thread is cleared -> late response must NOT recreate file.
    let resolveLateClear!: (text: string) => void;
    completeSimple.mockImplementationOnce(async () => ({
      role: "assistant",
      content: [{ type: "text", text: await new Promise<string>((r) => { resolveLateClear = r; }) }],
    }));
    const lateClearAsk = service.ask({ threadId: thread.id, quote: "Q3", question: "ask3" });
    await new Promise((r) => setTimeout(r, 10));
    await service.clear(thread.id);
    resolveLateClear("after-clear");
    await lateClearAsk;
    expect(await service.count(thread.id)).toBe(0);

    // Ask in flight while thread is deleted -> must NOT write file.
    let resolveLateDelete!: (text: string) => void;
    completeSimple.mockImplementationOnce(async () => ({
      role: "assistant",
      content: [{ type: "text", text: await new Promise<string>((r) => { resolveLateDelete = r; }) }],
    }));
    const lateDeleteAsk = service.ask({ threadId: thread.id, quote: "Q4", question: "ask4" });
    await new Promise((r) => setTimeout(r, 10));
    threadAlive = false;
    resolveLateDelete("after-delete");
    await lateDeleteAsk;
    expect(existsSync(join(paths.sessionsDir, "race.side.json"))).toBe(false);
  });
});
