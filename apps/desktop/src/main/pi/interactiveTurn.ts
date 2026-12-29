import type { TelemetryTriggerSource, ThreadRecord } from "@shared/domain";

/**
 * The one judgement of whether a turn runs as the person's own conversation.
 *
 * Only a plain user message on a non-rhythm thread is interactive. Every scheduled (`rhythm`),
 * worker-callback (`worker_callback`), inbox-batch (`inbox`) and partner-job (`partner_job`) source
 * runs unattended: it never inherits the thread's relaxed conversational permission preset, and it
 * never counts as the person watching (RhythmScheduler yielding). Before 2026-12-26 any source
 * except `rhythm` built an interactive session, so a proposal resumed by a worker callback could
 * pick up full local execution with nobody at the keyboard.
 *
 * S1 extends this with `threads.system_kind`: a system background thread will never be interactive.
 */
export function isInteractiveTurn(
  thread: Pick<ThreadRecord, "rhythmId" | "systemKind">,
  triggerSource?: TelemetryTriggerSource | null,
): boolean {
  if (thread.rhythmId) return false;
  // A system background thread (v26 `system_kind`, e.g. workflow arbitration) is never the
  // person's conversation, whatever the trigger or the restart says.
  if (thread.systemKind != null) return false;
  // No explicit trigger (e.g. session rotation rebuilding the thread's own session): the thread's
  // own nature decides.
  if (triggerSource === undefined || triggerSource === null) return true;
  return triggerSource === "user";
}
