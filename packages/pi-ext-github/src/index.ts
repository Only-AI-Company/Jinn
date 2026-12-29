import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { getJinnHostBridge, sessionOfCtx } from "@jinn/host-sdk";
import { readBuiltinGitHubClient } from "./builtinClient";
import { setBuiltinGitHubClient, type GitHubHostBridge } from "./config";
import { registerGitHubInboxSource } from "./inboxSource";
import { registerGitHubRiskClassifiers, registerGitHubTools } from "./tools";

/**
 * Standard Independent Pi Package: `@jinn/pi-ext-github`.
 *
 * Uses GitHub OAuth 2.0 (`bridge.oauth`) + official `@octokit/rest` behind Jinn's vendor-neutral
 * HostBridge facets (`secrets`, `cursors`, `oauth`, `inbox`, `ui`, `safety`, `blobs`).
 */
export default function jinnGitHubExtension(pi: ExtensionAPI): void {
  const builtin = readBuiltinGitHubClient();
  if (builtin) setBuiltinGitHubClient(builtin.clientId, builtin.clientSecret);

  const bridge = getJinnHostBridge() as GitHubHostBridge | null;
  if (bridge) {
    registerGitHubInboxSource(bridge);
    pi.on("session_start", (_event, ctx) => {
      const session = sessionOfCtx(ctx);
      if (session?.sessionId) registerGitHubRiskClassifiers(bridge, session.sessionId);
    });
  }
  registerGitHubTools(pi);
}

export {
  CLIENT_ID_SECRET_NAME,
  CLIENT_SECRET_SECRET_NAME,
  DEFAULT_GITHUB_SCOPES,
  EXTENSION_ID,
  GITHUB_AUTH_ENDPOINT,
  GITHUB_TOKEN_ENDPOINT,
  OAUTH_SLOT_KEY,
  connectGitHubAccount,
  disconnectGitHubAccount,
  getConnectedGitHubAccount,
  hasBuiltinGitHubClient,
  parseRepoSlug,
  probeGitHubConnection,
  readGitHubToken,
  requireGitHubToken,
  setBuiltinGitHubClient,
} from "./config";
export { readBuiltinGitHubClient } from "./builtinClient";
export { registerGitHubInboxSource } from "./inboxSource";
export { syncGitHubIntoInbox } from "./inboxSync";
export { pushBranch, validateBranchName } from "./gitPush";
export { createGitHubClient, GitHubApiError, normalizeGitHubError } from "./octokitClient";
export { GITHUB_NAMESPACE, registerGitHubRiskClassifiers, registerGitHubTools } from "./tools";
