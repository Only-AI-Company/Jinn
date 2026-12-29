import { describe, expect, it } from "vitest";
import { findMessageReferences } from "@/lib/messageRefs";

describe("message reference spans", () => {
  it("finds the canonical spelling a message was sent with", () => {
    const text = "先看 {{partner:boss}}，再看 {{goal:g1}}。";
    const refs = findMessageReferences(text);
    expect(refs.map((reference) => reference.ref)).toEqual(["partner:boss", "goal:g1"]);
    expect(text.slice(refs[0]!.start, refs[0]!.end)).toBe("{{partner:boss}}");
    expect(text.slice(refs[1]!.start, refs[1]!.end)).toBe("{{goal:g1}}");
  });

  it("finds the rendered spelling history kept, with its label as a fallback", () => {
    const text = "见 [partner:boss｜Celia] 和 [file:/tmp/a.md｜a.md]，还有 [partner:bob | Bob]。";
    const refs = findMessageReferences(text);
    expect(refs.map(({ ref, label }) => ({ ref, label }))).toEqual([
      { ref: "partner:boss", label: "Celia" },
      { ref: "file:/tmp/a.md", label: "a.md" },
      { ref: "partner:bob", label: "Bob" },
    ]);
    expect(text.slice(refs[0]!.start, refs[0]!.end)).toBe("[partner:boss｜Celia]");
  });

  it("leaves brackets and unknown kinds alone", () => {
    expect(findMessageReferences("[不是引用] 和 {{unknown:x}} 和 [unknown:x｜y]")).toEqual([]);
  });
});
