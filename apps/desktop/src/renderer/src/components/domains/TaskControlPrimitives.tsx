import type { ReactElement } from "react";
import { supportsBlindReview } from "@shared/taskIpc";
import type { PartnerConfig } from "@shared/domain";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { cn } from "@/lib/cn";

/**
 * Shared 1-click workbench controls matching Jinn's exact capsule segmented language (`tabs.tsx`):
 * - Soft borderless recessed capsule track (`rounded-full bg-surface-recessed p-1`).
 * - Raised active capsule (`rounded-full bg-background text-foreground font-medium shadow-2xs`).
 * - `size="toolbar"` matches `TabsList` & `SearchInput` (`h-8.5` = 34px) pixel-for-pixel.
 * - `size="inline"` matches inline property `SelectTrigger` (`h-8` = 32px) pixel-for-pixel.
 */

export function reviewerOptions(partners: readonly PartnerConfig[], executorId: string, preferredId: string) {
  const candidates = partners.filter(item => item.id !== executorId && supportsBlindReview(item));
  const selectedId = candidates.find(item => item.id === preferredId)?.id ?? candidates[0]?.id ?? "";
  return { candidates, selectedId };
}

export type ReviewerMode = "free" | "user" | "partner";

export function PrioritySignal({ priority }: { readonly priority: number }): ReactElement {
  const tone = priority === 1 ? "text-destructive" : priority === 2 ? "text-primary" : "text-muted-foreground";
  return (
    <svg className={cn("size-3 shrink-0", tone)} viewBox="0 0 16 16" fill="currentColor" aria-hidden="true">
      <rect x="2" y="9" width="2.6" height="4.5" rx="0.6" />
      <rect x="6.7" y="5.8" width="2.6" height="7.7" rx="0.6" opacity={priority <= 2 ? 1 : 0.25} />
      <rect x="11.4" y="2.5" width="2.6" height="11" rx="0.6" opacity={priority === 1 ? 1 : 0.25} />
    </svg>
  );
}

const PRIORITY_ITEMS: readonly { readonly value: number; readonly short: string; readonly label: string }[] = [
  { value: 1, short: "P1", label: "P1 高优" },
  { value: 2, short: "P2", label: "P2 普通" },
  { value: 3, short: "P3", label: "P3 低优" },
];

const SEGMENT_TRACK = "inline-flex w-fit items-center rounded-full bg-surface-recessed p-1 text-muted-foreground";

function segmentItemClass(active: boolean): string {
  return cn(
    "inline-flex h-full items-center justify-center gap-1 rounded-full px-2.5 text-[12px] font-medium whitespace-nowrap transition-colors outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:cursor-not-allowed disabled:opacity-45",
    active
      ? "bg-background text-foreground shadow-2xs"
      : "text-foreground/65 hover:text-foreground dark:text-muted-foreground dark:hover:text-foreground",
  );
}

export function PrioritySegmented({
  value,
  includeAll = false,
  compact = false,
  size = "inline",
  disabled = false,
  ariaLabel = "任务优先级",
  onChange,
}: {
  readonly value: number | null;
  readonly includeAll?: boolean;
  readonly compact?: boolean;
  readonly size?: "toolbar" | "inline";
  readonly disabled?: boolean;
  readonly ariaLabel?: string;
  readonly onChange: (next: number | null) => void;
}): ReactElement {
  return (
    <div
      role="group"
      aria-label={ariaLabel}
      className={cn(SEGMENT_TRACK, size === "toolbar" ? "h-8.5" : "h-8")}
    >
      {includeAll && (
        <button
          type="button"
          disabled={disabled}
          aria-pressed={value === null}
          onClick={() => onChange(null)}
          className={segmentItemClass(value === null)}
        >
          全部
        </button>
      )}
      {PRIORITY_ITEMS.map((item) => {
        const active = value === item.value;
        return (
          <button
            key={item.value}
            type="button"
            disabled={disabled}
            aria-pressed={active}
            aria-label={item.label}
            onClick={() => onChange(item.value)}
            className={segmentItemClass(active)}
          >
            <PrioritySignal priority={item.value} />
            <span>{compact ? item.short : item.label}</span>
          </button>
        );
      })}
    </div>
  );
}

const REVIEWER_MODES: readonly { readonly value: ReviewerMode; readonly label: string }[] = [
  { value: "free", label: "免验收" },
  { value: "user", label: "由我验收" },
  { value: "partner", label: "伙伴验收" },
];

export function ReviewerModeSegmented({
  value,
  partnerDisabled = false,
  disabled = false,
  ariaLabel = "验收方式",
  onChange,
}: {
  readonly value: ReviewerMode;
  readonly partnerDisabled?: boolean;
  readonly disabled?: boolean;
  readonly ariaLabel?: string;
  readonly onChange: (next: ReviewerMode) => void;
}): ReactElement {
  return (
    <div role="group" aria-label={ariaLabel} className={cn(SEGMENT_TRACK, "h-8")}>
      {REVIEWER_MODES.map((mode) => {
        const active = value === mode.value;
        const isDisabled = disabled || (mode.value === "partner" && partnerDisabled);
        return (
          <button
            key={mode.value}
            type="button"
            disabled={isDisabled}
            aria-pressed={active}
            title={mode.value === "partner" && partnerDisabled ? "需要另一位支持隔离验收的内置伙伴" : undefined}
            onClick={() => onChange(mode.value)}
            className={segmentItemClass(active)}
          >
            {mode.label}
          </button>
        );
      })}
    </div>
  );
}

export function PartnerPicker({
  partners,
  value,
  disabled = false,
  ariaLabel,
  onChange,
}: {
  readonly partners: readonly PartnerConfig[];
  readonly value: string;
  readonly disabled?: boolean;
  readonly ariaLabel: string;
  readonly onChange: (nextId: string) => void;
}): ReactElement {
  // 1–4 partners: 1-click capsule chips matching Jinn's segmented language.
  if (partners.length <= 4) {
    return (
      <div role="group" aria-label={ariaLabel} className="flex flex-wrap items-center gap-1.5">
        {partners.map((partner) => {
          const active = partner.id === value;
          return (
            <button
              key={partner.id}
              type="button"
              disabled={disabled}
              aria-pressed={active}
              onClick={() => onChange(partner.id)}
              className={cn(
                "inline-flex h-7 items-center gap-1.5 rounded-full px-3 text-xs font-medium transition-colors outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-50",
                active
                  ? "bg-primary-action text-primary-action-foreground shadow-2xs"
                  : "bg-surface-recessed text-foreground/80 hover:text-foreground",
              )}
            >
              <span className={cn("size-1.5 rounded-full", active ? "bg-current" : "bg-muted-foreground/45")} aria-hidden="true" />
              <span className="max-w-[140px] truncate">{partner.name}</span>
            </button>
          );
        })}
      </div>
    );
  }

  return (
    <Select value={value} disabled={disabled} onValueChange={onChange}>
      <SelectTrigger size="sm" aria-label={ariaLabel} className="h-8 min-w-[140px] rounded-full border-0 bg-surface-recessed px-3 text-xs shadow-none">
        <SelectValue placeholder="选择伙伴" />
      </SelectTrigger>
      <SelectContent>
        {partners.map((partner) => (
          <SelectItem key={partner.id} value={partner.id} className="text-xs">
            {partner.name}
          </SelectItem>
        ))}
      </SelectContent>
    </Select>
  );
}
