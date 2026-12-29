import { describe, expect, it } from "vitest";
import { describeProbeFailure } from "@/pages/partners/probeFailure";

describe("ACP 探测错误的可操作诊断", () => {
  it("通用 operation not permitted 不武断归因于钥匙串", () => {
    const failure = describeProbeFailure("[auth_required] Failed to load stored token from keyring: fork/exec /usr/bin/security: operation not permitted");
    expect(failure.title).toBe("代理尚未认证");
    expect(failure.command).toBe("login");
  });

  it("多个认证方式或 terminal 登录方式给出准确的手动处理指引", () => {
    const failure = describeProbeFailure("[auth_method_unavailable] 代理公布了多个 ACP Agent 认证方式");
    expect(failure.title).toBe("需要先完成代理登录");
    expect(failure.summary).toContain("不会猜测多个登录选项");
    expect(failure.command).toBe("login");
  });

  it("普通未认证错误仍提供登录指引", () => {
    expect(describeProbeFailure("[auth_required] Authentication required").command).toBe("login");
  });
  it("明确的钥匙串拒绝诊断才归因于凭证访问", () => {
    const failure = describeProbeFailure("Keychain access denied: permission was denied by macOS");
    expect(failure.title).toBe("凭证访问受沙箱限制");
    expect(failure.command).toBeNull();
  });

  it("缺少可执行文件时提供安装指引", () => {
    expect(describeProbeFailure("[missing_binary] not found").command).toBe("install");
  });

  it("未知错误保留原始诊断入口", () => {
    expect(describeProbeFailure("ACP connection closed").title).toBe("代理连接失败");
  });
});
