/**
 * What a person delegates for one task: the sites, the kinds of action that need no further asking,
 * and when the delegation ends. Money, deletion, public publishing and sharing are not delegable
 * this way — those remain checkpoints.
 *
 * The mandate is a grant, not a copy of the action: it says "this task, under this identity, on
 * these sites, these kinds may proceed", and every action still goes through the host's checks.
 */

export interface BrowserMandateScope {
  readonly profileId: string;
  readonly site: string;
  readonly category: string;
}

export interface BrowserMandate {
  readonly threadId: string;
  /** Host-derived task:<id> or run:<id>; never provided by the model. */
  readonly scopeId: string;
  /** The browser identity the task was granted under; a switch is a new decision. */
  readonly profileId: string;
  /** The sites the task covers; finance and government sites are never written here. */
  readonly sites: readonly string[];
  /** The kinds of action allowed without asking: `send`, `authorize`; `upload` rides with them. */
  readonly categories: readonly string[];
  readonly createdAt: string;
  readonly expiresAt: string;
}

/** What a task mandate can cover. Uploads are included by the policy, not requested by the model. */
export const MANDATE_CATEGORIES: readonly string[] = ["send", "authorize"];

/** What a task mandate deliberately never covers: each of these is its own checkpoint. */
export const CHECKPOINT_CATEGORIES: readonly string[] = ["purchase", "delete", "publish", "share"];

/** The high-privilege page-script capability. It is granted per run, never inside a task mandate. */
export const SCRIPTS_CATEGORY = "scripts";
