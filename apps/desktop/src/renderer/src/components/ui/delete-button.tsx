// Adapted from Rare UI (https://rareui.com) — Copyright (c) 2026 Swami Malode. See RARE-UI-LICENSE.txt.
import {
  AnimatePresence,
  animate,
  motion,
  type Transition,
  useMotionTemplate,
  useMotionValue,
  useReducedMotion,
  useTransform,
} from "motion/react";
import { type ComponentProps, type ReactNode, useEffect, useRef, useState } from "react";
import { cn } from "@/lib/cn";

const HINGE = "3px 6px";
const LID_OPEN = -35;
const WALL_TOP = 6;
const WALL_TOP_OPEN = 13.5;
const WALL_BASE = 20;

const HOLD = { deleted: 1200, kept: 500 };

const SIZES = {
  sm: { tile: 28, panel: 58, icon: 14, circle: "h-5 w-5", circleSvg: 10, radius: "rounded-lg" },
  md: { tile: 40, panel: 76, icon: 18, circle: "h-7 w-7", circleSvg: 13, radius: "rounded-xl" },
} as const;

const EASE = [0.32, 0.72, 0, 1] as const;
const EASE_LID = [0.34, 1.1, 0.64, 1] as const;

const WIDTH = { duration: 0.48, ease: EASE } as const;
const LID = { duration: 0.48, ease: EASE_LID } as const;
const WALL = { duration: 0.44, ease: EASE } as const;
const IN = { duration: 0.34, ease: EASE, delay: 0.1 } as const;
const OUT = { duration: 0.24, ease: EASE } as const;
const TAP = { duration: 0.18, ease: EASE } as const;
const SWAP = { duration: 0.2, ease: EASE } as const;
const SETTLE = { duration: 0.4, ease: EASE } as const;
const PRESS = { type: "spring", stiffness: 520, damping: 18, mass: 0.5 } as const;
const INSTANT = { duration: 0 } as const;

const SURFACE = "bg-secondary/90 hover:bg-accent";
const RECESS = "bg-muted";
const GLYPH = "text-muted-foreground hover:text-foreground";
const FOCUS = "outline-none focus-visible:ring-2 focus-visible:ring-ring/60";
const ACCENT = "var(--destructive)";

const LIFT =
  "shadow-[0_0.5px_1px_rgba(0,0,0,0.06),0_1px_3px_rgba(0,0,0,0.08),inset_0_0.5px_0_rgba(255,255,255,0.65)] dark:shadow-[0_0.5px_1px_rgba(0,0,0,0.35),0_1.5px_4px_rgba(0,0,0,0.28),inset_0_0.5px_0_rgba(255,255,255,0.08)]";

const ICON = {
  viewBox: "0 0 24 24",
  fill: "none",
  strokeLinecap: "round",
  strokeLinejoin: "round",
  "aria-hidden": true,
} as const;

const panelMotion = {
  hidden: { opacity: 0, x: -6, transition: OUT },
  shown: { opacity: 1, x: 0, transition: { ...IN, staggerChildren: 0.06 } },
};

const circleMotion = {
  hidden: { opacity: 0, scale: 0.9, transition: OUT },
  shown: { opacity: 1, scale: 1, transition: IN },
};

function Circle({
  label,
  onClick,
  sizeClass,
  iconSize,
  children,
}: {
  label: string;
  onClick: () => void;
  sizeClass: string;
  iconSize: number;
  children: ReactNode;
}) {
  const reduced = useReducedMotion() ?? false;

  return (
    <motion.div className="flex" variants={reduced ? undefined : circleMotion}>
      <motion.button
        type="button"
        aria-label={label}
        onClick={(event) => {
          event.stopPropagation();
          onClick();
        }}
        whileHover={reduced ? undefined : { scale: 1.04 }}
        whileTap={reduced ? undefined : { scale: 0.86 }}
        transition={PRESS}
        className={cn(
          "grid cursor-pointer place-items-center rounded-full bg-card transition-colors duration-150 hover:bg-popover",
          sizeClass,
          FOCUS,
          LIFT,
        )}
      >
        <svg {...ICON} width={iconSize} height={iconSize} stroke="currentColor" strokeWidth="3">
          {children}
        </svg>
      </motion.button>
    </motion.div>
  );
}

type Status = "idle" | "deleted" | "kept";

export type DeleteButtonProps = Omit<
  ComponentProps<"div">,
  "onAnimationStart" | "onDrag" | "onDragStart" | "onDragEnd"
> & {
  size?: keyof typeof SIZES;
  label?: string;
  confirmLabel?: string;
  cancelLabel?: string;
  onConfirm?: () => void;
  onCancel?: () => void;
  /** 上游组件没有的补充：宿主在后台任务进行中暂时禁用触发器。 */
  disabled?: boolean;
};

export function DeleteButton({
  size = "sm",
  label = "删除",
  confirmLabel = "确认删除",
  cancelLabel = "取消",
  className,
  onConfirm,
  onCancel,
  disabled = false,
  ...props
}: DeleteButtonProps) {
  const metrics = SIZES[size];
  const reduced = useReducedMotion() ?? false;
  const [open, setOpen] = useState(false);
  const [status, setStatus] = useState<Status>("idle");
  const trigger = useRef<HTMLButtonElement>(null);
  const timing = (transition: Transition): Transition => (reduced ? INSTANT : transition);

  const top = useMotionValue(WALL_TOP);
  const wall = useTransform(top, (y) => WALL_BASE - y);
  const bin = useMotionTemplate`M19 ${top}v${wall}a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V${top}`;
  const settle = useMotionValue(1);

  useEffect(() => {
    const walls = animate(top, open ? WALL_TOP_OPEN : WALL_TOP, reduced ? INSTANT : WALL);
    return () => walls.stop();
  }, [open, reduced, top]);

  useEffect(() => {
    if (status === "idle") return;
    const nudge = status === "kept" && !reduced ? animate(settle, [1, 0.86, 1], SETTLE) : null;
    const done = setTimeout(() => setStatus("idle"), HOLD[status]);
    return () => {
      nudge?.stop();
      clearTimeout(done);
    };
  }, [status, reduced, settle]);

  const resolve = (next: Exclude<Status, "idle">): void => {
    setOpen(false);
    setStatus(next);
    trigger.current?.focus();
    (next === "deleted" ? onConfirm : onCancel)?.();
  };

  // 焦点移到组件之外时静默收起（不算一次显式取消，不触发 onCancel）。
  const dismiss = (): void => {
    setOpen(false);
    setStatus("kept");
  };

  return (
    <motion.div
      data-slot="delete-button"
      data-state={open ? "open" : "closed"}
      data-status={status}
      className={cn("relative shrink-0", metrics.radius, SURFACE, GLYPH, className)}
      style={{ height: metrics.tile }}
      animate={{ width: open ? metrics.tile + metrics.panel : metrics.tile }}
      transition={timing(WIDTH)}
      onKeyDown={(event) => {
        if (event.key === "Escape" && open) resolve("kept");
      }}
      onBlur={(event) => {
        if (open && !event.currentTarget.contains(event.relatedTarget)) dismiss();
      }}
      {...props}
    >
      <motion.button
        ref={trigger}
        type="button"
        aria-label={label}
        aria-expanded={open}
        title={label}
        disabled={disabled}
        onClick={(event) => {
          event.stopPropagation();
          if (disabled) return;
          if (open) {
            resolve("kept");
            return;
          }
          setStatus("idle");
          setOpen(true);
        }}
        whileTap={reduced ? undefined : { scale: 0.92 }}
        transition={TAP}
        style={{ width: metrics.tile, height: metrics.tile }}
        className={cn(
          "relative z-10 grid cursor-pointer place-items-center",
          metrics.radius,
          FOCUS,
          disabled && "cursor-not-allowed opacity-50",
        )}
      >
        <AnimatePresence mode="wait" initial={false}>
          {status === "deleted" ? (
            <motion.svg
              key="done"
              {...ICON}
              width={metrics.icon}
              height={metrics.icon}
              stroke={ACCENT}
              strokeWidth="2.5"
              initial={{ opacity: 0, scale: 0.6 }}
              animate={{ opacity: 1, scale: 1 }}
              exit={{ opacity: 0, scale: 0.6 }}
              transition={timing(SWAP)}
            >
              <motion.path
                d="M4 12.5 9.5 18 20 7"
                initial={reduced ? undefined : { pathLength: 0 }}
                animate={reduced ? undefined : { pathLength: 1 }}
                transition={SETTLE}
              />
            </motion.svg>
          ) : (
            <motion.svg
              key="bin"
              {...ICON}
              width={metrics.icon}
              height={metrics.icon}
              stroke="currentColor"
              strokeWidth="2"
              className="overflow-visible"
              style={{ scale: settle }}
              initial={{ opacity: 0 }}
              animate={{ opacity: 1 }}
              exit={{ opacity: 0 }}
              transition={timing(SWAP)}
            >
              <motion.path d={bin} />
              <motion.g
                style={{ transformBox: "view-box", transformOrigin: HINGE }}
                animate={{ rotate: open ? LID_OPEN : 0 }}
                transition={timing(LID)}
              >
                <path d="M3 6h18" />
                <path d="M8 6V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2" />
              </motion.g>
            </motion.svg>
          )}
        </AnimatePresence>
      </motion.button>

      <span role="status" aria-live="polite" className="sr-only">
        {status === "deleted" ? "已删除" : status === "kept" ? "已取消" : ""}
      </span>

      <AnimatePresence>
        {open ? (
          <motion.div
            key="panel"
            style={{ width: metrics.panel }}
            className={cn(
              "absolute inset-y-0 right-0 flex items-center justify-center gap-1.5",
              metrics.radius,
              RECESS,
            )}
            variants={reduced ? undefined : panelMotion}
            initial="hidden"
            animate="shown"
            exit="hidden"
          >
            <span
              aria-hidden="true"
              className={cn(
                "absolute -left-1 top-1/2 z-20 h-2 w-1.5 -translate-y-1/2 [clip-path:polygon(100%_0,0_50%,100%_100%)]",
                RECESS,
              )}
            />
            <Circle
              label={confirmLabel}
              sizeClass={metrics.circle}
              iconSize={metrics.circleSvg}
              onClick={() => resolve("deleted")}
            >
              <path d="M4 12.5 9.5 18 20 7" stroke={ACCENT} />
            </Circle>
            <Circle
              label={cancelLabel}
              sizeClass={metrics.circle}
              iconSize={metrics.circleSvg}
              onClick={() => resolve("kept")}
            >
              <path d="M6 6 18 18M18 6 6 18" />
            </Circle>
          </motion.div>
        ) : null}
      </AnimatePresence>
    </motion.div>
  );
}

export default DeleteButton;
