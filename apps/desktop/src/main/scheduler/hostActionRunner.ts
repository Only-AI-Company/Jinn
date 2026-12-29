import type { RhythmAction } from "@shared/domain";
import { InboxSyncSkipped, InboxSyncTimeout, type InboxService } from "../domain/inboxService";
import { RhythmRunError } from "./rhythmScheduler";

export interface HostActionContext {
  readonly signal?: AbortSignal;
  /** Keeps the lane slot occupied while work the action started is still running. */
  readonly holdUntilSettled?: (work: Promise<unknown>) => void;
}

/**
 * What a host action rhythm does when it fires: call the generic source primitive, map its
 * outcomes onto the scheduler's vocabulary, and never build a session or touch a model.
 */
export function createHostActionRunner(
  inbox: Pick<InboxService, "syncSource" | "whenSyncSettled">,
): (action: RhythmAction, ctx?: HostActionContext) => Promise<void> {
  return async (action, ctx) => {
    switch (action.kind) {
      case "inbox_sync": {
        try {
          await inbox.syncSource(action.sourceId, {
            origin: "auto",
            ...(ctx?.signal ? { signal: ctx.signal } : {}),
            ...(action.maxResults !== undefined ? { maxResults: action.maxResults } : {}),
          });
          return;
        } catch (error) {
          if (error instanceof InboxSyncSkipped) throw new RhythmRunError("skipped", error.reason);
          if (error instanceof InboxSyncTimeout) {
            // The wait ended; the pull may still be running. Hold the slot until it really settles.
            ctx?.holdUntilSettled?.(inbox.whenSyncSettled(action.sourceId));
            throw new RhythmRunError(error.kind, error.message);
          }
          throw error;
        }
      }
      default:
        // A kind written by a newer build has no executor here; skipping is the honest outcome.
        throw new RhythmRunError("skipped", "宿主没有配置这个动作的执行器。");
    }
  };
}
