import { describe, expect, it } from "vitest";
import { DEFAULT_WAIT_TIMEOUT_MS, parseStartTimeMs, remainingCountdown } from "@/lib/countdown";

describe("countdown helpers", () => {
  it("formats remaining minutes and seconds and flags the last 2 minutes as urgent", () => {
    const start = 1_000_000;
    expect(remainingCountdown(start, start + 60_000)).toEqual({
      remainingMs: 9 * 60_000,
      label: "剩余 9:00",
      urgent: false,
      expired: false,
    });
    expect(remainingCountdown(start, start + 8 * 60_000 + 5_000)).toEqual({
      remainingMs: 115_000,
      label: "剩余 1:55",
      urgent: true,
      expired: false,
    });
    expect(remainingCountdown(start, start + DEFAULT_WAIT_TIMEOUT_MS + 500)).toEqual({
      remainingMs: 0,
      label: "已超时",
      urgent: true,
      expired: true,
    });
  });

  it("parses ISO timestamps and numeric epoch values safely", () => {
    expect(parseStartTimeMs(123456)).toBe(123456);
    expect(parseStartTimeMs("2026-12-11T10:00:00.000Z")).toBe(Date.parse("2026-12-11T10:00:00.000Z"));
    expect(parseStartTimeMs("not-a-date")).toBeNull();
    expect(parseStartTimeMs(undefined)).toBeNull();
  });
});
