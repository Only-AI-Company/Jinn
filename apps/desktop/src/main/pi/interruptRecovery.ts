import type { ExtensionFactory } from "@earendil-works/pi-coding-agent";

/** F-36（S3）: what boot recovery knows about the thread's last run, for the model's first turn. */
export interface InterruptedRunHint {
  readonly runId: string;
  readonly lastStepSummary: string | null;
}

export const INTERRUPT_RECOVERY_CUSTOM_TYPE = "jinn:interrupt-recovery";

/**
 * 中断现场的模型侧恢复指引（F-36，S3）：启动恢复只发 UI 卡片，模型看不见「上一轮停在哪」。
 *
 * 注入通道用 before_agent_start 的原生返回值 `{ message }`（S3 复审修正：在钩子里调
 * `pi.sendMessage` 会走 _pendingCustomMessages，空会话恢复时抢占 messages[0]、挤掉初始 system
 * 消息——返回值随回合上下文前进，没有这个问题）。一次性由两层去重保证：宿主级 Set（跨会话
 * 重建共享，由装配层创建传入）+ 会话历史扫描（同 runId 已有条目即跳过）。`display:false` 不
 * 重复渲染 UI。「按运行分页核对」的指路只在对 thread_inspect 有权的会话出现（R-11 同款条件化）。
 */
export function createInterruptRecoveryExtension(options: {
  readonly threadId: string;
  readonly isAllowed: (name: string) => boolean;
  /** 宿主级注入台账：跨会话重建共享（由装配层创建并传入）。 */
  readonly injectedRunIds: Set<string>;
  readonly hint: (threadId: string) => InterruptedRunHint | null;
}): ExtensionFactory {
  return (pi) => {
    pi.on("before_agent_start", async (_event, ctx) => {
      const found = options.hint(options.threadId);
      if (!found) return undefined;
      if (options.injectedRunIds.has(found.runId)) return undefined;
      const session = ctx.sessionManager;
      if (!session) return undefined;
      const alreadyInjected = session
        .getEntries()
        .some(
          (entry) =>
            entry.type === "custom_message" &&
            (entry as { customType?: string }).customType === INTERRUPT_RECOVERY_CUSTOM_TYPE &&
            (entry as { details?: { runId?: string } }).details?.runId === found.runId,
        );
      if (alreadyInjected) {
        options.injectedRunIds.add(found.runId);
        return undefined;
      }
      options.injectedRunIds.add(found.runId);
      const step = found.lastStepSummary ? `（停在：${found.lastStepSummary}）` : "";
      const pointer = options.isAllowed("thread_inspect") ? "执行历史可按运行分页核对；" : "";
      return {
        message: {
          customType: INTERRUPT_RECOVERY_CUSTOM_TYPE,
          content: `上一轮运行异常中断，没有完成${step}。${pointer}用户没有重复说明时，先核对上一轮停在哪里、确认现场没有未完成的副作用，再继续或向用户确认。`,
          display: false,
          details: { runId: found.runId },
        },
      };
    });
  };
}
