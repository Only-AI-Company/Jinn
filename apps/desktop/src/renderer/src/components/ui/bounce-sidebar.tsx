// Adapted from Rare UI (https://rareui.com) — Copyright (c) 2026 Swami Malode. See RARE-UI-LICENSE.txt.
import { arc } from "motion";
import { motion, useAnimate, useReducedMotion } from "motion/react";
import { type ComponentProps, type ReactNode, useEffect, useLayoutEffect, useRef, useState } from "react";
import { cn } from "@/lib/cn";

const useIsomorphicLayoutEffect = typeof window !== "undefined" ? useLayoutEffect : useEffect;

export type BounceSidebarItem =
  | string
  | {
      id?: string;
      label: string;
      icon?: ReactNode;
      badge?: ReactNode;
      className?: string;
    }
  | { label: string; heading: true };

export type BounceSidebarProps = Omit<ComponentProps<"ul">, "onChange"> & {
  items: readonly BounceSidebarItem[];
  value?: number;
  defaultValue?: number;
  onChange?: (index: number) => void;
  dotColor?: string;
  itemClassName?: string;
};

export function BounceSidebar({
  items,
  value,
  defaultValue = 0,
  onChange,
  dotColor = "var(--primary)",
  className,
  itemClassName,
  ...props
}: BounceSidebarProps) {
  const reduced = useReducedMotion() ?? false;
  const [internalValue, setInternalValue] = useState(defaultValue);
  const activeIndex = value ?? internalValue;

  const [dot, animate] = useAnimate<HTMLSpanElement>();
  const itemRefs = useRef<(HTMLLIElement | null)[]>([]);
  const prevY = useRef<number | null>(null);
  const activeIndexRef = useRef(activeIndex);
  activeIndexRef.current = activeIndex;

  const [indicatorSize, setIndicatorSize] = useState({ width: 3, height: 16 });
  const [ready, setReady] = useState(false);

  useEffect(() => {
    const dpr = window.devicePixelRatio || 1;
    setIndicatorSize({
      width: Math.round(3 * dpr) / dpr,
      height: Math.round(16 * dpr) / dpr,
    });
  }, []);

  useIsomorphicLayoutEffect(() => {
    let cancelled = false;
    const snap = (): void => {
      const idx = activeIndexRef.current;
      const el = idx >= 0 ? itemRefs.current[idx] : null;
      if (cancelled || !el || !dot.current) return;
      const dpr = window.devicePixelRatio || 1;
      const height = Math.round(16 * dpr) / dpr;
      const toY = Math.round((el.offsetTop + el.offsetHeight / 2 - height / 2) * dpr) / dpr;
      void animate(dot.current, { x: 0, y: toY }, { duration: 0 });
      prevY.current = toY;
      setReady(true);
    };

    snap();
    const raf = requestAnimationFrame(snap);
    void document.fonts?.ready.then(snap);
    return () => {
      cancelled = true;
      cancelAnimationFrame(raf);
    };
  }, [animate, dot]);

  useEffect(() => {
    const el = activeIndex >= 0 ? itemRefs.current[activeIndex] : null;
    if (!el || !dot.current) return;

    const dpr = window.devicePixelRatio || 1;
    const toY = Math.round((el.offsetTop + el.offsetHeight / 2 - indicatorSize.height / 2) * dpr) / dpr;

    if (prevY.current === null || reduced) {
      void animate(dot.current, { x: 0, y: toY }, { duration: 0 });
      prevY.current = toY;
      setReady(true);
      return;
    }

    const fromY = prevY.current;
    const delta = toY - fromY;
    prevY.current = toY;
    setReady(true);
    if (delta === 0) return;

    const distance = Math.abs(delta);
    const path = arc({
      strength: Math.min(0.45, 10 / distance),
      direction: delta > 0 ? "ccw" : "cw",
    });

    void animate(dot.current, { x: 0, y: toY }, { duration: 0.24, ease: "easeOut", path });
  }, [activeIndex, animate, dot, indicatorSize.height, reduced]);

  const select = (index: number): void => {
    if (value === undefined) setInternalValue(index);
    onChange?.(index);
  };

  const showDot = ready && activeIndex >= 0 && activeIndex < items.length;

  return (
    <ul
      data-slot="bounce-sidebar"
      className={cn("relative m-0 flex list-none flex-col gap-0.5 pl-0", className)}
      {...props}
    >
      <span
        ref={dot}
        aria-hidden="true"
        data-slot="bounce-sidebar-dot"
        className="pointer-events-none absolute left-0.5 top-0 z-10 rounded-full transition-opacity duration-150 motion-reduce:transition-none"
        style={{
          width: indicatorSize.width,
          height: indicatorSize.height,
          backgroundColor: dotColor,
          opacity: showDot ? 1 : 0,
        }}
      />

      {items.map((item, index) => {
        const label = typeof item === "string" ? item : item.label;

        if (typeof item !== "string" && "heading" in item) {
          return (
            <li
              key={`heading-${label}`}
              ref={(el) => {
                itemRefs.current[index] = el;
              }}
              role="presentation"
              data-slot="bounce-sidebar-heading"
              style={{ color: dotColor }}
              className="px-2 pb-1 pt-5 text-[11px] font-semibold uppercase tracking-[0.12em] first:pt-0"
            >
              {label}
            </li>
          );
        }

        const isActive = index === activeIndex;
        const icon = typeof item === "string" ? null : item.icon;
        const badge = typeof item === "string" ? null : item.badge;
        const perItemClass = typeof item === "string" ? undefined : item.className;
        const key = typeof item === "string" ? `${index}-${label}` : (item.id ?? `${index}-${label}`);

        return (
          <li
            key={key}
            ref={(el) => {
              itemRefs.current[index] = el;
            }}
          >
            <motion.button
              type="button"
              data-slot="bounce-sidebar-item"
              data-active={isActive ? "true" : "false"}
              aria-current={isActive ? "page" : undefined}
              onClick={() => select(index)}
              whileTap={reduced ? undefined : { scale: 0.985 }}
              transition={{ duration: 0.12 }}
              className={cn(
                "flex min-h-8 w-full cursor-pointer items-center gap-2.5 rounded-lg px-2.5 py-1.5 text-left text-xs transition-colors duration-150 outline-none focus-visible:ring-2 focus-visible:ring-ring/60",
                isActive
                  ? "bg-secondary/90 font-medium text-foreground shadow-[inset_0_1px_0_rgb(255_255_255/0.06)]"
                  : "font-normal text-muted-foreground hover:bg-accent/70 hover:text-foreground",
                itemClassName,
                perItemClass,
              )}
            >
              {icon ? <span className="flex shrink-0 items-center justify-center opacity-85">{icon}</span> : null}
              <span className="sidebar-link-label min-w-0 flex-1 truncate">{label}</span>
              {badge}
            </motion.button>
          </li>
        );
      })}
    </ul>
  );
}

export default BounceSidebar;
