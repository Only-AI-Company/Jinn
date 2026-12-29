import { execFileSync } from "node:child_process";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

describe("F-41: gmail builtin-client.json must never be tracked (F-41 CI assertion)", () => {
  it("git ls-files does not track builtin-client.json", () => {
    const repoRoot = execFileSync("git", ["rev-parse", "--show-toplevel"], { encoding: "utf8" }).trim();
    const tracked = execFileSync("git", ["ls-files", "--", "**/builtin-client.json"], { encoding: "utf8", cwd: repoRoot });
    expect(tracked.trim()).toBe("");
  });
});
