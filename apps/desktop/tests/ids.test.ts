import { describe, expect, it } from "vitest";
import { idToken, newId } from "../src/shared/ids";

describe("standard entity id generator (src/shared/ids.ts)", () => {
  it("keeps the prefix and appends one time-ordered, dash-free token", () => {
    const id = newId("goal");
    expect(id.startsWith("goal-")).toBe(true);
    const token = id.slice("goal-".length);
    expect(token).toMatch(/^[0-9a-z]+$/u);
    expect(token).toHaveLength(13); // 8 base36 time chars + 5 random chars
  });

  it("never emits dashes inside the token (the uuid-slice wart is gone)", () => {
    for (let i = 0; i < 50; i += 1) {
      const token = newId("rhy").slice("rhy-".length);
      expect(token.includes("-")).toBe(false);
    }
  });

  it("produces unique ids even for a burst created within the same millisecond", () => {
    const burst = Array.from({ length: 500 }, () => newId("tsk"));
    expect(new Set(burst).size).toBe(burst.length);
  });

  it("keeps ids short and within the documented shape for every prefix family", () => {
    for (const prefix of ["thr", "goal", "rhy", "tsk", "tce", "art", "inb", "apr", "aud", "job", "pje", "tel", "mem", "chg", "per", "inc", "ws", "side", "term", "att", "prof", "site", "tab", "chrome", "skill-draft", "crit"]) {
      expect(newId(prefix)).toMatch(new RegExp(`^${prefix}-[0-9a-z]{12,14}$`, "u"));
    }
  });

  it("tokens carry a non-decreasing time component (ordering at millisecond granularity)", () => {
    const a = idToken();
    const b = idToken();
    expect(b.slice(0, 8) >= a.slice(0, 8)).toBe(true);
  });
});
