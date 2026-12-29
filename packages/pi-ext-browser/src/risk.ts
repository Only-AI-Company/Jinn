import {
  ASKED_BY_THE_PERSON,
  ASKED_PAGE_UNKNOWN,
  ASKED_RULES_UNREADABLE,
  BROWSER_INTENT_LABEL,
  browserIntentOf,
  browserStepSubject,
  browserToolShortName,
  isAskedBrowserIntent,
  CHECKPOINT_INTENTS,
  MANDATE_INTENTS,
  needsBrowserIntent,
  SENSITIVE_SITE_LABEL,
  sensitiveSiteKindOf,
  siteOfUrl,
  WATCHED_SITE_ASKED,
  type BrowserIntent,
  type BrowserStepFacts,
  type ToolRiskClassification,
} from "../../host-sdk/src/index";

/**
 * Whether a call to the browser is one the person must be asked about.
 *
 * The boss says what the call is going to do (`intent`, see `browserIntent.ts` in the host SDK);
 * this reads that and nothing else. Until 2026-12-08 it read the page instead — an address with
 * "mail" in it, a button with "send" on it, a script with `fetch` and `POST` — which held a search
 * of the boss's own page for approval and let a delete through whenever the button was named
 * differently. Three calls take no intent, because what they are does not depend on what the boss
 * meant: handing a page a file (two tools), and answering a page's own question with "yes". They are
 * asked about on their own.
 *
 * Kept free of Electron and of the tool layer so the decision can be tested on its own.
 */

/** What the host knows that the call itself does not: where the boss is, and what the person said. */
export interface BrowserRiskContext {
  readonly page: { readonly url: string; readonly title: string; readonly profileId?: string };
  /** True when the person said to always be asked about a step like this one. */
  readonly alwaysAskMatches: (facts: BrowserStepFacts) => Promise<boolean>;
  /**
   * True when the active page could not be read. The site is then unknown, not empty: a step that
   * changes something is asked about instead of being taken for an ordinary page.
   */
  readonly pageUnknown?: boolean;
}

const SAFE: ToolRiskClassification = { irreversibleOutward: false };

/** What a kind of action is called on the card: the intents, and the two calls that take none. */
const KIND_LABEL: Readonly<Record<string, string>> = {
  ...BROWSER_INTENT_LABEL,
  upload: "上传文件",
  dialog: "确认页面的提问",
};

/** Asked about, with what the person reads on the card: the kind of action, and on what. */
function asked(
  category: string,
  what: string,
  site: string,
  extra: { readonly alwaysAsk?: boolean; readonly grant?: boolean; readonly mandate?: boolean; readonly profile?: string } = {},
): ToolRiskClassification {
  // Checkpoints are never offered as "the same may go unasked for this run"; money, deletion,
  // public publishing and sharing stay their own decision every time.
  const checkpoint = CHECKPOINT_INTENTS.includes(category as BrowserIntent);
  // Not offered when the person said to always be asked: that is the one thing they asked for.
  const grantSite = extra.grant === false || extra.alwaysAsk || checkpoint ? undefined : site;
  // What a task may be delegated for: sending and logging in, and (by nature) handing over a file.
  const mandatable = !extra.alwaysAsk && site !== "" && (extra.mandate ?? MANDATE_INTENTS.includes(category as BrowserIntent));
  const profile = extra.profile ?? "";
  return {
    irreversibleOutward: true,
    category,
    labelHint: KIND_LABEL[category] ?? "需要你确认",
    targetLabel: site ? `${site} · ${what}` : what,
    ...(site ? { actionSite: site } : {}),
    ...(site && profile ? { actionProfile: profile } : {}),
    ...(grantSite ? { grantSite } : {}),
    ...(grantSite && profile ? { grantProfile: profile } : {}),
    ...(mandatable ? { mandateSite: site, mandateCategory: category, ...(profile ? { mandateProfile: profile } : {}) } : {}),
    ...(extra.alwaysAsk ? { alwaysAsk: true } : {}),
  };
}

const uploadedPaths = (input: Readonly<Record<string, unknown>>): readonly string[] =>
  Array.isArray(input.paths) ? input.paths.filter((path): path is string => typeof path === "string" && path.trim() !== "") : [];

function isRecord(value: unknown): value is Readonly<Record<string, unknown>> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** What is handed to the page, in the order the call names it: files by their full path, data by its type. */
function handedOver(input: Readonly<Record<string, unknown>>): string | null {
  const paths = uploadedPaths(input);
  const types = isRecord(input.data) ? Object.keys(input.data).filter((type) => type.trim() !== "") : [];
  const parts = [...paths, ...types.map((type) => `数据（${type}）`)];
  return parts.length > 0 ? parts.join("、") : null;
}

export async function classifyPlaywrightMcpTool(
  toolName: string,
  input: Readonly<Record<string, unknown>>,
  ctx: BrowserRiskContext,
): Promise<ToolRiskClassification> {
  const short = browserToolShortName(toolName) ?? toolName;
  // A navigation is judged by where it is going, not by where the page was.
  const site = short === "browser_navigate" && typeof input.url === "string" ? siteOfUrl(input.url) : siteOfUrl(ctx.page.url);
  const subject = browserStepSubject(toolName, input);
  const profile = ctx.page.profileId ?? "";
  // The person's word is read for anything that can change something, a navigation included. A
  // lookup that fails is not the same as "no rule": the person may have asked to be told, and a
  // failure must not take that away. It is read as the strictest answer, and never offered back as
  // a site grant for the rest of the run.
  let alwaysAsk = false;
  let ruleUnknown = false;
  if (needsBrowserIntent(toolName) || short === "browser_navigate") {
    try {
      alwaysAsk = await ctx.alwaysAskMatches({ site, tool: short, subject: subject.control });
    } catch {
      ruleUnknown = true;
    }
  }
  const guarded = alwaysAsk || ruleUnknown;
  const guardedCard = (): ToolRiskClassification => ({
    irreversibleOutward: true,
    alwaysAsk: true,
    labelHint: ruleUnknown ? ASKED_RULES_UNREADABLE : ASKED_BY_THE_PERSON,
    targetLabel: site ? `${site} · ${subject.what}` : subject.what,
    ...(site ? { actionSite: site } : {}),
    ...(site && profile ? { actionProfile: profile } : {}),
  });

  // The full path, not just the name: what leaves the machine is the person's to see. A call that
  // only closes the file picker hands nothing over.
  if (short === "browser_file_upload" || short === "browser_drop") {
    const handed = handedOver(input);
    return handed === null ? SAFE : asked("upload", `交给页面（${handed}）`, site, { grant: false, mandate: true, profile });
  }
  // A page asking "Delete this?" is the page saying the step matters; what it is, only the boss knows.
  if (short === "browser_handle_dialog") {
    if (input.accept !== true) return SAFE;
    const prompt = typeof input.promptText === "string" && input.promptText.trim() ? `：「${input.promptText.trim().slice(0, 60)}」` : "";
    return asked("dialog", `确认页面的提问${prompt}`, site, { grant: false, profile });
  }
  const intent = browserIntentOf(input);
  // F-23（S4）裁定：无 intent 的调用保持 SAFE 交还宿主——宿主 redlines 的 needsBrowserIntent 门
  // 是设计内的拦截点（"不猜测"契约有测试锁定）；包内不做防御性 alwaysAsk，因为那会把宿主的
  // 交还握手变成双重询问。第三方宿主跳过宿主安全层属于契约外部署，由 BROWSER_INTENT_NOTE 的
  // 拦截点声明覆盖（本次已把该声明写进 note）。
  // Money and legal sites keep a declaration-free backstop: a transfer or filing mislabelled as an
  // edit must not pass. Email and social are context, not a veto — ordinary work proceeds there and
  // the model judges new recipients, bulk and sensitive data.
  const watch = sensitiveSiteKindOf(site);
  // What the step is as an action, read the same for every tool.
  const step = (): ToolRiskClassification => {
    if (intent === null) {
      if (!guarded) return SAFE;
      return guardedCard();
    }
    if (watch === "finance" || watch === "government") {
      return {
        irreversibleOutward: true,
        alwaysAsk: true,
        // The kind of action stays although the card speaks of the site: a rule of the person's
        // forbids a kind, and nothing is asked about a step that is already refused.
        category: intent,
        labelHint: `${WATCHED_SITE_ASKED}${SENSITIVE_SITE_LABEL[watch]}`,
        targetLabel: site ? `${site} · ${subject.what}` : subject.what,
        ...(site ? { actionSite: site } : {}),
        ...(site && profile ? { actionProfile: profile } : {}),
      };
    }
    // A call whose own arguments say it submits is a send, whatever else it calls itself.
    const declared = committedIntent(intent, short, input);
    if (isAskedBrowserIntent(declared)) return asked(declared, subject.what, site, guarded ? { alwaysAsk: true, profile } : { profile });
    if (guarded) return guardedCard();
    // The page could not be read: the site is unknown, so a step that changes something is not known
    // to be ordinary, and is asked about. A navigation names its own target and is unaffected.
    if (ctx.pageUnknown === true && short !== "browser_navigate") return unknownPageCard(site, subject.what);
    return SAFE;
  };
  const action = step();
  if (short !== "browser_evaluate") return action;
  // A page script runs as the page and can send as the page, so what it calls itself settles nothing:
  // every script is the `scripts` capability, asked for on its own and grantable for one run. Finance
  // and government sites are asked every time, and so is a page that could not be read — what a
  // grant allows is "on this site", and that site is not known.
  const pageUnknown = ctx.pageUnknown === true;
  const scriptLabel = pageUnknown ? ASKED_PAGE_UNKNOWN : "运行页面脚本";
  const script = {
    capability: "scripts",
    capabilitySite: site,
    ...(profile ? { capabilityProfile: profile } : {}),
    capabilityLabel: scriptLabel,
    ...(site ? { actionSite: site } : {}),
    ...(site && profile ? { actionProfile: profile } : {}),
  };
  if (action.category === undefined) {
    // No outward action is named: the script is the capability alone.
    return {
      irreversibleOutward: true,
      ...(action.alwaysAsk === true ? { alwaysAsk: true } : {}),
      ...script,
      labelHint: scriptLabel,
      targetLabel: site ? `${site} · ${subject.what}` : subject.what,
    };
  }
  // The script says what it will do — buy, delete, publish, send — and both permissions must hold:
  // the host asks for the script on its own and then decides the action, and whichever is refused
  // stops the call. An allowance for scripts covers none of the action. Until 2026-12-14 the action
  // let the script through unasked when only the capability was looked at, and the other way round.
  return { ...action, ...script };
}

const SUBMIT_SHORTCUT_KEY_RE = /^(?:(?:control|ctrl|meta|cmd)\+(?:enter|return|numpadenter)|(?:enter|return|numpadenter)\+(?:control|ctrl|meta|cmd))$/iu;

/**
 * A call whose own arguments say it submits (typing with `submit: true` or pressing Ctrl/Cmd+Enter)
 * is a send, whatever else it calls itself. A kind the person is already asked about is left as said.
 */
function committedIntent(intent: BrowserIntent, short: string, input: Readonly<Record<string, unknown>>): BrowserIntent {
  if (isAskedBrowserIntent(intent)) return intent;
  if (short === "browser_type" && input.submit === true) return "send";
  if (short === "browser_press_key" && typeof input.key === "string" && SUBMIT_SHORTCUT_KEY_RE.test(input.key.trim())) {
    return "send";
  }
  return intent;
}

/** A step whose site could not be read: asked about, and never covered by a site grant. */
function unknownPageCard(site: string, what: string): ToolRiskClassification {
  return {
    irreversibleOutward: true,
    alwaysAsk: true,
    labelHint: ASKED_PAGE_UNKNOWN,
    targetLabel: site ? `${site} · ${what}` : what,
    ...(site ? { actionSite: site } : {}),
  };
}
