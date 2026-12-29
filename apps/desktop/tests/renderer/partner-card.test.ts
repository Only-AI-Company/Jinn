import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import type { PartnerConfig } from "@shared/domain";
import { PartnerCard } from "@/pages/partners/PartnerCard";

const partner: PartnerConfig = {
  id: "reviewer",
  name: "Reviewer",
  role: "worker",
  runtime: "acp",
  description: "独立审查",
  model: null,
  promptFile: "partners/reviewer.md",
  allowedTools: null,
  defaultSkills: [],
  defaultCwd: null,
  enabled: true,
};

function render(patch: Partial<Parameters<typeof PartnerCard>[0]> = {}): string {
  return renderToStaticMarkup(createElement(PartnerCard, {
    partner,
    health: undefined,
    onRetryHealth: vi.fn(),
    onEdit: vi.fn(),
    onToggle: vi.fn(),
    onDirectChat: vi.fn(),
    onDelegate: vi.fn(),
    onDelete: vi.fn(),
    ...patch,
  }));
}

describe("伙伴卡片健康状态局部呈现", () => {
  it("健康检查进行中时仍展示伙伴资料，不把卡片替换成全页 loading", () => {
    const markup = render({ healthChecking: true });
    expect(markup).toContain("Reviewer");
    expect(markup).toContain("独立审查");
    expect(markup).toContain("检测中");
    expect(markup).toContain("正在检测，不影响伙伴使用其他功能");
  });

  it("单个伙伴检测失败时在本卡片显示原因和独立重试入口", () => {
    const markup = render({
      health: { ok: false, unknown: true, detail: "健康状态暂不可用" },
      healthError: "检测超时（12 秒）",
    });
    expect(markup).toContain("检测失败：检测超时（12 秒）");
    expect(markup).toContain('aria-label="重新检测 Reviewer 的健康状态"');
  });

  it("伙伴健康时不显示无意义的重试按钮", () => {
    const markup = render({ health: { ok: true, detail: "ACP 可用" } });
    expect(markup).toContain("ACP 可用");
    expect(markup).not.toContain("重新检测 Reviewer 的健康状态");
  });

  it("卡片同时提供「直接对话」与「委派任务」入口，停用伙伴时禁用直接对话", () => {
    const enabledMarkup = render();
    expect(enabledMarkup).toContain("直接对话");
    expect(enabledMarkup).toContain("委派任务");
    const disabledMarkup = render({ partner: { ...partner, enabled: false } });
    expect(disabledMarkup).toMatch(/disabled=""[^>]*>.*直接对话/);
  });

  it("启用中的 ACP 伙伴提供手动「检测连接」按钮，停用后隐藏", () => {
    const enabledMarkup = render({ health: { ok: true, detail: "ACP 命令已安装（未主动连接）" }, onTestConnection: vi.fn() });
    expect(enabledMarkup).toContain('aria-label="测试 Reviewer 的 ACP 连接"');
    expect(enabledMarkup).toContain("检测连接");
    const disabledMarkup = render({ partner: { ...partner, enabled: false }, onTestConnection: vi.fn() });
    expect(disabledMarkup).not.toContain('aria-label="测试 Reviewer 的 ACP 连接"');
  });
});

describe("ChatPage 外部直聊冷启动横幅隔离", () => {
  it("ACP 伙伴单聊不渲染「尚未配置模型密钥」冷启动横幅", async () => {
    vi.stubGlobal("self", globalThis);
    try {
      const { useAppStore } = await import("@/store/useAppStore");
      const { ChatPage } = await import("@/pages/chat/ChatPage");
      useAppStore.setState({
        threads: [
          {
            id: "t-acp",
            title: "新对话",
            partnerId: "agy",
            workspacePath: "/tmp/ws",
            workspacePaths: ["/tmp/ws"],
            goalId: null,
            sessionFile: "",
            createdAt: "2026-12-22T00:00:00.000Z",
            updatedAt: "2026-12-22T00:00:00.000Z",
            lastActiveAt: "2026-12-22T00:00:00.000Z",
          },
        ] as never,
        activeThreadId: "t-acp",
        partners: [
          {
            id: "agy",
            name: "Antigravity",
            role: "worker",
            runtime: "acp",
            description: "ACP",
            model: null,
            promptFile: "partners/agy.md",
            allowedTools: null,
            defaultSkills: [],
            defaultCwd: null,
            enabled: true,
          },
        ] as never,
        models: [],
        messagesByThread: { "t-acp": [] },
        streamingByThread: {},
        historyLoadingByThread: {},
        historyErrorByThread: {},
        draftsByThread: {},
        draftResourcesByThread: {},
        draftReferencesByThread: {},
        config: { activeModel: null } as never,
        workbenchOpen: false,
      });
      const markup = renderToStaticMarkup(createElement(ChatPage));
      expect(markup).not.toContain("尚未配置模型密钥");
    } finally {
      vi.unstubAllGlobals();
    }
  });
});
