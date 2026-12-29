import type { ArtifactRecord, PartnerJobStatus, TaskRecord } from "./domain";
import type { ResourceBadge } from "./resourceIpc";
import type { TaskBoardBucket } from "./taskIpc";

/**
 * One spelling for a workbench board column (V2.1 §5.1): the Task LIFECYCLE bucket the host
 * projects per row — never a user-defined flow stage, and never a writable field. `cancelled`
 * sits outside these four and is reached through its own filter.
 */
export const TASK_BOARD_BUCKET_LABELS: Readonly<Record<TaskBoardBucket, string>> = {
  plan: "待规划",
  active: "进行中",
  review: "验收中",
  done: "已完成",
};

/** One spelling for a Task's status, wherever it is shown (library row, chip preview, error text). */
export const TASK_BADGES: Readonly<Record<TaskRecord["status"], ResourceBadge>> = {
  pending: { label: "待开始", tone: "neutral" },
  running: { label: "执行中", tone: "neutral" },
  waiting: { label: "等待中", tone: "warning" },
  blocked: { label: "受阻", tone: "warning" },
  done: { label: "已完成", tone: "success" },
  cancelled: { label: "已取消", tone: "neutral" },
};

export const ARTIFACT_BADGES: Readonly<Record<ArtifactRecord["status"], ResourceBadge>> = {
  produced: { label: "已产出", tone: "neutral" },
  verified: { label: "已验证", tone: "success" },
  superseded: { label: "已被替代", tone: "neutral" },
  missing: { label: "文件缺失", tone: "warning" },
  archived: { label: "已归档", tone: "neutral" },
};

export const ARTIFACT_KIND_LABELS: Readonly<Record<ArtifactRecord["kind"], string>> = {
  file: "文件",
  url: "网址",
  report: "报告",
  code_diff: "代码变更",
  attachment: "附件",
};

export const TASK_STATUS_LABELS: Readonly<Record<TaskRecord["status"], string>> = {
  pending: TASK_BADGES.pending.label,
  running: TASK_BADGES.running.label,
  waiting: TASK_BADGES.waiting.label,
  blocked: TASK_BADGES.blocked.label,
  done: TASK_BADGES.done.label,
  cancelled: TASK_BADGES.cancelled.label,
};

export const PARTNER_JOB_BADGES: Readonly<Record<PartnerJobStatus, ResourceBadge>> = {
  queued: { label: "排队中", tone: "warning" },
  running: { label: "执行中", tone: "accent" },
  completed: { label: "已完成", tone: "success" },
  failed: { label: "执行失败", tone: "danger" },
  cancelled: { label: "已取消", tone: "neutral" },
  needs_user: { label: "需要你确认", tone: "warning" },
};

export const ARTIFACT_STATUS_LABELS: Readonly<Record<ArtifactRecord["status"], string>> = {
  produced: ARTIFACT_BADGES.produced.label,
  verified: ARTIFACT_BADGES.verified.label,
  superseded: ARTIFACT_BADGES.superseded.label,
  missing: ARTIFACT_BADGES.missing.label,
  archived: ARTIFACT_BADGES.archived.label,
};
