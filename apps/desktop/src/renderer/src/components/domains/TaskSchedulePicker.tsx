import cronstrue from "cronstrue/i18n";
import { AlertCircle, Clock } from "lucide-react";
import { useEffect, useMemo, useState, type ReactElement } from "react";
import type { RhythmRecord, TaskScheduleSummary } from "@shared/domain";
import {
  buildScheduleCron,
  isValidScheduleCron,
  parseScheduleValue,
  type ParsedSchedule,
  type ScheduleFrequency,
  type TaskScheduleValue,
} from "@shared/taskSchedule";
import { DateTimePicker, TimePicker } from "@/components/ui/date-picker";
import { Input } from "@/components/ui/input";
import { cn } from "@/lib/cn";
import { formatDateTime } from "@/lib/datetime";

export {
  buildScheduleCron,
  isValidScheduleCron,
  parseScheduleValue,
  type ParsedSchedule,
  type ScheduleFrequency,
  type TaskScheduleValue,
};

const WEEKDAYS: readonly { readonly code: string; readonly label: string }[] = [
  { code: "1", label: "一" },
  { code: "2", label: "二" },
  { code: "3", label: "三" },
  { code: "4", label: "四" },
  { code: "5", label: "五" },
  { code: "6", label: "六" },
  { code: "0", label: "日" },
];

const MINUTE_PRESETS: readonly number[] = [5, 15, 30];
const HOURLY_INTERVAL_PRESETS: readonly number[] = [1, 2, 4, 6];
const HOURLY_MINUTE_PRESETS: readonly number[] = [0, 30];
const MONTH_DAY_PRESETS: readonly number[] = [1, 15, 28];

const SEGMENT_TRACK = "inline-flex h-8 shrink-0 items-center rounded-lg bg-surface-recessed p-0.5";
const SEGMENT_BTN = (active: boolean): string =>
  cn(
    "h-full rounded-md px-2.5 text-xs whitespace-nowrap transition-all",
    active
      ? "bg-background font-medium text-foreground shadow-2xs"
      : "text-muted-foreground hover:text-foreground",
  );
const FIELD_ROW = "grid grid-cols-[44px_minmax(0,1fr)] items-center gap-x-3";
const FIELD_LABEL = "text-xs text-muted-foreground";

/** Human-readable Chinese description for any scheduled task (powered by cronstrue). */
export function describeCronZh(cronExpr: string): string {
  const trimmed = cronExpr.trim();
  if (!trimmed) return "";
  try {
    return cronstrue.toString(trimmed, { locale: "zh_CN", use24HourTimeFormat: true });
  } catch {
    return trimmed;
  }
}

/** Single-line schedule badge text for a Task's bound pure Tick (SSOT across list, board, detail). */
export function describeTaskSchedule(schedule: TaskScheduleSummary | null | undefined): string | null {
  if (!schedule || !schedule.enabled) return null;
  if (schedule.runOnce) {
    return schedule.runAt ? `一次性 · ${formatDateTime(schedule.runAt)}` : "一次性定时";
  }
  if (schedule.cronExpr.trim()) {
    return describeCronZh(schedule.cronExpr);
  }
  return "已设定时";
}

/** Single-line schedule text for any Rhythm/Tick card (SSOT replacing legacy raw cron fallback). */
export function describeRhythmSchedule(rhythm: Pick<RhythmRecord, "runOnce" | "runAt" | "cronExpr">): string {
  if (rhythm.runOnce) {
    return rhythm.runAt ? `一次性 · ${formatDateTime(rhythm.runAt)}` : "一次性触发";
  }
  return rhythm.cronExpr.trim() ? describeCronZh(rhythm.cronExpr) : "未设周期";
}

function defaultOneShotDate(): Date {
  const d = new Date();
  d.setHours(d.getHours() + 1, 0, 0, 0);
  return d;
}

function clampInt(n: number, min: number, max: number): number {
  if (!Number.isFinite(n)) return min;
  return Math.max(min, Math.min(max, Math.floor(n)));
}

function pad2(n: number): string {
  return String(n).padStart(2, "0");
}

function localInputToIso(localVal: string): string | null {
  if (!localVal) return null;
  const parsed = new Date(localVal);
  return Number.isFinite(parsed.getTime()) ? parsed.toISOString() : null;
}

interface InlineNumberInputProps {
  readonly value: number;
  readonly min: number;
  readonly max: number;
  readonly prefix?: string;
  readonly suffix?: string;
  readonly ariaLabel: string;
  readonly disabled?: boolean;
  readonly padZero?: boolean;
  readonly onCommit: (next: number) => void;
}

/** Compact manual number input matching standard `Input` geometry (`rounded-md border-input h-8`). */
function InlineNumberInput({
  value,
  min,
  max,
  prefix,
  suffix,
  ariaLabel,
  disabled,
  padZero = false,
  onCommit,
}: InlineNumberInputProps): ReactElement {
  const display = padZero ? pad2(value) : String(value);
  const [text, setText] = useState(display);

  useEffect(() => {
    setText(display);
  }, [display]);

  const commitText = (raw: string): void => {
    const trimmed = raw.trim();
    if (!/^\d+$/.test(trimmed)) {
      setText(display);
      return;
    }
    const clamped = clampInt(Number(trimmed), min, max);
    setText(padZero ? pad2(clamped) : String(clamped));
    if (clamped !== value) onCommit(clamped);
  };

  return (
    <label className="inline-flex h-8 shrink-0 items-center gap-1 rounded-md border border-input bg-background px-2.5 text-xs text-muted-foreground shadow-xs transition-[color,box-shadow] focus-within:border-ring focus-within:ring-[3px] focus-within:ring-ring/50 dark:bg-input/30">
      {prefix && <span className="select-none text-[11px]">{prefix}</span>}
      <input
        type="text"
        inputMode="numeric"
        aria-label={ariaLabel}
        disabled={disabled}
        value={text}
        onChange={(e) => {
          const digits = e.target.value.replace(/[^\d]/g, "");
          setText(digits);
          if (digits.length > 0) {
            const num = Number(digits);
            if (num >= min && num <= max && num !== value) {
              onCommit(num);
            }
          }
        }}
        onBlur={() => commitText(text)}
        onKeyDown={(e) => {
          if (e.key === "Enter") {
            e.preventDefault();
            commitText(text);
          }
        }}
        className="w-7 bg-transparent text-center font-medium text-foreground tabular-nums outline-none disabled:cursor-not-allowed disabled:opacity-50"
      />
      {suffix && <span className="select-none text-[11px]">{suffix}</span>}
    </label>
  );
}

export interface TaskSchedulePickerProps {
  readonly value: TaskScheduleValue;
  readonly disabled?: boolean;
  readonly onChange: (next: TaskScheduleValue) => void;
}

const FREQ_OPTIONS: readonly { readonly value: ScheduleFrequency; readonly label: string }[] = [
  { value: "once", label: "一次性" },
  { value: "minutely", label: "按分钟" },
  { value: "hourly", label: "按小时" },
  { value: "daily", label: "每天" },
  { value: "weekly", label: "每周" },
  { value: "monthly", label: "每月" },
  { value: "custom", label: "自定义" },
];

/**
 * Structured semantic + manual schedule picker:
 * - Unified `rounded-md` / `h-8` form geometry and strict one-field-per-row grid alignment.
 * - Every preset group pairs with a direct manual numeric input, plus lossless `自定义` Cron mode.
 */
export function TaskSchedulePicker({ value, disabled, onChange }: TaskSchedulePickerProps): ReactElement {
  const parsed = useMemo(() => parseScheduleValue(value), [value]);
  const [explicitCustom, setExplicitCustom] = useState(false);

  const activeFreq: ScheduleFrequency =
    explicitCustom && value.scheduleCron !== null ? "custom" : parsed.freq;

  const cronValid = activeFreq !== "once" && value.scheduleCron !== null
    ? isValidScheduleCron(value.scheduleCron)
    : true;

  const selectFreq = (freq: ScheduleFrequency): void => {
    if (freq === "custom") {
      setExplicitCustom(true);
      onChange({
        scheduledAt: null,
        scheduleCron: value.scheduleCron?.trim() || "0 */2 * * *",
      });
      return;
    }
    setExplicitCustom(false);
    if (freq === "once") {
      const iso = localInputToIso(parsed.localDateTime) ?? defaultOneShotDate().toISOString();
      onChange({ scheduledAt: iso, scheduleCron: null });
      return;
    }
    onChange({
      scheduledAt: null,
      scheduleCron: buildScheduleCron(freq, parsed),
    });
  };

  const updateTime = (timeStr: string): void => {
    const [hStr, mStr] = timeStr.split(":");
    const hour = clampInt(Number(hStr), 0, 23);
    const minute = clampInt(Number(mStr), 0, 59);
    if (activeFreq === "once" || activeFreq === "custom" || activeFreq === "minutely") return;
    onChange({
      scheduledAt: null,
      scheduleCron: buildScheduleCron(activeFreq, { ...parsed, hour, minute }),
    });
  };

  const applyOneShotPreset = (kind: "in1h" | "tonight" | "tomorrow9"): void => {
    const d = new Date();
    if (kind === "in1h") {
      d.setHours(d.getHours() + 1, 0, 0, 0);
    } else if (kind === "tonight") {
      d.setHours(20, 0, 0, 0);
      if (d.getTime() <= Date.now()) d.setDate(d.getDate() + 1);
    } else {
      d.setDate(d.getDate() + 1);
      d.setHours(9, 0, 0, 0);
    }
    setExplicitCustom(false);
    onChange({ scheduledAt: d.toISOString(), scheduleCron: null });
  };

  const previewText = value.scheduleCron !== null
    ? (cronValid ? describeCronZh(value.scheduleCron) : "表达式格式无效")
    : value.scheduledAt
      ? `一次性 · ${formatDateTime(value.scheduledAt)}`
      : "请选择触发时间";

  return (
    <div className="space-y-3 rounded-xl border border-border/80 bg-surface-recessed/40 p-3.5 text-xs">
      {/* Row 0: Frequency selector + live preview */}
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div role="radiogroup" aria-label="定时频率" className={SEGMENT_TRACK}>
          {FREQ_OPTIONS.map((opt) => (
            <button
              key={opt.value}
              type="button"
              role="radio"
              aria-checked={activeFreq === opt.value}
              disabled={disabled}
              onClick={() => selectFreq(opt.value)}
              className={SEGMENT_BTN(activeFreq === opt.value)}
            >
              {opt.label}
            </button>
          ))}
        </div>
        <span
          className={cn(
            "inline-flex items-center gap-1 text-[11px] font-medium",
            cronValid ? "text-primary" : "text-destructive",
          )}
        >
          {cronValid ? (
            <Clock className="size-3 shrink-0" aria-hidden="true" />
          ) : (
            <AlertCircle className="size-3 shrink-0" aria-hidden="true" />
          )}
          <span>{previewText}</span>
        </span>
      </div>

      {/* Parameter rows: strict one-semantic-field-per-row alignment */}
      <div className="space-y-2.5 border-t border-border/60 pt-3">
        {activeFreq === "once" && (
          <div className={FIELD_ROW}>
            <span className={FIELD_LABEL}>时间</span>
            <div className="flex flex-wrap items-center gap-2">
              <DateTimePicker
                variant="input"
                aria-label="定时启动时间"
                disabled={disabled}
                className="w-auto min-w-[164px]"
                value={parsed.localDateTime}
                onChange={(next) => {
                  const iso = localInputToIso(next);
                  if (iso) onChange({ scheduledAt: iso, scheduleCron: null });
                }}
              />
              <div className={SEGMENT_TRACK}>
                {([
                  ["in1h", "1 小时后"],
                  ["tonight", "今晚 20:00"],
                  ["tomorrow9", "明早 09:00"],
                ] as const).map(([key, label]) => (
                  <button
                    key={key}
                    type="button"
                    disabled={disabled}
                    onClick={() => applyOneShotPreset(key)}
                    className={SEGMENT_BTN(false)}
                  >
                    {label}
                  </button>
                ))}
              </div>
            </div>
          </div>
        )}

        {activeFreq === "minutely" && (
          <div className={FIELD_ROW}>
            <span className={FIELD_LABEL}>间隔</span>
            <div className="flex flex-wrap items-center gap-2">
              <div className={SEGMENT_TRACK}>
                {MINUTE_PRESETS.map((step) => (
                  <button
                    key={step}
                    type="button"
                    disabled={disabled}
                    onClick={() => onChange({ scheduledAt: null, scheduleCron: buildScheduleCron("minutely", { ...parsed, minuteStep: step }) })}
                    className={SEGMENT_BTN(parsed.minuteStep === step)}
                  >
                    每 {step} 分
                  </button>
                ))}
              </div>
              <InlineNumberInput
                value={parsed.minuteStep}
                min={1}
                max={59}
                prefix="每"
                suffix="分钟"
                ariaLabel="自定义分钟间隔（1-59）"
                disabled={disabled}
                onCommit={(step) => onChange({ scheduledAt: null, scheduleCron: buildScheduleCron("minutely", { ...parsed, minuteStep: step }) })}
              />
            </div>
          </div>
        )}

        {activeFreq === "hourly" && (
          <>
            <div className={FIELD_ROW}>
              <span className={FIELD_LABEL}>间隔</span>
              <div className="flex flex-wrap items-center gap-2">
                <div className={SEGMENT_TRACK}>
                  {HOURLY_INTERVAL_PRESETS.map((step) => (
                    <button
                      key={step}
                      type="button"
                      disabled={disabled}
                      onClick={() => onChange({ scheduledAt: null, scheduleCron: buildScheduleCron("hourly", { ...parsed, hourStep: step }) })}
                      className={SEGMENT_BTN(parsed.hourStep === step)}
                    >
                      每 {step} 小时
                    </button>
                  ))}
                </div>
                <InlineNumberInput
                  value={parsed.hourStep}
                  min={1}
                  max={23}
                  prefix="每"
                  suffix="小时"
                  ariaLabel="自定义小时间隔（1-23）"
                  disabled={disabled}
                  onCommit={(step) => onChange({ scheduledAt: null, scheduleCron: buildScheduleCron("hourly", { ...parsed, hourStep: step }) })}
                />
              </div>
            </div>
            <div className={FIELD_ROW}>
              <span className={FIELD_LABEL}>分点</span>
              <div className="flex flex-wrap items-center gap-2">
                <div className={SEGMENT_TRACK}>
                  {HOURLY_MINUTE_PRESETS.map((m) => (
                    <button
                      key={m}
                      type="button"
                      disabled={disabled}
                      onClick={() => onChange({ scheduledAt: null, scheduleCron: buildScheduleCron("hourly", { ...parsed, minute: m }) })}
                      className={cn(SEGMENT_BTN(parsed.minute === m), "tabular-nums")}
                    >
                      :{pad2(m)}
                    </button>
                  ))}
                </div>
                <InlineNumberInput
                  value={parsed.minute}
                  min={0}
                  max={59}
                  prefix="第"
                  suffix="分"
                  padZero
                  ariaLabel="自定义分钟点（0-59）"
                  disabled={disabled}
                  onCommit={(minute) => onChange({ scheduledAt: null, scheduleCron: buildScheduleCron("hourly", { ...parsed, minute }) })}
                />
              </div>
            </div>
          </>
        )}

        {activeFreq === "daily" && (
          <div className={FIELD_ROW}>
            <span className={FIELD_LABEL}>时间</span>
            <div>
              <TimePicker
                variant="input"
                aria-label="每天触发时间"
                disabled={disabled}
                className="w-auto min-w-[104px]"
                value={`${pad2(parsed.hour)}:${pad2(parsed.minute)}`}
                onChange={updateTime}
              />
            </div>
          </div>
        )}

        {activeFreq === "weekly" && (
          <>
            <div className={FIELD_ROW}>
              <span className={FIELD_LABEL}>星期</span>
              <div className="flex flex-wrap items-center gap-2">
                <div className={SEGMENT_TRACK}>
                  {WEEKDAYS.map((day) => {
                    const active = parsed.weekdays.includes(day.code);
                    return (
                      <button
                        key={day.code}
                        type="button"
                        disabled={disabled}
                        aria-pressed={active}
                        onClick={() => {
                          const next = active
                            ? parsed.weekdays.filter((d) => d !== day.code)
                            : [...parsed.weekdays, day.code];
                          if (next.length === 0) return;
                          onChange({ scheduledAt: null, scheduleCron: buildScheduleCron("weekly", { ...parsed, weekdays: next }) });
                        }}
                        className={cn(SEGMENT_BTN(active), "min-w-[28px] px-2")}
                      >
                        {day.label}
                      </button>
                    );
                  })}
                </div>
                <button
                  type="button"
                  disabled={disabled}
                  onClick={() => onChange({ scheduledAt: null, scheduleCron: buildScheduleCron("weekly", { ...parsed, weekdays: ["1", "2", "3", "4", "5"] }) })}
                  className="h-8 rounded-md border border-input bg-background px-2.5 text-xs text-muted-foreground shadow-xs transition-colors hover:bg-accent hover:text-foreground dark:bg-input/30"
                >
                  工作日
                </button>
              </div>
            </div>
            <div className={FIELD_ROW}>
              <span className={FIELD_LABEL}>时间</span>
              <div>
                <TimePicker
                  variant="input"
                  aria-label="每周触发时间"
                  disabled={disabled}
                  className="w-auto min-w-[104px]"
                  value={`${pad2(parsed.hour)}:${pad2(parsed.minute)}`}
                  onChange={updateTime}
                />
              </div>
            </div>
          </>
        )}

        {activeFreq === "monthly" && (
          <>
            <div className={FIELD_ROW}>
              <span className={FIELD_LABEL}>日期</span>
              <div className="flex flex-wrap items-center gap-2">
                <div className={SEGMENT_TRACK}>
                  {MONTH_DAY_PRESETS.map((day) => (
                    <button
                      key={day}
                      type="button"
                      disabled={disabled}
                      onClick={() => onChange({ scheduledAt: null, scheduleCron: buildScheduleCron("monthly", { ...parsed, monthDay: day }) })}
                      className={cn(SEGMENT_BTN(parsed.monthDay === day), "tabular-nums")}
                    >
                      {day} 号
                    </button>
                  ))}
                </div>
                <InlineNumberInput
                  value={parsed.monthDay}
                  min={1}
                  max={31}
                  prefix="第"
                  suffix="号"
                  ariaLabel="自定义每月日期（1-31）"
                  disabled={disabled}
                  onCommit={(monthDay) => onChange({ scheduledAt: null, scheduleCron: buildScheduleCron("monthly", { ...parsed, monthDay }) })}
                />
              </div>
            </div>
            <div className={FIELD_ROW}>
              <span className={FIELD_LABEL}>时间</span>
              <div>
                <TimePicker
                  variant="input"
                  aria-label="每月触发时间"
                  disabled={disabled}
                  className="w-auto min-w-[104px]"
                  value={`${pad2(parsed.hour)}:${pad2(parsed.minute)}`}
                  onChange={updateTime}
                />
              </div>
            </div>
          </>
        )}

        {activeFreq === "custom" && (
          <div className="grid grid-cols-[44px_minmax(0,1fr)] items-start gap-x-3">
            <span className={cn(FIELD_LABEL, "pt-2")}>表达式</span>
            <div className="space-y-1.5">
              <Input
                size="sm"
                disabled={disabled}
                value={value.scheduleCron ?? ""}
                aria-label="自定义 Cron 表达式"
                placeholder="分 时 日 月 周，如 0 */3 * * * 或 0 10,16 * * 1-5"
                className={cn(
                  "bg-background font-mono text-xs",
                  !cronValid && "border-destructive focus-visible:ring-destructive/40",
                )}
                onChange={(e) => onChange({ scheduledAt: null, scheduleCron: e.target.value })}
              />
              {!cronValid ? (
                <p role="alert" className="text-[11px] leading-relaxed text-destructive">
                  请输入标准 5 段 Cron（分 时 日 月 周，空格分隔）；修正前无法保存，原配置未改动。
                </p>
              ) : (
                <p className="text-[11px] leading-relaxed text-muted-foreground">
                  示例：0 */3 * * *（每 3 小时）、0 10,16 * * *（每天 10:00 和 16:00）。
                </p>
              )}
            </div>
          </div>
        )}
      </div>
    </div>
  );
}
