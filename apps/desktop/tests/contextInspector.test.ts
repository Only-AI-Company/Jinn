import { describe, expect, it } from "vitest";
import { analyzePayload } from "../src/main/pi/contextInspector";

describe("context inspector payload", () => {
  it("classifies chat completions without retaining raw text", () => {
    const result = analyzePayload({ messages: [{role:"system",content:"private sentinel"},{role:"user",content:"hello"},{role:"tool",content:"result"}],tools:[{name:"test"}] });
    expect(result.categories.map(x=>x.name)).toEqual(["系统提示词","会话内容","工具结果","工具定义"]);
    expect(JSON.stringify(result)).not.toContain("private sentinel");
  });
  it("classifies responses and anthropic tool blocks", () => {
    expect(analyzePayload({input:[{type:"function_call"},{type:"function_call_output"}]}).categories.map(x=>x.name)).toEqual(["工具调用","工具结果"]);
    expect(analyzePayload({messages:[{role:"user",content:[{type:"tool_result",content:"x"}]}]}).categories[0]?.name).toBe("工具结果");
  });
  it("does not invent usage for unknown payloads", () => {
    expect(analyzePayload({unknown:"x"}).categories).toEqual([]);
    expect(analyzePayload(null).usage).toBeUndefined();
  });
});
