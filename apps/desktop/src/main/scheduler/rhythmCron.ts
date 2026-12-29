import { CronExpressionParser } from "cron-parser";

/**
 * When a rhythm is next due: what time zone its schedule is read in, and the next time its
 * expression fires. Nothing here knows about rhythms themselves — only about cron and time zones.
 */

/** Host's current IANA timezone name (never silently guesses an arbitrary zone). */
export function hostTimeZone(): string {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";
  } catch {
    return "UTC";
  }
}

/** True when `tz` is a valid IANA timezone identifier accepted by `Intl.DateTimeFormat`. */
export function isValidTimeZone(tz: string): boolean {
  const trimmed = tz.trim();
  if (!trimmed) return false;
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: trimmed });
    return true;
  } catch {
    return false;
  }
}

/** Resolves an optional rhythm timezone to a validated IANA name, or `null` if invalid. */
export function resolveRhythmTimeZone(tz?: string | null): string | null {
  if (tz === undefined || tz === null || tz.trim() === "") return hostTimeZone();
  const trimmed = tz.trim();
  return isValidTimeZone(trimmed) ? trimmed : null;
}

/**
 * The next time a cron expression fires, strictly after `after`; null when the expression or IANA
 * timezone is invalid. Parsing is `cron-parser`'s (IANA time zones + DST, `7`, `MON-FRI`, `@daily`);
 * the host narrows accepted forms to standard 5-field expressions or `@name`.
 */
export function computeNextCronTime(cronExpr: string, after: Date, timezone?: string | null): Date | null {
  const expression = cronExpr.trim();
  const fields = expression.split(/\s+/);
  const accepted = expression.startsWith("@") ? fields.length === 1 : fields.length === 5;
  if (!accepted) return null;
  const tz = resolveRhythmTimeZone(timezone);
  if (!tz) return null;
  try {
    return CronExpressionParser.parse(expression, { currentDate: new Date(after.getTime()), tz }).next().toDate();
  } catch {
    return null;
  }
}
