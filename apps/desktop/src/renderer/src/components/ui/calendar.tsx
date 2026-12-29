import { ChevronLeft, ChevronRight } from "lucide-react";
import type * as React from "react";
import { DayPicker } from "react-day-picker";
import { zhCN } from "react-day-picker/locale";
import { cn } from "@/lib/cn";

export type CalendarProps = React.ComponentProps<typeof DayPicker>;

export function Calendar({
  className,
  classNames,
  showOutsideDays = true,
  locale = zhCN,
  ...props
}: CalendarProps) {
  return (
    <DayPicker
      showOutsideDays={showOutsideDays}
      locale={locale}
      className={cn("select-none p-0.5", className)}
      classNames={{
        months: "relative flex flex-col gap-3",
        month: "flex flex-col gap-2.5",
        month_caption: "relative flex h-7 items-center justify-center px-8",
        caption_label: "text-xs font-semibold tracking-tight text-foreground",
        nav: "absolute inset-x-0 top-0 z-10 flex h-7 items-center justify-between pointer-events-none",
        button_previous: cn(
          "pointer-events-auto inline-flex size-7 items-center justify-center rounded-md border border-transparent text-muted-foreground transition-colors",
          "hover:bg-accent hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/50 disabled:pointer-events-none disabled:opacity-30",
        ),
        button_next: cn(
          "pointer-events-auto inline-flex size-7 items-center justify-center rounded-md border border-transparent text-muted-foreground transition-colors",
          "hover:bg-accent hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/50 disabled:pointer-events-none disabled:opacity-30",
        ),
        month_grid: "w-full border-collapse",
        weekdays: "grid grid-cols-7",
        weekday: "flex h-7 w-8 items-center justify-center text-[11px] font-medium text-muted-foreground",
        weeks: "mt-1 flex flex-col gap-0.5",
        week: "grid grid-cols-7",
        day: "flex size-8 items-center justify-center p-0 text-center text-xs",
        day_button: cn(
          "inline-flex size-8 cursor-pointer items-center justify-center rounded-md text-xs tabular-nums transition-colors",
          "hover:bg-accent hover:text-accent-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/50",
        ),
        selected:
          "[&>button]:bg-primary [&>button]:font-medium [&>button]:text-primary-foreground [&>button]:hover:bg-primary [&>button]:hover:text-primary-foreground",
        today: "[&>button]:bg-accent/70 [&>button]:font-semibold [&>button]:text-foreground",
        outside: "text-muted-foreground/45 [&>button]:text-muted-foreground/45",
        disabled: "pointer-events-none opacity-35",
        hidden: "invisible",
        ...classNames,
      }}
      components={{
        Chevron: ({ orientation }) =>
          orientation === "left" ? (
            <ChevronLeft className="size-3.5" aria-hidden="true" />
          ) : (
            <ChevronRight className="size-3.5" aria-hidden="true" />
          ),
      }}
      {...props}
    />
  );
}
