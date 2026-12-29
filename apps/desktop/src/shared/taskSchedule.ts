import { CronExpressionParser } from "cron-parser";

export type ScheduleFrequency = "once" | "minutely" | "hourly" | "daily" | "weekly" | "monthly" | "custom";

export interface TaskScheduleValue {
  readonly scheduledAt: string | null;
  readonly scheduleCron: string | null;
}

export interface ParsedSchedule {
  readonly freq: ScheduleFrequency;
  readonly localDateTime: string;
  readonly hour: number;
  readonly minute: number;
  readonly minuteStep: number;
  readonly hourStep: number;
  readonly weekdays: readonly string[];
  readonly monthDay: number;
  readonly customCron: string;
}

export interface ScheduleBuildState {
  readonly hour: number;
  readonly minute: number;
  readonly minuteStep: number;
  readonly hourStep: number;
  readonly weekdays: readonly string[];
  readonly monthDay: number;
}

const DEFAULT_BASE: ScheduleBuildState = {
  hour: 9,
  minute: 0,
  minuteStep: 15,
  hourStep: 2,
  weekdays: ["1", "2", "3", "4", "5"],
  monthDay: 1,
};

function clampInt(n: number, min: number, max: number): number {
  if (!Number.isFinite(n)) return min;
  return Math.max(min, Math.min(max, Math.floor(n)));
}

function defaultOneShotDate(): Date {
  const d = new Date();
  d.setHours(d.getHours() + 1, 0, 0, 0);
  return d;
}

export function toLocalDateTimeInput(iso: string | null): string {
  const date = iso && Number.isFinite(Date.parse(iso)) ? new Date(iso) : defaultOneShotDate();
  const pad = (n: number): string => String(n).padStart(2, "0");
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}T${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

/** Validates standard 5-field cron (or `@daily` etc.) matching host `rhythmCron.ts`. */
export function isValidScheduleCron(cronExpr: string): boolean {
  const trimmed = cronExpr.trim();
  if (!trimmed) return false;
  const fields = trimmed.split(/\s+/);
  const accepted = trimmed.startsWith("@") ? fields.length === 1 : fields.length === 5;
  if (!accepted) return false;
  try {
    CronExpressionParser.parse(trimmed).next();
    return true;
  } catch {
    return false;
  }
}

function expandDow(raw: string): string[] | null {
  const out = new Set<string>();
  for (const token of raw.split(",")) {
    const t = token.trim();
    if (/^[0-7]-[0-7]$/.test(t)) {
      const start = Number(t[0]);
      const end = Number(t[2]);
      if (start > end) return null;
      for (let d = start; d <= end; d += 1) out.add(String(d === 7 ? 0 : d));
    } else if (/^[0-7]$/.test(t)) {
      out.add(t === "7" ? "0" : t);
    } else {
      return null;
    }
  }
  return out.size > 0 ? [...out] : null;
}

/** Lossless parser: maps simple cron shapes to semantic tabs and preserves any complex expression under `custom`. */
export function parseScheduleValue(value: TaskScheduleValue): ParsedSchedule {
  const localDateTime = toLocalDateTimeInput(value.scheduledAt);
  const cron = value.scheduleCron?.trim() ?? "";
  if (!cron) {
    return { freq: "once", localDateTime, ...DEFAULT_BASE, customCron: "0 9 * * *" };
  }
  const parts = cron.split(/\s+/);
  if (parts.length !== 5) {
    return { freq: "custom", localDateTime, ...DEFAULT_BASE, customCron: cron };
  }
  const [mRaw, hRaw, domRaw, monRaw, dowRaw] = parts as [string, string, string, string, string];
  if (monRaw !== "*") {
    return { freq: "custom", localDateTime, ...DEFAULT_BASE, customCron: cron };
  }

  // Minutely: `* * * * *` or `*/N * * * *` (1..59)
  if (hRaw === "*" && domRaw === "*" && dowRaw === "*" && (mRaw === "*" || /^\*\/(\d+)$/.test(mRaw))) {
    const step = mRaw === "*" ? 1 : Number(mRaw.slice(2));
    if (Number.isInteger(step) && step >= 1 && step <= 59) {
      return { freq: "minutely", localDateTime, ...DEFAULT_BASE, minuteStep: step, customCron: cron };
    }
    return { freq: "custom", localDateTime, ...DEFAULT_BASE, customCron: cron };
  }

  const minuteMatch = /^\d+$/.test(mRaw) ? Number(mRaw) : null;
  if (minuteMatch === null || minuteMatch < 0 || minuteMatch > 59) {
    return { freq: "custom", localDateTime, ...DEFAULT_BASE, customCron: cron };
  }

  // Hourly: `M * * * *` or `M */H * * *` (1..23)
  if (domRaw === "*" && dowRaw === "*" && (hRaw === "*" || /^\*\/(\d+)$/.test(hRaw))) {
    const step = hRaw === "*" ? 1 : Number(hRaw.slice(2));
    if (Number.isInteger(step) && step >= 1 && step <= 23) {
      return { freq: "hourly", localDateTime, ...DEFAULT_BASE, minute: minuteMatch, hourStep: step, customCron: cron };
    }
    return { freq: "custom", localDateTime, ...DEFAULT_BASE, customCron: cron };
  }

  const hourMatch = /^\d+$/.test(hRaw) ? Number(hRaw) : null;
  if (hourMatch === null || hourMatch < 0 || hourMatch > 23) {
    return { freq: "custom", localDateTime, ...DEFAULT_BASE, customCron: cron };
  }

  // Monthly: `M H D * *` (1..31)
  if (domRaw !== "*" && dowRaw === "*" && /^\d+$/.test(domRaw)) {
    const day = Number(domRaw);
    if (Number.isInteger(day) && day >= 1 && day <= 31) {
      return { freq: "monthly", localDateTime, ...DEFAULT_BASE, hour: hourMatch, minute: minuteMatch, monthDay: day, customCron: cron };
    }
    return { freq: "custom", localDateTime, ...DEFAULT_BASE, customCron: cron };
  }

  // Weekly: `M H * * <digits/ranges>`
  if (domRaw === "*" && dowRaw !== "*") {
    const days = expandDow(dowRaw);
    if (days) {
      return { freq: "weekly", localDateTime, ...DEFAULT_BASE, hour: hourMatch, minute: minuteMatch, weekdays: days, customCron: cron };
    }
    return { freq: "custom", localDateTime, ...DEFAULT_BASE, customCron: cron };
  }

  // Daily: `M H * * *`
  if (domRaw === "*" && dowRaw === "*") {
    return { freq: "daily", localDateTime, ...DEFAULT_BASE, hour: hourMatch, minute: minuteMatch, customCron: cron };
  }

  return { freq: "custom", localDateTime, ...DEFAULT_BASE, customCron: cron };
}

export function buildScheduleCron(
  freq: Exclude<ScheduleFrequency, "once" | "custom">,
  state: ScheduleBuildState,
): string {
  const m = clampInt(state.minute, 0, 59);
  const h = clampInt(state.hour, 0, 23);
  switch (freq) {
    case "minutely": {
      const step = clampInt(state.minuteStep, 1, 59);
      return step <= 1 ? "* * * * *" : `*/${step} * * * *`;
    }
    case "hourly": {
      const step = clampInt(state.hourStep, 1, 23);
      return step <= 1 ? `${m} * * * *` : `${m} */${step} * * *`;
    }
    case "daily":
      return `${m} ${h} * * *`;
    case "weekly": {
      const days = state.weekdays.length > 0 ? state.weekdays.join(",") : "1";
      return `${m} ${h} * * ${days}`;
    }
    case "monthly": {
      const day = clampInt(state.monthDay, 1, 31);
      return `${m} ${h} ${day} * *`;
    }
  }
}
