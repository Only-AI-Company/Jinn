/**
 * The one generator for persisted entity ids (goals, rhythms, threads, tasks, artifacts, inbox
 * items, approvals, audit rows, jobs, memories, profiles, attachments, …). Shape:
 *
 *   `<prefix>-<base36 time><5 base36 random chars>`   e.g. `goal-my2h6t9xk3fm`
 *
 * Prefixes are the entity's family name and stay as they are (`thr-`, `goal-`, `rhy-`, `tsk-`, …);
 * the token is time-ordered at millisecond granularity (ids created in the same millisecond order
 * randomly) and never contains dashes inside the token. Both the Electron main process and the
 * renderer import this module, so every module creates ids the same way — no per-module generators.
 *
 * Deliberately NOT routed through here:
 * - Deterministic/dedupe ids written from a business key (`rhy-biz-daily-push`);
 * - Ephemeral renderer-side message ids and runtime turn/operation ids that never persist;
 * - Filesystem temp/staging names.
 *
 * Relationships between entities are foreign keys (`threads.rhythm_id`, `threads.goal_id`,
 * `rhythms.target_ref`), never id text: an id names one entity, period.
 */
const ID_ALPHABET = "0123456789abcdefghijklmnopqrstuvwxyz";

function randomBase36(length: number): string {
  const bytes = new Uint8Array(length);
  globalThis.crypto.getRandomValues(bytes);
  let out = "";
  for (let i = 0; i < length; i += 1) out += ID_ALPHABET[(bytes[i] ?? 0) % ID_ALPHABET.length];
  return out;
}

/** The standard id token: base36 creation time + 5 base36 random chars (≈13 chars, time-ordered). */
export function idToken(): string {
  return `${Date.now().toString(36)}${randomBase36(5)}`;
}

/** A new persisted entity id: `<prefix>-<idToken()>`. */
export function newId(prefix: string): string {
  return `${prefix}-${idToken()}`;
}
