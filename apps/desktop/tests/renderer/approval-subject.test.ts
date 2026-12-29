import { describe, expect, it } from "vitest";
import { approvalLine, describeApproval } from "@shared/approvalSubject";

describe("What a person is asked to approve", () => {
  it("a click in the built-in browser is shown by what it lands on, not by the model's shorthand for it", () => {
    expect(describeApproval(JSON.stringify({ action: "click", ref: "e2", targetLabel: "提交" }))).toEqual({
      subject: { heading: "将点击的页面元素", body: "提交" },
      rest: JSON.stringify({ action: "click", ref: "e2" }, null, 2),
    });
  });

  it("a command is shown as written", () => {
    expect(describeApproval(JSON.stringify({ command: "git push", cwd: "/x" }))).toMatchObject({
      subject: { heading: "将执行的命令", body: "git push" },
    });
  });

  it("anything else, as its arguments", () => {
    expect(describeApproval(JSON.stringify({ to: "a@b.c" })).subject).toEqual({ heading: "参数", body: '{\n  "to": "a@b.c"\n}' });
  });

  it("formats outgoing email payloads with sender account, recipient, subject and body", () => {
    const res = describeApproval(
      JSON.stringify({ account: "业务", to: "buyer@acme.example", subject: "Quote", body: "Hello there." }),
    );
    expect(res.subject.heading).toBe("将发送的邮件内容");
    expect(res.subject.body).toBe("发件账号：业务\n收件人：buyer@acme.example\n主题：Quote\n\nHello there.");
    expect(res.rest).toBe("");
  });

  it("strips precheckNote and precheckLevel from outgoing email rest payload", () => {
    const res = describeApproval(
      JSON.stringify({
        account: "个人",
        to: "buyer@acme.example",
        subject: "Quote",
        body: "Hello there.",
        precheckLevel: "ok",
        precheckNote: "✓ 已自动核查 Sent",
      }),
    );
    expect(res.subject.heading).toBe("将发送的邮件内容");
    expect(res.rest).toBe("");
  });
});

describe("One line for a step that waits somewhere other than its card", () => {
  it("says what the step is and what it lands on, in a card's own words — never the tool's name and its arguments as JSON", () => {
    // Until 2026-12-14 a notification said `bash: {"command":"git push origin main"}`.
    expect(approvalLine({ toolName: "bash", payloadJson: JSON.stringify({ command: "git push origin main\ncd .." }) }, "运行命令")).toBe("运行命令：git push origin main");
    // A file is known by its path; what is written into it is on the card, and is too long for a line.
    expect(approvalLine({ toolName: "write", payloadJson: JSON.stringify({ path: "/tmp/a.md", content: "x".repeat(300) }) }, "写入文件")).toBe("写入文件：/tmp/a.md");
    expect(approvalLine({ toolName: "read", payloadJson: JSON.stringify({ path: "/Users/demo/notes/plan.md" }) }, "读取文件")).toBe("读取文件：/Users/demo/notes/plan.md");
    // A step in the browser: what it is about to do, then what it lands on.
    const click = {
      toolName: "mcp__browser__browser_click",
      payloadJson: JSON.stringify({ element: "Send", target: "e12", intent: "send", actionKind: "发送", targetLabel: "mail.example.com · 点击「Send」" }),
    };
    expect(approvalLine(click, "点击页面")).toBe("浏览器：将发送 · mail.example.com · 点击「Send」");
    // A tool whose arguments say nothing a person recognizes is named, and its arguments are left to the card.
    expect(approvalLine({ toolName: "mcp__docs__search", payloadJson: JSON.stringify({ query: "x".repeat(200) }) }, "MCP · docs / search")).toBe("MCP · docs / search");
    expect(approvalLine({ toolName: "mcp__docs__search", payloadJson: "not json" }, "MCP · docs / search")).toBe("MCP · docs / search");
  });
});
