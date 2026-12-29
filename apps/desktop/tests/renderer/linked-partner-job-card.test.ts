import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { PartnerConfig, PartnerJobRecord } from "@shared/domain";

const mockStore = vi.hoisted(() => ({
  partners: [] as readonly PartnerConfig[],
  partnerJobs: [] as readonly PartnerJobRecord[],
  resourceViews: {} as Record<string, unknown>,
  staleResourceRefs: {} as Record<string, boolean>,
  resourceErrors: {} as Record<string, string>,
  threads: [] as readonly { readonly id: string; readonly workspacePath: string | null }[],
  activeThreadId: null as string | null,
  resolveResources: vi.fn(),
  focusResource: vi.fn(),
  openResourceRef: vi.fn(),
  revealResourceRef: vi.fn(),
  refreshSidebarCounts: vi.fn(async () => undefined),
  setActiveThread: vi.fn(async () => undefined),
  openJobRuntime: vi.fn(),
}));

vi.mock("@/store/useAppStore", () => ({
  useAppStore: (selector: (s: typeof mockStore) => unknown) => selector(mockStore),
}));

import { LinkedPartnerJobCard } from "@/components/domains/LinkedPartnerJobCard";

const partner: PartnerConfig = {
  id: "claude-dev",
  name: "Forge",
  role: "worker",
  runtime: "acp",
  description: "研发执行",
  model: null,
  promptFile: "partners/claude-dev.md",
  allowedTools: null,
  defaultSkills: [],
  defaultCwd: null,
  enabled: true,
};

const baseJob: PartnerJobRecord = {
  id: "job-abc",
  parentThreadId: "thr-1",
  partnerId: "claude-dev",
  runtime: "acp",
  prompt: "实现持久缓存",
  cwd: "/Users/demo/code/Jinn",
  externalSessionId: null,
  status: "running",
  resultSummary: null,
  artifacts: [],
  tokenUsageJson: null,
  createdAt: "2026-12-23T13:42:39.813Z",
  finishedAt: null,
};

afterEach(() => {
  mockStore.partners = [];
  mockStore.partnerJobs = [];
});

describe("LinkedPartnerJobCard", () => {
  it("活跃作业展示伙伴名、运行状态、已运行时长与停止按钮", () => {
    mockStore.partners = [partner];
    mockStore.partnerJobs = [baseJob];
    const markup = renderToStaticMarkup(createElement(LinkedPartnerJobCard, {
      jobId: "job-abc",
      taskStatus: "running",
      fallbackThreadId: "thr-1",
    }));
    expect(markup).toContain("Forge");
    expect(markup).toContain("执行中");
    expect(markup).toContain("已运行");
    expect(markup).toContain("停止作业");
    expect(markup).toContain("实时进度");
    expect(markup).toContain("查看关联对话");
  });

  it("作业已完成但任务未结项时提示待核验，并可展开返回摘要", () => {
    mockStore.partners = [partner];
    mockStore.partnerJobs = [{
      ...baseJob,
      status: "completed",
      finishedAt: "2026-12-23T13:53:18.286Z",
      resultSummary: "已完成改动并跑通定向测试",
    }];
    const markup = renderToStaticMarkup(createElement(LinkedPartnerJobCard, {
      jobId: "job-abc",
      taskStatus: "pending",
    }));
    expect(markup).toContain("关联伙伴作业已完成");
    expect(markup).toContain("已完成改动并跑通定向测试");
    expect(markup).toContain("执行详情");
    expect(markup).not.toContain("停止作业");
  });

  it("作业不在 store 最近窗口时安全回退为 ResourceChip", () => {
    mockStore.partners = [partner];
    mockStore.partnerJobs = [];
    const markup = renderToStaticMarkup(createElement(LinkedPartnerJobCard, {
      jobId: "job-missing",
      taskStatus: "pending",
    }));
    expect(markup).toContain("job:job-missing");
    expect(markup).not.toContain("linked-partner-job-card");
  });
});
