import { describe, expect, it } from "vitest";
import {
  buildScheduleCron,
  isValidScheduleCron,
  parseScheduleValue,
} from "../src/shared/taskSchedule";

describe("TaskSchedulePicker lossless parsing, manual custom intervals, and cron validation", () => {
  it("parses and builds arbitrary minute intervals (1-59) without snapping to presets", () => {
    expect(buildScheduleCron("minutely", { hour: 9, minute: 0, minuteStep: 10, hourStep: 2, weekdays: ["1"], monthDay: 1 })).toBe(
      "*/10 * * * *",
    );
    expect(buildScheduleCron("minutely", { hour: 9, minute: 0, minuteStep: 1, hourStep: 2, weekdays: ["1"], monthDay: 1 })).toBe(
      "* * * * *",
    );

    const parsed10 = parseScheduleValue({ scheduledAt: null, scheduleCron: "*/10 * * * *" });
    expect(parsed10.freq).toBe("minutely");
    expect(parsed10.minuteStep).toBe(10);

    const parsed1 = parseScheduleValue({ scheduledAt: null, scheduleCron: "* * * * *" });
    expect(parsed1.freq).toBe("minutely");
    expect(parsed1.minuteStep).toBe(1);
  });

  it("preserves non-preset hourly intervals (1-23) and custom minute offsets (0-59)", () => {
    const cron = buildScheduleCron("hourly", {
      hour: 9,
      minute: 17,
      minuteStep: 15,
      hourStep: 3,
      weekdays: ["1"],
      monthDay: 1,
    });
    expect(cron).toBe("17 */3 * * *");

    const parsed = parseScheduleValue({ scheduledAt: null, scheduleCron: "17 */3 * * *" });
    expect(parsed.freq).toBe("hourly");
    expect(parsed.hourStep).toBe(3);
    expect(parsed.minute).toBe(17);

    const parsed12 = parseScheduleValue({ scheduledAt: null, scheduleCron: "45 */12 * * *" });
    expect(parsed12.freq).toBe("hourly");
    expect(parsed12.hourStep).toBe(12);
    expect(parsed12.minute).toBe(45);
  });

  it("supports arbitrary monthly days (1-31) without capping at 28", () => {
    const cron = buildScheduleCron("monthly", {
      hour: 8,
      minute: 35,
      minuteStep: 15,
      hourStep: 2,
      weekdays: ["1"],
      monthDay: 31,
    });
    expect(cron).toBe("35 8 31 * *");

    const parsed = parseScheduleValue({ scheduledAt: null, scheduleCron: "35 8 31 * *" });
    expect(parsed.freq).toBe("monthly");
    expect(parsed.monthDay).toBe(31);
    expect(parsed.hour).toBe(8);
    expect(parsed.minute).toBe(35);
  });

  it("preserves complex 5-field cron expressions under custom mode instead of silently overwriting them", () => {
    const multiHour = parseScheduleValue({ scheduledAt: null, scheduleCron: "0 10,16 * * *" });
    expect(multiHour.freq).toBe("custom");
    expect(multiHour.customCron).toBe("0 10,16 * * *");

    const windowWorkday = parseScheduleValue({ scheduledAt: null, scheduleCron: "*/20 9-21 * * 1-5" });
    expect(windowWorkday.freq).toBe("custom");
    expect(windowWorkday.customCron).toBe("*/20 9-21 * * 1-5");
  });

  it("validates 5-field cron expressions fail-closed", () => {
    expect(isValidScheduleCron("0 */3 * * *")).toBe(true);
    expect(isValidScheduleCron("0 10,16 * * 1-5")).toBe(true);
    expect(isValidScheduleCron("*/7 * * * *")).toBe(true);
    expect(isValidScheduleCron("")).toBe(false);
    expect(isValidScheduleCron("0 9 * *")).toBe(false);
    expect(isValidScheduleCron("99 25 * * *")).toBe(false);
    expect(isValidScheduleCron("not a cron")).toBe(false);
  });
});
