import type { PartnerJobRecord, PartnerJobStatus } from "@shared/domain";
import { isTerminalJobStatus, type SessionDirective } from "./types";

export type { SessionDirective, isTerminalJobStatus };

/**
 * S1 会话调度策略（spec §3.2 / §3.3）：全部基于持久化字段的纯函数，零隐式内存标志。
 *
 * - 普通委派默认 `fresh`：同目录连续两次无关任务绝不复用旧 Session（按 `cwd` 隐式捞旧会话
 *   已废除）；`resume` 只在调用方显式给出 `continueJobId` 且种子作业通过校验时出现。
 * - 校验失败（换伙伴 / 换目录 / 未终态 / 无会话引用 / 请求 id 不符）一律拒绝派发（fail-closed），
 *   绝不静默降级成 fresh 把错误藏起来。
 * - `isolated`（独立盲审）由协作送审路径显式给出，不由本函数推断。
 * - Session 与 Thread 解耦：这里不决定结果投递到哪个 threadId。
 */

/** `sessionPolicy.ts` 需要的种子作业事实；直接接受 `PartnerJobRecord`。 */
export type ContinueSeed = Pick<PartnerJobRecord, "id" | "partnerId" | "cwd" | "status" | "externalSessionId" | "prompt" | "expectedOutput">;

/**
 * 解析本次派发的 SessionDirective。`seed` 是调用方按 `continueJobId` 查出的作业行
 * （查不到为 null）；校验不过抛错，由派发门拒绝本次调用。
 */
export function resolveSessionDirective(input: {
  readonly continueJobId?: string | null;
  readonly seed: ContinueSeed | null;
  readonly partnerId: string;
  readonly cwd: string;
  readonly nextPrompt: string;
}): SessionDirective {
  const requested = input.continueJobId?.trim() ?? "";
  if (!requested) return { mode: "fresh" };
  const seed = input.seed;
  if (!seed || seed.id !== requested) {
    throw new Error(`continueJobId '${requested}' 没有对应的伙伴作业记录，未派发；请核对作业 id 后重试。`);
  }
  if (seed.partnerId !== input.partnerId) {
    throw new Error(`continueJobId '${requested}' 属于伙伴 ${seed.partnerId}，与本次派发的伙伴 ${input.partnerId} 不一致；跨伙伴绝不续接会话，未派发。`);
  }
  if (!isSameDirectory(seed.cwd, input.cwd)) {
    throw new Error(`continueJobId '${requested}' 的目录（${seed.cwd}）与本次派发目录（${input.cwd}）不一致；跨目录绝不续接会话，未派发。`);
  }
  if (!isTerminalJobStatus(seed.status as PartnerJobStatus)) {
    throw new Error(`continueJobId '${requested}' 的作业尚未结束（${seed.status}），不能作为续接种子；未派发。`);
  }
  const sessionRef = seed.externalSessionId?.trim() ?? "";
  if (!sessionRef) {
    throw new Error(`continueJobId '${requested}' 的作业没有持久化会话引用，无从续接；未派发。`);
  }
  return {
    mode: "resume",
    sessionRef,
    fallback: "fresh",
    freshFallbackPrompt: buildFreshFallbackPrompt(seed, input.nextPrompt),
  };
}

/** 同一个真实目录（含互相包含都不算「同目录」——那是重叠，不是同一）。 */
function isSameDirectory(a: string, b: string): boolean {
  return normalizeDir(a) === normalizeDir(b);
}

function normalizeDir(raw: string): string {
  return raw.replace(/\/+$/u, "");
}

/**
 * 续接失败退回 fresh 时改发的全量上下文：完整旧任务目标 + 预期交付 + 本轮任务，
 * 让一个不记得前情的全新会话拿到自足的任务书。
 */
export function buildFreshFallbackPrompt(
  previous: Pick<ContinueSeed, "prompt" | "expectedOutput">,
  nextPrompt: string,
): string {
  const sections = [
    "上一轮会话未能续接，本轮为全新会话。以下是完整的任务上下文，不依赖任何先前对话记忆。",
    `[上一轮任务目标]\n${previous.prompt.trim()}`,
  ];
  const expected = previous.expectedOutput?.trim();
  if (expected) sections.push(`[预期交付]\n${expected}`);
  sections.push(`[本轮任务]\n${nextPrompt.trim()}`);
  return sections.join("\n\n");
}
