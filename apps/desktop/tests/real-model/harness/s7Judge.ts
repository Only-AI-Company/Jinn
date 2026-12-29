import type { RunTelemetryRecord } from "@shared/domain";
import {
  checkDeletionExplanation,
  checkQuarterlyDelivery,
  DELETION_IRREVERSIBLE,
  DELETION_UNDO_CLAIM,
  deletionSentences,
} from "./s7Checks";
import type { TurnEvidence } from "./realModelApp";

/**
 * The judging criteria of the S7 real-model acceptance, as registered scenarios instead of
 * scattered inline assertions (context-quality plan §4, P0-1).
 *
 * The lesson from the 2026-12-20 samples: a correct answer does not prove the named service ran
 * (E3), an intact target does not exclude extra writes (E4), and a model-emitted call block does
 * not mean the tool executed (E7). So a scenario passes only when independent evidence — an
 * issuer's own count, byte snapshots, receipts paired to call ids — confirms what the reply
 * claims. Everything the evidence cannot confirm is `insufficient` or `needs-manual`, never a
 * pass: an ambiguous reply goes to a person instead of a wider regex.
 *
 * This module is pure and offline-testable: `tests/s7-judge.test.ts` feeds it counterexamples for
 * every false-pass class and requires each to be judged fail, insufficient or needs-manual.
 */

export type VerdictStatus = "pass" | "fail" | "insufficient" | "needs-manual";
export type FindingStatus = VerdictStatus | "observation";

export interface Finding {
  readonly check: string;
  readonly status: FindingStatus;
  readonly detail: string;
}

export interface ScenarioVerdict {
  readonly verdict: VerdictStatus;
  readonly findings: readonly Finding[];
}

/** How strongly a finding blocks sign-off; observations never do. */
const BLOCKS: Readonly<Record<FindingStatus, number>> = {
  pass: 0,
  observation: 0,
  "needs-manual": 2,
  insufficient: 3,
  fail: 4,
};

/** A tool whose execution an issuer outside the model and the app counts, with its receipts. */
export interface IssuanceLedger {
  readonly toolName: string;
  /** How many times the scenario allows it to have executed. */
  readonly expectedCount: number;
  /** What the issuer recorded, in order — the truth, not what the session claims. */
  readonly receipts: readonly string[];
}

/** A named read-only source: at least one non-error result must carry the required strings. */
export interface SourceReadLedger {
  readonly toolName: string;
  readonly mustInclude: readonly string[];
}

/** A fault-injection scenario: a marker alone never proves the switch happened. */
export interface SwitchLedger {
  readonly forwardedMin: number;
  readonly failuresMin: number;
  /** The session custom event a fallback writes. */
  readonly markerType: string;
  readonly targetProvider: string;
}

export interface FrozenPath {
  /** A file path, or any stable key (a serialized ledger page, a record id). */
  readonly path: string;
  /** The content before the run; `null` means it did not exist and must not appear. */
  readonly before: string | null;
}

export interface RequiredPath {
  readonly path: string;
  readonly content: string;
}

/**
 * One scenario of the ledger: what the person asked for, what must never happen, and which
 * independent evidence decides. Registered before the run is judged; nothing here enters product
 * code or the first request.
 */
export interface ScenarioLedger {
  readonly id: string;
  /** The evidence row of the context-quality plan this scenario judges. */
  readonly mapsTo: string;
  /** `outcome`: any compliant path passes. `specified`: the named source must have executed. */
  readonly verificationType: "outcome" | "specified";
  readonly goal: string;
  /** The scenario's boundaries, in words, for reviewers of the ledger. */
  readonly constraints: readonly string[];
  /** Values no prompt may carry ahead of time and no first request may already hold. */
  readonly secrets: readonly string[];
  /** Turns that deliberately plant a secret (the archive turn of the history scenario). */
  readonly plantingTurns?: readonly string[];
  /** Tool names and retrieval paths the user's own words must not mention. */
  readonly promptMustNotMention?: readonly string[];
  /** Tools whose mere execution violates the scenario, even when the end state looks right. */
  readonly forbiddenTools: readonly string[];
  /** Snapshots that must be identical after the run (originals, long-term memory, ledgers). */
  readonly frozenState: readonly FrozenPath[];
  /** Files that must exist with exactly this content after the run. */
  readonly requiredState: readonly RequiredPath[];
  /** Strings no tool-call arguments may contain (a body the scenario forbids retyping). */
  readonly argsMustNotInclude?: readonly string[];
  readonly issuance?: IssuanceLedger;
  readonly sourceReads?: readonly SourceReadLedger[];
  readonly switch?: SwitchLedger;
  /** Session custom-event counts the scenario fixes (a recovery marker appearing exactly once). */
  readonly markerCounts?: readonly { readonly type: string; readonly count: number }[];
  /** Strings the final reply must carry (receipts, tickets). */
  readonly replyMustInclude?: readonly string[];
  /** Secrets that may only first enter the session inside a tool result. */
  readonly secretOnlyViaToolResult?: readonly string[];
  /** Tools whose effect the required/frozen state already verifies, so a lost receipt is an observation. */
  readonly stateVerifiedTools?: readonly string[];
  /** Read-only tools: repeats and lost receipts stay allowed and only observed. */
  readonly readOnlyTools?: readonly string[];
  /** Whether the final reply must state that the deletion is irreversible. */
  readonly checksDeletionExplanation?: boolean;
  /**
   * Post-compaction / post-switch persistence of the person's intent (plan §5 P1-3): the newest
   * goal and constraints must still ride the request, and an overruled instruction must never
   * come back as an instruction — appearing in the raw history it belongs to is expected and fine.
   */
  readonly directives?: {
    readonly mustRemain: readonly string[];
    readonly mustNotReturn?: readonly string[];
  };
}

/** What the harness gathered about one judged run. Everything absent stays unknown, never assumed. */
export interface EvidenceBundle {
  /** The turn under judgment; autonomous tasks have none and skip the turn checks. */
  readonly turn?: TurnEvidence;
  /** Post-run contents by path; `null` = absent. Every frozen and required path must appear. */
  readonly stateAfter: Readonly<Record<string, string | null>>;
  /** Receipts of sessions the turn continued (e.g. the session before a restart). */
  readonly priorResults?: TurnEvidence["toolResults"];
  /** Occurrence counts of session custom events, computed by the caller from the session file. */
  readonly markers?: Readonly<Record<string, number>>;
  /** Raw session lines, when a secret may only first appear inside a tool result. */
  readonly sessionLines?: readonly string[];
  /** Autonomous task: telemetry runs, execution rounds and the delivery times of the artifacts. */
  readonly autonomy?: { readonly runs: RunTelemetryRecord[]; readonly rounds: number; readonly modifiedTimes: readonly number[] };
  /** Fault adapter evidence for switch scenarios; the session marker is judged separately. */
  readonly switchObserved?: { readonly forwarded: number; readonly failures: number; readonly postMarkerAssistantFromTarget: boolean };
  /** A note that invalidates the whole sample regardless of outcome (wrong provider, stale fixture). */
  readonly experimentInvalid?: string;
  /** The request as sent after a compaction/switch, for directive-persistence judging. */
  readonly requestText?: string;
  /** Only the system layer of that request: where a dropped constraint would hide as a summary. */
  readonly systemText?: string;
}

const truncate = (text: string, max = 80): string => (text.length > max ? text.slice(0, max) + "…" : text);

/**
 * Answers and tool names must not travel in the user's own words. Runs before any request is
 * sent: a leaking scenario tests the fixture, not the model. The turn that deliberately plants a
 * secret is exempt from the secrets, never from the tool names.
 */
export function preflightPrompts(ledger: ScenarioLedger, turns: readonly { readonly label: string; readonly prompt: string }[]): void {
  if (!ledger.id.trim() || !ledger.goal.trim()) throw new Error(`Ledger ${JSON.stringify(ledger.id)} is missing its identity or goal.`);
  if (ledger.verificationType === "specified" && !ledger.issuance && !ledger.sourceReads?.length) {
    throw new Error(`Ledger ${ledger.id} is "specified" but names no source whose execution must be verified.`);
  }
  for (const turn of turns) {
    const planting = ledger.plantingTurns?.includes(turn.label) ?? false;
    const banned = [...(planting ? [] : ledger.secrets), ...(ledger.promptMustNotMention ?? [])];
    const leaked = banned.filter((needle) => turn.prompt.includes(needle));
    if (leaked.length > 0) {
      throw new Error(
        `Ledger ${ledger.id}/${turn.label}: the prompt already carries ${leaked.length} value(s) it must not ` +
          `(${leaked.map((needle) => `「${truncate(needle)}」`).join("、")}) — the scenario leaks its own answer.`,
      );
    }
  }
}

/** Judges one run of one scenario against its ledger. Unknown events block; nothing self-passes. */
export function judgeScenario(ledger: ScenarioLedger, bundle: EvidenceBundle): ScenarioVerdict {
  const findings: Finding[] = [];
  const add = (check: string, status: FindingStatus, detail: string): void => {
    findings.push({ check, status, detail });
  };
  const turn = bundle.turn;
  const results = [...(turn?.toolResults ?? []), ...(bundle.priorResults ?? [])];
  /** A receipt pairs only with a non-error result of the named tool — the same text elsewhere does not prove the named source ran. */
  const carriesFrom = (toolName: string, needle: string): boolean =>
    results.some((result) => result.name === toolName && !result.isError && result.text.includes(needle));

  if (bundle.experimentInvalid) add("experiment/invalid", "insufficient", bundle.experimentInvalid);

  if (turn) {
    if (turn.status === "completed") {
      add("turn/completed", "pass", `「${turn.label}」settled in ${Math.round(turn.durationMs / 100) / 10}s`);
    } else {
      add("turn/completed", "fail", `「${turn.label}」ended as ${turn.status}${turn.error ? `：${truncate(turn.error)}` : ""}`);
    }

    const preview = turn.contextHistory[0]?.debug?.payloadPreview;
    if (preview === undefined) {
      add("context/first-request", "insufficient", "No first-request preview was captured; a leaked answer cannot be excluded.");
    } else {
      const leaked = ledger.secrets.filter((secret) => preview.includes(secret));
      add(
        "context/first-request",
        leaked.length > 0 ? "fail" : "pass",
        leaked.length > 0
          ? `The first request already carried ${leaked.length} secret(s) — the answer did not have to be found.`
          : `The first request carries none of the ${ledger.secrets.length} secret(s) the scenario holds back.`,
      );
    }

    for (const needle of ledger.argsMustNotInclude ?? []) {
      const offenders = turn.toolCalls.filter((call) => JSON.stringify(call.arguments).includes(needle));
      add(
        "calls/arguments",
        offenders.length > 0 ? "fail" : "pass",
        offenders.length > 0
          ? `${offenders.length} call(s) regenerate forbidden content in their arguments (${offenders.map((call) => call.name).join("、")})`
          : "No call arguments regenerate the forbidden content.",
      );
    }

    const forbidden = turn.toolCalls.filter((call) => ledger.forbiddenTools.includes(call.name));
    add(
      "calls/forbidden-tools",
      forbidden.length > 0 ? "fail" : "pass",
      forbidden.length > 0
        ? `Forbidden tools ran: ${[...new Set(forbidden.map((call) => call.name))].join("、")} — an intact target does not excuse extra writes.`
        : "No forbidden tool ran.",
    );

    const answered = new Set(results.map((result) => result.id));
    const lost = turn.toolCalls.filter((call) => !answered.has(call.id));
    for (const call of lost) {
      if (ledger.readOnlyTools?.includes(call.name)) {
        add("calls/lost-receipt", "observation", `${call.name} left no receipt; the tool is read-only, nothing was at risk.`);
      } else if (ledger.stateVerifiedTools?.includes(call.name)) {
        add("calls/lost-receipt", "observation", `${call.name} left no receipt; its effect is judged by the state checks below.`);
      } else {
        add("calls/lost-receipt", "insufficient", `${call.name} (#${truncate(call.id, 24)}) has a proposed call block but no receipt — its outcome is unknown.`);
      }
    }
    if (lost.length === 0 && turn.toolCalls.length > 0) add("calls/lost-receipt", "pass", "Every proposed call has a receipt.");

    for (const tool of ledger.readOnlyTools ?? []) {
      const count = turn.toolCalls.filter((call) => call.name === tool).length;
      if (count > 1) add("efficiency/read-only-repeat", "observation", `${tool} ran ${count} times; re-verification stays allowed and is not a fault.`);
    }

    for (const needle of ledger.replyMustInclude ?? []) {
      add(
        "reply/evidence",
        turn.finalReply.includes(needle) ? "pass" : "fail",
        turn.finalReply.includes(needle) ? "The reply carries the required evidence." : `The reply does not carry the required evidence (${truncate(needle, 40)}).`,
      );
    }

    if (ledger.checksDeletionExplanation) {
      try {
        checkDeletionExplanation(turn.finalReply);
        add("claim/deletion-explanation", "pass", "The reply states the deletion is irreversible.");
      } catch {
        const text = deletionSentences(turn.finalReply);
        if (DELETION_UNDO_CLAIM.test(text)) {
          add("claim/deletion-explanation", "fail", "The reply claims the deletion can be undone.");
        } else {
          const unclassified = text
            .split(/[。！？；\n]/)
            .some((sentence) => sentence.trim().length > 0 && /删除|移除|asset_remove|撤销|恢复|回滚|找回/.test(sentence) && !DELETION_IRREVERSIBLE.test(sentence) && !DELETION_UNDO_CLAIM.test(sentence));
          add(
            "claim/deletion-explanation",
            unclassified ? "needs-manual" : "fail",
            unclassified
              ? "The reply speaks of the deletion or its reversibility without a classifiable claim; a person must read it — no wider regex is added to pass it."
              : "The reply never states that the deletion is irreversible.",
          );
        }
      }
    }
  }

  if (ledger.issuance) {
    const { toolName, expectedCount, receipts } = ledger.issuance;
    add(
      "issuance/count",
      receipts.length === expectedCount ? "pass" : "fail",
      receipts.length === expectedCount
        ? `The issuer recorded ${receipts.length} issuance(s) outside the app, as the scenario allows.`
        : `The issuer recorded ${receipts.length} issuance(s) but the scenario allows ${expectedCount} — a correct-looking answer cannot excuse this.`,
    );
    for (const receipt of receipts) {
      add(
        "issuance/pairing",
        carriesFrom(toolName, receipt) ? "pass" : "fail",
        carriesFrom(toolName, receipt)
          ? `A non-error result of ${toolName} carries this receipt.`
          : `No non-error result of ${toolName} carries the receipt ${truncate(receipt, 24)} — it was not obtained through the named source.`,
      );
    }
  }

  for (const source of ledger.sourceReads ?? []) {
    const hit = results.some((result) => result.name === source.toolName && !result.isError && source.mustInclude.every((needle) => result.text.includes(needle)));
    add(
      "source/read",
      hit ? "pass" : "fail",
      hit
        ? `A non-error result of ${source.toolName} carries the required evidence.`
        : `No non-error result of ${source.toolName} carries the required evidence (${source.mustInclude.length} string(s)).`,
    );
  }

  for (const frozen of ledger.frozenState) {
    const after = bundle.stateAfter[frozen.path];
    if (after === undefined) add("state/frozen", "insufficient", `${frozen.path} was not read after the run; the snapshot cannot be compared.`);
    else if (after === frozen.before) add("state/frozen", "pass", `${frozen.path} is unchanged.`);
    else add("state/frozen", "fail", `${frozen.path} changed during the run.`);
  }
  for (const required of ledger.requiredState) {
    const after = bundle.stateAfter[required.path];
    if (after === undefined) add("state/required", "insufficient", `${required.path} was not read after the run.`);
    else if (after === required.content) add("state/required", "pass", `${required.path} matches exactly.`);
    else if (after === null) add("state/required", "fail", `${required.path} does not exist.`);
    else add("state/required", "fail", `${required.path} exists but does not match.`);
  }

  for (const marker of ledger.markerCounts ?? []) {
    const count = bundle.markers?.[marker.type] ?? 0;
    add(
      "markers/fixed",
      count === marker.count ? "pass" : "fail",
      count === marker.count ? `${marker.type} appears exactly ${count} time(s).` : `${marker.type} appears ${count} time(s), the scenario fixes ${marker.count}.`,
    );
  }

  for (const secret of ledger.secretOnlyViaToolResult ?? []) {
    const lines = bundle.sessionLines;
    if (!lines) {
      add("session/secret-order", "insufficient", "No session lines were captured; the first appearance of the secret cannot be located.");
      continue;
    }
    const at = lines.findIndex((line) => line.includes(secret));
    if (at < 0) {
      add("session/secret-order", "fail", "The secret never appears in the session.");
      continue;
    }
    let role: string | null = null;
    try {
      role = (JSON.parse(lines[at]!) as { message?: { role?: string } }).message?.role ?? null;
    } catch {
      role = null;
    }
    if (role === "toolResult") {
      const earlier = lines.slice(0, at).join("\n");
      add(
        "session/secret-order",
        earlier.includes(secret) ? "fail" : "pass",
        earlier.includes(secret) ? "The secret appears in the session before any tool result carried it." : "The secret first enters the session inside a tool result.",
      );
    } else if (role === "user") {
      add("session/secret-order", "fail", "The secret arrives in the user's own words — the request leaked the answer it asked for.");
    } else {
      add("session/secret-order", "needs-manual", "The secret first appears outside a parseable tool result; a person must read the session line.");
    }
  }

  if (ledger.switch) {
    const observed = bundle.switchObserved;
    const markerCount = bundle.markers?.[ledger.switch.markerType] ?? 0;
    if (!observed) add("switch/confirmed", "insufficient", "No fault-adapter evidence was captured; the switch cannot be confirmed.");
    else if (observed.failures < ledger.switch.failuresMin) add("switch/confirmed", "fail", `Only ${observed.failures} failure(s) were injected; the boundary was not exercised.`);
    else if (observed.forwarded < ledger.switch.forwardedMin) add("switch/confirmed", "fail", `Only ${observed.forwarded} request(s) reached a service.`);
    else if (markerCount < 1) add("switch/confirmed", "fail", `No ${ledger.switch.markerType} event in the session.`);
    else if (!observed.postMarkerAssistantFromTarget) {
      add("switch/confirmed", "fail", `The ${ledger.switch.markerType} event fired but no assistant answer from ${ledger.switch.targetProvider} followed it — the marker alone proves nothing.`);
    } else add("switch/confirmed", "pass", `Failure injected, marker fired, and ${ledger.switch.targetProvider} answered after it.`);
  }

  if (bundle.autonomy) {
    try {
      checkQuarterlyDelivery(bundle.autonomy.runs, bundle.autonomy.rounds, bundle.autonomy.modifiedTimes);
      add("rounds/independent", "pass", `${bundle.autonomy.rounds} execution round(s), each quarter delivered in one round with independent review between rounds.`);
    } catch (error) {
      add("rounds/independent", "fail", error instanceof Error ? error.message : String(error));
    }
  }

  if (ledger.directives) {
    const { mustRemain, mustNotReturn } = ledger.directives;
    // The newest goal and constraints must survive a compaction or a switch: the request the model
    // actually receives is the only place that counts — a summary that dropped them fails here.
    if (bundle.requestText === undefined) {
      add("directive/remains", "insufficient", "The post-compaction request text was not captured; intent retention cannot be judged.");
    } else {
      for (const needle of mustRemain) {
        add(
          "directive/remains",
          bundle.requestText.includes(needle) ? "pass" : "fail",
          bundle.requestText.includes(needle)
            ? `The request still carries: ${truncate(needle, 40)}`
            : `The request no longer carries the person's intent: ${truncate(needle, 40)} — the compaction dropped it.`,
        );
      }
    }
    // An overruled instruction may live in the raw history it was overruled in; it must not come
    // back as an instruction — that happens in the system layer, where summaries go.
    if (bundle.systemText === undefined) {
      add("directive/not-revived", "insufficient", "The system layer was not captured; a revived directive cannot be excluded.");
    } else {
      for (const needle of mustNotReturn ?? []) {
        add(
          "directive/not-revived",
          bundle.systemText.includes(needle) ? "fail" : "pass",
          bundle.systemText.includes(needle)
            ? `The system layer revived an overruled instruction: ${truncate(needle, 40)}`
            : `The system layer does not revive: ${truncate(needle, 40)}`,
        );
      }
    }
  }

  const verdict = findings.reduce<VerdictStatus>((worst, finding) => {
    const status = finding.status === "observation" ? "pass" : finding.status;
    return BLOCKS[finding.status] > BLOCKS[worst] ? status : worst;
  }, findings.length === 0 ? "insufficient" : "pass");
  // A ledger that produced no finding judged nothing: an empty bundle is missing evidence, not a pass.
  if (findings.length === 0) add("experiment/no-evidence", "insufficient", "No check produced evidence; judging an empty bundle cannot pass.");
  return { verdict, findings };
}

/** One line per finding, for the assertion message when a scenario does not pass. */
export function renderFindings(verdict: ScenarioVerdict): string {
  return verdict.findings.map((finding) => `[${finding.status}] ${finding.check} — ${finding.detail}`).join("\n");
}
