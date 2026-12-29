import { describe, expect, it } from "vitest";
import { describeTurnFailure } from "@/lib/failureText";

describe("A failed turn is named by its cause, not by the service's wording", () => {
  it.each([
    ["upstream request timed out after 60000ms", "模型服务响应超时", true],
    ["fetch failed: TypeError: fetch failed", "连接模型服务失败", true],
    ["Request failed with status 503 Service Unavailable", "连接模型服务失败", true],
    ["Request failed with status 429 Too Many Requests", "模型服务限流，或额度不足", true],
    ["Request failed with status 401 Unauthorized", "模型服务拒绝了这次请求", false],
    ["尚未选择模型。你的输入已保留。", "还没有选择模型", false],
    ["prompt is too long: 210000 tokens > 200000 maximum context length", "内容超出了这个模型一次能读的长度", false],
    ["Something odd happened in the engine", "模型调用失败", false],
  ])("%s", (rawError, title, retryable) => {
    const failure = describeTurnFailure(rawError);
    expect(failure.title).toBe(title);
    expect(failure.retryable).toBe(retryable);
    // The raw wording stays available as the detail, and the advice says what to do.
    expect(failure.detail).toBe(rawError);
    expect(failure.advice.length).toBeGreaterThan(0);
  });

  it("keeps a long raw error readable and reports nothing when nothing was reported", () => {
    expect(describeTurnFailure(`x`.repeat(400)).detail).toHaveLength(241);
    expect(describeTurnFailure(undefined)).toMatchObject({ detail: undefined, title: "模型调用失败" });
    expect(describeTurnFailure("   ").detail).toBeUndefined();
  });
});
