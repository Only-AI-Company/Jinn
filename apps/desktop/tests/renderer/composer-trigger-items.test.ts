import { describe, expect, it } from "vitest";
import { buildComposerTriggerItems } from "@/pages/chat/composerTriggerItems";

const CTX = {
  partners: [
    {
      id: "boss",
      name: "Jinn",
      role: "boss" as const,
      runtime: "pi-session" as const,
      description: "",
      model: null,
      promptFile: "boss.md",
      allowedTools: null,
      defaultSkills: [],
      defaultCwd: null,
      enabled: true,
    },
  ],
  browserProfiles: [],
  skills: [{ name: "web", description: "网页" }],
  goals: [{ id: "g1", title: "自然流量增长", stage: "推进" }],
  notes: [{ topic: "seo-playbook", preview: "要点" }],
  unreadInbox: [{ id: "inb-1", title: "客户回信" }],
  lightApps: [{ id: "biz-revenue-pilot", name: "经营工作台", description: "本地试运行看板" }],
  startNewThread: () => undefined,
};

describe("composer trigger labels and addresses", () => {
  it("inserts what a person reads, and keeps the full address token for send", () => {
    const partner = buildComposerTriggerItems({ kind: "@", query: "", startIndex: 0, endIndex: 1 }, CTX)[0];
    expect(partner?.insertText).toBe("@Jinn ");
    expect(partner?.ref).toBe("{{partner:boss}}");

    const skill = buildComposerTriggerItems({ kind: "/", query: "", startIndex: 0, endIndex: 1 }, CTX).find((item) =>
      item.ref?.startsWith("{{skill:"),
    );
    expect(skill?.insertText).toBe("/web ");
    expect(skill?.ref).toBe("{{skill:web}}");

    const goal = buildComposerTriggerItems({ kind: "#", query: "", startIndex: 0, endIndex: 1 }, CTX)[0];
    expect(goal?.insertText).toBe("#目标:自然流量增长 ");
    expect(goal?.ref).toBe("{{goal:g1}}");

    const note = buildComposerTriggerItems({ kind: "#", query: "", startIndex: 0, endIndex: 1 }, CTX)[1];
    expect(note?.insertText).toBe("#笔记:seo-playbook ");
    expect(note?.ref).toBe("{{note:seo-playbook}}");

    // The inbox title is only what the person sees; the address stays the stable id, not the title.
    const inbox = buildComposerTriggerItems({ kind: "#", query: "", startIndex: 0, endIndex: 1 }, CTX)[2];
    expect(inbox?.insertText).toBe("#收件箱:客户回信 ");
    expect(inbox?.ref).toBe("{{inbox:inb-1}}");

    const app = buildComposerTriggerItems({ kind: "#", query: "", startIndex: 0, endIndex: 1 }, CTX)[3];
    expect(app?.insertText).toBe("#应用:经营工作台 ");
    expect(app?.ref).toBe("{{app:biz-revenue-pilot}}");
    expect(app?.iconType).toBe("app");
  });

  it("names with spaces and newlines stay on one line", () => {
    const items = buildComposerTriggerItems(
      { kind: "@", query: "", startIndex: 0, endIndex: 1 },
      { ...CTX, partners: [{ ...CTX.partners[0]!, id: "bob", name: "Bob\nBusiness" }] },
    );
    expect(items[0]?.insertText).toBe("@Bob Business ");
  });
});
