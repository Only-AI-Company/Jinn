/**
 * Electron wraps a rejected `invoke` as `Error invoking remote method '<channel>': Error: <message>`.
 * The channel is the app's own name for the call and is not for the person; only the message is.
 * (Four components still carry a private copy of this unwrapping; new code uses this one.)
 */
export function ipcErrorMessage(error: unknown): string {
  const raw = error instanceof Error ? error.message : String(error);
  return raw.replace(/^Error invoking remote method '[^']*':\s*(?:Error:\s*)?/, "");
}
