import type { ReactElement, ReactNode, RefObject } from "react";
import { cn } from "@/lib/cn";

export interface PageShellProps {
  readonly width?: "standard" | "wide";
  readonly scrollRef?: RefObject<HTMLDivElement | null>;
  readonly className?: string;
  readonly contentClassName?: string;
  readonly children: ReactNode;
}

/**
 * Standard outer scroll frame + centered max-width column for all non-chat management pages.
 * `standard` = max-w-4xl (7 management pages), `wide` = max-w-6xl (master-detail tables like Assets).
 */
export function PageShell({
  width = "standard",
  scrollRef,
  className,
  contentClassName,
  children,
}: PageShellProps): ReactElement {
  return (
    <div
      ref={scrollRef}
      className={cn("flex h-full min-h-0 min-w-0 flex-col overflow-y-auto px-6 py-6 sm:px-8", className)}
    >
      <div
        className={cn(
          "mx-auto flex w-full min-w-0 flex-col gap-6",
          width === "wide" ? "max-w-6xl" : "max-w-4xl",
          contentClassName,
        )}
      >
        {children}
      </div>
    </div>
  );
}

export interface PageHeaderProps {
  readonly title: ReactNode;
  readonly description?: ReactNode;
  readonly actions?: ReactNode;
  readonly className?: string;
}

/** Unified 20px page header with one-line subtitle and right-aligned pill action group. */
export function PageHeader({ title, description, actions, className }: PageHeaderProps): ReactElement {
  return (
    <header className={cn("flex flex-wrap items-start justify-between gap-4", className)}>
      <div className="min-w-0 space-y-1">
        <h1 className="text-[20px] font-semibold tracking-tight">{title}</h1>
        {description && <p className="text-xs text-muted-foreground">{description}</p>}
      </div>
      {actions && <div className="flex flex-wrap items-center gap-1.5">{actions}</div>}
    </header>
  );
}

export interface SectionCardProps {
  readonly title?: ReactNode;
  readonly description?: ReactNode;
  readonly badge?: ReactNode;
  readonly actions?: ReactNode;
  readonly ariaLabel?: string;
  readonly className?: string;
  readonly children: ReactNode;
}

/** Unified recessed section surface (`rounded-2xl bg-surface-recessed/70 p-5`) with 14px section heading. */
export function SectionCard({
  title,
  description,
  badge,
  actions,
  ariaLabel,
  className,
  children,
}: SectionCardProps): ReactElement {
  return (
    <section
      aria-label={ariaLabel}
      className={cn("space-y-3 rounded-2xl bg-surface-recessed/70 p-5", className)}
    >
      {(title || actions) && (
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex min-w-0 items-center gap-2">
            {title && <h2 className="text-[14px] font-semibold tracking-tight">{title}</h2>}
            {badge}
          </div>
          {actions && <div className="flex flex-wrap items-center gap-1.5">{actions}</div>}
        </div>
      )}
      {description && <p className="text-xs leading-relaxed text-muted-foreground">{description}</p>}
      {children}
    </section>
  );
}

export interface EmptyStateProps {
  readonly icon?: ReactNode;
  readonly title: ReactNode;
  readonly description?: ReactNode;
  readonly action?: ReactNode;
  readonly compact?: boolean;
  readonly className?: string;
}

/** Unified recessed empty state block. */
export function EmptyState({
  icon,
  title,
  description,
  action,
  compact = false,
  className,
}: EmptyStateProps): ReactElement {
  return (
    <div
      className={cn(
        "flex flex-col items-center justify-center gap-2 rounded-2xl bg-surface-recessed/65 px-6 text-center",
        compact ? "py-7" : "py-12",
        className,
      )}
    >
      {icon && <div className="text-muted-foreground/50">{icon}</div>}
      <p className="text-[13px] font-medium text-foreground/85">{title}</p>
      {description && <p className="max-w-md text-xs leading-relaxed text-muted-foreground">{description}</p>}
      {action && <div className="mt-1 flex flex-wrap items-center justify-center gap-2">{action}</div>}
    </div>
  );
}
