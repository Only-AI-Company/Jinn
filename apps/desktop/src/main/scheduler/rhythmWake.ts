import type { GoalRecord, RhythmRecord, RunTelemetryRecord } from "@shared/domain";
import type { PiSessionHost } from "../pi/sessionHost";
import type { InboxService } from "../domain/inboxService";
import type { JinnPaths } from "../storage/paths";
import type { JinnRepositories } from "../storage/repositories";
import type { GoalService } from "../domain/goalService";
import type { PartnerManager } from "../partners/partnerManager";
import type { ExtensionManager } from "../pi/extensionManager";
import { classifyGoalRunOutcome, compactText, settleGoalRunOutcome } from "./goalRunOutcome";
import { goalHandoffFor } from "./goalHandoff";
import { resolveRhythmThread, resolveSessionMode } from "./rhythmThreadRouting";
import {
  RhythmRunError,
  type RhythmExecutor,
  type RhythmRunResult,
} from "./rhythmScheduler";

/** The wall-clock ceiling a rhythm opted into, in ms; absent when it did not configure one (S1). */
export function resolveRhythmTimeoutMs(rhythm: { readonly timeoutMinutes?: number | null }): number | undefined {
  return typeof rhythm.timeoutMinutes === "number" && Number.isFinite(rhythm.timeoutMinutes) && rhythm.timeoutMinutes > 0
    ? rhythm.timeoutMinutes * 60_000
    : undefined;
}

/**
 * What a schedule that serves a goal asks for when nothing was written for it: to move the goal one
 * real step. Until 2026-12-26 it asked for a "routine check" of the goal and the inbox, and the runs
 * came back as summaries of what had not moved.
 */
export function defaultGoalPrompt(goal: Pick<GoalRecord, "title">): string {
  return [
    `请推进目标「${goal.title}」，不要只做核对和汇报。`,
    "本次 Goal Run 必须先加载并遵循 Jinn 原生 Skill「jinn-goal-execution」；按目标选择专业 Skills，持续执行而不是停留在分析或计划。",
    "先核对达成标准、剩余截止时间和当前工作态，选择剩余窗口内能推动实际结果的最高杠杆路径。",
    "产出可运行产物、代码/构建或已验证资产，或调用对外工具将可执行 action_proposal 作为提案交给本人；纯只读调研、收件箱整理和内部记笔记不算目标进展。",
    "本轮结束前用 goal_manage(action=\"update_state\") 持久化更新的泳道与阻塞，并写明预计见效时间和下一具体承诺。",
    "做完用几句话说清楚：这次推进了什么、现在还差什么、有什么在等本人。确实没有可以自己推进的事时，一句话说明卡在哪、需要本人做什么。",
  ].join("");
}

export interface RhythmWakeDeps {
  readonly paths: JinnPaths;
  readonly repos: JinnRepositories;
  /** Read for the handoff a goal's run starts with: which inbox sources stopped bringing items in. */
  readonly inbox?: Pick<InboxService, "freshness">;
  readonly goalService?: Pick<GoalService, "recordGoalRunOutcome">;
  readonly partnerManager?: Pick<PartnerManager, "getPartner">;
  readonly extensionManager?: Pick<ExtensionManager, "listExtensions">;
  readonly sessionHost: Pick<PiSessionHost, "sendMessage" | "isTurnRunning"> &
    Partial<Pick<PiSessionHost, "acceptMessage" | "stop" | "invalidateThreadSession">>;
}

/**
 * What a due rhythm does: it wakes the boss with the rhythm's prompt, waits for the REAL Pi Turn
 * to reach a terminal state (never returning early on enqueue or steer), enforces per-rhythm
 * wall-clock timeout and optional model override, and wires cooperative Stop into the scheduler.
 */
export function createRhythmWake(deps: RhythmWakeDeps): RhythmExecutor {
  return async (rhythm, ctx) => {
    // An action rhythm (or a damaged one) never runs as a prompt; and a conversational one always has a partner.
    if (rhythm.actionInvalid) {
      throw new RhythmRunError("skipped", "动作配置无法识别；没有执行。");
    }
    if (!rhythm.partnerId) {
      throw new RhythmRunError("failed", "这条定时任务没有绑定伙伴，无法创建对话；请编辑后重试。");
    }
    const partnerId = rhythm.partnerId;
    const goal = rhythm.goalId ? await deps.repos.getGoal(rhythm.goalId) : null;
    const startedAtIso = new Date().toISOString();
    const mode = await resolveSessionMode(deps, rhythm);
    const threadId = await resolveRhythmThread(deps, { rhythm, partnerId, goal, mode });
    const assertNotCancelled = (): void => {
      if (ctx?.signal.aborted) {
        throw new RhythmRunError("cancelled", "定时任务执行已被手动停止。");
      }
    };
    assertNotCancelled();
    await ctx?.onThreadBound(threadId);
    if (deps.sessionHost.stop) {
      const boundThreadId = threadId;
      ctx?.registerCancel(() => deps.sessionHost.stop?.(boundThreadId));
    }
    assertNotCancelled();

    // What was written for the schedule is asked as it was written; one that serves a goal and says
    // nothing is asked for the goal's next step.
    const ask = rhythm.prompt.trim() || (goal ? defaultGoalPrompt(goal) : rhythm.prompt);
    const baseText = goal ? `${goalContextOf(goal)}\n\n${ask}` : ask;
    // What the host holds that the run should know first — for a goal, whatever waits for the person
    // and whatever is stuck — and, for a run in a fresh conversation, how its last runs went.
    const handoff = (
      await Promise.all([
        goal ? goalHandoffFor(deps.repos, goal.id, new Date(), deps.inbox, deps.extensionManager?.listExtensions().filter((item) => item.enabled && item.status === "error").map((item) => ({ name: item.displayName ?? item.name, reason: item.errorMessage ?? "加载失败" }))) : Promise.resolve(""),
        mode === "fresh" ? buildFreshRunHandoff(deps, rhythm) : Promise.resolve(""),
      ])
    ).filter(Boolean).join("\n\n");
    const messageInput = {
      threadId,
      // A rhythm that serves a goal is told which one: a schedule started on its own prompt, in a
      // conversation of its own, otherwise has no idea what the work is for.
      text: handoff ? `${baseText}\n\n${handoff}` : baseText,
      authorLabel: `定时任务：${rhythm.title}`,
      triggerSource: "rhythm" as const,
      model: rhythm.model ?? undefined,
      timeoutMs: resolveRhythmTimeoutMs(rhythm),
      rhythmId: rhythm.id,
      goalId: rhythm.goalId,
      ...(goal ? { checkGoalProgress: async (counters: import("../pi/promptTurn").TurnCounters) => {
        const classified = await classifyGoalRunOutcome({
          goalId: goal.id, threadId, startedAtIso, counters, repos: deps.repos,
          isPartnerWritable: (partnerId) => deps.partnerManager?.getPartner(partnerId)?.readOnlyWorkspace === false,
        });
        return { verdict: classified.verdict, reasons: classified.reasons };
      } } : {}),
    };

    if (deps.sessionHost.acceptMessage) {
      if (deps.sessionHost.isTurnRunning(threadId)) {
        throw new RhythmRunError(
          "failed",
          "定时任务所属对话仍在执行上一轮任务，本次触发已拒绝以避免把消息注入当成完成。",
        );
      }
      const accepted = await deps.sessionHost.acceptMessage(messageInput);
      if (accepted.kind === "steered") {
        throw new RhythmRunError(
          "failed",
          "定时任务目标对话在启动瞬间进入运行态，消息被注入到其他轮次；未计作成功。",
        );
      }
      const outcome = await accepted.outcome;
      if (outcome.timedOut) {
        throw new RhythmRunError("timeout", outcome.error ?? "定时任务执行超过配置的时长上限，已自动中止。");
      }
      if (outcome.status === "cancelled") {
        throw new RhythmRunError("cancelled", "定时任务执行已被手动停止。");
      }
      if (outcome.status === "failed" || outcome.status === "truncated") {
        throw new RhythmRunError(
          "failed",
          outcome.error ??
            (outcome.status === "truncated"
              ? "定时任务执行未完成：模型输出被截断。"
              : "定时任务执行失败：模型服务返回错误。"),
        );
      }
      const settled = completedRunResult(outcome);
      if (goal) {
        return await settleGoalRunOutcome({
          goalId: goal.id,
          threadId,
          startedAtIso,
          counters: { deferredToolCalls: outcome.deferredToolCalls ?? 0, writtenDeliverables: outcome.writtenDeliverables ?? 0 },
          repos: deps.repos,
          isPartnerWritable: (partnerId) => deps.partnerManager?.getPartner(partnerId)?.readOnlyWorkspace === false,
          goalService: deps.goalService,
          settled,
          summary: outcome.summary,
        });
      }
      if (!settled && !outcome.summary) return undefined;
      return { ...settled, ...(outcome.summary ? { summary: outcome.summary } : {}) };
    }

    await deps.sessionHost.sendMessage(messageInput);
  }
}

/**
 * How a run that reached its end went, for the rhythm's own record; nothing when it went cleanly.
 * A step parked for the person — nobody was watching the run to decide it — is how the run ended.
 * It is not a tool that failed and not a rule that stopped one, so it is said first and in its words.
 */
function completedRunResult(outcome: {
  readonly toolErrors?: number;
  readonly blockedToolCalls?: number;
  readonly rejectedToolCalls?: number;
  readonly deferredToolCalls?: number;
}): Omit<RhythmRunResult, "summary"> | undefined {
  const parts: string[] = [];
  if (outcome.toolErrors && outcome.toolErrors > 0) parts.push(`${outcome.toolErrors} 次工具失败`);
  if (outcome.blockedToolCalls && outcome.blockedToolCalls > 0) parts.push(`${outcome.blockedToolCalls} 次安全拦截`);
  if (outcome.rejectedToolCalls && outcome.rejectedToolCalls > 0) parts.push(`${outcome.rejectedToolCalls} 次未批准`);
  const parked = outcome.deferredToolCalls ?? 0;
  if (parked > 0) {
    // That the rest is done is known only when nothing else went wrong along the way.
    const warning =
      parts.length > 0
        ? `有 ${parked} 步在等你决定；中途另有 ${parts.join("、")}（请检查运行记录）。`
        : `其余步骤已完成，有 ${parked} 步在等你决定；要做哪一步，到这个对话里回复。`;
    return { needsUser: true, warning };
  }
  return parts.length > 0 ? { warning: `已完成，但中途有 ${parts.join("、")}（请检查运行记录）。` } : undefined;
}

/**
 * Concise goal pointer prepended to a rhythm's user prompt: a bound thread already receives the
 * full `<goal>` section (objective, success criteria, boundaries, workspace) from `pi-ext-memory`,
 * so we point to it in one line instead of duplicating all seven fields in the user turn.
 */
export function goalContextOf(goal: GoalRecord): string {
  const meta = [`状态：${goal.status}`, ...(goal.stage ? [`阶段：${goal.stage}`] : [])].join("，");
  return `所属目标：${goal.title}（${goal.id}，${meta}；完整目标与边界见系统上下文）。`;
}

const FRESH_HANDOFF_LIMIT = 3;
const FRESH_HANDOFF_MAX_CHARS = 1_400;
const FRESH_HANDOFF_DETAIL_MAX_CHARS = 180;

interface TelemetryReader {
  pageRunTelemetry?(query: {
    readonly rhythmId?: string;
    readonly limit?: number;
  }): Promise<{ readonly items: readonly RunTelemetryRecord[] }>;
}

async function buildFreshRunHandoff(deps: RhythmWakeDeps, rhythm: RhythmRecord): Promise<string> {
  const reader = deps.repos as unknown as TelemetryReader;
  if (typeof reader.pageRunTelemetry !== "function") return "";
  try {
    const page = await reader.pageRunTelemetry({ rhythmId: rhythm.id, limit: FRESH_HANDOFF_LIMIT });
    const runs = (page.items ?? []).filter((item) => item.status !== "running").slice(0, FRESH_HANDOFF_LIMIT);
    const goal = rhythm.goalId ? await deps.repos.getGoal(rhythm.goalId) : null;
    if (runs.length === 0 && !goal?.workingState?.lastRunOutcome) return "";
    const lines = runs.map((run) => {
      const when = run.finishedAt ?? run.createdAt;
      const summary = compactText(run.lastStepSummary, FRESH_HANDOFF_DETAIL_MAX_CHARS);
      const threadRef = run.threadId ? `thread:${run.threadId}` : "";
      const parts = [when, `status=${run.status}`, ...(summary ? [summary] : []), ...(threadRef ? [threadRef] : [])];
      return `- ${parts.join(" | ")}`;
    });
    const state = goal?.workingState;
    if (state?.lastRunOutcome) lines.unshift(`- 目标上次结果：${state.lastRunOutcome.verdict}；连续未推进 ${state.consecutiveNoProgressRuns} 次；${compactText(state.lastRunOutcome.summary, FRESH_HANDOFF_DETAIL_MAX_CHARS)}`);
    const header =
      "最近运行交接（仅作线索，非权威状态；外部回执、文件与产物以当前工具读取为准）：";
    const block = `${header}\n${lines.join("\n")}`;
    return block.length > FRESH_HANDOFF_MAX_CHARS
      ? `${block.slice(0, FRESH_HANDOFF_MAX_CHARS - 1)}…`
      : block;
  } catch {
    return "";
  }
}
