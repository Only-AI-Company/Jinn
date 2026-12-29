import type { ActionProposalRecord, TaskRecord } from "@shared/domain";
import type { InboxSourceFreshness } from "@shared/hostBridge";
import { approvalLine } from "@shared/approvalSubject";
import { PROPOSAL_OPEN } from "@shared/proposalStatus";
import { staticToolLabel } from "@shared/toolLabels";
import { PROPOSAL_EXECUTED_WINDOW_MS } from "../safety/proposalService";
import type { InboxService } from "../domain/inboxService";
import type { JinnRepositories } from "../storage/repositories";

/**
 * What a run that serves a goal is told before it starts, from what the host holds: the steps that
 * wait for the person or were refused, and the tasks that have been stuck. Until 2026-12-26 a run
 * in a conversation of its own knew none of it — it offered a refused step again, or went on
 * "pushing" around a task that had been blocked for days and reported progress.
 *
 * It is a hint, not state: every line says so, and the run reads the truth with its tools.
 */

/** How long a blocked task with nothing changed on it counts as stuck. */
export const STUCK_TASK_AFTER_MS = 24 * 60 * 60 * 1000;
/** Lines at most for each kind of thing; the rest is counted, so the block stays short. */
const LINES_EACH = 3;
const NOTE_MAX_CHARS = 120;

export interface GoalHandoffFacts {
  readonly proposals: readonly ActionProposalRecord[];
  readonly blockedTasks: readonly TaskRecord[];
  /** How each inbox source's data stands; absent when the host has no inbox to ask. */
  readonly sources?: readonly InboxSourceFreshness[];
  readonly unhealthyExtensions?: readonly { readonly name: string; readonly reason: string }[];
  readonly now: Date;
}

/** One step as its card says it: what it is and what it lands on, not the call's name and arguments. */
function stepOf(proposal: ActionProposalRecord): string {
  return approvalLine({ toolName: proposal.toolName, payloadJson: proposal.payloadJson }, staticToolLabel(proposal.toolName));
}

/** The moment in the person's clock; today's moments carry no date. A time that cannot be read says so. */
function moment(iso: string | null | undefined, now: Date): string {
  const time = iso ? Date.parse(iso) : Number.NaN;
  if (Number.isNaN(time)) return "此前";
  const sameDay = new Date(time).toDateString() === now.toDateString();
  return new Intl.DateTimeFormat(
    "zh-CN",
    sameDay ? { hour: "2-digit", minute: "2-digit" } : { month: "numeric", day: "numeric", hour: "2-digit", minute: "2-digit" },
  ).format(new Date(time));
}

function oneLine(text: string | null | undefined): string {
  const flat = (text ?? "").replace(/\s+/gu, " ").trim();
  return flat.length > NOTE_MAX_CHARS ? `${flat.slice(0, NOTE_MAX_CHARS - 1)}…` : flat;
}

/**
 * The lines of the block, or none when there is nothing the run should know. Read by the model as
 * much as by the person, so it names the one who decides instead of saying "you".
 */
export function goalHandoffLines(facts: GoalHandoffFacts): readonly string[] {
  const lines: string[] = [];
  const windowStart = facts.now.getTime() - PROPOSAL_EXECUTED_WINDOW_MS;
  const recent = facts.proposals.filter((proposal) => (Date.parse(proposal.createdAt) || 0) >= windowStart);
  const groups: ReadonlyArray<readonly [readonly ActionProposalRecord[], (proposal: ActionProposalRecord) => string]> = [
    [
      recent.filter((proposal) => PROPOSAL_OPEN.has(proposal.status)),
      (proposal) => `等本人决定，不要再发起同样的调用：${stepOf(proposal)}（${moment(proposal.createdAt, facts.now)} 交出，{{proposal:${proposal.id}}}）`,
    ],
    [
      recent.filter((proposal) => proposal.status === "denied"),
      (proposal) =>
        `被本人拒绝，要再做就先改：${stepOf(proposal)}（${
          proposal.note ? `本人的话：「${oneLine(proposal.note)}」，` : ""
        }{{proposal:${proposal.id}}}）`,
    ],
    [
      recent.filter((proposal) => proposal.status === "executed"),
      (proposal) => `本人已批准并执行，不必再做：${stepOf(proposal)}（${moment(proposal.executedAt, facts.now)}）`,
    ],
  ];
  for (const [group, say] of groups) {
    for (const proposal of group.slice(-LINES_EACH)) lines.push(`- ${say(proposal)}`);
    if (group.length > LINES_EACH) lines.push(`- 另有 ${group.length - LINES_EACH} 步同类的事，没有一一列出`);
  }

  const stuck = facts.blockedTasks.filter(
    (task) =>
      task.status === "blocked" &&
      facts.now.getTime() - (Date.parse(task.updatedAt) || facts.now.getTime()) >= STUCK_TASK_AFTER_MS,
  );
  for (const task of stuck.slice(0, LINES_EACH)) {
    const reason = task.blockedReason ? `，原因：${oneLine(task.blockedReason)}` : "";
    lines.push(`- 卡住超过一天的任务：「${oneLine(task.title)}」（{{task:${task.id}}}${reason}；自 ${moment(task.updatedAt, facts.now)} 没有变化）`);
  }
  if (stuck.length > LINES_EACH) lines.push(`- 另有 ${stuck.length - LINES_EACH} 个任务同样卡着`);

  // An inbox that stopped filling in is not an inbox with nothing new: the run must not report it so.
  const stalled = (facts.sources ?? []).filter((source) => source.stalled);
  for (const source of stalled.slice(0, LINES_EACH)) {
    const said = (source.note ?? "没有在同步").replace(/[。.]$/u, "");
    const last = source.lastSyncedAt ? `；最后一次同步成功是 ${moment(source.lastSyncedAt, facts.now)}` : "";
    lines.push(`- 收件箱来源「${oneLine(source.name)}」的数据不是最新的：${said}${last}`);
  }
  if (stalled.length > LINES_EACH) lines.push(`- 另有 ${stalled.length - LINES_EACH} 个来源同样没有在同步`);
  for (const extension of (facts.unhealthyExtensions ?? []).slice(0, 3)) {
    lines.push(`- 工具包「${oneLine(extension.name)}」当前不可用：${oneLine(extension.reason)}；不要反复搜索该来源，先选仍可用的路径或说明阻塞`);
  }
  return lines;
}

/** The whole block, to append to the run's message; empty when there is nothing to say. */
export function goalHandoffBlock(facts: GoalHandoffFacts): string {
  const lines = goalHandoffLines(facts);
  if (lines.length === 0) return "";
  const stamp = new Intl.DateTimeFormat("zh-CN", { month: "numeric", day: "numeric", hour: "2-digit", minute: "2-digit" }).format(facts.now);
  return `这个目标里等本人的事、卡住的任务、不再更新的数据（宿主的记录，截至 ${stamp}；只是线索，以现在读到的为准）：\n${lines.join("\n")}`;
}

/** Reads what the host holds for one goal and writes its block; a run starts all the same when it cannot be read. */
export async function goalHandoffFor(
  repos: JinnRepositories,
  goalId: string,
  now = new Date(),
  inbox?: Pick<InboxService, "freshness">,
  unhealthyExtensions?: readonly { readonly name: string; readonly reason: string }[],
): Promise<string> {
  try {
    const since = new Date(now.getTime() - PROPOSAL_EXECUTED_WINDOW_MS).toISOString();
    const [proposals, tasks, sources] = await Promise.all([
      repos.proposals.listByGoalSince(goalId, since),
      repos.listContextTasks({ goalId, openOnly: true, limit: 50 }),
      inbox ? inbox.freshness(now).then((held) => held.sources) : Promise.resolve(undefined),
    ]);
    return goalHandoffBlock({
      proposals,
      blockedTasks: tasks.filter((task) => task.status === "blocked"),
      ...(sources ? { sources } : {}),
      ...(unhealthyExtensions ? { unhealthyExtensions } : {}),
      now,
    });
  } catch (error) {
    console.warn(`[Jinn Rhythm] could not read what waits for the person on goal ${goalId}: ${String(error)}`);
    return "";
  }
}
