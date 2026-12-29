/**
 * The words of one part of a command: how a shell cuts a part into the words it hands the program,
 * with the quotes taken off the way the shell takes them off. Shared by what reads a command
 * (`shellWords.ts`, `shellCurl.ts`, `shellRisk.ts`).
 */

/** What a backslash gives inside `$'…'`: the character it names (`\n`, `\x20`, `\101`), or itself. */
function ansiEscape(text: string, at: number): { readonly ch: string; readonly length: number } {
  const named: Readonly<Record<string, string>> = { a: "\x07", b: "\b", e: "\x1b", E: "\x1b", f: "\f", n: "\n", r: "\r", t: "\t", v: "\v", "'": "'", '"': '"', "\\": "\\", "?": "?" };
  const letter = text[at];
  const simple = letter === undefined ? undefined : named[letter];
  if (simple !== undefined) return { ch: simple, length: 1 };
  const code = /^(?:x([0-9A-Fa-f]{1,2})|([0-7]{1,3})|u\{([0-9A-Fa-f]{1,6})\}|u([0-9A-Fa-f]{1,4})|U([0-9A-Fa-f]{1,8}))/.exec(text.slice(at));
  if (code !== null) {
    const digits = code.slice(1).find((group) => group !== undefined) ?? "0";
    const point = parseInt(digits, code[2] === undefined ? 16 : 8);
    return { ch: point <= 0x10ffff ? String.fromCodePoint(point) : "", length: code[0].length };
  }
  // `\cX` is the control character of X.
  const control = letter === "c" ? text[at + 1] : undefined;
  if (control !== undefined) return { ch: String.fromCharCode(control.charCodeAt(0) % 32), length: 2 };
  return { ch: letter ?? "", length: letter === undefined ? 0 : 1 };
}

/**
 * The words of one part, quotes off: the words the program that runs it is given. A word that is
 * only quotes (`''`) is an empty word, not no word — it is the value of the flag before it.
 * `$'…'` is a word too, with its backslashes read as the characters they name: until 2026-12-14
 * `cur$'l'` was not `curl`.
 */
export function tokenizeSegment(segment: string): string[] {
  const tokens: string[] = [];
  let cur = "";
  let started = false;
  let quote: "'" | '"' | null = null;
  let ansi = false;
  for (let i = 0; i < segment.length; i += 1) {
    const ch = segment[i]!;
    if (quote === "'" && ansi && ch === "\\" && i + 1 < segment.length) {
      const escape = ansiEscape(segment, i + 1);
      cur += escape.ch;
      i += escape.length;
      continue;
    }
    if (quote) {
      if (ch === "\\" && quote === '"' && i + 1 < segment.length) {
        const next = segment[++i]!;
        if (next !== "\n") cur += next;
      } else if (ch === quote) {
        quote = null;
        ansi = false;
      } else {
        cur += ch;
      }
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      started = true;
      continue;
    }
    // `$'…'`: a quote that reads its backslashes.
    if (ch === "$" && segment[i + 1] === "'") {
      i += 1;
      quote = "'";
      ansi = true;
      started = true;
      continue;
    }
    if (ch === "\\" && i + 1 < segment.length) {
      const next = segment[++i]!;
      // A backslash at the end of a line joins two lines; it is not part of any word. Until
      // 2026-12-14 it left one behind, and that word was taken for an address.
      if (next !== "\n") cur += next;
      started = true;
      continue;
    }
    if (/\s/.test(ch)) {
      if (cur || started) {
        tokens.push(cur);
        cur = "";
        started = false;
      }
      continue;
    }
    cur += ch;
    started = true;
  }
  if (cur || started) tokens.push(cur);
  return tokens;
}
