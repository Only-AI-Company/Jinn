import {
  formatGoalProgressSummaryLine,
  type GoalProgressSpec,
  type HostGoalContextView,
  type HostGoalWorkingState,
} from "../../host-sdk/src/index";

/**
 * Goal prompt-context formatting, split out of the Task workbench tool registration: the section
 * the host contributes before every turn on a goal-bound conversation. Pure day-math and rendering
 * only — no host bridge, no I/O — so the wording a model relies on is testable in isolation.
 */

/** The deadline fields the countdown line and the sprint checks need, in UTC day math. */
interface GoalDeadlineWindow {
  readonly deadlineDay: string;
  /** UTC midnight of the deadline day. */
  readonly startMs: number;
  /** Last millisecond of the deadline day — the window a sprint signal can still land in. */
  readonly endMs: number;
}

/** Accepts `YYYY-MM-DD` and `YYYY-MM-DD[T…]` (the time part must itself parse); null otherwise. */
function parseDeadlineWindow(deadline: string): GoalDeadlineWindow | null {
  const deadlineDay = /^(\d{4}-\d{2}-\d{2})(?:T.+)?$/.exec(deadline)?.[1];
  if (!deadlineDay) return null;
  const startMs = Date.parse(`${deadlineDay}T00:00:00.000Z`);
  const validIsoTimestamp = deadline.includes("T") && Number.isFinite(Date.parse(deadline));
  const valid =
    Number.isFinite(startMs) &&
    new Date(startMs).toISOString().slice(0, 10) === deadlineDay &&
    (!deadline.includes("T") || validIsoTimestamp);
  return valid ? { deadlineDay, startMs, endMs: startMs + 86_400_000 - 1 } : null;
}

/** True when the measurable spec — or the open-task fallback without a spec — still has ground to cover. */
function isGoalMeasurableIncomplete(spec: GoalProgressSpec | undefined, openTaskCount: number): boolean {
  if (!spec) return openTaskCount > 0;
  if (spec.kind === "currency" || spec.kind === "number") {
    return spec.direction === "decrease" ? spec.current > spec.target : spec.current < spec.target;
  }
  if (spec.kind === "duration") return spec.currentMinutes < spec.targetMinutes;
  if (spec.kind === "tasks") return openTaskCount > 0;
  return false;
}

/**
 * True when no lane still owned by the agent can signal inside the deadline window: every remaining
 * lane waits on the person/external world, or signals past the deadline. `date` specs have no
 * measurable fill and are judged by this window alone.
 */
function hasDeadlineSprintGap(working: HostGoalWorkingState, deadlineEndMs: number): boolean {
  const remainingLanes = working.lanes.filter((lane) => lane.status !== "deferred" && lane.status !== "falsified");
  return remainingLanes.every((lane) => {
    if (lane.status === "waiting_owner" || lane.status === "waiting_external") return true;
    if (lane.status !== "active" || !lane.expectedTimeToSignal) return false;
    const expectedTime = Date.parse(lane.expectedTimeToSignal);
    return Number.isFinite(expectedTime) && expectedTime > deadlineEndMs;
  });
}

/** The working-state block: live lanes, deferred and falsified lanes, blockers, then run outcome. */
function formatWorkingStateLines(
  working: HostGoalWorkingState | null | undefined,
  validDeadlineEnd: number | null,
): string[] {
  if (!working || (working.lanes.length === 0 && working.blockers.length === 0)) {
    return [
      "- 工作态初始化：当前尚无持久工作泳道；先核对已有笔记/资产/产物确定最高杠杆路径，本轮结束前用 goal_manage(action='update_state') 写入泳道、预计见效时间与下一具体承诺。",
    ];
  }
  const lines: string[] = [];
  for (const lane of working.lanes
    .filter((item) => item.status === "active" || item.status === "waiting_owner" || item.status === "waiting_external")
    .slice(0, 8)) {
    const expectedTime = lane.expectedTimeToSignal ? Date.parse(lane.expectedTimeToSignal) : Number.NaN;
    const pastDeadline =
      lane.status === "active" && Number.isFinite(expectedTime) && validDeadlineEnd !== null && expectedTime > validDeadlineEnd;
    lines.push(
      `- 工作泳道 [${lane.id}] ${lane.title}（${lane.status}）：${lane.hypothesis}${lane.expectedTimeToSignal ? `；信号时间：${lane.expectedTimeToSignal}` : ""}${pastDeadline ? "（⚠️ 预计信号晚于目标截止日，应转为 deferred 并释放冲刺名额）" : ""}${lane.nextCommit ? `；下一步：${lane.nextCommit}` : ""}`,
    );
  }
  for (const lane of working.lanes.filter((item) => item.status === "deferred").slice(0, 8)) {
    lines.push(
      `- 延后泳道 [${lane.id}] ${lane.title}（非当前截止期冲刺）：${lane.hypothesis}${lane.expectedTimeToSignal ? `；信号时间：${lane.expectedTimeToSignal}` : ""}${lane.nextCommit ? `；下一步：${lane.nextCommit}` : ""}`,
    );
  }
  for (const lane of working.lanes.filter((item) => item.status === "falsified").slice(0, 8)) {
    lines.push(`- 已证伪泳道 [${lane.id}] ${lane.title}：${lane.falsifiedReason || lane.hypothesis}（不要重复此路径）`);
  }
  for (const blocker of working.blockers.slice(0, 8)) {
    lines.push(`- ${blocker.severity === "hard_stop" ? "硬阻塞" : "受限项"} [${blocker.id}] ${blocker.summary}；本人解锁动作：${blocker.ownerAction}`);
  }
  if (working.lastRunOutcome) lines.push(`- 上次运行：${working.lastRunOutcome.verdict}；${working.lastRunOutcome.summary}`);
  if (working.consecutiveNoProgressRuns >= 1) {
    lines.push(
      `- 注意：连续 ${working.consecutiveNoProgressRuns} 次运行未产生可核查进展，避免重复只读调查，优先采取已授权的实质行动或登记具体阻塞。`,
    );
  }
  return lines;
}

/** Formats the active goal charter & measurable progress into a concise prompt section. */
export function formatGoalContextSection(ctx: HostGoalContextView | null, now = new Date()): string {
  if (!ctx) return "";
  const { goal, pendingInbox = [] } = ctx;
  const lines: string[] = [
    `## 当前对话所属目标（长期方向与边界；具体步骤与执行走 Task）`,
    `- 默认执行方法：必须先加载并遵循 Jinn 原生 Skill「jinn-goal-execution」，以目标结果为中心持续探索、采取已授权行动、验证实际效果并记录可续接进展；不能只分析、规划或汇报。`,
    `- 专业方法：按当前工作领域加载相关 Skill；软件工程任务可组合 Superpowers 的 TDD、系统化调试、子代理执行与独立审查方法，非编码目标不得套用编码流程。`,
    `- 目标：${goal.title}（${goal.id}）`,
    `- 目标状态：${goal.status}`,
    ...(goal.progress ? [`- 量化进度：${formatGoalProgressSummaryLine(goal.progress)}`] : []),
    `- 定义来源（最后实际写入者，不代表用户授权）：${(["title", "objective", "successCriteria", "boundaries", "progress"] as const)
      .map((key) => key + "=" + (goal.definitionSources?.[key] ?? "unknown"))
      .join("、")}。Agent 写入或未知来源的长期限制不能被当作 Owner 裁定；当前明确用户要求和已确认规则优先。任务进展也不构成授权。`,
    ...(goal.objective.trim() ? [`- 要达成：${goal.objective.trim()}`] : []),
    ...(goal.successCriteria.trim() ? [`- 补充标准：${goal.successCriteria.trim()}`] : []),
    ...(goal.boundaries.trim() ? [`- 边界：${goal.boundaries.trim()}`] : []),
    ...(goal.workspacePath ? [`- 工作目录：${goal.workspacePath}`] : []),
  ];
  const deadlineWindow = goal.progress?.deadline ? parseDeadlineWindow(goal.progress.deadline) : null;
  if (deadlineWindow) {
    const today = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate());
    const daysRemaining = Math.floor((deadlineWindow.startMs - today) / 86_400_000);
    lines.push(
      `- ${daysRemaining >= 0 ? `剩余 ${daysRemaining} 天（截止 ${deadlineWindow.deadlineDay}）` : `已超过截止日 ${Math.abs(daysRemaining)} 天（截止 ${deadlineWindow.deadlineDay}）`}`,
    );
    const measurableIncomplete = isGoalMeasurableIncomplete(goal.progress?.spec, ctx.openTasks?.length ?? 0);
    if (daysRemaining <= 3 && measurableIncomplete) {
      lines.push(
        `- 截止期紧迫：距截止仅剩 ${Math.max(0, daysRemaining)} 天且目标尚未达标。本轮必须优先推进能在剩余时间内产出真实可核查结果的最短闭环路径（直接构建可交付/可上线实体，或提交可一键批准的对外提案）；周期长于剩余窗口的路径不要占满本轮，更不要仅做内部台账或只读调研。`,
      );
    }
    if (
      daysRemaining <= 3 &&
      measurableIncomplete &&
      goal.workingState &&
      hasDeadlineSprintGap(goal.workingState, deadlineWindow.endMs)
    ) {
      lines.push(
        "- 冲刺空窗提醒：当前截止期内无正在推进的自主 active 泳道（其余均为等待外部/本人或延后）。若仍有授权可自主构建的备选路径、可立即提交的对外提案或可修复的阻塞，请在剩余窗口内主动开辟并落地；若所有可行路径均真正卡在本人，请只保留极简决策清单，不要用内部复盘文档充当进展。",
      );
    }
  }
  lines.push(...formatWorkingStateLines(goal.workingState, deadlineWindow?.endMs ?? null));
  if (goal.assets && goal.assets.length > 0) {
    lines.push("", `### 目标关联资产（共 ${goal.assets.length} 项）`);
    for (const asset of goal.assets.slice(0, 12)) {
      lines.push(`- [${asset.kind}] ${asset.label}：${asset.target}`);
    }
  }
  if (pendingInbox.length > 0) {
    lines.push("", `### 关联未读收件箱（共 ${pendingInbox.length} 条）`);
    for (const item of pendingInbox) {
      lines.push(`- [${item.id}] ${item.title}`);
    }
  }
  return lines.join("\n");
}
