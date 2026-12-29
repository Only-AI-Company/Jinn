import { describe, expect, it } from "vitest";
import type { Root } from "mdast";
import remarkParse from "remark-parse";
import { defaultRemarkPlugins } from "streamdown";
import { unified } from "unified";
import { visit } from "unist-util-visit";
import { protectCitationTokens, remarkJinnCitations } from "../src/shared/remarkJinnCitations";

function parse(markdown: string): Root {
  const { text, refs } = protectCitationTokens(markdown);
  const processor = unified()
    .use(remarkParse)
    .use(Object.values(defaultRemarkPlugins))
    .use(remarkJinnCitations(refs));
  return processor.runSync(processor.parse(text)) as Root;
}

function collect(root: Root, type: "html" | "text" | "link" | "inlineCode" | "code"): string[] {
  const values: string[] = [];
  visit(root, type, (node) => {
    values.push("value" in node ? String(node.value) : type === "link" ? String(node.url) : "");
  });
  return values;
}

describe("citation tokens in model output", () => {
  it("turns a known address into a custom tag and leaves an unknown kind as text", () => {
    const tree = parse("见 {{inbox:inb-1}} 与 {{nope:x}}");
    expect(collect(tree, "html")).toEqual(['<jinn-ref data-ref="inbox:inb-1"></jinn-ref>']);
    expect(collect(tree, "text").join("")).toContain("{{nope:x}}");
  });

  it("protects a URL citation before GFM can autolink it", () => {
    const tree = parse("见 {{url:https://example.com/a?x=1&y=2}}。");
    expect(collect(tree, "link")).toEqual([]);
    expect(collect(tree, "html")).toEqual([
      '<jinn-ref data-ref="url:https://example.com/a?x=1&amp;y=2"></jinn-ref>',
    ]);
    expect(collect(tree, "text").join("")).not.toContain("{{url:");
  });

  it("normalizes whitespace in the target", () => {
    const tree = parse("{{inbox: inb-7}}");
    expect(collect(tree, "html")).toEqual(['<jinn-ref data-ref="inbox:inb-7"></jinn-ref>']);
  });

  it("never touches a citation inside inline code or a fenced block", () => {
    const { text, refs } = protectCitationTokens(
      "`{{inbox:inb-2}}`\n\n```\n{{inbox:inb-3}}\n```",
    );
    expect([...refs.values()]).toEqual([]);
    expect(text).toContain("`{{inbox:inb-2}}`");
    expect(text).toContain("{{inbox:inb-3}}");
    expect(collect(parse(text), "html")).toEqual([]);
  });

  it("does not put an interactive chip inside a link label", () => {
    const tree = parse("[链接 {{inbox:inb-2}}](https://example.com)");
    expect(collect(tree, "html")).toEqual([]);
    const linkText: string[] = [];
    visit(tree, "link", (node) => {
      visit(node, "text", (child) => {
        linkText.push(child.value);
      });
    });
    expect(linkText.join("")).toContain("[inbox:inb-2]");
  });

  it("protects the token but leaves surrounding prose alone", () => {
    const { text, refs } = protectCitationTokens("前 {{inbox:inb-1}} 后 `{{inbox:inb-2}}`");
    expect([...refs.values()]).toEqual(["inbox:inb-1"]);
    expect(text).not.toContain("{{inbox:inb-1}}");
    expect(text).toContain("`{{inbox:inb-2}}`");
  });

  it("restores a token that landed in a literal node instead of leaking the placeholder", () => {
    const tree = parse("    {{inbox:inb-1}}\n\n<code>{{inbox:inb-2}}</code>");
    expect(collect(tree, "code")).toContain("{{inbox:inb-1}}");
    expect(collect(tree, "text").join("")).toContain("{{inbox:inb-2}}");
    expect(collect(tree, "html").some((value) => value.includes("jinn-ref"))).toBe(false);
    expect(JSON.stringify(tree)).not.toContain("JINNREF");
  });

  it("upgrades standard Markdown local file links and hybrid citation links into clickable file chips (never rehype-harden [blocked])", () => {
    const hybrid = parse("[{{file:drafts/2026-12-12-v2ex-go-remote-apply.md}}](drafts/2026-12-12-v2ex-go-remote-apply.md)");
    expect(collect(hybrid, "link")).toEqual([]);
    expect(collect(hybrid, "html")).toEqual([
      '<jinn-ref data-ref="file:drafts/2026-12-12-v2ex-go-remote-apply.md"></jinn-ref>',
    ]);

    const plainRelative = parse("查看 [草稿](drafts/apply.md) 与 [说明](./README.md)");
    expect(collect(plainRelative, "link")).toEqual([]);
    expect(collect(plainRelative, "html")).toEqual([
      '<jinn-ref data-ref="file:drafts/apply.md"></jinn-ref>',
      '<jinn-ref data-ref="file:./README.md"></jinn-ref>',
    ]);

    const dangerous = parse("[bad](javascript:alert(1))");
    expect(collect(dangerous, "html")).toEqual([]);
    expect(collect(dangerous, "link")).toEqual(["javascript:alert(1)"]);
  });
});
