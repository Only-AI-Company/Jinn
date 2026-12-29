import { create } from "zustand";
import { alwaysAskRuleMatches, type BrowserAlwaysAskRule, type BrowserStepFacts } from "@shared/hostBridge";
import { getJinnApi } from "@/lib/bridge";

/**
 * The browser steps the person said to always be asked about.
 *
 * Kept apart from the app store: it is one small list with its own life — read where a step is shown
 * and in Settings, changed from either — and nothing else in the app depends on it.
 */
interface BrowserAlwaysAskState {
  readonly rules: readonly BrowserAlwaysAskRule[];
  /** Read from the main process at least once. */
  readonly loaded: boolean;
  /** The rule that covers a step, or null: what decides whether a step's row offers to add one or take it back. */
  covering(facts: BrowserStepFacts): BrowserAlwaysAskRule | null;
  load(): Promise<void>;
  add(rule: BrowserAlwaysAskRule): Promise<BrowserAlwaysAskRule>;
  remove(rule: BrowserAlwaysAskRule): Promise<void>;
}

let loading: Promise<void> | null = null;

export const useBrowserAlwaysAskStore = create<BrowserAlwaysAskState>((set, get) => ({
  rules: [],
  loaded: false,
  covering: (facts) => get().rules.find((rule) => alwaysAskRuleMatches(rule, facts)) ?? null,
  load: async () => {
    if (get().loaded || loading) return loading ?? Promise.resolve();
    loading = (async () => {
      try {
        set({ rules: await getJinnApi()!.browser.listAlwaysAskRules(), loaded: true });
      } finally {
        loading = null;
      }
    })();
    return loading;
  },
  add: async (rule) => {
    // The list comes back as the main process kept it: trimmed to one entry, in its own words.
    const rules = await getJinnApi()!.browser.addAlwaysAskRule(rule);
    set({ rules, loaded: true });
    return rules.find((kept) => alwaysAskRuleMatches(kept, { site: rule.site, tool: rule.tool, ...(rule.subject ? { subject: rule.subject } : {}) })) ?? rules.at(-1) ?? rule;
  },
  remove: async (rule) => {
    set({ rules: await getJinnApi()!.browser.removeAlwaysAskRule(rule), loaded: true });
  },
}));
