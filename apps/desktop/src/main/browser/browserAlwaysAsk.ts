import { alwaysAskRuleKey, matchingAlwaysAskRule, type BrowserAlwaysAskRule, type BrowserStepFacts } from "@jinn/host-sdk";
import { modifyJsonFileSync, readJsonFileSyncOrDefault } from "../storage/atomicJsonStore";

/** A rule as a file or a caller may hand it over: a site, one of the browser tools, and optionally a control. */
function parseRule(value: unknown): BrowserAlwaysAskRule | null {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return null;
  const { site, tool, subject } = value as Record<string, unknown>;
  if (typeof site !== "string" || site.trim() === "") return null;
  // Playwright's own name for a tool, never Pi's prefix and never anything else that calls itself a tool.
  if (typeof tool !== "string" || !/^browser_[a-z0-9_]+$/u.test(tool)) return null;
  if (subject !== undefined && (typeof subject !== "string" || subject.trim() === "")) return null;
  return { site, tool, ...(subject === undefined ? {} : { subject }) };
}

/** What the file holds. Anything else in it — hand-edited, from another version — is left out. */
function parseRules(value: unknown): readonly BrowserAlwaysAskRule[] {
  const rules = typeof value === "object" && value !== null ? (value as { rules?: unknown }).rules : undefined;
  return Array.isArray(rules) ? rules.flatMap((rule) => parseRule(rule) ?? []) : [];
}

/**
 * The browser steps the person said to always be asked about, whatever the boss calls them.
 *
 * Empty until the person adds one, from a step in the conversation ("以后这类都问我"). It is the
 * other half of approval: the boss says what a call is going to do, and a call described as an
 * ordinary one is still stopped here if the person said so.
 */
export class BrowserAlwaysAskStore {
  private rules: readonly BrowserAlwaysAskRule[] | null = null;

  constructor(private readonly filePath: string) {}

  private load(): readonly BrowserAlwaysAskRule[] {
    if (this.rules === null) {
      const stored = readJsonFileSyncOrDefault<unknown>(this.filePath, null);
      this.rules = stored === null ? [] : parseRules(stored);
    }
    return this.rules;
  }

  list(): readonly BrowserAlwaysAskRule[] {
    return [...this.load()];
  }

  /** The rule that covers a step, or null when the person said nothing about it. */
  ruleFor(facts: BrowserStepFacts): BrowserAlwaysAskRule | null {
    return matchingAlwaysAskRule(this.load(), facts);
  }

  /** Throws for what is not a rule; a caller's mistakes are not kept. */
  add(rule: BrowserAlwaysAskRule): readonly BrowserAlwaysAskRule[] {
    const parsed = parseRule(rule);
    if (parsed === null) throw new Error("这不是一条可以保存的规则：需要一个网站和一个浏览器操作。");
    return this.write((rules) => (rules.some((existing) => alwaysAskRuleKey(existing) === alwaysAskRuleKey(parsed)) ? rules : [...rules, parsed]));
  }

  remove(rule: BrowserAlwaysAskRule): readonly BrowserAlwaysAskRule[] {
    return this.write((rules) => rules.filter((existing) => alwaysAskRuleKey(existing) !== alwaysAskRuleKey(rule)));
  }

  private write(change: (rules: readonly BrowserAlwaysAskRule[]) => readonly BrowserAlwaysAskRule[]): readonly BrowserAlwaysAskRule[] {
    modifyJsonFileSync(this.filePath, (current) => ({ schemaVersion: 1, rules: change(parseRules(current)) }));
    this.rules = null;
    return this.list();
  }
}
