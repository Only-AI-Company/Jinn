import { Search, X } from "lucide-react";
import type { ComponentProps, ReactElement } from "react";
import { Input } from "@/components/ui/input";
import { cn } from "@/lib/cn";

export interface SearchInputProps extends Omit<ComponentProps<typeof Input>, "size" | "type"> {
  readonly surface?: "recessed" | "raised";
  readonly size?: "sm" | "default";
  readonly wrapperClassName?: string;
  readonly onClear?: () => void;
}

/** Unified capsule search input used across management list pages and recessed cards. */
export function SearchInput({
  surface = "recessed",
  size = "default",
  className,
  wrapperClassName,
  value,
  onClear,
  ...props
}: SearchInputProps): ReactElement {
  const hasValue = typeof value === "string" && value.length > 0;
  const showClear = Boolean(onClear && hasValue && !props.disabled);

  return (
    <div className={cn("relative min-w-0 flex-1", wrapperClassName)}>
      <Search
        aria-hidden="true"
        className="pointer-events-none absolute top-1/2 left-3 size-3.5 -translate-y-1/2 text-muted-foreground"
      />
      <Input
        type="search"
        size="sm"
        value={value}
        className={cn(
          "rounded-full border-0 pl-8.5 text-xs shadow-none focus-visible:bg-background focus-visible:ring-1",
          size === "sm" ? "h-8" : "h-8.5",
          surface === "raised" ? "bg-background/90" : "bg-surface-recessed",
          showClear ? "pr-8" : "pr-3.5",
          className,
        )}
        {...props}
      />
      {showClear && (
        <button
          type="button"
          aria-label="清空搜索"
          onClick={onClear}
          className="absolute top-1/2 right-2 flex size-5 -translate-y-1/2 items-center justify-center rounded-full text-muted-foreground transition-colors hover:bg-accent hover:text-foreground focus-visible:ring-1 focus-visible:ring-ring outline-none"
        >
          <X className="size-3" />
        </button>
      )}
    </div>
  );
}
