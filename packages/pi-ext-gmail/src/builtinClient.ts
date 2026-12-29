import { readFileSync } from "node:fs";

export interface BuiltinGoogleClient {
  readonly clientId: string;
  readonly clientSecret: string;
}

/**
 * The Google OAuth client this build carries, from `builtin-client.json` beside this module.
 *
 * The file is written once at build time (scripts/gmail-builtin-client.mjs) and never committed,
 * so a packaged app connects with one click and nobody meets Google Cloud Console. When it is
 * absent — a source checkout, or a build made without the registration — the person supplies a
 * client in Settings instead; that path stays supported and is what the panel shows.
 */
export function readBuiltinGoogleClient(
  fileUrl: URL = new URL("./builtin-client.json", import.meta.url),
): BuiltinGoogleClient | null {
  try {
    const parsed: unknown = JSON.parse(readFileSync(fileUrl, "utf8"));
    if (!parsed || typeof parsed !== "object") return null;
    const record = parsed as Record<string, unknown>;
    const clientId = typeof record.clientId === "string" ? record.clientId.trim() : "";
    const clientSecret = typeof record.clientSecret === "string" ? record.clientSecret.trim() : "";
    return clientId ? { clientId, clientSecret } : null;
  } catch {
    // No file, unreadable file, or broken JSON: the build carries no client, which is a supported state.
    return null;
  }
}
