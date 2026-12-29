import type { BrowserProfileView } from "@shared/browser";
import { ANONYMOUS_PROFILE_ID, DEFAULT_PROFILE_ID } from "./browserIdentityFile";

/**
 * Which Electron session partition an identity's pages run in.
 *
 * `persist:jinn-agent-browser` is the name the first version gave its one partition; the default
 * identity keeps it, so logins made in that version survive this one. The anonymous identity is the
 * only one without a partition of its own: its pages live in memory and keep nothing.
 */
export const LEGACY_DEFAULT_PARTITION = "persist:jinn-agent-browser";
export const ANONYMOUS_PARTITION = "jinn-browser-anonymous-ephemeral";

export function partitionIdForProfile(profile: Pick<BrowserProfileView, "id" | "mode">): string {
  if (profile.mode === "anonymous" || profile.id === ANONYMOUS_PROFILE_ID) return ANONYMOUS_PARTITION;
  if (profile.id === DEFAULT_PROFILE_ID) return LEGACY_DEFAULT_PARTITION;
  const safeId = profile.id.replace(/[^a-zA-Z0-9_-]/gu, "");
  return `persist:jinn-profile-${safeId || "custom"}`;
}
