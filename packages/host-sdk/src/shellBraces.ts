/**
 * The brace lists a shell expands in a command before it names the program. Kept apart from how a
 * command is cut up (`shellWords.ts`): one is the shell's arithmetic on words, the other is reading.
 */

/** A brace or a comma inside quotes, or after a backslash, where the shell expands nothing; put back before the words are read. */
const LITERAL_LIST_SIGN = ["\uE000", "\uE001", "\uE002"] as const;
const literalOf = (ch: string): string => (ch === "{" ? LITERAL_LIST_SIGN[0] : ch === "}" ? LITERAL_LIST_SIGN[1] : LITERAL_LIST_SIGN[2]);

function maskQuotedLists(text: string): string {
  let out = "";
  let quote: "'" | '"' | null = null;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i]!;
    // An escaped character is literal, inside double quotes and outside them.
    if (ch === "\\" && quote !== "'" && i + 1 < text.length) {
      const next = text[++i]!;
      out += ["{", "}", ","].includes(next) ? `\\${literalOf(next)}` : ch + next;
      continue;
    }
    if (quote === null) {
      if (ch === "'" || ch === '"') quote = ch;
      out += ch;
      continue;
    }
    if (ch === quote) {
      quote = null;
      out += ch;
      continue;
    }
    out += ["{", "}", ","].includes(ch) ? literalOf(ch) : ch;
  }
  return out;
}

/** The alternatives of one list: split on the commas that are its own, not on those of a list inside it. */
function splitOwnCommas(inner: string): string[] {
  const alternatives: string[] = [];
  let depth = 0;
  let current = "";
  for (const ch of inner) {
    if (ch === "{" || ch === "}") depth += ch === "{" ? 1 : -1;
    if (ch === "," && depth === 0) {
      alternatives.push(current);
      current = "";
    } else {
      current += ch;
    }
  }
  alternatives.push(current);
  return alternatives;
}

/**
 * The first brace list of a text: a brace pair with a comma of its own. Lists are taken from the
 * inside out, as the shell expands them. A brace pair without a comma is not a list — `${x}` stays.
 */
function firstBraceList(text: string): { readonly start: number; readonly end: number; readonly alternatives: readonly string[] } | null {
  const open: number[] = [];
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i]!;
    if (ch === "{") {
      // `${` opens a variable's name, not a list.
      open.push(text[i - 1] === "$" ? -1 : i);
    } else if (ch === "}" && open.length > 0) {
      const start = open.pop()!;
      if (start === -1) continue;
      const alternatives = splitOwnCommas(text.slice(start + 1, i));
      if (alternatives.length > 1) return { start, end: i, alternatives };
    }
  }
  return null;
}

/** Far more forms than a command's words could sensibly be meant to produce; past it a part is not read, and asks. */
const MAX_BRACE_FORMS = 32;

/**
 * The forms a text takes once the shell has expanded the brace lists in it: `g{it,XX} push` is
 * `git push` and `gXX push`, whatever stands in front of it (`OUT=1`, `sudo -u www`). A list is only
 * a list outside quotes and after no backslash — `'{a,b}'`, `awk -F, '{print $1,$2}'` and `\{a,b\}`
 * stay as they are. Too many forms is said by an empty list.
 */
export function expandBraceLists(text: string): string[] {
  const forms: string[] = [];
  const queue = [maskQuotedLists(text)];
  for (let q = 0; q < queue.length; q += 1) {
    const form = queue[q]!;
    const list = firstBraceList(form);
    if (list === null) {
      forms.push(form.replaceAll(LITERAL_LIST_SIGN[0], "{").replaceAll(LITERAL_LIST_SIGN[1], "}").replaceAll(LITERAL_LIST_SIGN[2], ","));
      continue;
    }
    if (forms.length + queue.length >= MAX_BRACE_FORMS) return [];
    for (const alternative of list.alternatives) queue.push(form.slice(0, list.start) + alternative + form.slice(list.end + 1));
  }
  return forms;
}
