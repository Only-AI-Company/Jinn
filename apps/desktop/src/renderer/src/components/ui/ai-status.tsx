import { motion, useReducedMotion } from "motion/react";
import type { ReactElement } from "react";

export interface AiStatusProps {
  readonly label: string;
}

/** Rare UI AiStatus live streaming indicator (respects reduced motion). */
export function AiStatus({ label }: AiStatusProps): ReactElement {
  const reduced = useReducedMotion();
  return (
    <div className="inline-flex items-center gap-2 text-[12px] text-[var(--muted-foreground)]" role="status">
      <motion.span
        className="h-2 w-2 rounded-full bg-[var(--primary)]"
        animate={reduced ? undefined : { scale: [1, 1.35, 1], opacity: [0.6, 1, 0.6] }}
        transition={reduced ? undefined : { duration: 1.4, repeat: Infinity, ease: "easeInOut" }}
      />
      <span>{label}</span>
    </div>
  );
}
