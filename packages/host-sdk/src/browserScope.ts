import { BROWSER_INTENT_LABEL, BROWSER_INTENTS, isAskedBrowserIntent, siteOfUrl, type BrowserIntent } from "./browserIntent";
import { endedSentence } from "./text";

/**
 * "全权交给你": what the boss asks for when the person says a site is theirs to handle, and what
 * it is told afterwards. One request, one card; the host keeps what was allowed (`browserScope.ts`)
 * and only hands back the decision.
 */
/** The kinds a scope can cover: the ones a person is asked about. Reading and editing never are. */
export const SCOPABLE_INTENTS: readonly BrowserIntent[] = BROWSER_INTENTS.filter(isAskedBrowserIntent);

/** The kinds a task mandate may cover; uploads ride with them by nature, not by intent. */
export const MANDATE_INTENTS: readonly BrowserIntent[] = ["send", "authorize"];

/** The kinds a task mandate never covers: money, deletion, public publishing, sharing. */
export const CHECKPOINT_INTENTS: readonly BrowserIntent[] = ["purchase", "delete", "publish", "share"];

/**
 * What the boss asks when the person says a site is theirs to handle ("全权交给你", "不用每步问我"):
 * to do some kinds of action on one site without confirming each. One card, one decision. It never
 * covers a step the person said to always be asked about — that word stands over this one.
 */
export interface BrowserScopeRequest {
  /** The sites as the host names them: `notion.so`. Finance and government sites are filtered by the host. */
  readonly sites: readonly string[];
  readonly categories: readonly BrowserIntent[];
  /** What the person said that makes the boss ask, or why it is asking. */
  readonly reason: string;
  /** `task` asks for the whole task; `run` (the default) only for this run. */
  readonly duration?: "run" | "task";
  /** The high-privilege page-script capability; granted per run, never inside a task mandate. */
  readonly scripts?: boolean;
  /** Whether to also allow handing local files to the page inside a task mandate; never granted silently. */
  readonly upload?: boolean;
  /** Shown to the model and the person; the host does not parse it. */
  readonly goal?: string;
  /** Shown to the model and the person; the host does not parse it. */
  readonly constraints?: string;
}

/** What the person said, for the boss to act on. */
export interface BrowserScopeDecision {
  /** Host-resolved lifetime; a request for a task without a durable Task lasts only this run. */
  readonly effectiveDuration?: "run" | "task";
  /** Allowed within the effective scope. Includes what was allowed before. */
  readonly granted: readonly BrowserIntent[];
  /** Not allowed: the person said no, or nobody decided in time. Each of these is still asked about. */
  readonly refused: readonly BrowserIntent[];
  /** Sites the host refused outright, for example a bank or a government portal. */
  readonly refusedSites?: readonly string[];
  /** Whether the page-script capability was granted; it is never part of a task mandate. */
  readonly scriptsGranted?: boolean;
  /** Whether handing local files to the page was explicitly granted for this task mandate. */
  readonly uploadGranted?: boolean;
  /** The person's words when they turned it down. */
  readonly note: string | null;
  /**
   * Nobody answered: the run was unattended, the card expired, or the app held the request back.
   * The `refused` kinds were not refused, `note` is not the person's word, and the boss is told so.
   */
  readonly undecided?: true;
  /**
   * Nobody was watching the run, so the request was handed back instead of asked: what it asked
   * for waits for the person, as a step does. Said apart from `undecided`, which a card nobody
   * pressed and a request the app held back are too — those wait for no one, and are not counted
   * as a step that does. Until 2026-12-14 all three came back as the one flag, and a request handed
   * back by an unattended run ended as a call that went well.
   */
  readonly parked?: true;
  /**
   * Why the app held the request, in its own words — a lock the person can undo — for the boss to
   * pass on. Said only where the person can do something about it.
   */
  readonly appNote?: string;
}

/** The tool the boss calls to ask. The approval is shown under this name. */
export const BROWSER_SCOPE_TOOL = "browser_request_scope";

const SCOPE_REASON_MAX_CHARS = 300;
const SCOPE_TEXT_MAX_CHARS = 500;

/** A site as the host names it, or null when it is not a host name at all. */
function scopeSite(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const named = raw.trim();
  const site = named.includes("://") ? siteOfUrl(named) : named.replace(/^www\./u, "").toLowerCase();
  return site && /^[a-z0-9.-]+$/u.test(site) ? site : null;
}

function scopeText(raw: unknown): string {
  return typeof raw === "string" ? raw.trim().slice(0, SCOPE_TEXT_MAX_CHARS) : "";
}

/**
 * The request as the boss made it, or null when there is nothing to ask: no site, or no kind that a
 * person is asked about. A site may come as a page's address; `site` is accepted for older callers.
 */
export function scopeRequestOf(input: Readonly<Record<string, unknown>>): BrowserScopeRequest | null {
  const rawSites =
    Array.isArray(input.sites) && input.sites.length > 0
      ? input.sites
      : typeof input.site === "string"
        ? [input.site]
        : [];
  const sites = [...new Set(rawSites.flatMap((value) => scopeSite(value) ?? []))];
  if (sites.length === 0) return null;
  const categories = Array.isArray(input.categories)
    ? input.categories.filter((category): category is BrowserIntent => (SCOPABLE_INTENTS as readonly string[]).includes(category as string))
    : [];
  const upload = input.upload === true && input.duration === "task";
  if (categories.length === 0 && !upload) return null;
  const reason = typeof input.reason === "string" ? input.reason.trim().slice(0, SCOPE_REASON_MAX_CHARS) : "";
  const goal = scopeText(input.goal);
  const constraints = scopeText(input.constraints);
  const scripts = input.scripts === true;
  return {
    sites,
    categories: [...new Set(categories)],
    reason,
    ...(input.duration === "task" ? { duration: "task" as const } : {}),
    ...(scripts ? { scripts: true } : {}),
    ...(upload ? { upload: true } : {}),
    ...(goal ? { goal } : {}),
    ...(constraints ? { constraints } : {}),
  };
}

/** What the card holds: the sites, the kinds, whether it is the whole task, and what it still asks. */
export function scopeCardPayload(request: BrowserScopeRequest): Record<string, unknown> {
  const wholeTask = request.duration === "task";
  const sites = request.sites.join("、");
  const kinds = request.categories.map((category) => BROWSER_INTENT_LABEL[category]).join("、");
  return {
    scopeCard: true,
    ...(wholeTask ? { duration: "task" as const } : {}),
    sites: request.sites,
    ...(request.scripts ? { scripts: true } : {}),
    ...(wholeTask && request.upload ? { upload: true } : {}),
    categories: request.categories,
    actionKind: wholeTask ? "任务授权" : "一次授权",
    targetLabel: [sites, ...(kinds ? [kinds] : []), ...(wholeTask && request.upload ? ["上传文件"] : []), ...(request.scripts ? ["页面脚本"] : [])].join(" · "),
    ...(request.goal ? { goal: request.goal } : {}),
    ...(request.constraints ? { constraints: request.constraints } : {}),
    ...(request.reason ? { reason: request.reason } : {}),
  };
}

const labels = (kinds: readonly BrowserIntent[]): string => kinds.map((category) => BROWSER_INTENT_LABEL[category]).join("、");

/** Said when a request was not answered: what did not happen, and what the boss does next. */
const NOBODY_ANSWERED =
  "这次授权请求没有人回复，不是用户拒绝了。需要确认的步骤不要做：把要做的那一步（在哪个站点、做什么、为什么）写进最终汇报，或当着用户再问一次，然后继续做其余不需要确认的步骤。";

/** What the boss is told once the person has decided. */
export function scopeOutcomeText(request: BrowserScopeRequest, decision: BrowserScopeDecision): string {
  const lines: string[] = [];
  const where = (decision.effectiveDuration ?? request.duration) === "task" ? "这个任务里" : "本次运行里";
  const sites = request.sites.join("、");
  // No card was shown for a site where every step asks: the kinds stay asked about, each on its own.
  const siteNeverDelegated = request.sites.length > 0 && request.sites.every((site) => decision.refusedSites?.includes(site));
  if (decision.granted.length > 0) {
    lines.push(`用户已同意：在 ${sites} 上，${where}「${labels(decision.granted)}」不再逐次确认。`);
  }
  if (decision.refused.length > 0) {
    const byPolicy = decision.refused.filter((category) => CHECKPOINT_INTENTS.includes(category));
    const byPerson = decision.refused.filter((category) => !CHECKPOINT_INTENTS.includes(category));
    if (byPerson.length > 0) {
      // Nobody answered is not the person's word: until 2026-12-13 a request handed back by an
      // unattended run was reported as "用户的话：<the note written for the model>".
      lines.push(
        siteNeverDelegated
          ? `没有获准：「${labels(byPerson)}」仍然每次先问，每一步单独确认。`
          : decision.undecided === true
            ? `没有获准：「${labels(byPerson)}」仍然每次先问。${NOBODY_ANSWERED}${decision.appNote ? `应用那边的说明：${decision.appNote}` : ""}`
            : `没有获准：「${labels(byPerson)}」仍然每次先问。${decision.note ? `用户的话：${endedSentence(decision.note)}` : "用户没有同意这次授权。"}按用户的意思做：照常逐次确认，或者问用户希望怎样。`,
      );
    }
    if (byPolicy.length > 0) {
      lines.push(`「${labels(byPolicy)}」不会被一次授权或任务授权覆盖：钱、删除、公开发布、分享每次都先问。`);
    }
  }
  if (decision.refusedSites && decision.refusedSites.length > 0) {
    lines.push(`${decision.refusedSites.join("、")} 没有被授权：金融/政务站点每一步都会先问，不能一次全交给助手。`);
  }
  if (request.upload === true) {
    lines.push(
      decision.undecided === true && !siteNeverDelegated
        ? "上传文件：没有获准；这次没有人回复，需要上传文件的步骤同样不要做。"
        : decision.uploadGranted === true
          ? `上传文件：${where}已获准，可向 ${sites} 交付本任务的文件。`
          : "上传文件：没有获准，每次上传前都会先问。",
    );
  }
  if (request.scripts === true) {
    lines.push(
      decision.undecided === true && !siteNeverDelegated
        ? "页面脚本：没有获准；这次没有人回复，要运行脚本的那一步同样不要做。"
        : decision.scriptsGranted === true
          ? "页面脚本：本次对话里已获准；下次对话重新确认。"
          : "页面脚本：没有获准，每次运行前都会先问。",
    );
  }
  if (
    decision.granted.length === 0 &&
    decision.refused.length === 0 &&
    request.scripts !== true &&
    request.upload !== true &&
    (!decision.refusedSites || decision.refusedSites.length === 0)
  ) {
    lines.push(`在 ${sites} 上没有需要授权的类别。`);
  }
  lines.push("用户列进「总是先问我的操作」的步骤不在授权范围内，仍然会先问。");
  return lines.join("\n");
}
