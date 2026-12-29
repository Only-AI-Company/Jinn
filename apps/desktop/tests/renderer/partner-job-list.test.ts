import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import type { PartnerJobRecord } from "@shared/domain";
import { PartnerJobList } from "@/pages/partners/PartnerJobList";

const job: PartnerJobRecord = {
  id: "job-1",
  parentThreadId: "thread-1",
  partnerId: "worker-1",
  runtime: "pi-session",
  prompt: "完成指定工作并报告摘要",
  cwd: "/tmp/project",
  externalSessionId: null,
  status: "queued",
  resultSummary: null,
  artifacts: [],
  tokenUsageJson: null,
  createdAt: "2026-12-23T00:00:00.000Z",
  finishedAt: null,
};

describe("伙伴委派记录", () => {
  it("摘要可见，排队任务可请求取消", () => {
    const markup = renderToStaticMarkup(createElement(PartnerJobList, {
      jobs: [job],
      artifactsByJob: {},
      onCancelJob: vi.fn(),
    }));
    expect(markup).toContain("完成指定工作并报告摘要");
    expect(markup).toContain("取消排队");
    expect(markup).not.toContain("已显示 1 条");
  });

  it("展开后显示近期范围而不伪装全局总数", () => {
    const jobs = Array.from({ length: 10 }, (_, index) => ({ ...job, id: `job-${index}` }));
    const markup = renderToStaticMarkup(createElement(PartnerJobList, {
      jobs,
      artifactsByJob: {},
      expanded: true,
      onShowMore: vi.fn(),
      onCancelJob: vi.fn(),
    }));
    expect(markup).toContain("最近 10 条中显示 10 条");
    expect(markup).toContain("job-9");
  });

  it("显示伙伴返回的结果摘要", () => {
    const markup = renderToStaticMarkup(createElement(PartnerJobList, {
      jobs: [{ ...job, status: "completed", resultSummary: "已生成缓存文件并通过定向验证" }],
      artifactsByJob: {},
      onCancelJob: vi.fn(),
    }));
    expect(markup).toContain("已生成缓存文件并通过定向验证");
  });
});
