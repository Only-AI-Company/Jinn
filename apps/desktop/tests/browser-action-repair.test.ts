import { describe, expect, it } from "vitest";
import {
  classifyActionFailure,
  parseSnapshotElements,
  planActionRepair,
  repairedNote,
  resolveTargetRef,
  targetArgumentsOf,
  withRepairedTarget,
} from "../src/main/browser/browserActionRepair";

/**
 * The three things the web does on its own: a reference goes stale when the page changes, two elements
 * share a name, an icon-only menu is called something else today than yesterday. None of them is a
 * site's quirk, so none of them is answered with site knowledge — the page is read again and the action
 * is made once more, on what the model described.
 */

const SNAPSHOT = `
- generic [ref=e1]:
  - heading "长页面" [level=1] [ref=e2]
  - main [ref=e4]:
    - link "条目 0：这一条写着一段说明" [ref=e6] [cursor=pointer]:
      - /url: "#item-0"
    - button "归档第 0 条" [ref=e7]
    - textbox "备注 0" [ref=e8]:
      - /placeholder: 备注
    - button "⋯" [ref=e20] [cursor=pointer]:
      - img
    - button "归档第 1 条" [ref=e27]
`;

describe("What the web does on its own", () => {
  it("is told apart from what the model got wrong", () => {
    expect(classifyActionFailure('### Error\nError: Ref f2e26 not found in the current page snapshot. Try capturing new snapshot.')).toBe("stale");
    expect(
      classifyActionFailure("### Error\nTimeoutError: Call log: - waiting for locator('aria-ref=f7e77') - locator resolved to <div>"),
    ).toBe("stale");
    expect(
      classifyActionFailure(
        '### Error\nError: strict mode violation: locator(\'[contenteditable="true"]\') resolved to 2 elements',
      ),
    ).toBe("ambiguous");
    expect(classifyActionFailure('### Error\nError: "div[contenteditable=\\"true\\"]:last-of-type" does not match any elements.')).toBe("not-found");
    expect(classifyActionFailure("### Error\nTimeoutError: element is not visible")).toBe("not-interactable");
    // A real failure is not "repaired" into something else.
    expect(classifyActionFailure("### Error\nError: net::ERR_NAME_NOT_RESOLVED at https://example.invalid/")).toBeNull();
  });

  it("reads roles, names and references from a snapshot as Playwright prints them", () => {
    const elements = parseSnapshotElements(SNAPSHOT);
    expect(elements.find((element) => element.name === "归档第 0 条")).toMatchObject({ role: "button", ref: "e7" });
    expect(elements.find((element) => element.role === "textbox")).toMatchObject({ name: "备注 0", ref: "e8" });
  });

  it("finds the element the model described, though the reference it held is gone", () => {
    // The old reference was f2e26; the page now has e7 under the same name.
    expect(resolveTargetRef(SNAPSHOT, "归档第 0 条")).toBe("e7");
    // Whitespace and a trailing ellipsis are not part of a name.
    expect(resolveTargetRef(SNAPSHOT, "归档第   0条 ")).toBe("e7");
    expect(resolveTargetRef(SNAPSHOT, "备注 0")).toBe("e8");
    // A description that names part of the control still lands on it.
    expect(resolveTargetRef(SNAPSHOT, "条目 0")).toBe("e6");
  });

  it("does not guess which same-named control to operate after a page redraw", () => {
    const first = `- button "发送" [ref=e1]\n- button "发送" [ref=e2]`;
    const reordered = `- button "发送" [ref=e2]\n- button "发送" [ref=e1]`;
    for (const snapshot of [first, reordered]) {
      expect(resolveTargetRef(snapshot, "发送")).toBeNull();
      expect(planActionRepair("mcp__browser__browser_click", { element: "发送", target: "gone", intent: "send" }, snapshot)).toBeNull();
    }
    expect(resolveTargetRef(`- button "发送给甲" [ref=e1]\n- button "发送给乙" [ref=e2]`, "发送")).toBeNull();
    expect(resolveTargetRef(`- button "More" [ref=e1]\n- button "⋯" [ref=e2]`, "")).toBeNull();
  });

  it("finds an icon-only menu by the words such menus go by", () => {
    expect(resolveTargetRef(SNAPSHOT, "⋯")).toBe("e20");
    expect(resolveTargetRef(SNAPSHOT, "More")).toBe("e20");
    expect(resolveTargetRef(SNAPSHOT, "")).toBe("e20");
  });

  it("plans the retry for the tools that act on an element, and for a drag by the end that failed", () => {
    const args = { element: "归档第 0 条", target: "f2e26", intent: "edit" };
    expect(planActionRepair("mcp__browser__browser_click", args, SNAPSHOT)).toEqual({ kind: "stale", ref: "e7" });
    expect(withRepairedTarget("mcp__browser__browser_click", args, "e7")).toEqual({
      element: "归档第 0 条",
      target: "e7",
      intent: "edit",
    });
    // A drag has two ends; which one failed is not known from the page alone, so it is left to the model.
    const drag = { startElement: "条目 0", startTarget: "e6", endTarget: "gone", intent: "edit" };
    expect(planActionRepair("mcp__browser__browser_drag", drag, SNAPSHOT)).toBeNull();
    expect(withRepairedTarget("mcp__browser__browser_drag", drag, "e6")).toBeNull();
    expect(targetArgumentsOf("mcp__browser__browser_drag", drag)).toEqual(["startTarget", "endTarget"]);
    // A tool that acts on nothing named has nothing to repair.
    expect(planActionRepair("mcp__browser__browser_navigate", { url: "https://x" }, SNAPSHOT)).toBeNull();
    expect(withRepairedTarget("mcp__browser__browser_press_key", { key: "Enter" }, "e7")).toBeNull();
    // The element is not on the page at all: the failure stands, with what was tried said out loud.
    expect(planActionRepair("mcp__browser__browser_click", { element: "移到回收站", target: "e1" }, SNAPSHOT)).toBeNull();
  });

  it("says what it did, in the reply the model reads", () => {
    expect(repairedNote("stale")).toContain("页面已重绘");
    expect(repairedNote("stale")).toContain("重做了一次");
    expect(repairedNote("ambiguous")).toContain("多个同名元素");
  });
});
