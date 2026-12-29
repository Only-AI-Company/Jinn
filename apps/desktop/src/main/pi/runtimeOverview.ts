import type { ExtensionFactory } from "@earendil-works/pi-coding-agent";
import { RAW_INPUT_ENTRY } from "./rawInputRefs";

const OVERVIEW = "jinn:runtime-overview";

/** F-03（S3）的四个计数；唯一事实源是装配层的只读查询，本扩展只做呈现。 */
export interface RuntimeOverviewCounts {
  /** 最近 3 天有更新、未归档的对话数。 */
  readonly activeThreads: number;
  readonly unreadInbox: number;
  readonly openTasks: number;
  /** 除本轮外正在进行的运行数（每个进行中的 turn 都有 run 行）。 */
  readonly activeRuns: number;
}

/**
 * 运行概览（F-03，S3）：首次上下文的资源概览，只有计数。
 *
 * 缓存铁律（S3 复审修正）：绝不能进 systemPromptOptions.sections——主流模型的
 * `supportsMidConvoSystemMessages` 为 false（或走 collapseSystemMessages），sections 会被折叠回
 * `params.system[0]`，计数一变就打穿系统提示词与整段对话缓存。本扩展改走 before_agent_start 的
 * 原生返回值 `{ message }`（custom message，display:false）——它在 system 消息之后、随对话前进，
 * 不占静态前缀。
 *
 * R-12：每个计数按会话的领域工具门控（装配层传入 isAllowed）。
 * 全零即不返回（空即是空）；计数失败不阻断回合。
 */
export interface RuntimeOverviewDeps {
  readonly threadId: string;
  readonly isAllowed: (name: string) => boolean;
  readonly counts: (excludeThreadId: string) => Promise<RuntimeOverviewCounts | null>;
}

export function createRuntimeOverviewExtension(deps: RuntimeOverviewDeps): ExtensionFactory {
  return (pi) => {
    // Pi appends extension messages after the input. Move only our own snapshot in the
    // provider projection, preserving Pi's system/tool updates and the input-reference pair.
    pi.on("context_with_system", ({ messages }) => {
      const index = messages.findIndex(msg => msg.role === "custom" && msg.customType === OVERVIEW);
      if (index < 1) return;
      let input = index - 1;
      while (messages[input]?.role === "custom") input--;
      if (messages[input]?.role !== "user") return;
      const between = messages.slice(input + 1, index);
      const raw = between.findIndex(msg => msg.role === "custom" && msg.customType === RAW_INPUT_ENTRY);
      const reference = raw < 0 ? [] : between.splice(raw, 1);
      const ordered = messages.slice();
      ordered.splice(input, index - input + 1, messages[index]!, messages[input]!, ...reference, ...between);
      return { messages: ordered };
    });

    pi.on("before_agent_start", async (event, ctx) => {
      // The current branch is authoritative even after a reload. A zero/failed first
      // snapshot must never turn into an unrelated update on a later user message.
      if (event.messageType === "custom") return;
      const started = ctx.sessionManager.getBranch().some(entry =>
        entry.type === "compaction" ||
        (entry.type === "message" && entry.message.role === "user") ||
        (entry.type === "custom_message" && entry.customType === OVERVIEW));
      if (started) return;
      try {
        const overview = await deps.counts(deps.threadId);
        if (!overview) return undefined;
        const lines: string[] = [];
        if (deps.isAllowed("thread_inspect") && overview.activeThreads > 0) {
          lines.push(`近 3 天活跃对话：${overview.activeThreads}`);
        }
        if (deps.isAllowed("inbox_list") && overview.unreadInbox > 0) {
          lines.push(`未读收件箱：${overview.unreadInbox}`);
        }
        if (deps.isAllowed("task_read") && overview.openTasks > 0) {
          lines.push(`开放任务：${overview.openTasks}`);
        }
        if (deps.isAllowed("thread_inspect") && overview.activeRuns > 0) {
          lines.push(`其他进行中运行：${overview.activeRuns}`);
        }
        if (lines.length === 0) return undefined;
        return {
          message: {
            customType: OVERVIEW,
            content: lines.join("\n"),
            display: false,
            details: { kind: "runtime-overview" },
          },
        };
      } catch (error) {
        console.warn("[Jinn RuntimeOverview] counts unavailable", error);
        return undefined;
      }
    });
  };
}
