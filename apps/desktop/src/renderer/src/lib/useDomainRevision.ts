import { useCallback, useEffect, useRef } from "react";
import { useAppStore } from "@/store/useAppStore";
import type { Domain } from "@shared/ipc";

/**
 * Calls `reload` each time one of the domains changes — from the page itself, from elsewhere in the
 * app, or from the model in a run. The first render is left to the caller: a page loads once by
 * itself, and this only follows changes.
 */
export function useDomainRevision(domains: readonly Domain[], reload: () => Promise<void>): void {
  const revisions = useAppStore((state) => domains.map((domain) => state.domainVersions[domain] ?? 0).join(","));
  const latest = useRef(reload);
  latest.current = reload;
  const seen = useRef(revisions);
  const onChange = useCallback((): void => {
    if (seen.current === revisions) return;
    seen.current = revisions;
    void latest.current();
  }, [revisions]);
  useEffect(onChange, [onChange]);
}
