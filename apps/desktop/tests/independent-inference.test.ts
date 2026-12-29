import { describe, expect, it, vi } from "vitest";
import type { Api, AssistantMessage, Model } from "@earendil-works/pi-ai";
import { completeIndependent } from "../src/main/pi/independentInference";

const model = { id: "test", provider: "test" } as Model<Api>;
const reply = { role: "assistant", stopReason: "stop", content: [{ type: "text", text: "pass" }] } as AssistantMessage;
const input = { model, systemPrompt: "Review facts only", text: "evidence" };

describe("isolated single inference", () => {
  it("makes one isolated request with a bounded output, and settles accounting", async () => {
    const completeSimple = vi.fn(async () => reply);
    const settled = vi.fn(async () => undefined);
    await expect(completeIndependent({ completeSimple }, input, settled)).resolves.toBe(reply);
    expect(completeSimple).toHaveBeenCalledTimes(1);
    expect(completeSimple).toHaveBeenCalledWith(model, {
      systemPrompt: input.systemPrompt,
      messages: [{ role: "user", content: input.text, timestamp: expect.any(Number) }],
    }, { signal: expect.any(AbortSignal), maxTokens: 2048 });
    expect(settled).toHaveBeenCalledWith(reply, undefined);
  });

  it("bounds an uncooperative provider and refuses its late result", async () => {
    const completeSimple = vi.fn(() => new Promise<AssistantMessage>(() => undefined));
    const settled = vi.fn(async () => undefined);
    await expect(completeIndependent({ completeSimple }, { ...input, timeoutMs: 5 }, settled)).rejects.toThrow("超时");
    expect(settled).toHaveBeenCalledWith(undefined, expect.any(Error));
  });

  it("does not call the provider when already cancelled", async () => {
    const controller = new AbortController();
    controller.abort(new Error("用户取消"));
    const completeSimple = vi.fn(async () => reply);
    await expect(completeIndependent({ completeSimple }, { ...input, signal: controller.signal })).rejects.toThrow("用户取消");
    expect(completeSimple).not.toHaveBeenCalled();
  });

  it("rejects incomplete or failed responses instead of trusting partial output", async () => {
    for (const stopReason of ["length", "error", "aborted", "toolUse"] as const) {
      const completeSimple = vi.fn(async () => ({ ...reply, stopReason }));
      await expect(completeIndependent({ completeSimple }, input)).rejects.toThrow("没有返回完整结果");
    }
  });

  it("does not return an unaccounted result when accounting fails", async () => {
    await expect(completeIndependent({ completeSimple: async () => reply }, input,
      async () => { throw new Error("记录失败"); })).rejects.toThrow("记录失败");
  });
});
