/**
 * One way to write a moment in the interface, whatever language the system runs in. The interface is
 * written in Chinese, so a system set to English must not turn its times into "12/5/2026, 1:42:46 AM".
 */
const pad = (value: number): string => String(value).padStart(2, "0");

/** `2026-12-05 01:42` in the person's own time zone; "时间未知" when the value is not a moment. */
export function formatDateTime(value: string | number | Date): string {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return "时间未知";
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

/** Compact elapsed timer (`03:45` or `1h 02m`); empty when start time is invalid. */
export function formatElapsedDuration(startIso: string, endIso: string | null, nowMs: number): string {
  const startMs = Date.parse(startIso);
  if (!Number.isFinite(startMs)) return "";
  const endMs = endIso ? Date.parse(endIso) : nowMs;
  const totalSecs = Math.max(0, Math.floor((endMs - startMs) / 1000));
  const hours = Math.floor(totalSecs / 3600);
  const mins = Math.floor((totalSecs % 3600) / 60);
  const secs = totalSecs % 60;
  if (hours > 0) return `${hours}h ${pad(mins)}m`;
  return `${pad(mins)}:${pad(secs)}`;
}

/** One line of "when": `今天 14:13` / `昨天 09:00` / `12-24` / `2025-12-24`, in the person's zone. */
export function formatRelativeMoment(value: string | number | Date, now: Date = new Date()): string {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return "时间未知";
  const sameDay = (a: Date, b: Date): boolean =>
    a.getFullYear() === b.getFullYear() && a.getMonth() === b.getMonth() && a.getDate() === b.getDate();
  const clock = `${pad(date.getHours())}:${pad(date.getMinutes())}`;
  const yesterday = new Date(now);
  yesterday.setDate(yesterday.getDate() - 1);
  if (sameDay(date, now)) return `今天 ${clock}`;
  if (sameDay(date, yesterday)) return `昨天 ${clock}`;
  const monthDay = `${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
  return date.getFullYear() === now.getFullYear() ? monthDay : `${date.getFullYear()}-${monthDay}`;
}
