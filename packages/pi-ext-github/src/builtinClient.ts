import { readFileSync } from "node:fs";

export interface BuiltinGitHubClient {
  readonly clientId: string;
  readonly clientSecret: string;
}

/**
 * Optional GitHub OAuth App credentials carried by a packaged build (`builtin-client.json`
 * beside this module, never committed to source control). When absent, the user provides a
 * GitHub OAuth App Client ID & Client Secret in Settings -> 插件 -> GitHub.
 */
export function readBuiltinGitHubClient(
  fileUrl: URL = new URL("./builtin-client.json", import.meta.url),
): BuiltinGitHubClient | null {
  try {
    const parsed: unknown = JSON.parse(readFileSync(fileUrl, "utf8"));
    if (!parsed || typeof parsed !== "object") return null;
    const record = parsed as Record<string, unknown>;
    const clientId = typeof record.clientId === "string" ? record.clientId.trim() : "";
    const clientSecret = typeof record.clientSecret === "string" ? record.clientSecret.trim() : "";
    return clientId && clientSecret ? { clientId, clientSecret } : null;
  } catch {
    return null;
  }
}
