import { expect, it } from "vitest";
import { existsSync } from "node:fs";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { retireSession } from "../src/main/pi/sessionRetire";
import { bootLiveHost } from "./helpers/liveHost";

it("isolates the blind JSONL and restricts arbitration's actual tools", async () => {
  const rig = await bootLiveHost();
  try {
    const manager = SessionManager.create(rig.paths.homeDir, rig.paths.sessionsDir);
    const spec = {
      role: "boss" as const, partnerId: "boss", threadId: "system-thread", cwd: rig.paths.homeDir,
      workspaces: [rig.paths.homeDir], model: rig.model, sessionManager: manager, interactive: true,
    };
    const blind = await rig.sessionHost.sessionFactory.create({ ...spec, isolationMode: "blind_review" });
    const temporary = blind.sessionManager.getSessionDir();
    expect(temporary).not.toBe(manager.getSessionDir());
    expect(existsSync(temporary)).toBe(true);
    expect(rig.sessionHost.sessionCanReadPromptContext(blind.sessionId)).toBe(false);
    await retireSession(blind);
    expect(existsSync(temporary)).toBe(false);

    const arbitration = await rig.sessionHost.sessionFactory.create({ ...spec, systemKind: "workflow_arbitration" });
    try {
      const allowed = new Set(["read", "find", "grep", "ls", "task_read", "task_plan", "task_collaborate", "artifact_list", "tool_search"]);
      expect(arbitration.getActiveToolNames().every(name => allowed.has(name))).toBe(true);
      expect(rig.sessionHost.sessionCanUseOwnerTool(arbitration.sessionId, "gmail_send")).toBe(false);
      expect(rig.sessionHost.sessionCanReadPromptContext(arbitration.sessionId)).toBe(false);
    } finally {
      await retireSession(arbitration);
    }
  } finally {
    await rig.close();
  }
});
