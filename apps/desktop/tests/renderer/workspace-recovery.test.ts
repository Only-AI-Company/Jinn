import { describe, expect, it } from "vitest";
import type { ChatToolStep } from "@shared/chatStream";
import { hasWorkspacePermissionDenial } from "@/lib/workspaceRecovery";

const step = (partial: Partial<ChatToolStep>): ChatToolStep => ({
  id: "s1",
  toolName: "write",
  status: "error",
  summary: "",
  ...partial,
});

describe("hasWorkspacePermissionDenial", () => {
  it("returns true for outside-workspace and unbound-directory denials", () => {
    expect(hasWorkspacePermissionDenial([step({ summary: "write 失败：路径在授权工作目录之外" })])).toBe(true);
    expect(hasWorkspacePermissionDenial([step({ summary: "bash 失败：系统沙箱拒绝访问「/tmp/out」：它在实际文件写入授权范围（授权工作目录之外）中未获授权" })])).toBe(true);
    expect(hasWorkspacePermissionDenial([step({ outputPreview: "当前对话尚未绑定本地工作目录" })])).toBe(true);
  });

  it("returns false for protected system/credential denials or non-error steps", () => {
    expect(hasWorkspacePermissionDenial([step({ summary: "write 失败：已阻止写入受保护的系统目录或配置文件" })])).toBe(false);
    expect(hasWorkspacePermissionDenial([step({ summary: "read 失败：敏感凭据受密钥隔离红线保护" })])).toBe(false);
    expect(hasWorkspacePermissionDenial([step({ summary: "bash 失败：系统沙箱拒绝读取；原因未知" })])).toBe(false);
    expect(hasWorkspacePermissionDenial([step({ summary: "bash 失败：系统沙箱拒绝写入受保护目录" })])).toBe(false);
    expect(hasWorkspacePermissionDenial([step({ summary: "bash 失败：钥匙串不可访问，授权工作目录之外" })])).toBe(false);
    expect(hasWorkspacePermissionDenial([step({ status: "done", summary: "授权工作目录之外" })])).toBe(false);
    expect(hasWorkspacePermissionDenial([])).toBe(false);
  });
});
