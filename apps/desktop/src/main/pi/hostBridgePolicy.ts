import type { CallDeadlinePolicy } from "@shared/hostBridge";

/** Cursor keys under this prefix belong to the host's own sync-status rows. */
const RESERVED_CURSOR_PREFIX = "sync_status:";

export function assertExtensionCursorKey(cursorKey: string): void {
  if (cursorKey.startsWith(RESERVED_CURSOR_PREFIX)) {
    throw new Error("sync_status: 开头的游标键由宿主保留，扩展不能读写。");
  }
}

/**
 * No bridge call stays pending forever. Most calls a tool waits on get half a minute; installing a
 * package or reloading extensions gets more. Calls that wait for a person, or that run their own
 * timeout, get none — Stop still reaches those through the tool's abort signal.
 */
export const HOST_BRIDGE_CALL_DEADLINES: CallDeadlinePolicy = {
  defaultMs: 30_000,
  overrides: {
    safety: null,
    // Browser takeover / handoff wait for the person explicitly; Stop still cancels via signal.
    "browser.beginAgentTool": null,
    "browser.requestHandoff": null,
    "browser.switchIdentity": 30_000,
    "terminal.wait": null,
    "partners.waitJob": null,
    "oauth.startLogin": null,
    "rhythms.triggerNow": null,
    extensions: 120_000,
    "apps.control": null, // the existing managed runner owns the startup/health timeout
    "memory.saveSkill": 120_000,
  },
};
