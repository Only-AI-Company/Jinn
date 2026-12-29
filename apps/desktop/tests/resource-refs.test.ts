import { describe, expect, it } from "vitest";
import {
  RESOURCE_KINDS,
  findResourceRefs,
  formatResourceRef,
  isResourceKind,
  parseResourceRef,
  replaceResourceRefs,
  resourceKindLabel,
  resourceRefText,
  sameResourceRef,
  type ResourceKind,
} from "@shared/resourceRefs";

const SAMPLES: Readonly<Record<ResourceKind, string>> = {
  partner: "claude-dev",
  provider: "anthropic",
  file: "~/Documents/brief.pdf",
  attachment: "att-abc123",
  blob: "~/.jinn/blobs/view-1.html",
  note: "seo-playbook",
  memory: "mem-4f2a",
  skill: "jinn-browser",
  goal: "goal-8f1c",
  rhythm: "rhythm-2b7d",
  inbox: "inb-9e3a",
  thread: "thread-7c2b",
  message: "thread-7c2b/ba7816bf8f01cfea",
  model: "anthropic/claude-sonnet-5",
  mcp: "notion",
  extension: "npm:@scope/pi-ext-name",
  approval: "apr-1d9e",
  proposal: "prp-3f9a",
  job: "job-6b4a",
  task: "tsk-123",
  artifact: "art-123",
  app: "biz-demo-ledger",
  asset: "01955555-aaaa-7bbb-8ccc-0123456789ab",
  url: "https://example.com/a?b=1",
};

describe("system resource references", () => {
  it("every kind has one label, one target hint, and parses its own sample", () => {
    expect(RESOURCE_KINDS).toHaveLength(Object.keys(SAMPLES).length);
    for (const spec of RESOURCE_KINDS) {
      expect(spec.label.trim()).not.toBe("");
      expect(spec.targetHint.trim()).not.toBe("");
      expect(isResourceKind(spec.kind)).toBe(true);
      expect(resourceKindLabel(spec.kind)).toBe(spec.label);
      const ref = parseResourceRef(`${spec.kind}:${SAMPLES[spec.kind]}`);
      expect(ref).toEqual({ kind: spec.kind, target: SAMPLES[spec.kind] });
      expect(formatResourceRef(ref!)).toBe(`${spec.kind}:${SAMPLES[spec.kind]}`);
    }
  });

  it("splits only on the first colon, so targets keep their own colons and slashes", () => {
    expect(parseResourceRef("url:https://example.com/a:b?c=d")).toEqual({
      kind: "url",
      target: "https://example.com/a:b?c=d",
    });
    expect(parseResourceRef("extension:mcp:notion")).toEqual({ kind: "extension", target: "mcp:notion" });
    expect(parseResourceRef("model:anthropic/claude-sonnet-5")).toEqual({
      kind: "model",
      target: "anthropic/claude-sonnet-5",
    });
  });

  it("trims the outside but keeps spaces a target really has", () => {
    expect(parseResourceRef("  file: ~/My Documents/a b.md  ")).toEqual({
      kind: "file",
      target: "~/My Documents/a b.md",
    });
  });

  it("refuses what is not a defined reference", () => {
    expect(parseResourceRef("")).toBeNull();
    expect(parseResourceRef("goal")).toBeNull();
    expect(parseResourceRef("goal:")).toBeNull();
    expect(parseResourceRef(":goal-1")).toBeNull();
    expect(parseResourceRef("tag:urgent")).toBeNull();
    expect(parseResourceRef("unknown:thing")).toBeNull();
    // Not resource kinds: `{{agent}}` is display sugar; subscriptions have no domain yet.
    expect(parseResourceRef("agent:main")).toBeNull();
    expect(parseResourceRef("subscription:pro")).toBeNull();
    expect(parseResourceRef(" goal : goal-1 ")).toEqual({ kind: "goal", target: "goal-1" });
  });

  it("compares by kind and target, not by how they were spelled", () => {
    expect(sameResourceRef({ kind: "goal", target: "g1" }, { kind: "goal", target: "g1" })).toBe(true);
    expect(sameResourceRef({ kind: "goal", target: "g1" }, { kind: "rhythm", target: "g1" })).toBe(false);
  });

  it("builds the one text spelling instead of concatenating it", () => {
    expect(resourceRefText("goal", "goal-8f1c")).toBe("goal:goal-8f1c");
    expect(resourceRefText("extension", "mcp:notion")).toBe("extension:mcp:notion");
    expect(resourceRefText("url", "https://example.com/a:b")).toBe("url:https://example.com/a:b");
  });

  it("finds {{kind:target}} tokens, keeps only defined kinds, and does not duplicate", () => {
    const text =
      "看看 {{goal:goal-1}} 和 {{thread:thread-2}}；再 {{goal:goal-1}}；{{unknown:x}}；{{agent}}；{{url:https://a.test/x:y}}";
    expect(findResourceRefs(text)).toEqual([
      { kind: "goal", target: "goal-1" },
      { kind: "thread", target: "thread-2" },
      { kind: "url", target: "https://a.test/x:y" },
    ]);
  });

  it("replaces only tokens the caller can explain", () => {
    const text = "先看 {{goal:goal-1}}，再看 {{unknown:x}}。";
    expect(
      replaceResourceRefs(text, (ref, raw) =>
        ref.kind === "goal" ? `[${formatResourceRef(ref)}｜目标一]` : raw,
      ),
    ).toBe("先看 [goal:goal-1｜目标一]，再看 {{unknown:x}}。");
  });
});
