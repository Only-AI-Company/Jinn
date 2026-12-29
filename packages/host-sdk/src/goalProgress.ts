/**
 * Goal Progress Contract & Pure Evaluator — Single Source of Truth.
 *
 * Shared cleanly across `@jinn/host-sdk`, Electron Main (`GoalService`, SQLite mappers),
 * Pi extensions (`pi-ext-memory`), and Renderer (`GoalsPage`). Zero I/O, zero `any`.
 *
 * Design boundary:
 * - Goals hold slow-changing objectives, boundaries, business assets, and measurable progress.
 * - Tasks hold actionable multi-step workflows, parallel stages, delegations, and deliverables.
 */

export type GoalMetricDirection = "increase" | "decrease";
export type GoalCurrencyPeriod = "total" | "monthly" | "yearly";
export type GoalDurationUnit = "minutes" | "hours" | "days";
export type GoalProgressActor = "owner" | "agent";

export type GoalProgressSpec =
  | {
      readonly kind: "currency";
      readonly current: number;
      readonly target: number;
      readonly startValue?: number;
      readonly currency: string;
      readonly period?: GoalCurrencyPeriod;
      readonly direction?: GoalMetricDirection;
    }
  | {
      readonly kind: "number";
      readonly current: number;
      readonly target: number;
      readonly startValue?: number;
      readonly unit: string;
      readonly direction?: GoalMetricDirection;
    }
  | {
      readonly kind: "duration";
      /** Canonical storage in minutes so display unit changes never drift stored data. */
      readonly currentMinutes: number;
      readonly targetMinutes: number;
      readonly displayUnit: GoalDurationUnit;
    }
  | {
      readonly kind: "date";
      /** Calendar date `YYYY-MM-DD` (timezone-neutral day math). */
      readonly startDate: string;
      readonly targetDate: string;
    }
  | {
      readonly kind: "tasks";
    };

export interface GoalProgressLogEntry {
  readonly at: string;
  /** Resulting canonical value after this reading (minutes for `duration`). */
  readonly value: number;
  /** Signed delta applied in canonical units (minutes for `duration`). */
  readonly delta?: number;
  readonly note?: string;
  readonly by: GoalProgressActor;
  /** Optional resource reference (`artifact:`, `file:`, `task:`, `note:`, etc.), never raw bodies. */
  readonly evidenceRef?: string;
}

export interface GoalProgressRecord {
  readonly spec: GoalProgressSpec;
  /** Optional calendar start date `YYYY-MM-DD` for time-pacing comparison on numeric goals. */
  readonly startDate?: string | null;
  /** Optional calendar deadline `YYYY-MM-DD` for countdown and time-pacing comparison. */
  readonly deadline?: string | null;
  /** Bounded chronological log of recent readings (newest at the end, max 20 entries). */
  readonly history?: readonly GoalProgressLogEntry[];
  readonly updatedAt: string;
  readonly updatedBy: GoalProgressActor;
}

export interface GoalProgressInput {
  readonly spec: GoalProgressSpec;
  readonly startDate?: string | null;
  readonly deadline?: string | null;
  readonly history?: readonly GoalProgressLogEntry[];
}

export interface GoalProgressReadingInput {
  /** `set`: replace current reading; `delta`: add signed delta to current reading. */
  readonly mode: "set" | "delta";
  readonly amount: number;
  /** Only applies to `duration` goals; defaults to the goal's `displayUnit` when omitted. */
  readonly durationUnit?: GoalDurationUnit;
  readonly note?: string;
  readonly evidenceRef?: string;
}

export interface GoalTaskCountSnapshot {
  readonly total: number;
  readonly done: number;
}

export type GoalProgressPacingStatus = "ahead" | "on_track" | "behind" | "overdue";

export interface GoalProgressPacing {
  readonly status: GoalProgressPacingStatus;
  /** Expected progress ratio [0..1] based on elapsed calendar days. */
  readonly expectedRatio: number;
  /** Signed percentage-point difference: `Math.round((actualRatio - expectedRatio) * 100)`. */
  readonly deltaPercent: number;
  readonly label: string;
}

export interface GoalProgressEvaluation {
  readonly kind: GoalProgressSpec["kind"];
  /** Clamped [0..1] fill ratio for progress bars. */
  readonly ratio: number;
  /** Real non-negative percentage (may exceed 100 when a numeric target is surpassed). */
  readonly percent: number;
  readonly reached: boolean;
  /** Primary metric headline (e.g. `14 / 24 本`, `¥18,500 / ¥30,000`, `4 / 7 个任务`). */
  readonly primaryText: string;
  /** Secondary descriptor (period, direction, or date range). */
  readonly secondaryText: string | null;
  readonly pacing: GoalProgressPacing | null;
  /** Whole calendar days remaining until deadline/targetDate (negative when overdue). */
  readonly daysRemaining: number | null;
  readonly latestEntry: GoalProgressLogEntry | null;
  /** True for measurable numeric specs (`currency`, `number`, `duration`). */
  readonly canRecordReading: boolean;
}

export const MAX_GOAL_PROGRESS_HISTORY = 20;

const ISO_CALENDAR_DATE_RE = /^(\d{4})-(\d{2})-(\d{2})$/u;
const MS_PER_DAY = 86_400_000;
const PERIOD_LABELS: Readonly<Record<GoalCurrencyPeriod, string>> = {
  total: "累计",
  monthly: "月度",
  yearly: "年度",
};
const CURRENCY_SYMBOLS: Readonly<Record<string, string>> = {
  CNY: "¥",
  RMB: "¥",
  USD: "$",
  JPY: "¥",
  EUR: "€",
  GBP: "£",
  HKD: "HK$",
};

function clamp01(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.max(0, Math.min(1, value));
}

function roundClean(value: number): number {
  return Math.round(value * 100) / 100;
}

/** Validates a strict `YYYY-MM-DD` calendar date (rejects impossible dates like `2026-02-30`). */
export function isIsoCalendarDate(value: string): boolean {
  const match = ISO_CALENDAR_DATE_RE.exec(value.trim());
  if (!match) return false;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const dt = new Date(Date.UTC(year, month - 1, day));
  return (
    dt.getUTCFullYear() === year &&
    dt.getUTCMonth() === month - 1 &&
    dt.getUTCDate() === day
  );
}

function calendarDateToUtcMs(dateStr: string): number {
  const match = ISO_CALENDAR_DATE_RE.exec(dateStr.trim());
  if (!match) return Number.NaN;
  return Date.UTC(Number(match[1]), Number(match[2]) - 1, Number(match[3]));
}

function localTodayUtcMs(now: Date): number {
  return Date.UTC(now.getFullYear(), now.getMonth(), now.getDate());
}

/** Converts a duration value in `minutes`, `hours`, or `days` into canonical minutes. */
export function durationUnitToMinutes(amount: number, unit: GoalDurationUnit): number {
  switch (unit) {
    case "minutes":
      return Math.round(amount);
    case "hours":
      return Math.round(amount * 60);
    case "days":
      return Math.round(amount * 1440);
  }
}

/** Formats canonical minutes into the configured display unit cleanly. */
export function formatDurationMinutes(minutes: number, unit: GoalDurationUnit): string {
  const safe = Number.isFinite(minutes) ? minutes : 0;
  switch (unit) {
    case "minutes":
      return `${formatCompactNumber(Math.round(safe))} 分钟`;
    case "hours": {
      const hours = roundClean(safe / 60);
      return `${formatCompactNumber(hours)} 小时`;
    }
    case "days": {
      const days = roundClean(safe / 1440);
      return `${formatCompactNumber(days)} 天`;
    }
  }
}

function formatCompactNumber(value: number): string {
  const cleaned = roundClean(value);
  if (Number.isInteger(cleaned)) return cleaned.toLocaleString("en-US");
  return cleaned.toLocaleString("en-US", { maximumFractionDigits: 2 });
}

function formatCurrencyAmount(amount: number, currency: string): string {
  const code = currency.trim().toUpperCase();
  const symbol = CURRENCY_SYMBOLS[code];
  const formatted = formatCompactNumber(amount);
  return symbol ? `${symbol}${formatted}` : `${formatted} ${code}`;
}

/** Formats a signed reading delta cleanly for log lines (e.g. `+1 本`, `-¥500`, `+45 分钟`). */
export function formatGoalReadingDelta(spec: GoalProgressSpec, delta: number): string {
  const sign = delta > 0 ? "+" : delta < 0 ? "-" : "";
  const abs = Math.abs(delta);
  switch (spec.kind) {
    case "currency":
      return `${sign}${formatCurrencyAmount(abs, spec.currency)}`;
    case "number":
      return `${sign}${formatCompactNumber(abs)} ${spec.unit}`;
    case "duration":
      return `${sign}${formatDurationMinutes(abs, spec.displayUnit)}`;
    case "date":
    case "tasks":
      return `${sign}${formatCompactNumber(abs)}`;
  }
}

function assertFiniteNumber(value: unknown, label: string): number {
  if (typeof value !== "number" || !Number.isFinite(value)) {
    throw new Error(`${label}必须是有效数字。`);
  }
  return value;
}

function normalizeOptionalCalendarDate(raw: string | null | undefined, label: string): string | null {
  if (raw === undefined || raw === null) return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  if (!isIsoCalendarDate(trimmed)) {
    throw new Error(`${label}格式无效，请使用 YYYY-MM-DD（如 2026-12-31）。`);
  }
  return trimmed;
}

function isDurationUnit(value: unknown): value is GoalDurationUnit {
  return value === "minutes" || value === "hours" || value === "days";
}

function isCurrencyPeriod(value: unknown): value is GoalCurrencyPeriod {
  return value === "total" || value === "monthly" || value === "yearly";
}

function isDirection(value: unknown): value is GoalMetricDirection {
  return value === "increase" || value === "decrease";
}

/** Fail-closed validation and normalization of one `GoalProgressSpec`. */
export function validateGoalProgressSpec(spec: GoalProgressSpec): GoalProgressSpec {
  switch (spec.kind) {
    case "currency": {
      const current = assertFiniteNumber(spec.current, "当前金额");
      const target = assertFiniteNumber(spec.target, "目标金额");
      const startValue = spec.startValue !== undefined ? assertFiniteNumber(spec.startValue, "起始金额") : 0;
      const currency = spec.currency.trim().toUpperCase();
      if (!currency || currency.length > 12) {
        throw new Error("币种代码不能为空且不超过 12 个字符（如 CNY、USD）。");
      }
      const direction: GoalMetricDirection = spec.direction ?? "increase";
      if (!isDirection(direction)) throw new Error("衡量方向仅支持 increase 或 decrease。");
      if (direction === "increase" && target <= startValue) {
        throw new Error("增长型金额目标的目标值必须大于起始值。");
      }
      if (direction === "decrease" && target >= startValue) {
        throw new Error("递减型金额目标的目标值必须小于起始值。");
      }
      const period: GoalCurrencyPeriod = spec.period ?? "total";
      if (!isCurrencyPeriod(period)) throw new Error("金额统计周期仅支持 total、monthly 或 yearly。");
      return {
        kind: "currency",
        current: roundClean(current),
        target: roundClean(target),
        ...(startValue !== 0 ? { startValue: roundClean(startValue) } : {}),
        currency,
        period,
        ...(direction !== "increase" ? { direction } : {}),
      };
    }
    case "number": {
      const current = assertFiniteNumber(spec.current, "当前数值");
      const target = assertFiniteNumber(spec.target, "目标数值");
      const startValue = spec.startValue !== undefined ? assertFiniteNumber(spec.startValue, "起始数值") : 0;
      const unit = spec.unit.trim();
      if (!unit || unit.length > 24) {
        throw new Error("数量单位不能为空且不超过 24 个字符（如 本、个、kg、篇）。");
      }
      const direction: GoalMetricDirection = spec.direction ?? "increase";
      if (!isDirection(direction)) throw new Error("衡量方向仅支持 increase 或 decrease。");
      if (direction === "increase" && target <= startValue) {
        throw new Error("增长型数量目标的目标值必须大于起始值。");
      }
      if (direction === "decrease" && target >= startValue) {
        throw new Error("递减型数量目标的目标值必须小于起始值。");
      }
      return {
        kind: "number",
        current: roundClean(current),
        target: roundClean(target),
        ...(startValue !== 0 ? { startValue: roundClean(startValue) } : {}),
        unit,
        ...(direction !== "increase" ? { direction } : {}),
      };
    }
    case "duration": {
      const currentMinutes = Math.round(assertFiniteNumber(spec.currentMinutes, "当前时长"));
      const targetMinutes = Math.round(assertFiniteNumber(spec.targetMinutes, "目标时长"));
      if (currentMinutes < 0) throw new Error("当前时长不能为负数。");
      if (targetMinutes <= 0) throw new Error("目标时长必须大于 0。");
      if (!isDurationUnit(spec.displayUnit)) {
        throw new Error("时长显示单位仅支持 minutes、hours 或 days。");
      }
      return {
        kind: "duration",
        currentMinutes,
        targetMinutes,
        displayUnit: spec.displayUnit,
      };
    }
    case "date": {
      const startDate = spec.startDate.trim();
      const targetDate = spec.targetDate.trim();
      if (!isIsoCalendarDate(startDate)) throw new Error("开始日期格式无效，请使用 YYYY-MM-DD。");
      if (!isIsoCalendarDate(targetDate)) throw new Error("目标日期格式无效，请使用 YYYY-MM-DD。");
      if (calendarDateToUtcMs(targetDate) <= calendarDateToUtcMs(startDate)) {
        throw new Error("目标日期必须晚于开始日期。");
      }
      return { kind: "date", startDate, targetDate };
    }
    case "tasks":
      return { kind: "tasks" };
    default:
      throw new Error("不支持的目标进度类型。");
  }
}

function sanitizeHistoryEntries(entries: readonly GoalProgressLogEntry[] | undefined): readonly GoalProgressLogEntry[] {
  if (!Array.isArray(entries) || entries.length === 0) return [];
  const valid: GoalProgressLogEntry[] = [];
  for (const item of entries) {
    if (!item || typeof item !== "object") continue;
    if (typeof item.at !== "string" || !item.at.trim()) continue;
    if (typeof item.value !== "number" || !Number.isFinite(item.value)) continue;
    const by: GoalProgressActor = item.by === "agent" ? "agent" : "owner";
    const note = typeof item.note === "string" && item.note.trim() ? item.note.trim().slice(0, 240) : undefined;
    const evidenceRef =
      typeof item.evidenceRef === "string" && item.evidenceRef.trim() ? item.evidenceRef.trim().slice(0, 240) : undefined;
    const delta = typeof item.delta === "number" && Number.isFinite(item.delta) ? roundClean(item.delta) : undefined;
    valid.push({
      at: item.at,
      value: roundClean(item.value),
      ...(delta !== undefined ? { delta } : {}),
      ...(note ? { note } : {}),
      by,
      ...(evidenceRef ? { evidenceRef } : {}),
    });
  }
  return valid.slice(-MAX_GOAL_PROGRESS_HISTORY);
}

/** Validates and normalizes a complete `GoalProgressRecord` before persisting. */
export function validateGoalProgressRecord(
  input: GoalProgressInput,
  actor: GoalProgressActor,
  now: Date = new Date(),
): GoalProgressRecord {
  const spec = validateGoalProgressSpec(input.spec);
  const startDate = normalizeOptionalCalendarDate(input.startDate, "开始日期");
  const deadline = normalizeOptionalCalendarDate(input.deadline, "截止日期");
  if (startDate && deadline && calendarDateToUtcMs(deadline) <= calendarDateToUtcMs(startDate)) {
    throw new Error("截止日期必须晚于开始日期。");
  }
  const history = sanitizeHistoryEntries(input.history);
  return {
    spec,
    ...(startDate ? { startDate } : {}),
    ...(deadline ? { deadline } : {}),
    ...(history.length > 0 ? { history } : {}),
    updatedAt: now.toISOString(),
    updatedBy: actor,
  };
}

/**
 * Lazy-fail parser for persisted `progress_json`: returns `null` when absent or malformed so
 * corrupted/legacy rows never crash the Goals page or prompt assembly.
 */
export function parseGoalProgressRecord(raw: unknown): GoalProgressRecord | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const obj = raw as Record<string, unknown>;
  if (!obj.spec || typeof obj.spec !== "object" || Array.isArray(obj.spec)) return null;
  try {
    const spec = validateGoalProgressSpec(obj.spec as GoalProgressSpec);
    const startDate =
      typeof obj.startDate === "string" && isIsoCalendarDate(obj.startDate) ? obj.startDate.trim() : null;
    const deadline =
      typeof obj.deadline === "string" && isIsoCalendarDate(obj.deadline) ? obj.deadline.trim() : null;
    const history = sanitizeHistoryEntries(obj.history as readonly GoalProgressLogEntry[] | undefined);
    const updatedAt = typeof obj.updatedAt === "string" && obj.updatedAt.trim() ? obj.updatedAt : "";
    const updatedBy: GoalProgressActor = obj.updatedBy === "agent" ? "agent" : "owner";
    return {
      spec,
      ...(startDate ? { startDate } : {}),
      ...(deadline ? { deadline } : {}),
      ...(history.length > 0 ? { history } : {}),
      updatedAt,
      updatedBy,
    };
  } catch {
    return null;
  }
}

/**
 * Applies a single progress reading (`set` or `delta`) without altering the goal's target,
 * deadline, or status. Keeps a bounded chronological log of up to 20 readings.
 */
export function applyGoalProgressReading(
  current: GoalProgressRecord,
  input: GoalProgressReadingInput,
  actor: GoalProgressActor,
  now: Date = new Date(),
): GoalProgressRecord {
  if (input.mode !== "set" && input.mode !== "delta") {
    throw new Error("记录进度仅支持 mode='set'（设定当前值）或 mode='delta'（增减变化量）。");
  }
  const amount = assertFiniteNumber(input.amount, "进度数值");
  const note = input.note?.trim() ? input.note.trim().slice(0, 240) : undefined;
  const evidenceRef = input.evidenceRef?.trim() ? input.evidenceRef.trim().slice(0, 240) : undefined;
  const nowIso = now.toISOString();

  let nextSpec: GoalProgressSpec;
  let resultingValue: number;
  let appliedDelta: number;

  switch (current.spec.kind) {
    case "currency": {
      const prev = current.spec.current;
      resultingValue = roundClean(input.mode === "set" ? amount : prev + amount);
      appliedDelta = roundClean(resultingValue - prev);
      nextSpec = { ...current.spec, current: resultingValue };
      break;
    }
    case "number": {
      const prev = current.spec.current;
      resultingValue = roundClean(input.mode === "set" ? amount : prev + amount);
      appliedDelta = roundClean(resultingValue - prev);
      nextSpec = { ...current.spec, current: resultingValue };
      break;
    }
    case "duration": {
      const unit: GoalDurationUnit = input.durationUnit ?? current.spec.displayUnit;
      if (!isDurationUnit(unit)) {
        throw new Error("时长单位仅支持 minutes、hours 或 days。");
      }
      const prev = current.spec.currentMinutes;
      const converted = durationUnitToMinutes(amount, unit);
      resultingValue = input.mode === "set" ? converted : prev + converted;
      if (resultingValue < 0) {
        throw new Error("更新后的累计时长不能小于 0。");
      }
      appliedDelta = resultingValue - prev;
      nextSpec = { ...current.spec, currentMinutes: resultingValue };
      break;
    }
    case "date":
      throw new Error("该目标按起止日期自动计算进度，无需手动记录数值。");
    case "tasks":
      throw new Error("该目标按关联任务完成数自动计算进度，请推进或完成对应任务来更新进度。");
  }

  const entry: GoalProgressLogEntry = {
    at: nowIso,
    value: resultingValue,
    delta: appliedDelta,
    ...(note ? { note } : {}),
    by: actor,
    ...(evidenceRef ? { evidenceRef } : {}),
  };
  const nextHistory = [...(current.history ?? []), entry].slice(-MAX_GOAL_PROGRESS_HISTORY);

  return {
    ...current,
    spec: nextSpec,
    history: nextHistory,
    updatedAt: nowIso,
    updatedBy: actor,
  };
}

function computeNumericRatio(
  current: number,
  target: number,
  startValue: number,
  direction: GoalMetricDirection,
): { readonly rawRatio: number; readonly reached: boolean } {
  if (direction === "decrease") {
    const span = startValue - target;
    if (span <= 0) {
      const reached = current <= target;
      return { rawRatio: reached ? 1 : 0, reached };
    }
    const rawRatio = (startValue - current) / span;
    return { rawRatio, reached: current <= target };
  }
  const span = target - startValue;
  if (span <= 0) {
    const reached = current >= target;
    return { rawRatio: reached ? 1 : 0, reached };
  }
  const rawRatio = (current - startValue) / span;
  return { rawRatio, reached: current >= target };
}

function computePacing(
  actualRatio: number,
  reached: boolean,
  startDate: string | null | undefined,
  deadline: string | null | undefined,
  now: Date,
): { readonly pacing: GoalProgressPacing | null; readonly daysRemaining: number | null } {
  const todayMs = localTodayUtcMs(now);
  const deadlineMs = deadline && isIsoCalendarDate(deadline) ? calendarDateToUtcMs(deadline) : null;
  const daysRemaining = deadlineMs !== null ? Math.round((deadlineMs - todayMs) / MS_PER_DAY) : null;

  if (deadlineMs !== null && todayMs > deadlineMs && !reached) {
    const overdueDays = Math.abs(daysRemaining ?? 0);
    return {
      daysRemaining,
      pacing: {
        status: "overdue",
        expectedRatio: 1,
        deltaPercent: Math.round((actualRatio - 1) * 100),
        label: `已超期 ${overdueDays} 天`,
      },
    };
  }

  if (reached || !startDate || !deadline || !isIsoCalendarDate(startDate) || !isIsoCalendarDate(deadline)) {
    return { pacing: null, daysRemaining };
  }
  const startMs = calendarDateToUtcMs(startDate);
  const totalSpan = deadlineMs! - startMs;
  if (totalSpan <= 0 || todayMs < startMs) {
    return { pacing: null, daysRemaining };
  }
  const expectedRatio = clamp01((todayMs - startMs) / totalSpan);
  const delta = actualRatio - expectedRatio;
  const deltaPercent = Math.round(delta * 100);
  if (delta >= 0.05) {
    return {
      daysRemaining,
      pacing: { status: "ahead", expectedRatio, deltaPercent, label: `领先节奏 +${deltaPercent}%` },
    };
  }
  if (delta <= -0.05) {
    return {
      daysRemaining,
      pacing: { status: "behind", expectedRatio, deltaPercent, label: `落后节奏 ${deltaPercent}%` },
    };
  }
  return {
    daysRemaining,
    pacing: { status: "on_track", expectedRatio, deltaPercent, label: "符合时间节奏" },
  };
}

/**
 * Single authoritative evaluation of a Goal's progress for UI cards, dialogs, and Agent summaries.
 * When `progress` is absent, falls back cleanly to task completion counts (`kind: "tasks"`).
 */
export function evaluateGoalProgress(
  progress: GoalProgressRecord | null | undefined,
  options: { readonly taskCounts?: GoalTaskCountSnapshot | null; readonly now?: Date } = {},
): GoalProgressEvaluation {
  const now = options.now ?? new Date();
  const spec: GoalProgressSpec = progress?.spec ?? { kind: "tasks" };
  const latestEntry = progress?.history && progress.history.length > 0 ? progress.history[progress.history.length - 1]! : null;

  switch (spec.kind) {
    case "currency": {
      const start = spec.startValue ?? 0;
      const direction = spec.direction ?? "increase";
      const { rawRatio, reached } = computeNumericRatio(spec.current, spec.target, start, direction);
      const ratio = clamp01(rawRatio);
      const percent = Math.max(0, Math.round(rawRatio * 100));
      const { pacing, daysRemaining } = computePacing(ratio, reached, progress?.startDate, progress?.deadline, now);
      const periodLabel = PERIOD_LABELS[spec.period ?? "total"];
      const dirNote = direction === "decrease" ? ` · 起点 ${formatCurrencyAmount(start, spec.currency)}` : "";
      return {
        kind: "currency",
        ratio,
        percent,
        reached,
        primaryText: `${formatCurrencyAmount(spec.current, spec.currency)} / ${formatCurrencyAmount(spec.target, spec.currency)}`,
        secondaryText: `${periodLabel}${dirNote}`,
        pacing,
        daysRemaining,
        latestEntry,
        canRecordReading: true,
      };
    }
    case "number": {
      const start = spec.startValue ?? 0;
      const direction = spec.direction ?? "increase";
      const { rawRatio, reached } = computeNumericRatio(spec.current, spec.target, start, direction);
      const ratio = clamp01(rawRatio);
      const percent = Math.max(0, Math.round(rawRatio * 100));
      const { pacing, daysRemaining } = computePacing(ratio, reached, progress?.startDate, progress?.deadline, now);
      const secondary =
        direction === "decrease"
          ? `起点 ${formatCompactNumber(start)} ${spec.unit} → 目标 ${formatCompactNumber(spec.target)} ${spec.unit}`
          : start !== 0
            ? `起点 ${formatCompactNumber(start)} ${spec.unit}`
            : null;
      return {
        kind: "number",
        ratio,
        percent,
        reached,
        primaryText: `${formatCompactNumber(spec.current)} / ${formatCompactNumber(spec.target)} ${spec.unit}`,
        secondaryText: secondary,
        pacing,
        daysRemaining,
        latestEntry,
        canRecordReading: true,
      };
    }
    case "duration": {
      const { rawRatio, reached } = computeNumericRatio(spec.currentMinutes, spec.targetMinutes, 0, "increase");
      const ratio = clamp01(rawRatio);
      const percent = Math.max(0, Math.round(rawRatio * 100));
      const { pacing, daysRemaining } = computePacing(ratio, reached, progress?.startDate, progress?.deadline, now);
      return {
        kind: "duration",
        ratio,
        percent,
        reached,
        primaryText: `${formatDurationMinutes(spec.currentMinutes, spec.displayUnit)} / ${formatDurationMinutes(spec.targetMinutes, spec.displayUnit)}`,
        secondaryText: null,
        pacing,
        daysRemaining,
        latestEntry,
        canRecordReading: true,
      };
    }
    case "date": {
      const startMs = calendarDateToUtcMs(spec.startDate);
      const targetMs = calendarDateToUtcMs(spec.targetDate);
      const todayMs = localTodayUtcMs(now);
      const totalDays = Math.max(1, Math.round((targetMs - startMs) / MS_PER_DAY));
      const elapsedDays = Math.max(0, Math.round((todayMs - startMs) / MS_PER_DAY));
      const daysRemaining = Math.round((targetMs - todayMs) / MS_PER_DAY);
      const ratio = clamp01(elapsedDays / totalDays);
      const percent = Math.round(ratio * 100);
      const reached = todayMs >= targetMs;
      return {
        kind: "date",
        ratio,
        percent,
        reached,
        primaryText: reached
          ? `已到达目标日（共 ${totalDays} 天）`
          : `已推进 ${Math.min(elapsedDays, totalDays)} / ${totalDays} 天`,
        secondaryText: `${spec.startDate} → ${spec.targetDate}`,
        pacing: null,
        daysRemaining,
        latestEntry: null,
        canRecordReading: false,
      };
    }
    case "tasks": {
      const total = Math.max(0, Math.floor(options.taskCounts?.total ?? 0));
      const done = Math.max(0, Math.min(total, Math.floor(options.taskCounts?.done ?? 0)));
      const ratio = total > 0 ? clamp01(done / total) : 0;
      const percent = total > 0 ? Math.round(ratio * 100) : 0;
      const reached = total > 0 && done >= total;
      const { pacing, daysRemaining } = computePacing(ratio, reached, progress?.startDate, progress?.deadline, now);
      return {
        kind: "tasks",
        ratio,
        percent,
        reached,
        primaryText: total > 0 ? `已完成 ${done} / ${total} 个任务` : "暂无关联任务",
        secondaryText: total > 0 ? "按关联任务自动汇总" : null,
        pacing,
        daysRemaining,
        latestEntry: null,
        canRecordReading: false,
      };
    }
  }
}

/** Concise one-line text representation for prompt injection and tool summaries. */
export function formatGoalProgressSummaryLine(
  progress: GoalProgressRecord | null | undefined,
  options: { readonly taskCounts?: GoalTaskCountSnapshot | null; readonly now?: Date } = {},
): string {
  const evaluated = evaluateGoalProgress(progress, options);
  const parts: string[] = [evaluated.primaryText];
  if (evaluated.kind !== "tasks" || (options.taskCounts?.total ?? 0) > 0) {
    parts.push(`${evaluated.percent}%`);
  }
  if (evaluated.secondaryText && evaluated.kind !== "tasks") {
    parts.push(evaluated.secondaryText);
  }
  if (evaluated.pacing) {
    parts.push(evaluated.pacing.label);
  } else if (evaluated.daysRemaining !== null && !evaluated.reached) {
    parts.push(evaluated.daysRemaining >= 0 ? `剩 ${evaluated.daysRemaining} 天` : `已超期 ${Math.abs(evaluated.daysRemaining)} 天`);
  }
  if (evaluated.reached) {
    parts.push("已达标（待 Owner 确认结项）");
  }
  return parts.join(" · ");
}
