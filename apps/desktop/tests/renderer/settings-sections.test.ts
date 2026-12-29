import { describe, expect, it } from "vitest";
import type { SettingsTabId } from "@/store/useAppStore";
import {
  buildSettingsSidebarEntries,
  SETTINGS_GROUPS,
  SETTINGS_SECTIONS,
  settingsSection,
} from "@/lib/settingsSections";

const ALL_EXISTING_TABS: readonly SettingsTabId[] = [
  "models",
  "appearance",
  "skills",
  "plugins",
  "mcp",
  "browser",
  "telemetry",
  "backup",
];

describe("设置分组契约：全部既有七个分区保持可达、归属明确、索引无漂移", () => {
  it("七个既有分区全部保留且各只出现一次", () => {
    const ids = SETTINGS_SECTIONS.map((s) => s.id);
    expect(new Set(ids).size).toBe(ALL_EXISTING_TABS.length);
    for (const id of ALL_EXISTING_TABS) {
      expect(ids).toContain(id);
      expect(settingsSection(id).id).toBe(id);
    }
  });

  it("展开侧栏条目按分组顺序排列，每个分区索引可反向唯一映射回原分区 ID", () => {
    const entries = buildSettingsSidebarEntries();
    const headings = entries.filter((e) => e.kind === "heading").map((e) => e.groupId);
    expect(headings).toEqual(SETTINGS_GROUPS.map((g) => g.id));

    const sectionEntries = entries.filter((e) => e.kind === "section");
    expect(sectionEntries.length).toBe(SETTINGS_SECTIONS.length);

    for (const id of ALL_EXISTING_TABS) {
      const idx = entries.findIndex((e) => e.kind === "section" && e.section.id === id);
      expect(idx).toBeGreaterThan(0);
      const picked = entries[idx];
      expect(picked?.kind).toBe("section");
      if (picked?.kind === "section") expect(picked.section.id).toBe(id);
    }
  });
});
