import { expect } from "vitest";

/**
 * The same synthetic secrets, sent out by every way out — a log line, a notification, what the model
 * reads, the conversation file, output too large to send, the export — so that the ways are held to
 * one rule. Until 2026-12-14 each of the three went through as it was: a password with a variable-like
 * piece in it was taken for a reference, one beginning like a mask for a mask, and a JSON value with a
 * backslash in it matched nothing.
 */
export const SYNTHETIC_LINES: readonly string[] = [
  "password=Safe$Day23",
  "password=xxxxFictional4",
  '{"password":"Test\\\\Path123"}',
];

/** The secrets themselves, as the lines spell them. */
export const SYNTHETIC_SECRETS: readonly string[] = ["Safe$Day23", "xxxxFictional4", "Test\\\\Path123"];

/** The lines each on its own, with an ordinary line among them that must stay readable. */
export const SYNTHETIC_TEXT = [SYNTHETIC_LINES[0], "status: token: expired", ...SYNTHETIC_LINES.slice(1)].join("\n");

/** That no synthetic secret is in what went out, named by the way it went out. */
export function expectNoSyntheticSecret(out: string, exit: string): void {
  for (const secret of SYNTHETIC_SECRETS) expect(out, `${exit} still carries a synthetic secret`).not.toContain(secret);
}
