import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { toolLabelFrom, wireNotificationProducers } from "../src/main/notifications/notificationWiring";

interface ParkedStep {
  readonly threadId: string;
  readonly toolName: string;
  readonly actionSummary: string;
  readonly payloadJson: string;
}

/**
 * A step a partner agent handed back. It has no tool the app has words for, and until 2026-12-14
 * the row and the banner said only the name of the channel it came through.
 */
describe("a step a partner agent handed back", () => {
  it("is said as what that agent asked to do", () => {
    const dir = mkdtempSync(join(tmpdir(), "jinn-notification-partner-"));
    try {
      let parked: ((step: ParkedStep) => void) | undefined;
      const said: { title: string; body: string }[] = [];
      const ledger = wireNotificationProducers({
        filePath: join(dir, "notifications.json"),
        approvalService: {
          onApprovalRequested: () => undefined,
          onApprovalFinished: () => undefined,
          onActionAudit: () => undefined,
          onApprovalDeferred: (fn: (step: ParkedStep) => void) => {
            parked = fn;
            return () => undefined;
          },
        } as never,
        partnerManager: { onJobFinished: () => undefined } as never,
        notify: (notice) => said.push(notice),
      });
      parked!({ threadId: "thr-acp-1", toolName: "acp:researcher:permission", actionSummary: "[ACP 伙伴 研究员] Run git push origin main", payloadJson: JSON.stringify({ command: "git push origin main" }) });
      const row = ledger.page().items.find((item) => item.groupKey === "needs_user:thr-acp-1");
      expect(row?.detail).toBe("[ACP 伙伴 研究员] Run git push origin main");
      expect(said).toEqual([{ title: "有步骤在等你决定", body: "[ACP 伙伴 研究员] Run git push origin main；要它做，到这个对话里回复一句" }]);
      expect(toolLabelFrom(() => [])("acp:researcher:permission")).toBe("acp:researcher:permission");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
