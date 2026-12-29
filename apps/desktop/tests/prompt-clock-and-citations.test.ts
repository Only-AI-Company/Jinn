import { mkdtempSync, rmSync } from "node:fs";
import { RESOURCE_KINDS } from "@shared/resourceRefs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { buildBossSystemPrompt } from "../src/main/pi/bossPrompt";
import { ConfigStore } from "../src/main/storage/configStore";
import { resolveJinnPaths } from "../src/main/storage/paths";

const homes: string[] = [];
afterEach(() => {
  for (const home of homes.splice(0)) rmSync(home, { recursive: true, force: true });
});

function prompt(options: Parameters<typeof buildBossSystemPrompt>[6] = {}): string {
  const home = mkdtempSync(join(tmpdir(), "jinn-prompt-clock-"));
  homes.push(home);
  const configStore = new ConfigStore(resolveJinnPaths({ homeDir: home }));
  configStore.ensureInitialized([]);
  return buildBossSystemPrompt(configStore, "boss", null, undefined, undefined, false, options);
}

/**
 * Found by the first real-model run after the remediation (2026-12-18): asked to file a handbook in
 * the person's knowledge, the model dated it "2026-07" and named the file so. Nothing it was given
 * said what day it was — a model has no clock.
 */
describe("what the host's prompt tells the model about now", () => {
  it("says the day, the weekday and the time zone", () => {
    const text = prompt({ now: new Date(2026, 11, 18, 9, 5) });
    expect(text).toContain("2026-12-18");
    expect(text).toContain("星期五");
    // It is the clock it was given, not a date written into the prompt.
    const other = prompt({ now: new Date(2027, 0, 2, 23, 59) });
    expect(other).toContain("2027-01-02");
    expect(other).toContain("星期六");
    expect(other).not.toContain("2026-12-18");
  });

  /**
   * The system prompt is the head of every request, so anything in it that changes makes the whole
   * conversation uncached at the next turn. A clock with minutes did that every minute (found in the
   * real-model runs of 2026-12-18: 88.9% of input was cached until something in the head moved).
   */
  it("changes only when the day changes: a new minute leaves the prompt byte for byte the same", () => {
    expect(prompt({ now: new Date(2026, 11, 18, 9, 5) })).toBe(prompt({ now: new Date(2026, 11, 18, 9, 6) }));
    expect(prompt({ now: new Date(2026, 11, 18, 9, 5) })).not.toContain("09:05");
    expect(prompt({ now: new Date(2026, 11, 18, 23, 59) })).not.toBe(prompt({ now: new Date(2026, 11, 19, 0, 0) }));
  });

  it("names every address the interface can open — generated from the kind registry, all 24 (F-02)", () => {
    const text = prompt({ now: new Date(2026, 11, 18, 9, 5) });
    for (const spec of RESOURCE_KINDS) {
      expect(text, spec.kind).toContain(`{{${spec.kind}:<`);
    }
  });
});

describe("what a run nobody is watching is told up front", () => {
  it("says an outward step is put before the person and runs once they approve; a conversation someone is in is not told it", () => {
    const unattended = prompt({ now: new Date(2026, 11, 26, 9, 5), interactive: false });
    expect(unattended).toContain("## 无人值守的运行");
    expect(unattended).toContain("作为提案交给本人");
    // Until 2026-12-26 such a step was only parked and described, and the person had to ask for it again by hand.
    // (The word itself also sits in the address list, which both kinds of prompt carry; the section is what differs.)
    expect(prompt({ now: new Date(2026, 11, 26, 9, 5), interactive: true })).not.toContain("## 无人值守的运行");
  });
});
