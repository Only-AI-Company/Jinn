import { tokenizeSegment } from "./shellTokens";

/**
 * The commands that run inside another part of a command: in a substitution (`$(…)`, backticks),
 * and in the body of a heredoc. Kept apart from how a command is cut up (`shellWords.ts`).
 */

/** Where the command opened at `open` closes; its own quotes and parentheses are kept apart from what is outside. */
export function closeOf(command: string, open: number): number {
  let depth = 0;
  let quote: "'" | '"' | null = null;
  for (let i = open; i < command.length; i += 1) {
    const ch = command[i]!;
    if (quote) {
      if (ch === "\\") i += 1;
      else if (ch === quote) quote = null;
    } else if (ch === "'" || ch === '"') quote = ch;
    else if (ch === "\\") i += 1;
    else if (ch === "(") depth += 1;
    else if (ch === ")") {
      depth -= 1;
      if (depth === 0) return i;
    }
  }
  // Never closed: everything after it is inside.
  return command.length - 1;
}

/** The commands run by the substitutions inside `text`, in the order they come. */
export function commandsInside(text: string): string[] {
  const found: string[] = [];
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i]!;
    if (ch === "`") {
      const close = text.indexOf("`", i + 1);
      const stop = close === -1 ? text.length - 1 : close;
      if (text.slice(i + 1, stop).trim()) found.push(text.slice(i + 1, stop));
      i = stop;
    } else if (ch === "$" && text[i + 1] === "(") {
      const stop = closeOf(text, i + 1);
      if (text.slice(i + 2, stop).trim()) found.push(text.slice(i + 2, stop));
      i = stop;
    }
  }
  return found;
}

/**
 * The heredoc a part opens, if any: `<<` outside quotes and after no backslash, wherever it stands —
 * bash ends the word before it — with the body's last line named by what follows, in this word or
 * the next. `<<<word` gives a word. A `#` at the start of a word ends the part for bash and for
 * this; `$((…))` is arithmetic. Until 2026-12-14 the words with their quotes off were read, so
 * `echo '<<EOF'` opened one, and every line after it was skipped as a body nothing would run.
 */
export function heredocIn(raw: string): { readonly delimiter: string; readonly dashes: boolean; readonly quoted: boolean } | null {
  let quote: "'" | '"' | null = null;
  for (let i = 0; i < raw.length; i += 1) {
    const ch = raw[i]!;
    if (ch === "\\" && quote !== "'") i += 1;
    else if (quote !== null) {
      if (ch === quote) quote = null;
    } else if (ch === "'" || ch === '"') quote = ch;
    else if (ch === "#" && (i === 0 || /[\s;&|({]/.test(raw[i - 1]!))) return null;
    else if (ch === "$" && raw[i + 1] === "(" && raw[i + 2] === "(") i = closeOf(raw, i + 1);
    else if (ch === "<" && raw[i + 1] === "<" && raw[i + 2] !== "<") {
      const dashes = raw[i + 2] === "-";
      i += dashes ? 3 : 2;
      while (i < raw.length && /\s/.test(raw[i]!)) i += 1;
      let word = "";
      for (; i < raw.length && !/\s/.test(raw[i]!); i += 1) word += raw[i]!;
      const name = tokenizeSegment(word).join("");
      // Not a word bash would end a body with: nothing is skipped, and the lines after are read as commands.
      if (!/^[A-Za-z_][\w-]*$/.test(name)) return null;
      return { delimiter: name, dashes, quoted: /['"]/.test(word) };
    }
  }
  return null;
}
