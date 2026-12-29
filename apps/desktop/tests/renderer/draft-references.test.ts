import { describe, expect, it } from "vitest";
import type { PartnerConfig } from "@shared/domain";
import {
  displayResourceText,
  displayThreadTitle,
  expandDraftReferences,
  expandPartnerMentions,
} from "@/lib/draftReferences";

function partner(id: string, name: string, role: PartnerConfig["role"] = "worker"): PartnerConfig {
  return {
    id,
    name,
    role,
    runtime: "pi-session",
    description: "",
    model: null,
    promptFile: `${id}.md`,
    allowedTools: null,
    defaultSkills: [],
    defaultCwd: null,
    enabled: true,
  };
}

const PARTNERS = [partner("boss", "Jinn", "boss"), partner("celia", "Celia"), partner("bob", "Bob · Business")];

describe("composer draft references", () => {
  it("restores the address each visible label stands for, longest label first", () => {
    const text = "请 @Bob · Business 和 @Celia 一起看，再问一次 @Bob。";
    const references = [
      { text: "@Celia", ref: "{{partner:celia}}" },
      { text: "@Bob", ref: "{{partner:bob}}" },
      { text: "@Bob · Business", ref: "{{partner:bob-business}}" },
    ];
    expect(expandDraftReferences(text, references)).toBe(
      "请 {{partner:bob-business}} 和 {{partner:celia}} 一起看，再问一次 {{partner:bob}}。",
    );
  });

  it("leaves a label the person deleted as ordinary text", () => {
    expect(expandDraftReferences("没有提及了", [{ text: "@Celia", ref: "{{partner:celia}}" }])).toBe("没有提及了");
  });

  it("turns typed @names into addresses without eating a longer name", () => {
    expect(expandPartnerMentions("问 @Jinn 和 @Celia，顺带 @Bobby 不算。", PARTNERS)).toBe(
      "问 {{partner:boss}} 和 {{partner:celia}}，顺带 @Bobby 不算。",
    );
  });

  it("shows partner addresses as names and never leaves another kind raw", () => {
    expect(displayThreadTitle("{{partner:boss}} 帮我查一下", PARTNERS)).toBe("@Jinn 帮我查一下");
    expect(displayThreadTitle("{{skill:web}} 看一下 {{goal:g1}}", PARTNERS)).toBe("看一下");
    expect(displayThreadTitle("{{partner:removed}} 继续", PARTNERS)).toBe("继续");
    expect(displayThreadTitle("{{partner:boss}}", PARTNERS)).toBe("@Jinn");
    expect(displayThreadTitle("{{goal:g1}}", PARTNERS)).toBe("新对话");
  });

  it("turns the rendered spelling history kept into readable text", () => {
    expect(displayThreadTitle("[partner:boss｜Celia] 你好", PARTNERS)).toBe("@Jinn 你好");
    expect(displayThreadTitle("[goal:g1｜自然流量增长] 你好", PARTNERS)).toBe("自然流量增长 你好");
    expect(displayThreadTitle("[file:/tmp/a.md｜a.md] 看一下", PARTNERS)).toBe("a.md 看一下");
  });

  it("reads a label stored inside a legacy canonical token, and drops a cut-off one", () => {
    expect(displayThreadTitle("@Celia {{partner:bob | Bob · Business}} hi", PARTNERS)).toBe(
      "@Celia @Bob · Business hi",
    );
    expect(displayThreadTitle("@Celia {{partner:gone | 外部伙伴}} hi", PARTNERS)).toBe(
      "@Celia @外部伙伴 hi",
    );
    expect(displayThreadTitle("@Celia {{partner:bob", PARTNERS)).toBe("@Celia");
  });

  it("resolves the main-agent display sugar for the title", () => {
    expect(displayResourceText("{{agent}} 的对话", PARTNERS)).toBe("Jinn 的对话");
  });
});
