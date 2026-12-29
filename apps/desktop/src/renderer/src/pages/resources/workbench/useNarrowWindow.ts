import { useEffect, useState } from "react";

/**
 * Tracks whether the window is below the workbench rail's collapse point (V2.1 §5.3.3): below
 * 1100px (960px minimum window included) the rail leaves the flow and becomes a guarded overlay,
 * so the tree/board keeps a usable width instead of being squeezed.
 */
export function useNarrowWindow(collapsePx: number): boolean {
  const [narrow, setNarrow] = useState(() => window.innerWidth < collapsePx);
  useEffect(() => {
    const query = window.matchMedia(`(max-width: ${collapsePx - 1}px)`);
    const update = (): void => setNarrow(query.matches);
    update();
    query.addEventListener("change", update);
    return () => query.removeEventListener("change", update);
  }, [collapsePx]);
  return narrow;
}
