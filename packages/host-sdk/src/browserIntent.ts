/**
 * What a call to the built-in browser is going to do, as the boss declares it.
 *
 * Whether a person had to be asked used to be read off the page: an address with "mail" in it, a
 * button with "send" on it, a script with `fetch` and `POST`. That held a search of the boss's own
 * page for approval, and let a delete through whenever the button was called something else. Nobody
 * can tell what a click does from its name; the one who knows is the one who chose the click. So
 * every call that can change something says which kind of thing it is, and the person is asked
 * about the kinds that leave the machine or cannot be taken back.
 *
 * The person's word is the other half. A step they said to always be asked about is asked about,
 * whatever the boss calls it (`BrowserAlwaysAskRule`).
 */

export type BrowserIntent = "read" | "edit" | "send" | "publish" | "purchase" | "delete" | "share" | "authorize";

export const BROWSER_INTENTS: readonly BrowserIntent[] = [
  "read",
  "edit",
  "send",
  "publish",
  "purchase",
  "delete",
  "share",
  "authorize",
];

/** What each one means, as the boss reads it in every tool it belongs to. */
export const BROWSER_INTENT_GUIDE: Readonly<Record<BrowserIntent, string>> = {
  read: "只看，不改动任何东西：选中一段、展开菜单、把焦点移过去。",
  edit: "改动页面里的内容或状态，只对自己这边生效：写文档、填表单、勾选、拖动卡片、在输入框里打字。",
  send: "发出去给别人看到：消息、评论、邮件、提交申请。",
  publish: "公开或上线：发布页面、发帖、部署。",
  purchase: "花钱或作出承诺：支付、下单、订阅、签署、接受有约束力的条款。",
  delete: "删掉或销毁，找不回来：删除页面、清空、移除成员、注销。",
  share: "把访问权或数据交给别人：邀请、分享、导出、授权第三方应用、上传附件。",
  authorize: "登录或签入：用已有账号进入站点。不包含第三方授权、签署或同意协议。",
};

/** Its name on an approval card. */
/**
 * What a card calls a step it asks about for a reason of its own, not for what the step is: the
 * person's own rule, a rule store that could not be read, a page that could not be read. Each is a
 * sentence already — a card shows it as it is, where an action is named "将…".
 */
export const ASKED_BY_THE_PERSON = "你要求先问的操作";
export const ASKED_RULES_UNREADABLE = "规则暂时无法读取，已改为先问";
export const ASKED_PAGE_UNKNOWN = "无法确认当前页面，已改为先问";
/** Before the name of the kind of site watched this way (a bank, a payment service, a government office). */
export const WATCHED_SITE_ASKED = "值守：";

/** Whether a label says why a step is asked about, rather than what the step is. */
export function isAskReasonLabel(label: string): boolean {
  // A watched site's label is a reason too: until 2026-12-14 it alone was read as a doing — "将值守：银行或支付".
  return label === ASKED_BY_THE_PERSON || label === ASKED_RULES_UNREADABLE || label === ASKED_PAGE_UNKNOWN || label.startsWith(WATCHED_SITE_ASKED);
}

export const BROWSER_INTENT_LABEL: Readonly<Record<BrowserIntent, string>> = {
  read: "读取",
  edit: "编辑",
  send: "发送",
  publish: "发布",
  purchase: "支付或作出承诺",
  delete: "删除",
  share: "分享或授权",
  authorize: "登录",
};

/** The kinds a person is asked about. `read` and `edit` are the boss's to do. */
export function isAskedBrowserIntent(intent: BrowserIntent): boolean {
  return intent !== "read" && intent !== "edit";
}

export const BROWSER_MCP_PREFIX = "mcp__browser__";

/**
 * Playwright's tools that cannot change anything, as Jinn runs it. Every other tool of the browser
 * takes an intent — one this list has never heard of too: a tool is not assumed harmless because
 * it is new — except the three whose own nature already decides whether the person is asked.
 */
const READ_ONLY_TOOLS: ReadonlySet<string> = new Set([
  "browser_snapshot",
  "browser_hover",
  "browser_find",
  "browser_console_messages",
  "browser_network_requests",
  "browser_network_request",
  "browser_wait_for",
  "browser_take_screenshot",
  "browser_pdf_save",
  "browser_tabs",
  "browser_navigate",
  "browser_navigate_back",
  "browser_emulate_media",
  "browser_resize",
  "browser_close",
  "browser_mouse_move_xy",
  "browser_mouse_wheel",
]);

/**
 * The calls that are judged on what they are, so the boss is not asked for an intent as well: handing
 * the page a file, and answering the page's own question. They are asked about on their own.
 */
const NATURE_DECIDES_TOOLS: ReadonlySet<string> = new Set(["browser_file_upload", "browser_drop", "browser_handle_dialog"]);

/** The part of a browser tool's name after `mcp__browser__`. */
export function browserToolShortName(toolName: string): string | null {
  return toolName.startsWith(`${BROWSER_MCP_PREFIX}browser_`) ? toolName.slice(BROWSER_MCP_PREFIX.length) : null;
}

export function isBrowserMcpTool(toolName: string): boolean {
  return browserToolShortName(toolName) !== null;
}

/** True for a browser tool that can change something, and so has to be told what it is doing. */
export function needsBrowserIntent(toolName: string): boolean {
  const short = browserToolShortName(toolName);
  return short !== null && !READ_ONLY_TOOLS.has(short) && !NATURE_DECIDES_TOOLS.has(short);
}

/** The intent a call declares, or null when it declares none or one that does not exist. */
export function browserIntentOf(input: Readonly<Record<string, unknown>>): BrowserIntent | null {
  const value = input.intent;
  return typeof value === "string" && (BROWSER_INTENTS as readonly string[]).includes(value)
    ? (value as BrowserIntent)
    : null;
}

export const BROWSER_INTENT_FIELD = "intent";

export const BROWSER_INTENT_FIELD_DESCRIPTION =
  "本次操作的性质（拿不准选更重的）：read 只读/展开；edit 改内容/填表（不问）；send 发送；publish 发布；purchase 支付/签署/接受条款；delete 删除；share 分享/导出/授权第三方；authorize 登录/签入（这六类先请用户批准）。";

/** Added to the definition of every browser tool that requires an intent. */
export const BROWSER_INTENT_NOTE =
  // F-23（S4）: the note travels inside tool descriptions — the model-facing contract. The HARD
  // enforcement point is the host's safety layer (toolEvaluator redlines), not this package: the
  // package classifier below is advisory and deliberately returns SAFE for intent-less calls,
  // deferring to the host's hand-back (risk.ts contract, test-locked). A third-party host that
  // skips the host safety layer has a silent allow window — that is an out-of-contract deployment.
  "必须带 intent（read/edit 不问；send/publish/purchase/delete/share/authorize 先请用户批准；不带不执行——拦截由宿主安全层执行）。";

/**
 * The field under a browser call's result `details` where the browser package keeps where the call was
 * made, and where the host reads it back for the step in the conversation.
 */
export const BROWSER_STEP_FACTS_KEY = "jinnBrowserStep";

/** What the boss is told when a call came without its intent: nothing ran, and what to add. */
export function missingBrowserIntentText(toolName: string): string {
  const short = browserToolShortName(toolName) ?? toolName;
  return (
    `这次调用没有执行：${short} 没有写 intent。每次改动页面的调用都要带 intent，说明这次要做的是哪一类事（${BROWSER_INTENTS.map(
      (intent) => `${intent}=${BROWSER_INTENT_LABEL[intent]}`,
    ).join("、")}）。补上以后重新调用；页面没有任何改动。`
  );
}

/** The site a step is on: the page's host, without a leading `www.`. */
export function siteOfUrl(url: string): string {
  try {
    return new URL(url).hostname.replace(/^www\./u, "");
  } catch {
    return "";
  }
}

function textOf(...values: unknown[]): string | undefined {
  const joined = values
    .filter((value): value is string => typeof value === "string")
    .map((value) => value.replace(/\s+/gu, " ").trim())
    .filter(Boolean)
    .join(" ");
  return joined || undefined;
}

const clip = (text: string, max = 60): string => (text.length > max ? `${text.slice(0, max)}…` : text);

/** What a step is on, in words: from the call itself, not from the page. */
export interface BrowserStepSubject {
  /** For the approval card: "点击「移到废纸篓」", "按 Enter", "运行页面脚本". */
  readonly what: string;
  /**
   * For the person's always-ask rules: what makes this step "the same" as another one — the control
   * the boss named, the key pressed. A step without one is covered by any rule for its tool on the site.
   */
  readonly control?: string;
}

function isRecord(value: unknown): value is Readonly<Record<string, unknown>> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Says what a browser call is on, from its own arguments. */
export function browserStepSubject(toolName: string, input: Readonly<Record<string, unknown>>): BrowserStepSubject {
  const short = browserToolShortName(toolName) ?? toolName;
  const element = textOf(input.element);
  switch (short) {
    case "browser_click":
    case "browser_mouse_click_xy":
      return element ? { what: `点击「${clip(element)}」`, control: element } : { what: "点击页面" };
    case "browser_drag": {
      const from = textOf(input.startElement);
      const to = textOf(input.endElement);
      const ends = from || to ? `：${from ?? "起点"} → ${to ?? "终点"}` : "";
      return from ? { what: `拖动「${clip(from)}」${ends}`, control: from } : { what: `拖动页面元素${ends}` };
    }
    case "browser_mouse_drag_xy":
      return { what: "按住鼠标拖动" };
    case "browser_select_option":
      return { what: element ? `选择「${clip(element)}」` : "选择下拉选项", ...(element ? { control: element } : {}) };
    case "browser_type": {
      const typed = textOf(input.text);
      const what = `输入到${element ? `「${clip(element, 30)}」` : "输入框"}${typed ? `：${clip(typed, 40)}` : ""}${input.submit === true ? "，并按回车提交" : ""}`;
      return { what, ...(element ? { control: element } : {}) };
    }
    case "browser_fill_form": {
      const names = Array.isArray(input.fields)
        ? input.fields.map((field) => textOf(isRecord(field) ? field.name : undefined)).filter((name): name is string => name !== undefined)
        : [];
      // The fields by the names the boss gave them, three at most: the person reads what goes in, not how many.
      const named = names.length > 0 ? names.slice(0, 3).join("、") + (names.length > 3 ? ` 等 ${names.length} 项` : "") : `${names.length ?? "?"} 项`;
      return { what: `填写表单（${named}）` };
    }
    case "browser_press_key": {
      const key = textOf(input.key) ?? "";
      return { what: `按 ${key || "一个键"}`, ...(key ? { control: key } : {}) };
    }
    case "browser_evaluate":
      return { what: "运行页面脚本" };
    case "browser_navigate": {
      const url = textOf(input.url);
      return { what: url ? `打开网页 ${clip(url)}` : "打开网页" };
    }
    case "browser_mouse_down":
      return { what: "按下鼠标" };
    case "browser_mouse_up":
      return { what: "松开鼠标" };
    case "browser_snapshot":
      return { what: "读取页面结构" };
    case "browser_find": {
      const needle = textOf(input.text) ?? textOf(input.regex);
      return { what: needle ? `查找「${clip(needle, 30)}」` : "查找页面元素" };
    }
    case "browser_take_screenshot":
      return { what: "截取页面画面" };
    case "browser_pdf_save":
      return { what: "保存为 PDF" };
    case "browser_tabs": {
      const action = textOf(input.action);
      const named = action === "new" ? "新建标签页" : action === "select" ? "切换标签页" : action === "close" ? "关闭标签页" : "查看标签页";
      return { what: named };
    }
    case "browser_wait_for": {
      const text = textOf(input.text);
      const gone = textOf(input.textGone);
      if (text) return { what: `等「${clip(text, 30)}」出现` };
      if (gone) return { what: `等「${clip(gone, 30)}」消失` };
      return { what: typeof input.time === "number" ? `等待 ${input.time} 秒` : "等待页面" };
    }
    case "browser_console_messages":
      return { what: "读取控制台日志" };
    case "browser_resize":
      return { what: "调整视口大小" };
    case "browser_mouse_wheel":
      return { what: "滚动页面" };
    case "browser_hover":
      return element ? { what: `悬停「${clip(element)}」`, control: element } : { what: "悬停到页面元素" };
    case "browser_navigate_back":
      return { what: "返回上一页" };
    case "browser_file_upload":
      return { what: Array.isArray(input.paths) && input.paths.length > 0 ? "上传文件" : "取消文件选择" };
    case "browser_drop":
      return { what: "拖入文件或数据" };
    case "browser_handle_dialog":
      return { what: input.accept === true ? "确认页面的提问" : "取消页面的提问" };
    default:
      return { what: short.replace(/^browser_/u, "") };
  }
}

/**
 * A step the person said to always be asked about: on `site`, the tool `tool`, and — for a click —
 * the control by the name the boss gave it. Without `subject` it covers every use of the tool there;
 * with it, every control whose name contains those words.
 */
export interface BrowserAlwaysAskRule {
  readonly site: string;
  readonly tool: string;
  readonly subject?: string;
}

/** What a step is, in the terms of the rules: where, with what, on what. */
export interface BrowserStepFacts {
  readonly site: string;
  readonly tool: string;
  readonly subject?: string;
  /** What the step was, in the words it was shown in ("点击「移到废纸篓」"). Takes no part in matching. */
  readonly what?: string;
  /** The file the step saved (a screenshot, a PDF, a download), as the result named it. */
  readonly savedFile?: string;
}

/** A name without what makes two spellings of it differ: case, and whitespace. */
function normalizeSubject(subject: string | undefined): string | undefined {
  const folded = subject?.replace(/\s+/gu, "").toLowerCase();
  return folded || undefined;
}

/**
 * Whether `rule` covers a step with these facts. A rule that names a control covers every control
 * whose name contains those words — the boss words a control differently from one call to the next,
 * and a rule that only matched its own spelling would quietly stop asking.
 */
export function alwaysAskRuleMatches(rule: BrowserAlwaysAskRule, facts: BrowserStepFacts): boolean {
  if (rule.site !== facts.site || rule.tool !== facts.tool) return false;
  const subject = normalizeSubject(rule.subject);
  return subject === undefined || (normalizeSubject(facts.subject)?.includes(subject) ?? false);
}

/** The first of `rules` that covers a step, or null. */
export function matchingAlwaysAskRule(rules: readonly BrowserAlwaysAskRule[], facts: BrowserStepFacts): BrowserAlwaysAskRule | null {
  return rules.find((rule) => alwaysAskRuleMatches(rule, facts)) ?? null;
}

/** For each tool, the argument its control was read from: what names a rule's subject again. */
const CONTROL_ARGUMENT: Readonly<Record<string, string>> = {
  browser_click: "element",
  browser_mouse_click_xy: "element",
  browser_drag: "startElement",
  browser_select_option: "element",
  browser_type: "element",
  browser_press_key: "key",
};

/** What a rule covers, in the words the step it came from was shown in. */
export function alwaysAskRuleText(rule: BrowserAlwaysAskRule): string {
  const argument = CONTROL_ARGUMENT[rule.tool];
  const input = rule.subject !== undefined && argument ? { [argument]: rule.subject } : {};
  return `${rule.site} · ${browserStepSubject(`${BROWSER_MCP_PREFIX}${rule.tool}`, input).what}`;
}

/** The key a rule is stored and listed under: the same step is never kept twice. */
export function alwaysAskRuleKey(rule: BrowserAlwaysAskRule): string {
  return `${rule.site}\u0000${rule.tool}\u0000${normalizeSubject(rule.subject) ?? ""}`;
}
