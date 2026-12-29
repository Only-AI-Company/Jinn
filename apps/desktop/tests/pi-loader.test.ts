import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { BUILTIN_PI_PACKAGE_NAMES, verifyPiFoundationLoad } from "../src/main/pi/smokeLoader";

describe("Pi 1.11.0 standard package foundation", () => {
  it("loads all built-in standard Pi packages, full tool surface, and bundled skills with zero errors", async () => {
    const scratchDir = mkdtempSync(join(tmpdir(), "jinn-v2-pi-test-"));
    try {
      const result = await verifyPiFoundationLoad({
        cwd: scratchDir,
        agentDir: join(scratchDir, "pi-agent"),
      });

      expect(result.extensionErrors).toEqual([]);
      expect(result.loadedExtensionCount).toBe(BUILTIN_PI_PACKAGE_NAMES.length);
      expect(result.loadedToolNames).toEqual([
        "artifact_list",
        "asset_add",
        "asset_get",
        "asset_link",
        "asset_overview",
        "asset_remove",
        "asset_search",
        "asset_type_merge",
        "asset_type_register",
        "asset_update",
        "browser_handoff",
        "browser_identity",
        "browser_request_scope",
        "goal_manage",
        "inbox_delete",
        "inbox_ingest",
        "inbox_list",
        "inbox_mark",
        "inbox_read",
        "knowledge_archive",
        "knowledge_import",
        "knowledge_list",
        "knowledge_read",
        "knowledge_write",
        "light_app_control",
        "light_app_get",
        "light_app_list",
        "light_app_logs",
        "memory_candidates_list",
        "memory_consolidate",
        "memory_note_delete",
        "memory_note_list",
        "memory_note_read",
        "memory_note_write",
        "memory_read",
        "memory_record",
        "memory_retract",
        "memory_search",
    "notifications_list",
        "partner_cancel",
        "partner_delegate",
        "partner_list",
        "partner_manage",
        "partner_status",
        "partner_wait",
        "rhythm_manage",
        "skill_propose",
        "skill_save",
        "task_collaborate",
        "task_delete",
        "task_plan",
        "task_read",
        "task_update",
        "terminal_read",
        "terminal_start",
        "terminal_stop",
        "terminal_wait",
        "terminal_write",
        "thread_inspect",
        "web_fetch",
        "web_search",
      ]);
      expect(result.loadedSkillNames).toEqual(
        expect.arrayContaining([
          "jinn-browser",
          "jinn-inbox",
          "jinn-light-apps",
          "jinn-memory",
          "jinn-partners",
          "jinn-safety",
          "jinn-terminal",
          "jinn-web",
          "personal-assets",
          "evidence-based-decision",
        ]),
      );
      expect(result.sessionId).toBeTruthy();
    } finally {
      rmSync(scratchDir, { recursive: true, force: true });
    }
  });
});
