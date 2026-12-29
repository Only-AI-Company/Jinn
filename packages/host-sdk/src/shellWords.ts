/**
 * How a shell command is cut into the parts the shell runs one after another, shared by what reads
 * it. The words of each part (`shellTokens.ts`) and the commands that run inside another
 * (`shellInner.ts`) are cut apart elsewhere. A quote means nothing to a shell — `"git"`, `g'it'`
 * and `git` run the same program — so it must mean nothing to whatever reads the command.
 *
 * What a program is only given never runs: a message, a search, words echoed, the body of a heredoc
 * a file or a filter reads. Until 2026-12-14 each was read as the command it spelled, and
 * `git commit -m "how npm publish works"` asked for approval. What is given to a shell runs, and is
 * cut out and read as commands of its own.
 */

import { closeOf, commandsInside, heredocIn } from "./shellInner";
import { tokenizeSegment } from "./shellTokens";

/** One part of a command. */
export interface ShellPart {
  /** As the shell runs it, quotes in. */
  readonly raw: string;
  /** Whether its words can name a command. A reader's (`echo "git push"`) cannot. */
  readonly said: boolean;
  /** What to read in its place when some of what it was given is text that never runs. */
  readonly read?: string;
}

/** Programs that only say what they are given; none of it runs. */
const READERS = new Set(["echo", "printf", "man", "true", "false", ":", "which", "type", "whereis"]);

/** Programs whose free words are text to look for and never a command. */
const SEARCHERS = new Set(["grep", "egrep", "fgrep", "rg", "ag"]);

/** Programs that only run the one named after them; that one is the command's. */
export const WRAPPERS = new Set(["sudo", "env", "nohup", "time", "command", "exec", "nice", "caffeinate", "builtin"]);

/** Programs that run the one named after their own options: `xargs -n1 curl …`, `timeout 10 git …`. */
const RUNNERS = new Set(["xargs", "timeout", "parallel", "watch", "setsid", "stdbuf", "flock", "strace", "ltrace", "doas", "pkexec"]);

/** What `find` writes before the program it runs: `-exec git push …`. */
const EXEC_MARKS = new Set(["-exec", "-execdir", "-ok", "-okdir"]);

/** Words a shell puts in front of a command that name no program: `{ curl …; }`, `( git push )`, `! git push`, `then git push`. */
const LEAD_WORDS = new Set(["{", "(", "!", "then", "else", "do", "elif", "if", "while", "until"]);

/** What runs a program by its name and leaves the program's own words after it: `npx eslint --fix .`, `corepack pnpm publish`. */
const LAUNCHERS = new Set(["npx", "bunx", "corepack"]);

/** The package managers, and the word of one that runs what follows: `pnpm exec …`, `yarn dlx …`, `bun x …`. */
const PACKAGE_MANAGERS = new Set(["npm", "pnpm", "yarn", "bun"]);
const LAUNCH_WORDS = new Set(["exec", "x", "dlx"]);

/**
 * Whether a word in front of a program is a redirection, and where its target is: the word after
 * it (`> out.txt`, `2> log`) or the rest of this one (`2>/dev/null`, `2>&1`). Until 2026-12-14
 * `2>/dev/null docker push …` was read as a program called `2>/dev/null`, and pushed unasked.
 */
function redirection(token: string): "none" | "next word" | "own word" {
  const match = /^&?\d*(?:<<|>>|[<>])(.*)$/su.exec(token);
  if (match === null) return "none";
  return match[1] === "" || match[1] === "&" ? "next word" : "own word";
}

/**
 * Where a package manager says it runs what follows (`pnpm --filter a exec …`), when it does: before
 * any program it was given. However far in the word is written — until 2026-12-14 it was looked for
 * three words in at most, and `pnpm -r --filter ui exec gh pr create` was read as pnpm's own.
 */
function launchWordAt(tokens: readonly string[], from: number): number {
  for (let i = from; i < tokens.length; i += 1) {
    if (LAUNCH_WORDS.has(tokens[i]!)) return i;
    if (KNOWN_PROGRAMS.has(programName(tokens[i]!))) return -1;
  }
  return -1;
}

/** Shells. They run as commands what they are given after `-c`, and what reaches their input. */
const INTERPRETERS = new Set(["sh", "bash", "zsh", "dash", "ksh", "mksh", "ash", "fish", "csh", "tcsh"]);

/**
 * The names a reader of commands reads by. Behind a launcher they tell which word is the program
 * (`sudo -u www git push`): the first word there that names one.
 */
const KNOWN_PROGRAMS = new Set([
  ...READERS,
  ...INTERPRETERS,
  ...WRAPPERS,
  ...RUNNERS,
  "eval",
  "git",
  "git-push",
  "npm",
  "pnpm",
  "yarn",
  "gh",
  "wget",
  "scp",
  "sftp",
  "sendmail",
  "rsync",
  "vercel",
  "netlify",
  "fly",
  "flyctl",
  "docker",
  "curl",
]);

/**
 * git's options whose value takes the next word. `-c`'s value is mostly a `key=value` pair, and is
 * passed as one; written in two (`-c 'alias.x !g'`) it is passed here, so that what git is asked
 * to do is still found. Until 2026-12-14 the pair was passed only when it held a `=`, and
 * `git -c 'alias.x !g' push` was read as asking git for `alias.x !g`.
 */
const GIT_OPTIONS_WITH_VALUE = new Set(["-C", "-c", "--git-dir", "--work-tree", "--namespace", "--exec-path", "--super-prefix"]);

const isAssignment = (token: string): boolean => /^[A-Za-z_][\w]*=/.test(token);

/**
 * The program's own name in a word. A path to it ends at its last `/`, and what the shell put in
 * front of it says where the command runs, not which program it is: `X=$(which curl)` names `which`.
 */
export function programName(token: string): string {
  const name = token.replace(/^[A-Za-z_][\w]*=/, "").replace(/^[`$({<!&>]+/, "").replace(/[})`]+$/, "");
  return name.slice(name.lastIndexOf("/") + 1);
}

/**
 * Where the program of a part is named. In front of it: the words that set a variable for it, the
 * ones a shell puts there that name nothing, and a redirection with its target. Behind a wrapper,
 * a runner or a launcher the next word may be the value of one of its options (`sudo -u www git
 * push`), so the program is the first word there that names one. Until 2026-12-14 a redirection
 * in front was taken for the program, and so was a package manager that only launches one
 * (`npx gh release create`).
 */
export function programAt(tokens: readonly string[]): number {
  let at = 0;
  while (at < tokens.length) {
    const token = tokens[at]!;
    const target = redirection(token);
    if (target === "next word") at += 2;
    else if (target !== "none" || isAssignment(token) || LEAD_WORDS.has(token)) at += 1;
    else break;
  }
  if (at >= tokens.length) return -1;
  const first = programName(tokens[at]!);
  const launch = PACKAGE_MANAGERS.has(first) ? launchWordAt(tokens, at + 1) : -1;
  if (launch < 0 && !WRAPPERS.has(first) && !RUNNERS.has(first) && !LAUNCHERS.has(first)) {
    // `find … -exec git push …` runs the program named after the mark.
    const mark = tokens.findIndex((token) => EXEC_MARKS.has(token));
    if (!READERS.has(first) && !SEARCHERS.has(first) && mark >= 0 && mark + 1 < tokens.length) return mark + 1;
    return at;
  }
  let i = Math.max(launch, at) + 1;
  while (i < tokens.length) {
    const token = tokens[i]!;
    const target = redirection(token);
    if (target === "next word") i += 2;
    else if (target !== "none" || isAssignment(token) || token.startsWith("-")) i += 1;
    else {
      const named = programName(token);
      if (WRAPPERS.has(named) || RUNNERS.has(named) || LAUNCHERS.has(named)) i += 1;
      else if (KNOWN_PROGRAMS.has(named)) {
        // A package manager met here may launch the program in its turn (`npx pnpm exec docker push`).
        const again = PACKAGE_MANAGERS.has(named) ? launchWordAt(tokens, i + 1) : -1;
        if (again < 0) return i;
        i = again + 1;
      } else i += 1;
    }
  }
  return -1;
}

/** The program a part runs, where its words so far name one. */
function programNamed(tokens: readonly string[]): string | null {
  const at = programAt(tokens);
  return at < 0 ? null : programName(tokens[at]!);
}

/** `command -v git push` says whether they exist; none of it runs. */
function lookupOnly(tokens: readonly string[]): boolean {
  const at = tokens.findIndex((token) => programName(token) === "command");
  return at >= 0 && (tokens[at + 1] === "-v" || tokens[at + 1] === "-V");
}

/**
 * Where what git is asked to do is named: past its own options, past the value of a path one, and
 * past a `key=value` pair (`-c user.name=x`), which is a setting and never what git is asked to do.
 */
export function gitSubcommandAt(tokens: readonly string[], at: number): number {
  for (let i = at + 1; i < tokens.length; i += 1) {
    const token = tokens[i]!;
    if (token.startsWith("-")) {
      if (GIT_OPTIONS_WITH_VALUE.has(token) && !token.includes("=")) i += 1;
      continue;
    }
    if (token.includes("=")) continue;
    return i;
  }
  return -1;
}

/**
 * An alias git runs for one command is a shell command (`git -c alias.x='!curl …' x`). One it is
 * only told about (`git config alias.x '!git push'`) is written down and runs nothing here.
 */
function commandsOfAliases(tokens: readonly string[], at: number): string[] {
  const where = gitSubcommandAt(tokens, at);
  if (where < 0 || tokens[where] === "config") return [];
  const commands: string[] = [];
  for (let i = at + 1; i < where; i += 1) {
    const alias = /^alias\.[^=]+=!(.+)$/s.exec(tokens[i]!);
    if (alias) commands.push(alias[1]!);
  }
  return commands;
}

/** What a shell is given to run after `-c`, and where: the rest of that word (`-c'git push'`), or the word after it. */
function shellArgumentAt(tokens: readonly string[], at: number): { readonly index: number; readonly text: string } | null {
  for (let i = at + 1; i < tokens.length; i += 1) {
    const token = tokens[i]!;
    // A long option is not looked into: the `c` of `--norc` names no flag.
    if (!token.startsWith("-") || token.startsWith("--")) continue;
    const c = token.indexOf("c");
    if (c === -1) continue;
    const text = token.length > c + 1 ? token.slice(c + 1) : tokens[i + 1];
    return text === undefined ? null : { index: i, text };
  }
  return null;
}

/** Whether a part is a shell waiting for commands on its input (`bash <<EOF`, `cat <<EOF | sh`). */
function readsCommandsFromInput(part: ShellPart): boolean {
  const tokens = tokenizeSegment(part.read ?? part.raw);
  const at = programAt(tokens);
  if (at < 0) return false;
  return INTERPRETERS.has(programName(tokens[at]!)) && shellArgumentAt(tokens, at) === null;
}

/** What a reader says, with its own flags left out: what a shell it is piped into runs (`echo 'git push' | sh`). */
function saidBy(raw: string): string {
  const tokens = tokenizeSegment(raw);
  const at = programAt(tokens);
  const words: string[] = [];
  for (let i = at + 1; i < tokens.length; i += 1) {
    const token = tokens[i]!;
    // `printf -v NAME` gives its text to a variable.
    if (token === "-v") i += 1;
    else if (token !== "--" && !token.startsWith("-")) words.push(token);
  }
  return words.join(" ").replace(/\\n/g, "\n");
}

/** What a program is given as one word on its input: after `<<<`. */
function hereStrings(tokens: readonly string[], at: number): string[] {
  const given: string[] = [];
  for (let i = at + 1; i < tokens.length; i += 1) {
    if (tokens[i] === "<<<") given.push(tokens[i + 1] ?? "");
    else if (tokens[i]!.startsWith("<<<")) given.push(tokens[i]!.slice(3));
  }
  return given.filter((word) => word.trim() !== "");
}

/**
 * The positions of the words of a part that are text a program only reads: the message after
 * `git commit -m`, or what a search looks for. Given as positions, so that what runs inside them
 * is read on its own first.
 */
function textReadBy(tokens: readonly string[]): number[] {
  const at = programAt(tokens);
  if (at < 0) return [];
  const program = programName(tokens[at]!);
  const blanked: number[] = [];
  let takesNext = false;
  let lookedFor = false;
  const gitAt = program === "git" ? gitSubcommandAt(tokens, at) : -1;
  const asked = gitAt < 0 ? null : tokens[gitAt]!;
  for (let i = at + 1; i < tokens.length; i += 1) {
    const token = tokens[i]!;
    if (takesNext) {
      blanked.push(i);
      takesNext = false;
    } else if (token.startsWith("<<<")) {
      // What a program is given as one word on its input (`cat <<< "git push"`) says it; none runs.
      if (token === "<<<") takesNext = true;
      else blanked.push(i);
    } else if (asked !== null && i >= gitAt && (asked === "grep" || asked === "config")) {
      // `git grep 'git push'` looks for it; `git config alias.x '!git push'` writes it down. Nothing in either runs.
      blanked.push(i);
    } else if (program === "git" && /^(?:-[A-Za-z]*[mF]|--(?:message|file|fixup|squash|author|grep|committer))/.test(token)) {
      // The message is the word after, unless it is written in the same word (`-Ffile`, `--message=…`).
      if (/^(?:-[A-Za-z]*[mF]|--\S+)$/.test(token)) takesNext = true;
      blanked.push(i);
    } else if (SEARCHERS.has(program)) {
      if (/^(?:-e|-f|--regexp|--file)$/.test(token)) takesNext = true;
      else if (/^(?:-[ef].+|--(?:regexp|file)=)/.test(token)) blanked.push(i);
      // The first free word is what is looked for; the ones after it are files.
      else if (!token.startsWith("-") && !lookedFor) {
        blanked.push(i);
        lookedFor = true;
      }
    }
  }
  return blanked;
}

/**
 * A part with the bracket that closes what holds it taken off the end: `( docker push a )`,
 * `X=$(gh pr create)`. The shell gives no program that bracket. Until 2026-12-14 `create)` was read
 * as gh's verb, and was none. A `}` is taken off only when a `{` opened the part: elsewhere it
 * belongs to a word (`xargs -I{}`).
 */
function closersOff(raw: string): string {
  const group = raw.trimStart().startsWith("{");
  for (;;) {
    let end = -1;
    let quote: "'" | '"' | null = null;
    for (let i = 0; i < raw.length; i += 1) {
      const ch = raw[i]!;
      if (quote) {
        if (ch === "\\") i += 1;
        else if (ch === quote) quote = null;
      } else if (ch === "'" || ch === '"') quote = ch;
      else if (ch === "\\") i += 1;
      else if (ch === ")" || (group && ch === "}")) end = i;
    }
    if (end < 0 || raw.slice(end + 1).trim() !== "") return raw;
    raw = raw.slice(0, end).trimEnd();
  }
}

function partOf(raw: string, queue: string[], pipedFrom: string | null): ShellPart {
  raw = closersOff(raw);
  const tokens = tokenizeSegment(raw);
  const at = programAt(tokens);
  const program = at < 0 ? null : programName(tokens[at]!);
  if (lookupOnly(tokens) || READERS.has(program ?? "")) return { raw, said: false };
  // `eval "git push"` runs what it is given as a command of the shell's own.
  if (program === "eval") {
    queue.push(tokens.slice(at + 1).join(" "));
    return { raw, said: true, read: "" };
  }
  const blanked = textReadBy(tokens);
  const shell = program !== null && INTERPRETERS.has(program);
  const argument = shell ? shellArgumentAt(tokens, at) : null;
  if (argument !== null) {
    // What a shell is given after `-c` is read as commands of its own; here it is only words it was given.
    queue.push(argument.text);
    const attached = tokens[argument.index]!.length > tokens[argument.index]!.indexOf("c") + 1;
    blanked.push(argument.index + (attached ? 0 : 1));
  } else if (shell) {
    // What reaches a shell's input is commands: what a reader before the pipe said, or a word after `<<<`.
    if (pipedFrom !== null) queue.push(saidBy(pipedFrom));
    queue.push(...hereStrings(tokens, at));
  }
  if (program === "git") queue.push(...commandsOfAliases(tokens, at));
  if (blanked.length === 0) return { raw, said: true };
  for (const position of blanked) queue.push(...commandsInside(tokens[position] ?? ""));
  return { raw, said: true, read: tokens.map((token, position) => (blanked.includes(position) ? "''" : token)).join(" ") };
}

export function splitShellSegments(command: string): ShellPart[] {
  const parts: ShellPart[] = [];
  // Commands found inside others are read after the one they were found in.
  const queue: string[] = [command];
  for (let q = 0; q < queue.length; q += 1) {
    const text = queue[q]!;
    let current = "";
    let quote: "'" | '"' | null = null;
    // The parts of the line being read, and a reader whose words the next part takes (`echo 'git push' | sh`).
    let lineFrom = parts.length;
    let pipedFrom: string | null = null;
    for (let i = 0; i < text.length; i += 1) {
      const ch = text[i]!;
      // A command of its own runs inside a command substitution, inside double quotes too. Its
      // separators end nothing outside it: until 2026-12-14 `curl $(echo -s; echo) -X POST -d @f
      // https://…` was cut in two at the `;`, and neither half was a request that carries something.
      // For a reader the command is cut out and read on its own; everywhere else it stays where it
      // is, since it may be the program.
      const opensCommand =
        ch === "`" || (ch === "$" && text[i + 1] === "(") || (quote === null && (ch === "<" || ch === ">") && text[i + 1] === "(");
      if ((quote === null || quote === '"') && opensCommand) {
        const close = ch === "`" ? text.indexOf("`", i + 1) : closeOf(text, i + 1);
        const stop = close === -1 ? text.length - 1 : close;
        const inner = text.slice(i + (ch === "`" ? 1 : 2), stop);
        const head = current.trimStart();
        const reader = /\s/.test(head) && READERS.has(programNamed(tokenizeSegment(head)) ?? "");
        // What runs inside is a command of its own wherever the substitution stands. Until
        // 2026-12-14 it was read on its own only behind a reader, and `X=$(gh pr create)` ran it
        // while being read as a program called `gh` with a verb called `create)`.
        if (inner.trim()) queue.push(inner);
        if (reader) current += "''";
        else current += text.slice(i, stop + 1);
        i = stop;
        continue;
      }
      if (quote) {
        current += ch;
        if (ch === "\\" && quote === '"' && i + 1 < text.length) {
          current += text[++i]!;
        } else if (ch === quote) {
          quote = null;
        }
        continue;
      }
      if (ch === "'" || ch === '"') {
        quote = ch;
        current += ch;
        continue;
      }
      if (ch === "\\" && i + 1 < text.length) {
        current += ch + text[++i]!;
        continue;
      }
      if (ch === "\n" || ch === ";") {
        const part = current.trim();
        current = "";
        if (!part) {
          pipedFrom = null;
          if (ch === "\n") lineFrom = parts.length;
          continue;
        }
        parts.push(partOf(part, queue, pipedFrom));
        pipedFrom = null;
        // The operator may open the body in any part of the line (`cat <<EOF | bash`), not only in the last.
        const heredoc = ch === ";" ? null : (parts.slice(lineFrom).map((opened) => heredocIn(opened.raw)).find((opened) => opened !== null) ?? null);
        // Whether the body is commands: a shell on this line reads it (`bash <<EOF`, `cat <<EOF | sh`).
        const toShell = heredoc !== null && parts.slice(lineFrom).some(readsCommandsFromInput);
        if (ch === "\n") lineFrom = parts.length;
        if (heredoc === null) continue;
        // The body of a heredoc is what the program is given. With the delimiter in quotes nothing
        // in it expands; without, a substitution in it runs and is read on its own.
        let from = i + 1;
        for (;;) {
          const end = text.indexOf("\n", from);
          const body = text.slice(from, end === -1 ? text.length : end);
          if (toShell) {
            if (body.trim()) queue.push(body);
          } else if (!heredoc.quoted) {
            queue.push(...commandsInside(body));
          }
          const closed = end === -1 || (heredoc.dashes ? body.replace(/^\t+/, "") : body) === heredoc.delimiter;
          if (closed) {
            i = end === -1 ? text.length : end;
            break;
          }
          from = end + 1;
        }
        continue;
      }
      // `&&`, `||`, `|` — and a `&` on its own, which leaves what came before running and starts
      // what comes after (`echo hi &curl …`). A `&` is a redirection when it stands beside a `>` or
      // a `<` (`2>&1`, `&>`, `<&0`). Until 2026-12-14 `2>&1 docker push …` was cut in two at the `&`,
      // and neither half was a push.
      const next = text[i + 1];
      const beside = text[i - 1] === ">" || text[i - 1] === "<";
      const standsAlone = ch === "&" && next !== ">" && !beside;
      if ((ch === "&" || ch === "|") && (next === ch || ch === "|" || standsAlone)) {
        const part = current.trim();
        const from = pipedFrom;
        current = "";
        pipedFrom = null;
        if (part) {
          parts.push(partOf(part, queue, from));
          // Behind a pipe, what a reader said is what the next part is given.
          if (ch === "|" && READERS.has(programNamed(tokenizeSegment(part)) ?? "")) pipedFrom = part;
        }
        if (next === ch) i += 1;
        continue;
      }
      current += ch;
    }
    if (current.trim()) parts.push(partOf(current.trim(), queue, pipedFrom));
  }
  return parts;
}

export { expandBraceLists } from "./shellBraces";
export { tokenizeSegment } from "./shellTokens";
