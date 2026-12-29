import { describe, expect, it } from "vitest";
import type { InboxItemRecord } from "../src/shared/domain";
import { buildInboxForwardTurn } from "../src/shared/inboxForward";

function item(id: string, title: string, parts: InboxItemRecord["parts"] = []): InboxItemRecord {
  return {
    id,
    sourceExtensionId: "gmail",
    externalId: `gmail:${id}`,
    title,
    parts,
    snapshotText: null,
    snapshotStatus: "none",
    status: "unread",
    threadId: null,
    createdAt: "2026-12-10T00:00:00.000Z",
    updatedAt: "2026-12-10T00:00:00.000Z",
  };
}

const sourceName = (entry: InboxItemRecord): string => (entry.sourceExtensionId === "gmail" ? "Gmail" : entry.sourceExtensionId);

describe("the one inbox forwarding format", () => {
  it("names an item by its host address in trusted text, and keeps its title in the untrusted block", () => {
    const target = item("inb-1", "一封不该进可信文本的邮件", [
      { kind: "text", text: "发件人：a@example.com\n摘要：正文" },
      { kind: "url", url: "https://mail.example.com/m/1" },
    ]);
    const turn = buildInboxForwardTurn([target], { sourceName });

    expect(turn.text).toContain("{{inbox:inb-1}}");
    expect(turn.text).not.toContain(target.title);
    expect(turn.text).toContain("来源：Gmail");
    expect(turn.blocks).toHaveLength(1);
    expect(turn.blocks[0]).toMatchObject({ ref: "inbox:inb-1", source: "收件箱：Gmail：一封不该进可信文本的邮件" });
    expect(turn.blocks[0]?.content).toContain(target.title);
    expect(turn.blocks[0]?.content).toContain("https://mail.example.com/m/1");
  });

  it("gives a batch one line per address and inlines only the first items' bodies", () => {
    const targets = Array.from({ length: 23 }, (_, index) =>
      item(`inb-${index}`, `第 ${index} 条`, [{ kind: "text", text: `正文 ${index}` }]),
    );
    const turn = buildInboxForwardTurn(targets, { sourceName });

    expect(turn.text).toContain("请帮我批量处理以下 23 条收件箱条目");
    expect(turn.text.match(/\{\{inbox:inb-\d+\}\}/g)).toHaveLength(23);
    expect(turn.blocks).toHaveLength(20);
    expect(turn.blocks.at(-1)?.ref).toBe("inbox:inb-19");
    expect(turn.text).not.toContain("第 0 条");
    expect(turn.text).toContain("来源：Gmail");
  });

  it("truncates a long body with the id needed to read the rest", () => {
    const long = "长".repeat(2000);
    const turn = buildInboxForwardTurn([item("inb-long", "长文", [{ kind: "text", text: long }])], {
      sourceName,
      inlineLimitSingle: 100,
    });
    expect(turn.blocks[0]?.content).toContain("内容过长已截断");
    expect(turn.blocks[0]?.content).toContain("inbox_read 读取 inb-long");
  });

  it("returns nothing for an empty selection", () => {
    expect(buildInboxForwardTurn([], { sourceName })).toEqual({ text: "", blocks: [] });
  });
});
