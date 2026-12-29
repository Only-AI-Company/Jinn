import { describe, expect, it } from "vitest";
import { parseGmailDraft, resolveGmailAccountSelection } from "../../src/renderer/src/components/domains/GmailDraftCard";

describe("parseGmailDraft", () => {
  it("parses JSON gmail-draft payloads including optional label, cc, and account", () => {
    const parsed = parseGmailDraft(
      JSON.stringify({
        to: "hr@example.com",
        cc: "lead@example.com",
        label: "求职投递",
        account: "dev@mail.example",
        subject: "Go Backend Engineer Application",
        body: "Hi team,\n\nAttached is my profile.",
      }),
    );
    expect(parsed.to).toBe("hr@example.com");
    expect(parsed.cc).toBe("lead@example.com");
    expect(parsed.label).toBe("求职投递");
    expect(parsed.account).toBe("dev@mail.example");
    expect(parsed.subject).toBe("Go Backend Engineer Application");
    expect(parsed.body).toContain("Attached is my profile.");
  });

  it("falls back to header-style key/value format cleanly", () => {
    const parsed = parseGmailDraft(
      [
        "to: staff@example.org",
        "label: 示例活动",
        "subject: 报名线上讲座",
        "",
        "你好，看到活动介绍。",
        "请问是否提供回放？",
      ].join("\n"),
    );
    expect(parsed.to).toBe("staff@example.org");
    expect(parsed.label).toBe("示例活动");
    expect(parsed.subject).toBe("报名线上讲座");
    expect(parsed.body).toBe("你好，看到活动介绍。\n请问是否提供回放？");
  });
});

describe("resolveGmailAccountSelection (01c fixed sender identity)", () => {
  const accA = { email: "personal@mail.example", label: "个人" };
  const accB = { email: "work@mail.example", label: "业务" };

  it("locks single connected account when unspecified, and rejects explicit mismatch", () => {
    expect(resolveGmailAccountSelection([accA], "")).toEqual({ selectedEmail: "personal@mail.example", error: null });
    const mismatch = resolveGmailAccountSelection([accA], "work@mail.example");
    expect(mismatch.selectedEmail).toBe("");
    expect(mismatch.error).toContain("未连接");
  });

  it("never defaults to the first slot when multiple accounts exist, and resolves unique label regardless of order", () => {
    const ambiguous = resolveGmailAccountSelection([accA, accB], "");
    expect(ambiguous.selectedEmail).toBe("");
    expect(ambiguous.error).toContain("显式选择");

    expect(resolveGmailAccountSelection([accA, accB], "业务")).toEqual({ selectedEmail: "work@mail.example", error: null });
    expect(resolveGmailAccountSelection([accB, accA], "业务")).toEqual({ selectedEmail: "work@mail.example", error: null });
  });

  it("refuses ambiguous duplicate labels instead of guessing an account", () => {
    const dupA = { email: "a@mail.example", label: "业务" };
    const dupB = { email: "b@mail.example", label: "业务" };
    const res = resolveGmailAccountSelection([dupA, dupB], "业务");
    expect(res.selectedEmail).toBe("");
    expect(res.error).toContain("多个");
  });
});
