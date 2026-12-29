import type { HostFacet, HostScopeResolver } from "@shared/hostBridge";
import { HOST_FACETS } from "../../src/main/pi/extensionGrants";

/**
 * The grant rule for tests that put a stand-in bridge in place: every facet to the first-party
 * packages and to the test files themselves, nothing to anyone else. The app's own rule lives in
 * `extensionGrants.ts` and is what the real-app tests run under. Until 2026-12-14 this list had a
 * copy of the facets without `terminal`, and no test could carry a terminal write out.
 */
export const testScopeResolver: HostScopeResolver = (callerFile): { readonly extensionId: string; readonly facets: readonly HostFacet[] } | null => {
  if (!callerFile) return null;
  const pkg = callerFile.match(/\/packages\/([^/]+)\//);
  if (pkg) return { extensionId: pkg[1]!.replace(/^@jinn\//, ""), facets: [...HOST_FACETS] };
  if (callerFile.includes("/apps/desktop/tests/")) return { extensionId: "test", facets: [...HOST_FACETS] };
  return null;
};
