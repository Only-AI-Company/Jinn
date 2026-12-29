import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { getJinnHostBridge } from "../../host-sdk/src/index";
import { setBuiltinGoogleClient, type GmailHostBridge } from "./account";
import { readBuiltinGoogleClient } from "./builtinClient";
import { registerGmailInboxSource } from "./inboxSource";
import { checkGmailSentBeforeApproval } from "./sentPrecheck";
import { registerGmailTools } from "./tools";

/**
 * Standard Independent Pi 1.8.0 Package: `@jinn/pi-ext-gmail`.
 *
 * Completely decoupled from Jinn Host Core: relies exclusively on generic HostBridge
 * primitives (`oauth`, `secrets`, `inbox.ingest`, `inbox.registerSource`, `cursors`, `blobs.save`)
 * and Pi 1.8.0 `ToolAnnotations` so `gmail_send` is automatically guarded by Redline 2.
 *
 * Concerns live in sibling modules: `account.ts` (OAuth slots & credentials), `inboxSync.ts`
 * * (incremental pull), `inboxSource.ts` (inbox source + settings panel), `gmailApi.ts` (bounded
 * transport and reading), `gmailCompose.ts` (outgoing MIME, replies), `gmailDelivery.ts` (Sent,
 * drafts, delivery failures, attachments), `tools.ts` and `deliveryTools.ts` (the tools).
 */
export default function jinnGmailExtension(pi: ExtensionAPI): void {
  // A packaged build carries its own Google client: connecting is then one sign-in, with no
  // registration form in front of it. A source checkout without the file keeps the manual path.
  const builtin = readBuiltinGoogleClient();
  if (builtin) setBuiltinGoogleClient(builtin.clientId, builtin.clientSecret);

  const bridge = getJinnHostBridge();
  if (bridge) {
    registerGmailInboxSource(bridge);
    bridge.safety?.registerPreApprovalCheck?.("gmail_send", (input, signal) =>
      checkGmailSentBeforeApproval(bridge as GmailHostBridge, input, signal),
    );
  }
  registerGmailTools(pi);
}
