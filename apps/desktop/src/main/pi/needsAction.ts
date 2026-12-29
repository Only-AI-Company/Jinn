import type { TaskRecord } from "@shared/domain";

/**
 * S0 anti-stall classification: a turn that made no tool call yet ends on an explicit promise of
 * action ("我马上开始执行") is idling — the model said it would work and did nothing. When the
 * thread still owes active work, the host re-prompts a bounded number of times; ordinary answers,
 * intercepted runs and truncations never trigger it.
 */

/** The host-side custom message that re-prompts a promising-but-idle turn. */
export const NEEDS_ACTION_ENTRY = "jinn_needs_action";

/** How often one turn may be re-prompted before the host stops it with a visible notice. */
export const MAX_NEEDS_ACTION_CONTINUES = 3;

export const NEEDS_ACTION_CONTINUATION_TEXT =
  "系统提示：你上一条回复承诺了下一步动作，但没有执行任何工具调用。请现在实际执行该动作（调用工具），" +
  "不要只描述计划；如果确实无法继续，请明确说明阻塞原因。";

export const GOAL_OUTCOME_GATE_CONTINUATION_TEXT =
  "宿主核验：本轮目前仅进行了只读查询、内部记录或只读调研，尚未产生任何可核查的实质推进（无外部执行回执、无新提交的对外提案、无非只读可交付成果、也无新登记的硬阻塞）。请对照目标达成标准与剩余时间，立刻采取一项当前授权范围内最高杠杆的实质落地动作（构建真实可交付产物、派发可执行构建任务，或直接调用外发工具生成待本人批准的提案）；若确因缺失关键能力/授权导致所有自主路径均不可行，请用 goal_manage(action='update_state') 登记具体的 hard_stop 阻塞及本人唯一解锁动作后再结束。";

export const NEEDS_ACTION_STALL_NOTICE =
  "> ⚠️ 这轮任务连续多次只承诺行动而没有执行任何工具调用，已自动停止续推，避免空转消耗。" +
  "请检查任务上下文或模型输出，再决定是否重试、补充信息或手动介入。";

/**
 * First-person commitments to act, matched against the reply's closing words. Work-oriented verbs
 * only: an explanation, an opinion or a status description never matches.
 */
const PROMISED_ACTION_PATTERNS: readonly RegExp[] = [
  /即将(执行|开始|运行|动手|处理|查看|检查|读取|修复|修改|创建|编写|实施|验证|编译|测试|部署)/,
  /马上(执行|开始|动手|处理|查看|检查|读取|修复|修改|创建|运行|去|来)/,
  /我(这就|这就去|这就开始|这就来)/,
  /我就(去|来|开始|执行|处理|动手|查看|检查|读取|修复|运行)/,
  /我现在就(去|来|开始|执行|处理|动手|查看|检查|读取|修复|运行)/,
  /(接下来|下一步|现在)(我将|我会|我来|让我|就开始|开始执行|开始处理)/,
  /(我将|我会|我来)(先|再|马上|立即|接着)?(查看|检查|读取|运行|执行|修复|修改|创建|编写|实施|验证|编译|测试|部署|分析|抓取|搜索|打开|处理|实现|完成)/,
  /让我(先|再|来)?(查看|检查|读取|运行|执行|修复|修改|创建|编写|验证|编译|测试|分析|抓取|搜索|打开|处理|实现)/,
  /我正在(查看|检查|读取|运行|执行|处理|修复|修改|创建|分析|编译|测试)/,
  /稍等[^。\n]{0,16}我先/,
  /等我[^。\n]{0,16}(查看|检查|执行|处理|运行|修复)/,
  // 第一人称主语必须在场：「建议你先检查一下」这类给用户的建议绝不命中。
  /我(?:先|再)(?:查看|检查|读取|运行|执行|修复|分析|验证)一下/,
  /let me (first |just )?(check|run|read|look|fix|update|create|verify|test|inspect|analy[sz]e|execute|open|search)/i,
  /(i'll|i will|i am going to) (now |first |just )?(check|run|read|look at|fix|update|create|verify|test|inspect|analy[sz]e|start|execute)/i,
];

/** True when the reply promises to act but the turn made no tool call. */
export function classifyPromisedButNotDone(text: string): boolean {
  const trimmed = text.trim();
  if (!trimmed) return false;
  return PROMISED_ACTION_PATTERNS.some((pattern) => pattern.test(trimmed));
}

/** The read the anti-stall gate needs: bounded, current-thread, open tasks only. */
export interface ActiveWorkProbeRepos {
  listContextTasks(filter: {
    readonly threadId?: string;
    readonly openOnly?: boolean;
    readonly limit?: number;
  }): Promise<readonly Pick<TaskRecord, "status">[]>;
}

/** True when the thread still has a task in flight (running / waiting / blocked). Probe failures fail closed. */
export async function hasThreadActiveWork(repos: ActiveWorkProbeRepos, threadId: string): Promise<boolean> {
  const tasks = await repos.listContextTasks({ threadId, openOnly: true, limit: 10 });
  return tasks.some((task) => task.status === "running" || task.status === "waiting" || task.status === "blocked");
}
