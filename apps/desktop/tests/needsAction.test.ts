import { describe, expect, it } from "vitest";
import { classifyPromisedButNotDone } from "../src/main/pi/needsAction";

/**
 * 防空转分类的纯函数合同：命中「第一人称承诺行动」；给用户的建议、知识问答、状态描述绝不误伤。
 */
describe("classifyPromisedButNotDone", () => {
  it("命中第一人称承诺行动的回复", () => {
    expect(classifyPromisedButNotDone("我马上开始执行这个任务。")).toBe(true);
    expect(classifyPromisedButNotDone("我现在就去读取配置文件。")).toBe(true);
    expect(classifyPromisedButNotDone("接下来我会先检查登录模块。")).toBe(true);
    expect(classifyPromisedButNotDone("我先查看一下配置。")).toBe(true);
    expect(classifyPromisedButNotDone("我再检查一下权限设置。")).toBe(true);
    expect(classifyPromisedButNotDone("Let me check the config first.")).toBe(true);
    expect(classifyPromisedButNotDone("I will now run the test suite.")).toBe(true);
  });

  it("给用户的建议、知识问答与状态描述不误触发", () => {
    // 审查发现的误伤样例：无主语的祈使句是给用户的建议，不是模型自己要动手。
    expect(classifyPromisedButNotDone("建议你先检查一下，确认权限。")).toBe(false);
    expect(classifyPromisedButNotDone("可以先运行一下测试看看结果。")).toBe(false);
    expect(classifyPromisedButNotDone("这个函数返回输入值的平方；它是纯函数。")).toBe(false);
    expect(classifyPromisedButNotDone("系统正在运行中，一切正常。")).toBe(false);
    expect(classifyPromisedButNotDone("")).toBe(false);
  });
});
