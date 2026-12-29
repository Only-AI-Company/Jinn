/**
 * What is typed on a terminal's line and not run yet, kept with the terminal itself. The host is
 * what writes to a terminal, so only it knows what the line is, and the line lives as long as the
 * terminal does. Until 2026-12-14 the extension that offers the terminal kept its own copy, counted
 * from what it was asked to write: a key with the parameters left at their defaults (`ctrl+l`,
 * "then Enter") emptied it, and a rebuilt extension lost it — so the same unfinished `git push`
 * was asked about before a screen refresh and ran unasked after it.
 */

/** `null`: a key the host cannot read changed the line, so what is on it is unknown until Enter runs it. */
export type PendingLine = string | null;

const NAMED_CONTROL_KEYS: Readonly<Record<string, string>> = {
  "ctrl+c": "\x03",
  "ctrl+d": "\x04",
  "ctrl+z": "\x1a",
  "ctrl+l": "\x0c",
  "ctrl+\\": "\x1c",
};

/** What reaches the terminal for a call: a named key as its character; text, with Enter appended unless the caller said not to. */
export function terminalInputFor(data: string, pressEnter: boolean): string {
  const key = NAMED_CONTROL_KEYS[data.trim().toLowerCase()];
  if (key) return key;
  return pressEnter && !data.endsWith("\r") && !data.endsWith("\n") ? `${data}\r` : data;
}

/**
 * The line still being typed after `written` reaches a terminal whose line was `previous`. Nothing
 * after Enter, after a key that kills the line, or one that quits; the same line after a key that
 * only redraws or suspends; and unknown after any other control character — completion, erasing, a
 * key of history — since what is on the line then is not known here. A line break runs what came
 * before it; what follows it in the same write is still being typed.
 */
export function lineAfter(previous: PendingLine, written: string): PendingLine {
  if (/[\x03\x04\x15\x1c]/u.test(written)) return "";
  if (written === "\x1a" || written === "\x0c") return previous;
  const lastBreak = Math.max(written.lastIndexOf("\n"), written.lastIndexOf("\r"));
  const typed = written.slice(lastBreak + 1);
  if (typed === "") return "";
  if (previous === null || (lastBreak === -1 && /[\u0000-\u0009\u000b\u000e-\u001f\u007f]/u.test(written))) return null;
  return (lastBreak === -1 ? previous : "").concat(typed).slice(-1024);
}
