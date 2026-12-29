import type { ReactElement, ReactNode } from "react";
import { Switch } from "@/components/ui/switch";
import { cn } from "@/lib/cn";

export interface FormFieldProps {
  readonly label: ReactNode;
  readonly hint?: ReactNode;
  readonly error?: ReactNode;
  readonly required?: boolean;
  readonly asDiv?: boolean;
  readonly className?: string;
  readonly children: ReactNode;
}

/** Stacked form field with unified 12px label, optional 11px hint and inline validation message. */
export function FormField({
  label,
  hint,
  error,
  required = false,
  asDiv = false,
  className,
  children,
}: FormFieldProps): ReactElement {
  const body = (
    <>
      <span className="block text-xs text-muted-foreground">
        {label}
        {required && <span className="ml-0.5 text-destructive" aria-hidden="true">*</span>}
      </span>
      {children}
      {hint && <p className="text-[11px] leading-relaxed text-muted-foreground">{hint}</p>}
      {error && (
        <p role="alert" className="text-[11px] leading-relaxed text-destructive">
          {error}
        </p>
      )}
    </>
  );

  if (asDiv) {
    return <div className={cn("space-y-1.5", className)}>{body}</div>;
  }

  return <label className={cn("block space-y-1.5", className)}>{body}</label>;
}

export interface FormRowProps {
  readonly columns?: 2 | 3;
  readonly className?: string;
  readonly children: ReactNode;
}

/** Responsive multi-column form row (2-col by default, 3-col on medium screens). */
export function FormRow({ columns = 2, className, children }: FormRowProps): ReactElement {
  return (
    <div
      className={cn(
        "grid gap-3",
        columns === 3 ? "md:grid-cols-3" : "sm:grid-cols-2",
        className,
      )}
    >
      {children}
    </div>
  );
}

export interface SwitchRowProps {
  readonly label: ReactNode;
  readonly description?: ReactNode;
  readonly checked: boolean;
  readonly onCheckedChange: (checked: boolean) => void;
  readonly disabled?: boolean;
  readonly ariaLabel?: string;
  readonly surface?: "recessed" | "raised" | "plain";
  readonly className?: string;
}

/** Unified label + description + Switch row for dialogs and settings panels. */
export function SwitchRow({
  label,
  description,
  checked,
  onCheckedChange,
  disabled = false,
  ariaLabel,
  surface = "recessed",
  className,
}: SwitchRowProps): ReactElement {
  return (
    <div
      className={cn(
        "flex items-center justify-between gap-4",
        surface === "recessed" && "rounded-xl bg-surface-recessed/70 px-3.5 py-2.5",
        surface === "raised" && "rounded-xl bg-background/85 px-3.5 py-2.5",
        className,
      )}
    >
      <div className="min-w-0 space-y-0.5">
        <div className="text-xs font-medium text-foreground">{label}</div>
        {description && (
          <div className="text-[11px] leading-relaxed text-muted-foreground">{description}</div>
        )}
      </div>
      <Switch
        checked={checked}
        disabled={disabled}
        aria-label={ariaLabel}
        onCheckedChange={onCheckedChange}
      />
    </div>
  );
}
