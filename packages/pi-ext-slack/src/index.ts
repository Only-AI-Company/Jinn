import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { getJinnHostBridge } from "../../host-sdk/src/index";
import { SLACK_CHANNEL_ID, SLACK_EXTENSION_ID, SlackChannelController } from "./slackChannel";

/**
 * Standard Independent Pi Package: `@jinn/pi-ext-slack`.
 *
 * Uses native Slack Socket Mode + Web API behind Jinn's vendor-agnostic `HostBridge.channels`
 * protocol so Host Core stays 100% vendor-free and extensions stay zero-third-party-dep.
 */
export default function jinnSlackExtension(_pi: ExtensionAPI): void {
  const bridge = getJinnHostBridge();
  if (!bridge) return;

  const controller = new SlackChannelController(bridge);
  bridge.ui.registerExtensionConfig(controller.createConfigPanel());
  bridge.channels.registerChannel({
    id: SLACK_CHANNEL_ID,
    name: "Slack",
    description: "通过 Slack Socket Mode 接收通知、审批卡片与远程 Thread 对话",
    extensionId: SLACK_EXTENSION_ID,
    capabilities: ["notify", "approval", "inbound"],
    getStatus: () => controller.getStatus(),
    sendNotice: (notice) => controller.sendNotice(notice),
    sendApprovalRequest: (approval) => controller.sendApprovalRequest(approval),
    updateApprovalStatus: (update) => controller.updateApprovalStatus(update),
    sendReply: (reply) => controller.sendReply(reply),
    dispose: () => controller.disconnect(),
  });

  // Auto-connect in background when credentials are already stored in Keychain.
  void controller.connect().catch((error: unknown) => {
    console.warn(`[Jinn Slack] auto-connect failed: ${error instanceof Error ? error.message : String(error)}`);
  });
}

export { SlackChannelController, validateSlackCredentials } from "./slackChannel";
export {
  ACTION_APPROVE,
  ACTION_DENY,
  formatApprovalRequestMessage,
  formatApprovalSettledMessage,
  formatNoticeMessage,
  formatReplyText,
  stripLeadingBotMention,
} from "./slackBlocks";
