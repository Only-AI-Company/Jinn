/**
 * The repairs a browser action gets before its failure is the model's problem.
 *
 * A click that named an element the page has since re-rendered is not a mistake the model made: the
 * reference it was given went stale between the read and the act. Two elements sharing a name, a
 * selector a framework renamed, an icon-only button whose label is "⋯" today and "More" tomorrow —
 * all of them are ordinary web behaviour, and none of them means anything about the site.
 *
 * So the three kinds the web produces constantly are handled here, once: read the page again, find
 * the element the model described, and do the act again with the fresh reference. Anything else is
 * returned as it is. Nothing in this file knows a site: it reads roles, names and references, which
 * every page has.
 */

export type ActionFailureKind = "stale" | "ambiguous" | "not-found" | "not-interactable";

/** Which ordinary failure a Playwright reply describes, if any. */
export function classifyActionFailure(text: string): ActionFailureKind | null {
  if (/\bRef \S+ not found in the current page snapshot/iu.test(text)) return "stale";
  if (/waiting for locator\('aria-ref=/iu.test(text)) return "stale";
  if (/strict mode violation: .*resolved to \d+ elements/iu.test(text)) return "ambiguous";
  if (/(?:does not match any elements|No element found|no elements found)/iu.test(text)) return "not-found";
  if (/(?:intercepts pointer events|element is not (?:visible|enabled|stable)|not visible)/iu.test(text)) {
    return "not-interactable";
  }
  return null;
}

/** The argument that names the element to act on, per tool. A drag names two. */
export function targetArgumentsOf(toolName: string, args: Readonly<Record<string, unknown>>): string[] {
  const short = toolName.replace(/^mcp__browser__/u, "");
  switch (short) {
    case "browser_drag":
      return ["startTarget", "endTarget"];
    case "browser_click":
    case "browser_type":
    case "browser_select_option":
    case "browser_hover":
    case "browser_drop":
      return ["target"];
    case "browser_fill_form":
      return [];
    default:
      return [];
  }
}

/** A name made comparable: whitespace and an ellipsis a control may or may not show are not the name. */
export function normalizedName(name: string): string {
  const folded = name.replace(/[\s\u00a0]+/gu, "").toLowerCase();
  // A trailing ellipsis is decoration ("More…"); on a control that is *only* an ellipsis it is the name.
  const stripped = folded.replace(/[…⋯]+$/u, "");
  return stripped === "" ? folded : stripped;
}

/** The names an icon-only menu button goes by, whichever of them the page happens to print. */
const ICON_NAMES = ["more", "actions", "menu", "⋯", "…", "更多", "操作", "菜单"];

interface SnapshotElement {
  readonly role: string;
  readonly name: string;
  readonly ref: string;
}

/** The elements a page snapshot lists, in the order they appear. */
export function parseSnapshotElements(text: string): SnapshotElement[] {
  const elements: SnapshotElement[] = [];
  for (const line of text.split("\n")) {
    const match = /^\s*-\s+([a-z]+)(?:\s+"([^"]*)")?.*?\[ref=([a-z0-9]+)\]/iu.exec(line);
    if (match?.[1] && match[3]) elements.push({ role: match[1], name: match[2] ?? "", ref: match[3] });
  }
  return elements;
}

/**
 * The reference to act on, given the name the model described. Exact name first; then a name that
 * contains it; then — only for a description that is empty or itself an icon word — a control
 * whose name is one of the words an icon-only menu goes by. Never guess among multiple matches.
 */
export function resolveTargetRef(text: string, described: string | undefined): string | null {
  const elements = parseSnapshotElements(text);
  if (elements.length === 0) return null;
  const wanted = normalizedName(described ?? "");
  if (wanted) {
    const exact = elements.filter((element) => normalizedName(element.name) === wanted);
    if (exact.length > 0) return exact.length === 1 ? exact[0]!.ref : null;
    const contains = elements.filter((element) => normalizedName(element.name).includes(wanted));
    if (contains.length > 0) return contains.length === 1 ? contains[0]!.ref : null;
  }
  if (!wanted || ICON_NAMES.includes(wanted)) {
    const icons = elements.filter((element) => ICON_NAMES.includes(normalizedName(element.name)));
    if (icons.length === 1) return icons[0]!.ref;
  }
  return null;
}

/** What one repair would do: read the page again, then act on the reference it found. */
export interface RepairPlan {
  readonly kind: ActionFailureKind;
  readonly ref: string;
}

/**
 * The repair for a failed action, from the page as it is now. Null when the described element cannot
 * be found on the fresh page — then the failure stands and the model is told what the page holds.
 */
export function planActionRepair(
  toolName: string,
  args: Readonly<Record<string, unknown>>,
  freshSnapshot: string,
): RepairPlan | null {
  if (targetArgumentsOf(toolName, args).length !== 1) return null;
  const described = typeof args.element === "string" ? args.element : undefined;
  const ref = resolveTargetRef(freshSnapshot, described);
  return ref ? { kind: "stale", ref } : null;
}

/** The arguments for the retry: the same call, on the reference the fresh page gave. */
export function withRepairedTarget(
  toolName: string,
  args: Readonly<Record<string, unknown>>,
  ref: string,
): Record<string, unknown> | null {
  const targets = targetArgumentsOf(toolName, args);
  if (targets.length !== 1) return null;
  const next: Record<string, unknown> = { ...args };
  next.target = ref;
  return next;
}

/** What the reply says when an action was done a second time on the fresh page. */
export function repairedNote(kind: ActionFailureKind): string {
  const why =
    kind === "ambiguous"
      ? "页面上有多个同名元素"
      : kind === "not-interactable"
        ? "那个元素当时不可点"
        : "页面已重绘，原来的元素引用失效";
  return `（${why}：已重新读取页面，按你描述的元素重做了一次）`;
}

/** What the reply says when the retry did not work either. */
export function repairFailedNote(kind: ActionFailureKind, retried = true): string {
  const why = kind === "ambiguous" ? "页面上有多个同名元素" : "原来的元素引用失效";
  return retried
    ? `（${why}：已重新读取页面并重试一次，仍未成功；请重新查看页面并选择）`
    : `（${why}：无法唯一确认目标，未重试；请重新查看页面并选择）`;
}
