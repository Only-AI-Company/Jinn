import { describe, expect, test } from "vitest";
import { formatDateTime } from "@/lib/datetime";

describe("formatDateTime", () => {
  test("writes a moment the same way whatever the system's language is", () => {
    const local = new Date(2026, 11, 5, 1, 42, 46);
    expect(formatDateTime(local)).toBe("2026-12-05 01:42");
    expect(formatDateTime(local.toISOString())).toBe("2026-12-05 01:42");
    expect(formatDateTime(local.getTime())).toBe("2026-12-05 01:42");
  });

  test("pads every part but the year", () => {
    expect(formatDateTime(new Date(2026, 0, 3, 7, 5))).toBe("2026-01-03 07:05");
  });

  test("says so instead of printing NaN when the value is not a moment", () => {
    expect(formatDateTime("not a date")).toBe("时间未知");
    expect(formatDateTime("")).toBe("时间未知");
  });
});
