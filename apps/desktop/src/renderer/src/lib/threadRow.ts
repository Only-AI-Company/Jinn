import type { ThreadRecord } from "@shared/domain";
import { formatRelativeMoment } from "./datetime";

/**
 * The two lines a sidebar session row shows. Line 1 is the conversation's own name — the core
 * thing, readable at a glance. Line 2 is the extra context: what relation this conversation carries
 * (定时 / 目标 / 通道名) and when it was last active. Relations come from the record's fields, so
 * every conversation type answers "这是什么" the same way.
 */

/** Line 1: the title, with scheduling metadata stripped — 「定时任务：」 is what it is, not its name. */
export function threadRowTitle(title: string): string {
  const stripped = title.replace(/^定时任务[：:]\s*/u, "").trim();
  return stripped || title.trim();
}

export interface ThreadRowMetaOptions {
  /** Inside a goal's own group the 「目标」 word is dropped — the header already says it. */
  readonly inGoalGroup?: boolean;
  /** Inside a rhythm bucket the 「定时」 word is dropped — the header already says it — and the
   *  goal the lane serves takes its place: the relation the context does not already show. */
  readonly inRhythmBucket?: boolean;
  /** The title of the goal this thread serves, resolved by the caller when it should be shown. */
  readonly goalTitle?: string;
  /** The conversation's counterpart, when it is not the main agent (「Codex · 今天 14:00 · …」). */
  readonly partnerName?: string;
  /** The conversation's last sentence (daily rows); a running or waiting thread hides it. */
  readonly preview?: string;
  /** Live streaming signal on top of `thread.state` (the breathing light; the word is not printed). */
  readonly running?: boolean;
}

/**
 * Line 2: what this conversation is (relation / counterpart), what it waits on (等你处理) or what it
 * was last about (its closing sentence), and when. A running conversation says nothing here — its
 * breathing light already says it. Each part only shows when
 * it adds something the eye cannot already get from another part.
 */
export function threadRowMeta(
  thread: ThreadRecord,
  now: Date = new Date(),
  options: ThreadRowMetaOptions = {},
): string {
  const isLane = thread.rhythmId != null;
  const relation = isLane
    ? (options.inRhythmBucket ? null : "定时")
    : thread.channelBinding?.channelName?.trim()
      || (thread.goalId != null && !options.inGoalGroup ? "目标" : null);
  // The relation line names whichever side the surrounding context does not already say.
  const servedGoal = isLane && !options.inGoalGroup && options.goalTitle?.trim() ? options.goalTitle.trim() : null;
  const waiting = thread.state === "waiting";
  const running = options.running === true || thread.state === "active";
  const statusWord = running ? null : waiting ? "等你处理" : null;
  // A running row shows nothing here — the breathing light already says it; a waiting row trades the
  // stale preview for the amber to-do word.
  const activity = running ? null : (statusWord ?? options.preview?.trim() ?? null);
  const parts = [
    relation,
    servedGoal ?? (options.partnerName?.trim() || null),
    activity,
    formatRelativeMoment(thread.updatedAt, now),
  ].filter((part): part is string => Boolean(part));
  return parts.join(" · ");
}
