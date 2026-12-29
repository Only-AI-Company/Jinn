/**
 * `text` as a finished sentence. A reason that comes from somewhere else — a provider's error, the
 * person's own note — may end with a full stop or with none; the sentence that quotes it brings
 * its own, and two in a row read as a mistake. A reason cut off after `；` or `：` (until 2026-12-14
 * it read `…；。`) ends with a full stop instead.
 */
export function endedSentence(text: string): string {
  const cut = text.replace(/[；：:]$/u, "。");
  return /[。．.！!？?]$/u.test(cut) ? cut : `${cut}。`;
}
