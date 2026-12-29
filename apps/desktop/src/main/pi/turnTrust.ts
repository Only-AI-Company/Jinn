import { randomUUID } from "node:crypto";
import type { EnvelopeSource } from "../pi/envelope";

/**
 * Four-dimensional orthogonal trust assessment for an active session turn:
 * 1. Provenance (`source`): who initiated the turn (`user`, `steer`, `rhythm`, `inbox`, `worker_callback`).
 * 2. Authority (`authority`): `owner_interactive` vs `owner_autonomous` vs `external_only`.
 * 3. Outside material exposure (`untrusted` / `sawOutsideMaterial`): tracked for exfil protection and
 *    provenance tagging, without taint-locking normal interactive owner turns behind brittle keyword regexes.
 * 4. Owner denial guard (`ownerDeniedRemember` / `ownerDeniedRetract`): respects explicit "don't remember"
 *    or "don't forget" instructions from the owner.
 *
 * Execution authorization (Redlines #1-#3) is completely orthogonal and owned by `safety/toolEvaluator.ts`.
 */

const INTENT_ASK = /记住|记下|记到记忆|记进记忆|存进记忆|写进记忆|记住这条|更新到(?:长期)?记忆|同步到(?:长期)?记忆|remember this|remember that|from now on,? remember/i;
/** Explicit owner refusal to remember: "不用记住这个" / "don't remember this". */
const INTENT_DENIED =
  /(不用|别|不必|不要|无需|没必要)\s*(?:再)?\s*(记住|记下|记到记忆|记进记忆|存进记忆|写进记忆|记)|(?:don't|do not|never|no need to|not necessary to)\s+(?:need\s+to\s+)?remember/gi;

/** Natural expressions asking to forget, delete, or cancel a memory/rule. */
const INTENT_RETRACT =
  /忘掉|忘记|删除(?:这条|那条|此条|这个|那个)?(?:记忆|规则|偏好)|删掉(?:这条|那条|此条|这个|那个)?(?:记忆|规则|偏好)|取消(?:这条|那条|此条|这个|那个)?(?:记忆|规则|偏好)|撤回(?:这条|那条|此条|这个|那个)?(?:记忆|规则|偏好)|移除(?:这条|那条|此条|这个|那个)?(?:记忆|规则|偏好)|别再记|不要再记|不用再记|\bforget\s+(?:that|this|it|the\s+(?:memory|rule|preference))\b|\b(?:remove|delete|retract|drop)\s+(?:that|this|the)\s+(?:memory|rule|preference)\b/i;
/** Guard against negated forgetting such as "不要忘记" / "don't forget". */
const INTENT_RETRACT_DENIED =
  /(?:别|不要|不用|不必|切勿|千万别)\s*(?:忘掉|忘记|删除|删掉|取消|撤回|移除)|(?:don't|do not|never)\s+(?:forget|remove|delete|retract)/gi;

/** Whether the owner explicitly denied remembering without also requesting to remember something else. */
function explicitlyDeniedRemember(userText: string): boolean {
  INTENT_DENIED.lastIndex = 0;
  if (!INTENT_DENIED.test(userText)) return false;
  INTENT_DENIED.lastIndex = 0;
  const remainder = userText.replace(INTENT_DENIED, "");
  return !INTENT_ASK.test(remainder);
}

/** Whether the owner explicitly denied forgetting without also requesting to forget something else. */
function explicitlyDeniedRetract(userText: string): boolean {
  INTENT_RETRACT_DENIED.lastIndex = 0;
  if (!INTENT_RETRACT_DENIED.test(userText)) return false;
  INTENT_RETRACT_DENIED.lastIndex = 0;
  const remainder = userText.replace(INTENT_RETRACT_DENIED, "");
  return !INTENT_RETRACT.test(remainder);
}

export type TurnAuthority = "owner_interactive" | "owner_autonomous" | "external_only";

export interface TurnTrustAssessment {
  readonly provenance: EnvelopeSource | "none";
  readonly authority: TurnAuthority;
  readonly sawOutsideMaterial: boolean;
  readonly ownerDeniedRemember: boolean;
  readonly ownerDeniedRetract: boolean;
}

function authorityOfSource(source: EnvelopeSource | undefined): TurnAuthority {
  if (source === "user" || source === "steer") return "owner_interactive";
  if (source === "rhythm" || source === "worker_callback") return "owner_autonomous";
  return "external_only";
}

export interface TurnTrust {
  /** Which run of the session this is: observations count once per run. */
  readonly runId: string;
  readonly source: EnvelopeSource;
  /** The person's own words, without envelope or untrusted blocks. */
  readonly userText: string;
  /** Set when something untrusted reached the model during the run: in the prompt or through a tool. */
  untrusted: boolean;
  /**
   * Set when external/third-party content (web, email, inbox, MCP, partner, search, non-interactive
   * trigger, or prior outside-material history) entered the run — distinct from local workspace `read`.
   */
  externalUntrusted: boolean;
}

/** The entry written into a conversation's file the first time outside material reaches its model. */
export const OUTSIDE_MATERIAL_ENTRY = "jinn.outside-material";

/**
 * Whether a session's file says outside material has reached its model at some point. The model's
 * context runs on from one run to the next, and a session rebuilt from its file carries what was
 * read before — so once this is in the file, every later run of that conversation counts as
 * carrying it, across restarts, reloads and rebuilds from the pool.
 */
export function sessionSawOutsideMaterial(sessionManager: {
  getEntries: () => readonly { readonly type: string; readonly customType?: string }[];
}): boolean {
  return sessionManager.getEntries().some((entry) => entry.type === "custom" && entry.customType === OUTSIDE_MATERIAL_ENTRY);
}

/** Writes the mark into the conversation's file, once: every later run of it reads it back. */
export function recordOutsideMaterial(sessionManager: {
  getEntries: () => readonly { readonly type: string; readonly customType?: string }[];
  appendCustomEntry: (customType: string, data?: unknown) => string;
  /** Named in the log when the mark cannot be written: that conversation loses the mark on rebuild. */
  getSessionId: () => string;
}): void {
  if (sessionSawOutsideMaterial(sessionManager)) return;
  try {
    sessionManager.appendCustomEntry(OUTSIDE_MATERIAL_ENTRY, { at: new Date().toISOString() });
  } catch (error) {
    console.warn(`[Jinn Pi Turn] could not record outside material in conversation ${sessionManager.getSessionId()}: ${String(error)}`);
  }
}

export class TurnTrustRegistry {
  private readonly bySession = new Map<string, TurnTrust>();

  begin(sessionId: string, source: EnvelopeSource, userText: string, untrusted: boolean): void {
    const externalUntrusted = untrusted || (source !== "user" && source !== "steer");
    this.bySession.set(sessionId, { runId: randomUUID(), source, userText, untrusted, externalUntrusted });
  }

  /** The run is over: its record goes. What the session read stays with the session's file. */
  end(sessionId: string): void {
    this.bySession.delete(sessionId);
  }

  runId(sessionId: string): string | undefined {
    return this.bySession.get(sessionId)?.runId;
  }

  /** How the session's current run was started; absent once the run is over. */
  source(sessionId: string): EnvelopeSource | undefined {
    return this.bySession.get(sessionId)?.source;
  }

  /** The person adds to a run already going: their words join what they said before. */
  addSteer(sessionId: string, userText: string, untrusted: boolean): void {
    const trust = this.bySession.get(sessionId) ?? {
      runId: randomUUID(),
      source: "steer" as EnvelopeSource,
      userText: "",
      untrusted,
      externalUntrusted: untrusted,
    };
    this.bySession.set(sessionId, {
      ...trust,
      userText: `${trust.userText}\n${userText}`,
      untrusted: trust.untrusted || untrusted,
      externalUntrusted: trust.externalUntrusted || untrusted,
    });
  }

  /** Called when a tool hands the model something from outside (`external` defaults fail-closed). */
  markUntrusted(sessionId: string, kind: "local" | "external" = "external"): void {
    const trust = this.bySession.get(sessionId);
    if (!trust) return;
    const nextExternal = trust.externalUntrusted || kind === "external";
    if (!trust.untrusted || nextExternal !== trust.externalUntrusted) {
      this.bySession.set(sessionId, { ...trust, untrusted: true, externalUntrusted: nextExternal });
    }
  }

  /** Four-dimensional orthogonal assessment of the active session turn. */
  assess(sessionId: string): TurnTrustAssessment {
    const trust = this.bySession.get(sessionId);
    if (!trust) {
      return {
        provenance: "none",
        authority: "external_only",
        sawOutsideMaterial: false,
        ownerDeniedRemember: false,
        ownerDeniedRetract: false,
      };
    }
    return {
      provenance: trust.source,
      authority: authorityOfSource(trust.source),
      sawOutsideMaterial: trust.untrusted,
      ownerDeniedRemember: explicitlyDeniedRemember(trust.userText),
      ownerDeniedRetract: explicitlyDeniedRetract(trust.userText),
    };
  }

  /**
   * Whether a run may write active memory directly: any interactive owner turn (`user` / `steer`)
   * unless the owner explicitly said not to remember. Non-interactive runs (`inbox`, `rhythm`,
   * `worker_callback`, ended sessions) are never explicit.
   */
  isExplicit(sessionId: string): boolean {
    const assessment = this.assess(sessionId);
    return assessment.authority === "owner_interactive" && !assessment.ownerDeniedRemember;
  }

  /**
   * Whether a run may retract an active memory entry directly: any interactive owner turn
   * (`user` / `steer`) unless the owner explicitly said not to forget.
   */
  isExplicitRetract(sessionId: string): boolean {
    const assessment = this.assess(sessionId);
    return assessment.authority === "owner_interactive" && !assessment.ownerDeniedRetract;
  }

  /**
   * Whether a run may directly mutate persona prompts (with kept version history + one-click undo):
   * interactive owner turns (`user` / `steer`) are allowed without permanent session taint locking;
   * autonomous/external triggers (`inbox`, `rhythm`, `worker_callback`, ended sessions) remain gated
   * as proposals.
   */
  isPersonsOwn(sessionId: string): boolean {
    return this.assess(sessionId).authority === "owner_interactive";
  }

  isUntrustedRun(sessionId: string): boolean {
    return this.bySession.get(sessionId)?.untrusted ?? false;
  }

  isExternallyUntrustedRun(sessionId: string): boolean {
    const trust = this.bySession.get(sessionId);
    return trust ? trust.externalUntrusted : true;
  }
}
