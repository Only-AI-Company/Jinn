import { afterEach, describe, expect, it } from "vitest";
import { getProtectedPathRules } from "../src/main/safety/pathPolicy";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const previous = process.env.JINN_USER_DATA_DIR;
afterEach(() => {
  if (previous === undefined) delete process.env.JINN_USER_DATA_DIR;
  else process.env.JINN_USER_DATA_DIR = previous;
});

describe("Path policy covers dynamic Chrome profile roots", () => {
  it("adds credential deny rules for a JINN_USER_DATA_DIR override", () => {
    const override = mkdtempSync(join(tmpdir(), "jinn-path-override-"));
    try {
      process.env.JINN_USER_DATA_DIR = override;
      const rules = getProtectedPathRules(override);
      const root = resolve(override);
      expect(
        rules.some(
          (rule) =>
            rule.category === "credentials" &&
            rule.denyRead &&
            rule.denyWrite &&
            rule.rawPath === join(root, "jinn", "chrome-profiles"),
        ),
      ).toBe(true);
      expect(
        rules.some(
          (rule) =>
            rule.category === "credentials" &&
            rule.denyRead &&
            rule.denyWrite &&
            rule.rawPath === join(root, "jinn", "chrome-profiles-tmp"),
        ),
      ).toBe(true);
    } finally {
      rmSync(override, { recursive: true, force: true });
    }
  });
});
