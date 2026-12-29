import { describe, expect, it } from "vitest";
import { expectLog } from "./helpers/strictLogs";

/**
 * The suite's own check on error output (`strictLogs.ts`): a test is not green while the code under
 * it reports an error, unless the test names the error it is about.
 */

describe("expecting an error line", () => {
  it("needs a piece of text to look for: an empty one would accept any error at all", () => {
    // Until 2026-12-13 `expectLog("")` matched every line and turned the check off for that test.
    expect(() => expectLog("")).toThrow(/非空/);
    expect(() => expectLog("   ")).toThrow(/非空/);
  });
});
