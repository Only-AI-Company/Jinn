import { Calendar as CalendarIcon, Clock } from "lucide-react";
import { useEffect, useMemo, useState, type ReactElement } from "react";
import { Button } from "@/components/ui/button";
import { Calendar } from "@/components/ui/calendar";
import { Input } from "@/components/ui/input";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { cn } from "@/lib/cn";

const HOURS = Array.from({ length: 24 }, (_, i) => i);
const MINUTES = Array.from({ length: 60 }, (_, i) => i);

function pad2(n: number): string {
  return String(n).padStart(2, "0");
}

/** Parses `YYYY-MM-DD` in local timezone without UTC day-shift. */
function parseDateKey(raw: string): Date | undefined {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(raw.trim());
  if (!match) return undefined;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const date = new Date(year, month - 1, day);
  if (date.getFullYear() !== year || date.getMonth() !== month - 1 || date.getDate() !== day) {
    return undefined;
  }
  return date;
}

function formatDateKey(date: Date): string {
  return `${date.getFullYear()}-${pad2(date.getMonth() + 1)}-${pad2(date.getDate())}`;
}

function parseTimeKey(raw: string): { readonly hour: number; readonly minute: number } {
  const match = /^(\d{1,2}):(\d{1,2})$/.exec(raw.trim());
  if (!match) return { hour: 9, minute: 0 };
  const hour = Math.min(23, Math.max(0, Number(match[1]) || 0));
  const minute = Math.min(59, Math.max(0, Number(match[2]) || 0));
  return { hour, minute };
}

function parseLocalDateTime(raw: string): { readonly date: Date | undefined; readonly hour: number; readonly minute: number } {
  const [datePart = "", timePart = ""] = raw.trim().split("T");
  return {
    date: parseDateKey(datePart),
    ...parseTimeKey(timePart),
  };
}

function triggerBaseClass(variant: "input" | "pill", size: "sm" | "default", hasValue: boolean): string {
  if (variant === "pill") {
    return cn(
      "inline-flex h-8 cursor-pointer items-center gap-1.5 rounded-full bg-surface-recessed px-3 text-xs tabular-nums transition-colors",
      "hover:bg-accent/70 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/50 disabled:cursor-not-allowed disabled:opacity-50",
      hasValue ? "text-foreground" : "text-muted-foreground",
    );
  }
  return cn(
    "flex w-full cursor-pointer items-center justify-between gap-2 rounded-md border border-input bg-transparent px-3 text-left tabular-nums shadow-xs transition-[color,box-shadow] outline-none",
    "hover:bg-accent/30 focus-visible:border-ring focus-visible:ring-[3px] focus-visible:ring-ring/50 disabled:cursor-not-allowed disabled:opacity-50 dark:bg-input/30 dark:hover:bg-input/50",
    size === "sm" ? "h-8 text-xs" : "h-9 text-sm",
    hasValue ? "text-foreground" : "text-muted-foreground",
  );
}

export interface DatePickerProps {
  /** `YYYY-MM-DD` or empty string. */
  readonly value: string;
  readonly onChange: (next: string) => void;
  readonly placeholder?: string;
  readonly disabled?: boolean;
  readonly clearable?: boolean;
  readonly variant?: "input" | "pill";
  readonly size?: "sm" | "default";
  readonly "aria-label"?: string;
  readonly className?: string;
}

/** Reusable shadcn/ui + Radix Popover date picker (replaces native Chromium `<input type="date">`). */
export function DatePicker({
  value,
  onChange,
  placeholder = "选择日期",
  disabled = false,
  clearable = true,
  variant = "input",
  size = "sm",
  "aria-label": ariaLabel,
  className,
}: DatePickerProps): ReactElement {
  const [open, setOpen] = useState(false);
  const selected = useMemo(() => parseDateKey(value), [value]);

  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild>
        <button
          type="button"
          disabled={disabled}
          aria-label={ariaLabel ?? placeholder}
          className={cn(triggerBaseClass(variant, size, Boolean(selected)), className)}
        >
          <span className="truncate">{selected ? formatDateKey(selected) : placeholder}</span>
          <CalendarIcon className="size-3.5 shrink-0 text-muted-foreground" aria-hidden="true" />
        </button>
      </PopoverTrigger>
      <PopoverContent className="w-auto p-2.5" align="start">
        <Calendar
          mode="single"
          selected={selected}
          defaultMonth={selected ?? new Date()}
          onSelect={(day) => {
            if (!day) return;
            onChange(formatDateKey(day));
            setOpen(false);
          }}
        />
        <div className="mt-2 flex items-center justify-between border-t border-border pt-2">
          {clearable ? (
            <Button
              type="button"
              size="xs"
              variant="ghost"
              disabled={!value}
              onClick={() => {
                onChange("");
                setOpen(false);
              }}
            >
              清除
            </Button>
          ) : (
            <span />
          )}
          <Button
            type="button"
            size="xs"
            variant="ghost"
            onClick={() => {
              onChange(formatDateKey(new Date()));
              setOpen(false);
            }}
          >
            今天
          </Button>
        </div>
      </PopoverContent>
    </Popover>
  );
}

interface TimeColumnsProps {
  readonly hour: number;
  readonly minute: number;
  readonly onSelect: (hour: number, minute: number) => void;
}

function TimeColumns({ hour, minute, onSelect }: TimeColumnsProps): ReactElement {
  const formatted = `${pad2(hour)}:${pad2(minute)}`;
  const [draft, setDraft] = useState(formatted);

  useEffect(() => {
    setDraft(formatted);
  }, [formatted]);

  const commitDraft = (raw: string): void => {
    const match = /^(\d{1,2})[:：](\d{1,2})$/.exec(raw.trim());
    if (!match) {
      setDraft(formatted);
      return;
    }
    const nextHour = Number(match[1]);
    const nextMinute = Number(match[2]);
    if (nextHour < 0 || nextHour > 23 || nextMinute < 0 || nextMinute > 59) {
      setDraft(formatted);
      return;
    }
    onSelect(nextHour, nextMinute);
  };

  return (
    <div className="space-y-2">
      <Input
        size="sm"
        value={draft}
        aria-label="手填时间（HH:mm）"
        placeholder="HH:mm"
        className="h-7 w-[102px] px-2 text-center font-mono text-xs tabular-nums"
        onChange={(e) => {
          const next = e.target.value;
          setDraft(next);
          const match = /^(\d{1,2})[:：](\d{2})$/.exec(next.trim());
          if (match) {
            const h = Number(match[1]);
            const m = Number(match[2]);
            if (h >= 0 && h <= 23 && m >= 0 && m <= 59) {
              onSelect(h, m);
            }
          }
        }}
        onBlur={() => commitDraft(draft)}
        onKeyDown={(e) => {
          if (e.key === "Enter") {
            e.preventDefault();
            commitDraft(draft);
          }
        }}
      />
      <div className="grid grid-cols-2 gap-1.5">
        <div className="flex flex-col">
          <span className="pb-1 text-center text-[10px] font-medium text-muted-foreground">时</span>
          <div className="h-44 w-12 overflow-y-auto rounded-md border border-border/60 bg-surface-recessed/40 p-0.5">
            {HOURS.map((h) => (
              <button
                key={h}
                type="button"
                onClick={() => onSelect(h, minute)}
                className={cn(
                  "flex h-6 w-full cursor-pointer items-center justify-center rounded text-xs tabular-nums transition-colors",
                  h === hour
                    ? "bg-primary font-medium text-primary-foreground"
                    : "text-foreground hover:bg-accent",
                )}
              >
                {pad2(h)}
              </button>
            ))}
          </div>
        </div>
        <div className="flex flex-col">
          <span className="pb-1 text-center text-[10px] font-medium text-muted-foreground">分</span>
          <div className="h-44 w-12 overflow-y-auto rounded-md border border-border/60 bg-surface-recessed/40 p-0.5">
            {MINUTES.map((m) => (
              <button
                key={m}
                type="button"
                onClick={() => onSelect(hour, m)}
                className={cn(
                  "flex h-6 w-full cursor-pointer items-center justify-center rounded text-xs tabular-nums transition-colors",
                  m === minute
                    ? "bg-primary font-medium text-primary-foreground"
                    : "text-foreground hover:bg-accent",
                )}
              >
                {pad2(m)}
              </button>
            ))}
          </div>
        </div>
      </div>
    </div>
  );
}

export interface TimePickerProps {
  /** `HH:mm` */
  readonly value: string;
  readonly onChange: (next: string) => void;
  readonly disabled?: boolean;
  readonly variant?: "input" | "pill";
  readonly size?: "sm" | "default";
  readonly "aria-label"?: string;
  readonly className?: string;
}

/** Reusable 24h time picker (replaces native `<input type="time">`). */
export function TimePicker({
  value,
  onChange,
  disabled = false,
  variant = "pill",
  size = "sm",
  "aria-label": ariaLabel = "选择时间",
  className,
}: TimePickerProps): ReactElement {
  const [open, setOpen] = useState(false);
  const { hour, minute } = useMemo(() => parseTimeKey(value), [value]);
  const display = `${pad2(hour)}:${pad2(minute)}`;

  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild>
        <button
          type="button"
          disabled={disabled}
          aria-label={ariaLabel}
          className={cn(triggerBaseClass(variant, size, true), className)}
        >
          <Clock className="size-3 shrink-0 text-muted-foreground" aria-hidden="true" />
          <span>{display}</span>
        </button>
      </PopoverTrigger>
      <PopoverContent className="w-auto p-2.5" align="start">
        <TimeColumns
          hour={hour}
          minute={minute}
          onSelect={(h, m) => onChange(`${pad2(h)}:${pad2(m)}`)}
        />
      </PopoverContent>
    </Popover>
  );
}

export interface DateTimePickerProps {
  /** Local `YYYY-MM-DDTHH:mm` string. */
  readonly value: string;
  readonly onChange: (next: string) => void;
  readonly placeholder?: string;
  readonly disabled?: boolean;
  readonly variant?: "input" | "pill";
  readonly size?: "sm" | "default";
  readonly "aria-label"?: string;
  readonly className?: string;
}

/** Reusable date + 24h time picker (replaces native `<input type="datetime-local">`). */
export function DateTimePicker({
  value,
  onChange,
  placeholder = "选择日期与时间",
  disabled = false,
  variant = "pill",
  size = "sm",
  "aria-label": ariaLabel,
  className,
}: DateTimePickerProps): ReactElement {
  const [open, setOpen] = useState(false);
  const parsed = useMemo(() => parseLocalDateTime(value), [value]);
  const display = parsed.date
    ? `${formatDateKey(parsed.date)} ${pad2(parsed.hour)}:${pad2(parsed.minute)}`
    : placeholder;

  const commit = (date: Date, h: number, m: number): void => {
    onChange(`${formatDateKey(date)}T${pad2(h)}:${pad2(m)}`);
  };

  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild>
        <button
          type="button"
          disabled={disabled}
          aria-label={ariaLabel ?? placeholder}
          className={cn(triggerBaseClass(variant, size, Boolean(parsed.date)), className)}
        >
          <CalendarIcon className="size-3.5 shrink-0 text-muted-foreground" aria-hidden="true" />
          <span className="truncate">{display}</span>
        </button>
      </PopoverTrigger>
      <PopoverContent className="w-auto p-2.5" align="start">
        <div className="flex items-start gap-3">
          <Calendar
            mode="single"
            selected={parsed.date}
            defaultMonth={parsed.date ?? new Date()}
            onSelect={(day) => {
              if (!day) return;
              commit(day, parsed.hour, parsed.minute);
            }}
          />
          <div className="border-l border-border pl-3 pt-1">
            <TimeColumns
              hour={parsed.hour}
              minute={parsed.minute}
              onSelect={(h, m) => commit(parsed.date ?? new Date(), h, m)}
            />
          </div>
        </div>
        <div className="mt-2 flex items-center justify-between border-t border-border pt-2">
          <Button
            type="button"
            size="xs"
            variant="ghost"
            onClick={() => {
              const now = new Date();
              commit(now, now.getHours(), now.getMinutes());
            }}
          >
            现在
          </Button>
          <Button type="button" size="xs" variant="secondary" onClick={() => setOpen(false)}>
            确定
          </Button>
        </div>
      </PopoverContent>
    </Popover>
  );
}
