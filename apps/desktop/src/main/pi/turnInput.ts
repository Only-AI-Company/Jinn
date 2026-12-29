import type { ModelSelection, TurnTriggerSource } from "@shared/domain";
import type { ChatImageAttachment } from "@shared/chatResource";
import type { StagedAttachmentRecord } from "../attachments/attachmentService";
import type { EnvelopeUntrustedBlockInput } from "./envelope";
import type { RuntimeModel } from "./sessionFactory";
import type { ThinkingLevel } from "../providers/modelPolicy";
import type { TurnImage, TurnOutcome } from "./turnRunner";
import type { TurnCounters } from "./promptTurn";
import type { GoalRunOutcomeVerdict } from "@shared/domain";

/** What a caller hands to a thread: the message, what came with it, and who is sending. */
export interface IncomingMessage {
  readonly threadId: string;
  readonly text: string;
  readonly model?: ModelSelection;
  /** The person's own thinking level for this turn; absent follows the model and the task. */
  readonly thinkingLevel?: ThinkingLevel;
  readonly images?: readonly ChatImageAttachment[];
  readonly attachments?: readonly StagedAttachmentRecord[];
  readonly untrustedBlocks?: readonly EnvelopeUntrustedBlockInput[];
  readonly authorLabel?: string;
  readonly triggerSource?: TurnTriggerSource;
  /** Optional wall-clock limit in milliseconds; exceeding it cooperatively stops and fails the turn. */
  readonly timeoutMs?: number;
  readonly rhythmId?: string | null;
  readonly goalId?: string | null;
  readonly checkGoalProgress?: (counters: TurnCounters) => Promise<{ readonly verdict: GoalRunOutcomeVerdict; readonly reasons: readonly string[] }>;
}

/** `started`: a new turn is running (its outcome is handed out); `steered`: queued into the turn that was already running. */
export type MessageAcceptance =
  | { readonly kind: "started"; readonly outcome: Promise<TurnOutcome>; readonly turnId?: string }
  | { readonly kind: "steered" };

export type ImageCapableModel = Pick<RuntimeModel, "provider" | "id" | "input">;

/**
 * Pi silently swaps images for "(image omitted)" when the model has no image input. Refuse instead,
 * so an image is never shown as sent while the model never saw it.
 */
export function imagesAcceptedBy(
  model: ImageCapableModel | undefined,
  images: readonly ChatImageAttachment[] | undefined,
): void {
  if (!images?.length) return;
  if (!model) {
    throw new Error(
      `无法确认当前模型是否支持图片输入，这条消息没有发出。请换一个模型重试，或把图片里的内容粘贴成文字；你的输入已保留。`,
    );
  }
  if (model.input.includes("image")) return;
  throw new Error(
    `模型 ${model.provider}/${model.id} 没有声明能看图，这条消息没有发出。请换一个能看图的模型，或把图片里的内容粘贴成文字；自定义服务商的模型如果其实能看图，可以在「设置 → 模型服务」里为它打开「看图」。你的输入已保留。`,
  );
}

export function toTurnImages(images: readonly ChatImageAttachment[] | undefined): TurnImage[] | undefined {
  if (!images || images.length === 0) return undefined;
  return images.map((image) => ({ type: "image" as const, data: image.dataBase64, mimeType: image.mimeType }));
}
