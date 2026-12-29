import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { PartnerConfig, PartnerJobRecord } from "@shared/domain";

const mockStore = vi.hoisted(() => ({
  viewingJobId: null as string | null,
  partners: [] as readonly PartnerConfig[],
  partnerJobs: [] as readonly PartnerJobRecord[],
  closeJobRuntime: vi.fn(),
  refreshSidebarCounts: vi.fn(async () => undefined),
  setActiveThread: vi.fn(async () => undefined),
}));

vi.mock("@/store/useAppStore", () => ({
  useAppStore: (selector: (s: typeof mockStore) => unknown) => selector(mockStore),
}));

import { JobRuntimeDrawer } from "@/components/domains/JobRuntimeDrawer";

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

const activeJob: PartnerJobRecord = {
  id: "job-live-1",
  parentThreadId: "thr-1",
  partnerId: "claude-dev",
  runtime: "acp",
  prompt: "实现实时进度抽屉",
  cwd: "/Users/demo/code/Jinn",
  externalSessionId: null,
  status: "running",
  resultSummary: null,
  artifacts: [],
  tokenUsageJson: null,
  createdAt: "2026-12-24T00:00:00.000Z",
  finishedAt: null,
};

afterEach(() => {
  mockStore.viewingJobId = null;
  mockStore.partners = [];
  mockStore.partnerJobs = [];
});

describe("JobRuntimeDrawer", () => {
  it("viewingJobId 为空时不渲染抽屉", () => {
    const markup = renderToStaticMarkup(createElement(JobRuntimeDrawer));
    expect(markup).toBe("");
  });

  it("活跃作业展示伙伴信息、等待实时输出占位与停止按钮", () => {
    mockStore.viewingJobId = activeJob.id;
    mockStore.partners = [partner];
    mockStore.partnerJobs = [activeJob];
    const markup = renderToStaticMarkup(createElement(JobRuntimeDrawer));
    expect(markup).toContain("Forge");
    expect(markup).toContain("job-live-1");
    expect(markup).toContain("执行中");
    expect(markup).toContain("停止");
    expect(markup).toContain("正在等待伙伴输出实时步骤或文本");
  });

  it("历史已完成作业回退展示 resultSummary 并隐藏停止按钮", () => {
    mockStore.viewingJobId = "job-done-1";
    mockStore.partners = [partner];
    mockStore.partnerJobs = [{
      ...activeJob,
      id: "job-done-1",
      status: "completed",
      finishedAt: "2026-12-24T00:02:00.000Z",
      resultSummary: "已完成改动并跑通定向测试",
    }];
    const markup = renderToStaticMarkup(createElement(JobRuntimeDrawer));
    expect(markup).toContain("返回摘要");
    expect(markup).toContain("已完成改动并跑通定向测试");
    expect(markup).not.toContain(">停止<");
  });

  it("既无实时输出也无摘要的已结束作业给出诚实空态", () => {
    mockStore.viewingJobId = "job-empty-1";
    mockStore.partners = [partner];
    mockStore.partnerJobs = [{
      ...activeJob,
      id: "job-empty-1",
      status: "completed",
      finishedAt: "2026-12-24T00:02:00.000Z",
      resultSummary: null,
    }];
    const markup = renderToStaticMarkup(createElement(JobRuntimeDrawer));
    expect(markup).toContain("本次运行未保留实时步骤与输出尾段");
  });
});
