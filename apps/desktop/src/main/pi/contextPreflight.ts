/**
 * Pre-flight context budget check. Never rejects on synthetic or unknown window limits — only on
 * windows the selected model itself declares (the model-agnostic substrate rule).
 */

export interface PreflightResult {
  readonly ok: boolean;
  readonly estimatedBaseTokens: number;
  readonly contextWindow: number | undefined;
  /** True when total history + input exceeds the window budget, but non-compactable input still fits so Pi native compaction can proceed (17). */
  readonly needsCompaction?: boolean;
  readonly message?: string;
}

export function evaluateContextPreflight(input: {
  readonly estimatedBaseTokens: number;
  /** Non-compactable tokens (system prompt + current user input/attachments). When provided and within budget, compactable history delegates to Pi native compaction. */
  readonly nonCompactableTokens?: number;
  readonly approximate?: boolean;
  readonly contextWindow: number | undefined;
  readonly modelLabel: string;
}): PreflightResult {
  // Never reject based on synthetic/unknown window limits; only enforce verified model windows.
  if (input.contextWindow === undefined) {
    return {
      ok: true,
      estimatedBaseTokens: input.estimatedBaseTokens,
      contextWindow: undefined,
    };
  }
  if (input.contextWindow <= 0) {
    return {
      ok: false,
      estimatedBaseTokens: input.estimatedBaseTokens,
      contextWindow: input.contextWindow,
      message: `模型 ${input.modelLabel} 未声明有效上下文窗口。请在设置中切换模型；当前输入已保留。`,
    };
  }
  const budget = input.contextWindow;
  const hardTokens = input.nonCompactableTokens ?? input.estimatedBaseTokens;
  if (!input.approximate && hardTokens > budget) {
    return {
      ok: false,
      estimatedBaseTokens: input.estimatedBaseTokens,
      contextWindow: input.contextWindow,
      message: `当前会话不可压缩的基础上下文与本条输入（约 ${hardTokens.toLocaleString()} tokens）已超过模型 ${input.modelLabel} 安全上限（${budget.toLocaleString()} / ${input.contextWindow.toLocaleString()} tokens）。请开启新对话、精简 MEMORY.md、减少附件或切换更大窗口模型；你的草稿与历史完好无损。`,
    };
  }
  if (hardTokens > budget || input.estimatedBaseTokens > budget) {
    return {
      ok: true,
      estimatedBaseTokens: input.estimatedBaseTokens,
      contextWindow: input.contextWindow,
      needsCompaction: true,
    };
  }
  return {
    ok: true,
    estimatedBaseTokens: input.estimatedBaseTokens,
    contextWindow: input.contextWindow,
  };
}
