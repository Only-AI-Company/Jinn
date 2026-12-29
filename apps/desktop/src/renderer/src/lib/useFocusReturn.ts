import { useEffect, useRef } from "react";

/**
 * Remembers the control that opened a dialog and focuses it again once the dialog is gone.
 * Radix restores focus itself, but a controlled dialog whose parent drops the open state on the
 * same tick can lose that record; this keeps keyboard users on the row they came from.
 */
export function useFocusReturn(open: boolean): void {
  const opener = useRef<HTMLElement | null>(null);
  const wasOpen = useRef(false);
  useEffect(() => {
    if (open) {
      if (!wasOpen.current) {
        wasOpen.current = true;
        opener.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
      }
      return;
    }
    if (!wasOpen.current) return;
    wasOpen.current = false;
    const target = opener.current;
    opener.current = null;
    if (!target) return;
    const timer = window.setTimeout(() => {
      if (target.isConnected) target.focus();
    }, 0);
    return () => window.clearTimeout(timer);
  }, [open]);
}
