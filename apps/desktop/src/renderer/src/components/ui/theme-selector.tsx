// Adapted from Rare UI (https://rareui.com) — Copyright (c) 2026 Swami Malode. See RARE-UI-LICENSE.txt.
import { type ComponentProps, type CSSProperties, type KeyboardEvent, useRef, useState } from "react";
import { cn } from "@/lib/cn";

export type ThemePalette = {
  sidebar: string;
  panel: string;
  border: string;
  strong: string;
  muted: string;
  tile: string;
};

export type ThemeOption = {
  value: string;
  label: string;
  colors: ThemePalette;
  /** Optional second palette for split previews (e.g. Follow System = dark + light). */
  splitColors?: ThemePalette;
};

/**
 * 预览色板取自 globals.css 的同名 token（oklch 原值），缩略图即真实主题的样子，而不是另一套配色。
 * strong = 正文条，muted = 次级条，tile = 卡片面。
 */
export const DARK_THEME_PALETTE: ThemePalette = {
  sidebar: "oklch(0.145 0.006 264)",
  panel: "oklch(0.165 0.006 264)",
  border: "oklch(1 0 0 / 9%)",
  strong: "oklch(0.56 0.012 264)",
  muted: "oklch(0.31 0.01 264)",
  tile: "oklch(0.195 0.008 264)",
};

export const LIGHT_THEME_PALETTE: ThemePalette = {
  sidebar: "oklch(0.976 0.003 260)",
  panel: "oklch(0.995 0.002 264)",
  border: "oklch(0.2 0.015 260 / 10%)",
  strong: "oklch(0.42 0.016 260)",
  muted: "oklch(0.84 0.01 260)",
  tile: "oklch(1 0 0)",
};

export const DEFAULT_THEMES: ThemeOption[] = [
  {
    value: "dark",
    label: "深色",
    colors: DARK_THEME_PALETTE,
  },
  {
    value: "light",
    label: "浅色",
    colors: LIGHT_THEME_PALETTE,
  },
  {
    value: "system",
    label: "跟随系统",
    colors: DARK_THEME_PALETTE,
    splitColors: LIGHT_THEME_PALETTE,
  },
];

const bar = "block h-[2.2cqw] rounded-full";

function PreviewLayer({ colors, clip }: { colors: ThemePalette; clip?: string }) {
  const vars = {
    "--ts-sidebar": colors.sidebar,
    "--ts-panel": colors.panel,
    "--ts-border": colors.border,
    "--ts-strong": colors.strong,
    "--ts-muted": colors.muted,
    "--ts-tile": colors.tile,
    clipPath: clip,
  } as CSSProperties;

  return (
    <span
      aria-hidden="true"
      data-slot="theme-selector-preview"
      style={vars}
      className="absolute -bottom-[10cqw] -right-[10cqw] left-[13cqw] top-[13cqw] flex rounded-tl-[5cqw] bg-(--ts-sidebar) shadow-[0_0_0_1px_var(--ts-border),0_1px_2px_rgba(0,0,0,0.06)]"
    >
      <span className="flex w-[25cqw] shrink-0 flex-col px-[3cqw] pb-[14cqw] pt-[4cqw]">
        <span className="flex gap-[1.3cqw] px-[1.2cqw]">
          {[0, 1, 2].map((dot) => (
            <span key={dot} className="size-[2cqw] rounded-full bg-(--ts-muted)" />
          ))}
        </span>
        <span className="mt-[4cqw] flex flex-col gap-[1cqw]">
          <span className="flex h-[4.6cqw] items-center rounded-[1.6cqw] bg-(--ts-muted) px-[1.2cqw]">
            <span className={cn(bar, "w-[10cqw] bg-(--ts-strong)")} />
          </span>
          <span className="flex h-[4.6cqw] items-center px-[1.2cqw]">
            <span className={cn(bar, "w-[13cqw] bg-(--ts-muted)")} />
          </span>
          <span className="flex h-[4.6cqw] items-center px-[1.2cqw]">
            <span className={cn(bar, "w-[8cqw] bg-(--ts-muted)")} />
          </span>
        </span>
        <span className="mt-auto flex items-center gap-[1.6cqw] px-[1.2cqw]">
          <span className="size-[4.4cqw] shrink-0 rounded-full bg-(--ts-strong)" />
          <span className={cn(bar, "w-[7cqw] bg-(--ts-muted)")} />
        </span>
      </span>
      <span className="mt-[3cqw] flex min-w-0 flex-1 flex-col overflow-hidden rounded-tl-[4cqw] bg-(--ts-panel) pl-[5cqw] pt-[5cqw] shadow-[0_0_0_1px_var(--ts-border)]">
        <span className="flex flex-col gap-[2cqw]">
          <span className={cn(bar, "w-[11cqw] bg-(--ts-strong)")} />
          <span className={cn(bar, "w-[19cqw] bg-(--ts-muted)")} />
        </span>
        <span className="mt-[5cqw] flex gap-[2.5cqw]">
          {[0, 1, 2].map((tile) => (
            <span
              key={tile}
              className="h-[12cqw] w-[19cqw] shrink-0 rounded-[2.4cqw] bg-(--ts-tile) shadow-[0_0_0_1px_var(--ts-border)]"
            />
          ))}
        </span>
        <span className="mt-[2.5cqw] h-[20cqw] w-[70cqw] shrink-0 rounded-[2.4cqw] bg-(--ts-tile) shadow-[0_0_0_1px_var(--ts-border)]" />
      </span>
    </span>
  );
}

const STEPS = new Map([
  ["ArrowRight", 1],
  ["ArrowDown", 1],
  ["ArrowLeft", -1],
  ["ArrowUp", -1],
]);

const ring =
  "pointer-events-none absolute -inset-[3.5px] rounded-[15.5px] border-[1.5px] transition-opacity duration-150 motion-reduce:transition-none";

export type ThemeSelectorProps = Omit<ComponentProps<"div">, "defaultValue" | "onChange"> & {
  themes?: ThemeOption[];
  value?: string | null;
  defaultValue?: string;
  onChange?: (value: string) => void;
  labels?: boolean;
  disabled?: boolean;
  itemClassName?: string;
};

export function ThemeSelector({
  themes = DEFAULT_THEMES,
  value,
  defaultValue,
  onChange,
  labels = true,
  disabled,
  className,
  itemClassName,
  ...props
}: ThemeSelectorProps) {
  const [uncontrolled, setUncontrolled] = useState(defaultValue ?? themes[0]?.value);
  const items = useRef<(HTMLButtonElement | null)[]>([]);

  const selected = value === undefined ? uncontrolled : value;
  const selectedIndex = themes.findIndex((theme) => theme.value === selected);

  const select = (next: string): void => {
    if (next === selected) return;
    if (value === undefined) setUncontrolled(next);
    onChange?.(next);
  };

  const onKeyDown = (event: KeyboardEvent<HTMLButtonElement>, index: number): void => {
    const step = STEPS.get(event.key);
    let target: number;
    if (event.key === "Home") target = 0;
    else if (event.key === "End") target = themes.length - 1;
    else if (step) target = (index + step + themes.length) % themes.length;
    else return;
    event.preventDefault();
    items.current[target]?.focus();
    const chosen = themes[target];
    if (chosen) select(chosen.value);
  };

  return (
    <div
      role="radiogroup"
      aria-label="外观主题"
      aria-disabled={disabled || undefined}
      data-slot="theme-selector"
      {...props}
      className={cn("flex min-w-0 flex-wrap gap-4", disabled && "pointer-events-none opacity-50", className)}
    >
      {themes.map((theme, index) => {
        const active = theme.value === selected;

        return (
          <div
            key={theme.value}
            data-slot="theme-selector-option"
            className="flex min-w-0 flex-col items-center gap-2.5"
          >
            <button
              ref={(el) => {
                items.current[index] = el;
              }}
              type="button"
              role="radio"
              aria-checked={active}
              aria-label={theme.label}
              tabIndex={(selectedIndex === -1 ? index === 0 : active) ? 0 : -1}
              disabled={disabled}
              data-slot="theme-selector-item"
              data-state={active ? "checked" : "unchecked"}
              onClick={() => select(theme.value)}
              onKeyDown={(event) => onKeyDown(event, index)}
              className={cn("group relative aspect-[4/3] w-36 max-w-full cursor-pointer outline-none", itemClassName)}
            >
              <span className="@container absolute inset-0 overflow-hidden rounded-xl bg-muted transition-colors duration-150 group-hover:bg-accent motion-reduce:transition-none">
                <PreviewLayer colors={theme.colors} />
                {theme.splitColors ? (
                  <PreviewLayer colors={theme.splitColors} clip="polygon(100% 0, 100% 100%, 0 100%)" />
                ) : null}
              </span>
              <span className={cn(ring, "border-foreground/15 opacity-0", !active && "group-hover:opacity-100")} />
              <span
                data-slot="theme-selector-ring"
                className={cn(ring, "border-primary/85", active ? "opacity-100" : "opacity-0")}
              />
              <span className="pointer-events-none absolute -inset-[7px] rounded-[19px] border-[1.5px] border-ring/0 transition-colors group-focus-visible:border-ring/70" />
            </button>
            {labels ? (
              <span
                aria-hidden="true"
                data-slot="theme-selector-label"
                className={cn(
                  "text-xs font-medium transition-colors duration-150 motion-reduce:transition-none",
                  active ? "text-foreground" : "text-muted-foreground",
                )}
              >
                {theme.label}
              </span>
            ) : null}
          </div>
        );
      })}
    </div>
  );
}

export default ThemeSelector;
