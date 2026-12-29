import type { JinnHostBridge } from "@shared/hostBridge";

/**
 * The host's own bridge, whole — for the host's code only. What the host hands extensions is cut
 * down to what each may use (see the SDK's scope); what the host uses itself is the whole of it,
 * and this is the only way in. Extensions cannot import the host's modules, so this stays the host's.
 */
let own: JinnHostBridge | null = null;

export function setHostOwnBridge(bridge: JinnHostBridge | null): void {
  own = bridge;
}

export function hostOwnBridge(): JinnHostBridge | null {
  return own;
}
