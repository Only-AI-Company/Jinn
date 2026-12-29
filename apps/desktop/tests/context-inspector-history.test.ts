import { describe, expect, it } from "vitest";
import { ContextSummaryService } from "../src/main/pi/contextSummary";

/**
 * A turn of many steps makes many model requests, and the inspector kept only the last of them:
 * a run that wanted to say what each step was sent, and what it used, could not. While debug
 * capture is on, every request of the turn is kept — bounded, redacted, in memory only.
 */
function fakePi(handlers: Map<string, (event: unknown, ctx?: unknown) => unknown>): unknown {
  return {
    on: (name: string, fn: (event: unknown, ctx?: unknown) => unknown) => handlers.set(name, fn),
    getAllTools: () => [{ name: "read", exposure: "direct" }],
    getActiveTools: () => ["read"],
    getThinkingLevel: () => "low",
  };
}

function request(step: number): { readonly payload: Record<string, unknown>; readonly ctx: unknown } {
  return {
    payload: { model: "glm-5.3-flash", messages: [{ role: "user", content: `step ${step}` }] },
    ctx: { model: { id: "glm-5.3-flash", contextWindow: 128000 } },
  };
}

describe("model requests kept while debug capture is on", () => {
  it("keep every request of the turn, oldest first, each with what it used and what came back", () => {
    const handlers = new Map<string, (event: unknown, ctx?: unknown) => unknown>();
    const service = new ContextSummaryService({ isDebugEnabled: () => true });
    service.requestExtension("thr-1")(fakePi(handlers) as never);

    handlers.get("before_agent_start")?.({ systemPromptOptions: { sections: { memory: "记忆" } } });
    handlers.get("before_provider_request")?.(request(1).payload, request(1).ctx);
    handlers.get("message_end")?.({
      message: { role: "assistant", stopReason: "toolUse", content: [{ type: "toolCall", name: "read", arguments: { path: "a" } }], usage: { input: 20000, output: 100, cacheRead: 0, cacheWrite: 0 } },
    });
    handlers.get("before_provider_request")?.(request(2).payload, request(2).ctx);
    handlers.get("message_end")?.({
      message: { role: "assistant", stopReason: "stop", content: [{ type: "text", text: "done" }], usage: { input: 500, output: 20, cacheRead: 19500, cacheWrite: 0 } },
    });
    // A request still open (or one that ended without an assistant message) is a request too.
    handlers.get("before_provider_request")?.(request(3).payload, request(3).ctx);

    const history = service.get("thr-1")?.history ?? [];
    expect(history.map((entry) => entry.debug?.executionResult?.stopReason ?? null)).toEqual(["toolUse", "stop", null]);
    expect(history[0]?.usage).toEqual({ input: 20000, output: 100, cacheRead: 0, cacheWrite: 0 });
    expect(history[1]?.usage).toEqual({ input: 500, output: 20, cacheRead: 19500, cacheWrite: 0 });
    expect(history[0]?.debug?.executionResult?.toolCalls?.[0]?.name).toBe("read");
    // The one `request` is the last of them, as before.
    expect(service.get("thr-1")?.request).toBe(history.at(-1));
  });

  it("start again at each turn, and are not kept at all when debug capture is off", () => {
    const letDebug = { on: true };
    const handlers = new Map<string, (event: unknown, ctx?: unknown) => unknown>();
    const service = new ContextSummaryService({ isDebugEnabled: () => letDebug.on });
    service.requestExtension("thr-2")(fakePi(handlers) as never);

    handlers.get("before_provider_request")?.(request(1).payload, request(1).ctx);
    handlers.get("before_agent_start")?.({});
    handlers.get("before_provider_request")?.(request(2).payload, request(2).ctx);
    expect(service.get("thr-2")?.history?.length).toBe(1);

    letDebug.on = false;
    handlers.get("before_provider_request")?.(request(3).payload, request(3).ctx);
    expect(service.get("thr-2")?.history).toBeUndefined();
    expect(service.get("thr-2")?.request?.debug).toBeUndefined();
  });

  it("go with the thread", () => {
    const handlers = new Map<string, (event: unknown, ctx?: unknown) => unknown>();
    const service = new ContextSummaryService({ isDebugEnabled: () => true });
    service.requestExtension("thr-3")(fakePi(handlers) as never);
    handlers.get("before_provider_request")?.(request(1).payload, request(1).ctx);
    expect(service.get("thr-3")?.history?.length).toBe(1);
    service.drop("thr-3");
    expect(service.get("thr-3")).toBeNull();
  });
});
