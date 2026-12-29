import { SessionManager } from "@earendil-works/pi-coding-agent";
import { expect, it } from "vitest";
import { retireSession } from "../src/main/pi/sessionRetire";
import { bootLiveHost } from "./helpers/liveHost";

it("offers the sandboxed shell to a blind reviewer only with a workspace", async () => {
  const rig = await bootLiveHost();
  try {
    const spec = { role: "worker" as const, partnerId: "reviewer", threadId: "blind",
      cwd: rig.paths.homeDir, model: rig.model,
      sessionManager: SessionManager.create(rig.paths.homeDir, rig.paths.sessionsDir),
      isolationMode: "blind_review" as const };
    const withWorkspace = await rig.sessionHost.sessionFactory.create({ ...spec, workspaces: [rig.paths.homeDir] });
    try {
      expect(withWorkspace.getActiveToolNames()).toContain("bash");
      expect(withWorkspace.getActiveToolNames()).not.toContain("write");
      expect(withWorkspace.getActiveToolNames()).not.toContain("edit");
    } finally { await retireSession(withWorkspace); }
    const withoutWorkspace = await rig.sessionHost.sessionFactory.create({ ...spec, cwd: null, workspaces: [] });
    try { expect(withoutWorkspace.getActiveToolNames()).not.toContain("bash"); }
    finally { await retireSession(withoutWorkspace); }
  } finally { await rig.close(); }
});
