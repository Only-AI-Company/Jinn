import { afterAll, afterEach, beforeEach } from "vitest";

/**
 * A unit test is not green while the code under it reports an error. Before 2026-12-13 the whole
 * suite passed with sixteen real errors on the standard error — a retire listener that threw, an
 * extension that could not read its ctx — because nothing read the standard error.
 *
 * Anything written with `console.error` or `console.warn` while a test runs fails that test, unless
 * the test said to expect it (`expectLog("part of the text")`). What is expected and does not come
 * fails too, so a declaration cannot outlive the failure it was written for. A failure path that is
 * meant to be exercised is the only reason to expect one.
 *
 * Registered for every unit test file by `vitest.config.ts`. The acceptance suite is not under it:
 * there the standard error belongs to the real app.
 */

type Level = "error" | "warn";
interface LogState {
  readonly recorded: { readonly level: Level; readonly text: string }[];
  readonly expected: string[];
}

const STATE = Symbol.for("jinn.unitTestLogs");
const global = globalThis as typeof globalThis & { [STATE]?: LogState };
const state: LogState = (global[STATE] ??= { recorded: [], expected: [] });

const WRAPPED = Symbol.for("jinn.unitTestLogs.wrapped");

function wrap(level: Level): void {
  const original = console[level] as typeof console.error & { [WRAPPED]?: boolean };
  if (original[WRAPPED]) return;
  const wrapped = (...args: unknown[]): void => {
    state.recorded.push({ level, text: args.map((arg) => String(arg)).join(" ") });
    original.apply(console, args);
  };
  Object.defineProperty(wrapped, WRAPPED, { value: true });
  console[level] = wrapped;
}

wrap("error");
wrap("warn");

/** Says that this test is about a failure, and that a log containing `part` is how that failure is reported. */
export function expectLog(part: string): void {
  // An empty piece would be in every line, and would turn the check off for the whole test.
  if (!part.trim()) throw new Error("expectLog 需要一段非空的文字：空字符串会让这条测试里的任何报错都算被预期。");
  state.expected.push(part);
}

const show = (entry: { readonly level: Level; readonly text: string }): string => `[console.${entry.level}] ${entry.text.slice(0, 400)}`;

/** What was logged since the last look is either expected here or is a failure; either way it is settled. */
function judge(): void {
  const unexpected = state.recorded.filter((entry) => !state.expected.some((part) => entry.text.includes(part)));
  const unmet = state.expected.filter((part) => !state.recorded.some((entry) => entry.text.includes(part)));
  state.recorded.length = 0;
  state.expected.length = 0;
  if (unexpected.length > 0) {
    throw new Error(
      `这次测试里有没有被预期的报错输出，测试不算通过：\n${unexpected.map(show).join("\n")}\n` +
        "它是缺陷就修掉它；这条测试本来就在测一个失败路径，就用 expectLog(\"…\") 说出会出现的这一条。",
    );
  }
  if (unmet.length > 0) {
    throw new Error(`声明会出现的报错没有出现，这条声明已经过时：\n${unmet.map((part) => `· ${part}`).join("\n")}`);
  }
}

beforeEach(() => {
  // Logged as the file loaded or in a `beforeAll`: settled against the first test, which is where it shows.
  judge();
});

afterEach(() => {
  judge();
});

afterAll(() => {
  // Logged after the last test — while a session the suite opened was being closed.
  judge();
});
