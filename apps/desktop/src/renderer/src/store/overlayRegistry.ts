import { useEffect, useId, useSyncExternalStore } from "react";
import { getJinnApi } from "@/lib/bridge";

/**
 * Who currently needs the native browser view covered (Invariant I7): a `Set` of holder ids instead
 * of a depth counter, so a close callback that never fires (a ⌘K page switch under an open picker)
 * cannot leak a freeze — a holder's release is the effect cleanup React runs on unmount, and
 * releasing twice is a no-op. The workbench reads one derived boolean; the main process is told only
 * when the guard as a whole switches on or off, never per holder.
 */
const holders = new Set<string>();
const listeners = new Set<() => void>();

function notify(): void {
  for (const listener of listeners) listener();
}

/**
 * Registers `holderId` as needing the freeze. The returned release is idempotent: a component that
 * both closes its surface and then unmounts calls it twice, and the second call must do nothing —
 * with a counter the same sequence deleted another surface's freeze.
 */
export function acquireOverlay(holderId: string): () => void {
  const isNew = !holders.has(holderId);
  holders.add(holderId);
  if (isNew && holders.size === 1) void getJinnApi()?.browser.setOverlayActive(true);
  notify();
  let released = false;
  return () => {
    if (released) return;
    released = true;
    holders.delete(holderId);
    if (holders.size === 0) void getJinnApi()?.browser.setOverlayActive(false);
    notify();
  };
}

function subscribeOverlayGuard(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

/** The one boolean that replaced the old depth counter: is anything asking for the freeze right now. */
export function hasOverlays(): boolean {
  return holders.size > 0;
}

export function useOverlayGuardActive(): boolean {
  return useSyncExternalStore(subscribeOverlayGuard, hasOverlays, hasOverlays);
}

/**
 * The effect body of `useOverlayGuard`: register while `active`, and the returned release is what
 * React runs when the surface closes or the component unmounts. Exposed on its own so the wiring a
 * missed `onOpenChange(false)` used to break is testable without rendering anything.
 */
export function bindOverlayGuard(active: boolean, holderId: string): (() => void) | undefined {
  return active ? acquireOverlay(holderId) : undefined;
}

/** Covers the native browser view while a surface of this component is up. */
export function useOverlayGuard(active: boolean): void {
  const holderId = useId();
  useEffect(() => bindOverlayGuard(active, holderId), [active, holderId]);
}
