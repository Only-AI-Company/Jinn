import { contentText, type Api, type AssistantMessage, type Model } from "@earendil-works/pi-ai";
import type { ModelRuntime } from "@earendil-works/pi-coding-agent";
import type { TelemetryTriggerSource } from "@shared/domain";
import { computeCostUsd } from "../safety/budgetGuard";
import type { RunTelemetryInput } from "../storage/telemetryInput";

export interface IndependentInferenceInput {
  readonly model: Model<Api>;
  readonly systemPrompt: string;
  readonly text: string;
  readonly timeoutMs?: number;
  readonly maxTokens?: number;
  readonly signal?: AbortSignal;
  readonly headers?: Record<string, string>;
}

/**
 * One isolated inference, no session, tools, history lookup, retries, or dispatch.
 * Cancellation is cooperative at the provider and bounded at the caller. A late
 * provider result cannot be accepted as a verdict.
 */
export async function completeIndependent(
  runtime: Pick<ModelRuntime, "completeSimple">,
  input: IndependentInferenceInput,
  onSettled?: (reply: AssistantMessage | undefined, error: unknown) => Promise<void>,
): Promise<AssistantMessage> {
  const timeoutMs = input.timeoutMs ?? 60_000;
  const maxTokens = input.maxTokens ?? 2_048;
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0 || !Number.isInteger(maxTokens) || maxTokens <= 0) {
    throw new Error("独立分析的时间或输出额度无效；没有调用模型。");
  }
  const controller = new AbortController();
  const cancel = () => controller.abort(input.signal?.reason ?? new Error("独立分析已取消。"));
  if (input.signal?.aborted) cancel();
  else input.signal?.addEventListener("abort", cancel, { once: true });
  const timer = setTimeout(() => controller.abort(new Error("独立分析超时；没有采用未完成的结果。")), timeoutMs);
  let abortListener: (() => void) | undefined;
  let reply: AssistantMessage | undefined;
  let failure: unknown;
  try {
    controller.signal.throwIfAborted();
    const cancelled = new Promise<never>((_, reject) => {
      abortListener = () => reject(controller.signal.reason);
      controller.signal.addEventListener("abort", abortListener, { once: true });
    });
    reply = await Promise.race([
      runtime.completeSimple(input.model, {
        systemPrompt: input.systemPrompt,
        messages: [{ role: "user", content: input.text, timestamp: Date.now() }],
      }, {
        signal: controller.signal,
        maxTokens,
        ...(input.headers ? { headers: input.headers } : {}),
      }),
      cancelled,
    ]);
    controller.signal.throwIfAborted();
    if ((reply.stopReason && reply.stopReason !== "stop") || !contentText(reply.content).trim()) {
      throw new Error("独立分析没有返回完整结果；请重试或补充信息。");
    }
    return reply;
  } catch (error) {
    failure = error;
    throw error;
  } finally {
    clearTimeout(timer);
    if (abortListener) controller.signal.removeEventListener("abort", abortListener);
    input.signal?.removeEventListener("abort", cancel);
    // Accounting failure must not turn an unrecorded result into an accepted review.
    await onSettled?.(reply, failure);
  }
}

export interface IndependentInferenceRecord {
  readonly threadId: string;
  readonly partnerId: string;
  readonly triggerSource: TelemetryTriggerSource;
  readonly taskId?: string;
  readonly goalId?: string | null;
  /** Short, non-sensitive description for the existing execution log. */
  readonly purpose: string;
}

export class IndependentInferenceService {
  constructor(private readonly deps: {
    readonly record: (record: RunTelemetryInput) => Promise<unknown>;
  }) {}

  async complete(
    runtime: Pick<ModelRuntime, "completeSimple">,
    input: IndependentInferenceInput,
    meta: IndependentInferenceRecord,
  ): Promise<AssistantMessage> {
    input.signal?.throwIfAborted();
    const started = Date.now();
    return completeIndependent(runtime, input, async (reply, error) => {
      const usage = reply?.usage;
      const inputTokens = usage ? usage.input + usage.cacheRead + usage.cacheWrite : 0;
      const outputTokens = usage?.output ?? 0;
      const cost = usage && Number.isFinite(usage.cost?.total)
        ? Math.max(0, usage.cost.total)
        : computeCostUsd(inputTokens, outputTokens, input.model.cost);
      await this.deps.record({
        threadId: meta.threadId,
        partnerId: meta.partnerId,
        triggerSource: meta.triggerSource,
        taskId: meta.taskId ?? null,
        goalId: meta.goalId ?? null,
        modelId: `${input.model.provider}/${input.model.id}`,
        startContextTokens: 0,
        totalInputTokens: inputTokens,
        totalOutputTokens: outputTokens,
        toolCalls: 0,
        toolErrors: 0,
        errorBreakdownJson: JSON.stringify({
          ...(!usage ? { independent_usage_unknown: 1 } : {}),
          ...(error ? { independent_inference_failed: 1 } : {}),
        }),
        status: error || !usage ? (input.signal?.aborted ? "cancelled" : "failed") : "completed",
        durationMs: Date.now() - started,
        startedAt: new Date(started).toISOString(),
        finishedAt: new Date().toISOString(),
        lastStepSummary: meta.purpose,
        costUsd: cost,
      });
      // A provider may finish after the local deadline. Never represent unreported usage as a
      // known zero cost; the error marker stays in telemetry and automated callers must stop.
      if (!error && !usage) throw new Error("模型没有返回用量记录；不能采用未记账的独立分析结果。");
    });
  }
}
