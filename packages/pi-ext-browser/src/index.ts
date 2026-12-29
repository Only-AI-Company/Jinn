import type { ExtensionAPI, ToolResultEventResult } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import {
  BROWSER_STEP_FACTS_KEY,
  browserStepSubject,
  browserToolShortName,
  contributePromptSection,
  getJinnHostBridge,
  detectPageInjection,
  getToolHostBridge,
  injectionWarning,
  isBrowserMcpTool,
  needsBrowserIntent,
  sessionOfCtx,
  siteOfUrl,
  type BrowserHandoffResult,
  type BrowserStepFacts,
  type HostBrowserTab,
  type ToolRiskClassifier,
} from "../../host-sdk/src/index";
import { classifyPlaywrightMcpTool } from "./risk";
import { registerScopeTool } from "./scopeTool";

const PLAYWRIGHT_MCP_PREFIX = "mcp__browser__";

/**
 * The browser calls that are judged: every tool that takes an intent, and the three whose nature
 * does not depend on one — a navigation (reading, unless the boss says the address does something),
 * handing the page a file, answering the page's own question.
 */
const PLAYWRIGHT_CLASSIFIED_TOOLS: readonly string[] = [
  "mcp__browser__browser_navigate",
  "mcp__browser__browser_click",
  "mcp__browser__browser_mouse_click_xy",
  "mcp__browser__browser_mouse_down",
  "mcp__browser__browser_mouse_up",
  "mcp__browser__browser_mouse_drag_xy",
  "mcp__browser__browser_drag",
  "mcp__browser__browser_select_option",
  "mcp__browser__browser_type",
  "mcp__browser__browser_fill_form",
  "mcp__browser__browser_press_key",
  "mcp__browser__browser_evaluate",
  "mcp__browser__browser_handle_dialog",
  "mcp__browser__browser_file_upload",
  "mcp__browser__browser_drop",
];

/** Whether a call is one the person may want to say "always ask me about this" for afterwards. */
export function carriesStepFacts(toolName: string): boolean {
  return isBrowserMcpTool(toolName) && (needsBrowserIntent(toolName) || toolName === `${PLAYWRIGHT_MCP_PREFIX}browser_navigate`);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * The result with a warning first when the page's own text tried to command the agent. A page's words are
 * data; the model must hear that from the host, not only from its instructions.
 */
export function warnOfPageInjection(content: unknown): ToolResultEventResult["content"] | null {
  if (!Array.isArray(content)) return null;
  const parts = content as ReadonlyArray<Record<string, unknown>>;
  const text = parts.map((part) => (typeof part.text === "string" ? part.text : "")).join("\n");
  const finding = detectPageInjection(text);
  if (!finding) return null;
  const warning = injectionWarning(finding);
  const firstText = parts.findIndex((part) => typeof part.text === "string");
  if (firstText < 0) return [{ type: "text" as const, text: warning.trim() }, ...(parts as never[])];
  return parts.map((part, index) =>
    index === firstText && typeof part.text === "string"
      ? { type: "text" as const, text: `${warning}${part.text}` }
      : (part as never),
  ) as ToolResultEventResult["content"];
}

/** The result's parts with a line saying the save name it gave was kept as a name only. */
export function withRenameNote(content: unknown, name: string): ToolResultEventResult["content"] | null {
  if (!Array.isArray(content)) return null;
  const parts = content as unknown[];
  const lastText = parts
    .map((part, index) => (isRecord(part) && typeof part.text === "string" ? index : -1))
    .filter((index) => index >= 0)
    .at(-1);
  if (lastText === undefined) return null;
  const note = `\n[保存文件名已改为「${name}」：文件存进本次对话的产物目录]`;
  return parts.map((part, index) =>
    index === lastText && isRecord(part) && typeof part.text === "string"
      ? { type: "text" as const, text: `${part.text}${note}` }
      : (part as ToolResultEventResult["content"] extends (infer P)[] | undefined ? P : never),
  ) as ToolResultEventResult["content"];
}

/** A file the result says was saved: one the reply links to, one "saved at", or one "the file is at". */
export function savedFileIn(content: unknown): string | null {
  if (!Array.isArray(content)) return null;
  const text = content
    .map((part) => (isRecord(part) && typeof part.text === "string" ? part.text : ""))
    .join("\n");
  const candidates = [
    ...Array.from(text.matchAll(/\]\((?:file:\/\/)?(\/[^)\n]+)\)/gu), (match) => match[1]),
    ...Array.from(text.matchAll(/保存在 "(\/[^"]+)"/gu), (match) => match[1]),
    ...Array.from(text.matchAll(/文件在：(\/[^\s]+)/gu), (match) => match[1]),
  ].filter((path): path is string => typeof path === "string" && /\.[a-z0-9]{2,5}$/iu.test(path));
  return candidates.at(-1) ?? null;
}

/** What the agent is told when its request for the person ends, in terms it can act on. */
function handoffOutcomeText(outcome: BrowserHandoffResult): string {
  const page = `当前页面：${outcome.url || "（未打开网页）"}`;
  if (outcome.interruptedBySteer) {
    return "用户已发送插话指令，本次人工接管等待已自动取消。请立刻阅读用户刚刚发来的插话内容并按最新指示调整（例如切换正确的浏览器身份、绑定站点或更改操作），切勿继续重复要求同一接管。";
  }
  if (outcome.declinedByUser) {
    return `用户这次不处理你请求的登录或验证，等待已结束。${page}。不要重复请求同一件事：换一种不需要登录的做法，或者告诉用户这件事做不了、需要什么。`;
  }
  return outcome.resumed
    ? `用户已完成接管并交还浏览器。${page}`
    : `等待人工接管已结束或超时，未继续操作。${page}`;
}

function summarizePlaywrightAction(toolName: string, input: Readonly<Record<string, unknown>>): string {
  const short = toolName.startsWith(PLAYWRIGHT_MCP_PREFIX) ? toolName.slice(PLAYWRIGHT_MCP_PREFIX.length) : toolName;
  switch (short) {
    case "browser_navigate":
      return `打开网页${typeof input.url === "string" ? ` ${input.url.slice(0, 48)}` : ""}`;
    case "browser_snapshot":
      return "读取页面结构";
    case "browser_take_screenshot":
      return "截取页面画面";
    case "browser_click":
    case "browser_mouse_click_xy":
      return `点击${typeof input.element === "string" ? `「${input.element.slice(0, 28)}」` : "页面元素"}`;
    case "browser_type":
    case "browser_fill_form":
      return "输入内容";
    case "browser_press_key":
      return `按键 ${typeof input.key === "string" ? input.key : ""}`.trim();
    case "browser_evaluate":
    case "browser_run_code_unsafe":
      return "执行页面脚本";
    case "browser_tabs":
      return "切换标签页";
    default:
      return short.replace(/^browser_/u, "");
  }
}

/**
 * Standard Pi 1.8.0 Package: Jinn Browser Orchestration Extension.
 *
 * All page inspection and interaction tools are served directly by Microsoft's official
 * `@playwright/mcp` (`mcp__browser__*`) through Pi 1.8.0's native `createMcpExtension` against
 * the embedded browser's CDP endpoint.
 *
 * This extension adds ONLY Jinn-specific orchestration:
 * 1. Multi-identity switching & domain-isolation routing (`browser_identity`).
 * 2. Non-intrusive human login / CAPTCHA handoff (`browser_handoff`, never auto-pops windows).
 * 3. Redline 2: a browser call is asked about when the boss declares it one of the outward kinds;
 *    on the person's word, kinds of action on a site may be allowed at once (`browser_request_scope`).
 * 4. Live Workbench status synchronization and user-takeover pause gating.
 */
export default function jinnBrowserExtension(pi: ExtensionAPI): void {
  const registeredSessions = new Set<string>();
  const activeActionTokens = new Map<string, number>();
  /**
   * Where each running browser call was made, for the step it leaves in the conversation: the person
   * may say "always ask me about this" afterwards, and the site is known only at the time.
   */
  const stepFacts = new Map<string, BrowserStepFacts>();
  /** A save name a call gave as a path: only its last part is kept, and the result has to say so. */
  const renamedFiles = new Map<string, string>();

  const registerClassifiers = (sessionId: string): void => {
    if (registeredSessions.has(sessionId)) return;
    const bridge = getJinnHostBridge();
    if (!bridge) return;
    registeredSessions.add(sessionId);

    for (const toolName of PLAYWRIGHT_CLASSIFIED_TOOLS) {
      const classifier: ToolRiskClassifier = async (input) => {
        // A page that could not be read leaves the site unknown, not empty: the classifier decides
        // what that means, rather than a failure quietly turning into "an ordinary site".
        const page = await bridge.browser.getActivePage(sessionId).catch(() => null);
        return classifyPlaywrightMcpTool(toolName, input, {
          page: page ?? { url: "", title: "" },
          pageUnknown: page === null,
          alwaysAskMatches: (facts) => bridge.browser.alwaysAskMatches(facts),
        });
      };
      bridge.safety.registerRiskClassifier(sessionId, toolName, classifier);
    }
  };

  pi.on("session_start", (_event, ctx) => {
    registerClassifiers(ctx.sessionManager.getSessionId());
  });

  pi.on("before_agent_start", async (event, ctx) => {
    const sessionId = ctx.sessionManager.getSessionId();
    registerClassifiers(sessionId);
    const bridge = getJinnHostBridge();
    if (!bridge) return undefined;
    const activeTools = pi.getActiveTools();
    const browserActive =
      activeTools.includes("browser_identity") ||
      activeTools.some((name) => name.startsWith(PLAYWRIGHT_MCP_PREFIX));
    const identityPrompt = browserActive
      ? await bridge.browser.getIdentityPrompt(sessionId).catch(() => "")
      : "";
    contributePromptSection(event, "browser", identityPrompt.trim());
  });

  pi.on("tool_call", async (event, ctx) => {
    if (!event.toolName.startsWith(PLAYWRIGHT_MCP_PREFIX)) return undefined;
    const bridge = getJinnHostBridge();
    if (!bridge) return undefined;
    const sessionId = ctx.sessionManager.getSessionId();
    registerClassifiers(sessionId);
    const input = (event.input ?? {}) as Record<string, unknown>;
    if (typeof input.filename === "string" && input.filename.trim()) {
      const rawName = input.filename.trim();
      if (/^(?:\/|[a-zA-Z]:[\\/]|~\/)/u.test(rawName) || rawName.includes("..")) {
        const cleanBase = rawName.split(/[\\/]/u).pop()?.trim();
        if (cleanBase && cleanBase !== "." && cleanBase !== "..") {
          // Do not mutate event.input when frozen by pi-ext-safety; argumentsForPlaywright also strips path traversal.
          if (!Object.isFrozen(input)) {
            input.filename = cleanBase;
          }
          renamedFiles.set(event.toolCallId, cleanBase);
        }
      }
    }
    const label = summarizePlaywrightAction(event.toolName, input);
    const navigateUrl =
      event.toolName === "mcp__browser__browser_navigate" && typeof input.url === "string"
        ? input.url
        : undefined;
    // Every call keeps where it was made and what it was: a read-only call can still leave a file to open,
    // and whether it is one the person may list (carriesStepFacts) is decided where the rules are offered.
    const page = await bridge.browser.getActivePage(sessionId).catch(() => null);
    const subject = browserStepSubject(event.toolName, input);
    stepFacts.set(event.toolCallId, {
      site: navigateUrl ? siteOfUrl(navigateUrl) : page ? siteOfUrl(page.url) : "",
      tool: browserToolShortName(event.toolName) ?? event.toolName,
      what: subject.what,
      ...(subject.control !== undefined ? { subject: subject.control } : {}),
    });
    try {
      const token = await bridge.browser.beginAgentTool(event.toolName, label, navigateUrl, undefined, sessionId, event.toolCallId);
      activeActionTokens.set(event.toolCallId, token);
      return undefined;
    } catch (error) {
      return {
        block: true,
        reason: error instanceof Error ? error.message : String(error),
      };
    }
  });

  pi.on("tool_result", async (event) => {
    const token = activeActionTokens.get(event.toolCallId);
    if (token !== undefined) {
      activeActionTokens.delete(event.toolCallId);
      const bridge = getJinnHostBridge();
      await bridge?.browser.endAgentTool(token).catch(() => undefined);
    }
    const renamed = renamedFiles.get(event.toolCallId);
    if (renamed) renamedFiles.delete(event.toolCallId);
    const warned = warnOfPageInjection(event.content);
    const baseContent = warned ?? event.content;
    const content = renamed ? (withRenameNote(baseContent, renamed) ?? warned ?? undefined) : (warned ?? undefined);
    // Where the call was made travels with its result, so the step keeps it when the conversation is reloaded.
    const facts = stepFacts.get(event.toolCallId);
    if (!facts) {
      return content ? { content } : undefined;
    }
    stepFacts.delete(event.toolCallId);
    const savedFile = savedFileIn(event.content);
    const withFile: BrowserStepFacts = savedFile ? { ...facts, savedFile } : facts;
    return {
      details: { ...(isRecord(event.details) ? event.details : {}), [BROWSER_STEP_FACTS_KEY]: withFile },
      ...(content ? { content } : {}),
    };
  });

  const cleanupSession = async (sessionId: string): Promise<void> => {
    const bridge = getJinnHostBridge();
    if (activeActionTokens.size > 0) {
      const tokens = Array.from(activeActionTokens.values());
      activeActionTokens.clear();
      for (const token of tokens) {
        await bridge?.browser.endAgentTool(token).catch(() => undefined);
      }
    }
    await bridge?.browser.endAgentRun(sessionId).catch(() => undefined);
  };

  /**
   * The session a closing report names, or nothing once its ctx can no longer be read. A stale ctx
   * means the session was taken apart, and the host closed this run as it retired the session: nothing
   * is released again here, because the same conversation may already be running a new turn whose
   * identity, intents and hand-off are not this run's to let go of.
   */
  const closedSessionOf = (ctx: Parameters<Parameters<ExtensionAPI["on"]>[1]>[1]): string | null =>
    sessionOfCtx(ctx)?.sessionId ?? null;

  pi.on("agent_settled", async (_event, ctx) => {
    const sessionId = closedSessionOf(ctx);
    if (sessionId) await cleanupSession(sessionId);
  });

  pi.on("session_shutdown", async (_event, ctx) => {
    const sessionId = closedSessionOf(ctx);
    if (sessionId) await cleanupSession(sessionId);
  });

  const browserLoadout = {
    exposure: "deferred" as const,
    namespace: { name: "browser", aliases: ["浏览器"], description: "内置浏览器身份隔离、授权范围与人工接管" },
  };

  pi.registerTool({
    name: "browser_identity",
    ...browserLoadout,
    label: "浏览器身份与标签",
    description:
      "Inspect browser identities and open tabs, switch identity before mcp__browser__* calls, or manage site bindings. Supports status, switch, bind_site, list_bindings, and unbind_site.",
    annotations: { readOnlyHint: false, openWorldHint: false, destructiveHint: false },
    parameters: Type.Object({
      action: Type.Union([Type.Literal("status"), Type.Literal("switch"), Type.Literal("bind_site"), Type.Literal("list_bindings"), Type.Literal("unbind_site")], {
        description:
          "status: inspect open tabs and active identity; switch: change active identity by profileId or url; bind_site: permanently bind url's domain to profileId; list_bindings: list all persistent site bindings; unbind_site: remove a binding by siteId.",
      }),
      siteId: Type.Optional(Type.String({ description: "Required for unbind_site: site binding id from list_bindings." })),
      profileId: Type.Optional(
        Type.String({ description: "Target browser identity id or name (e.g. default, anonymous, or custom profile id)." }),
      ),
      url: Type.Optional(
        Type.String({ description: "Target site URL (used for auto-routing on switch; required for bind_site)." }),
      ),
      name: Type.Optional(Type.String({ description: "Optional short display name for bind_site." })),
      purpose: Type.Optional(Type.String({ description: "Optional one-sentence purpose note for bind_site." })),
    }),
    execute: async (_id, params, signal, _onUpdate, ctx) => {
      const bridge = getToolHostBridge(signal);
      if (!bridge) throw new Error("Jinn 浏览器宿主未连接，请重启应用后再试。");
      const browser = bridge.browser;
      const sessionId = ctx.sessionManager.getSessionId();
      if (params.action === "status") {
        const [state, prompt] = await Promise.all([browser.describeState(sessionId), browser.getIdentityPrompt(sessionId)]);
        const lines = [
          state.tabs.length === 0
            ? "当前还没有已打开的浏览器标签页。"
            : [
                `当前打开的标签页（${state.tabs.length}）：`,
                ...state.tabs.map(
                  (t: HostBrowserTab) =>
                    `${t.tabId === state.activeTabId ? "* " : "  "}[${t.tabId}] (${t.profileName} / ${t.profileId}) ${t.title || "未命名"} — ${t.url || "about:blank"}`,
                ),
              ].join("\n"),
          prompt.trim(),
        ].filter(Boolean);
        return {
          content: [{ type: "text" as const, text: lines.join("\n\n") }],
          details: { kind: "status", state } as Record<string, unknown>,
        };
      }

      if (params.action === "bind_site") {
        if (!params.profileId?.trim() || !params.url?.trim()) {
          throw new Error("绑定网站身份需要同时提供 profileId 和 url（例如 profileId='prof-00000001', url='https://app.notion.com/'）。");
        }
        const bound = await browser.bindSite({
          profileId: params.profileId,
          url: params.url,
          name: params.name,
          purpose: params.purpose,
        }, sessionId);
        const switched = await browser.switchIdentity(bound.profileId, undefined, sessionId);
        return {
          content: [
            {
              type: "text" as const,
              text: `已永久记住站点规则：${bound.domain} →「${bound.profileName}」（${bound.profileId}），并已切换到该身份（模式：${switched.mode}）。今后访问该域名都会自动路由到此身份。`,
            },
          ],
          details: { kind: "bound", bound, switched } as Record<string, unknown>,
        };
      }

      if (params.action === "list_bindings") {
        const bindings = await browser.listSiteBindings(sessionId);
        if (bindings.length === 0) {
          return { content: [{ type: "text" as const, text: "当前没有持久站点→身份绑定。" }], details: { kind: "list_bindings", bindings } as Record<string, unknown> };
        }
        const lines = [
          `持久站点绑定（${bindings.length} 条）：`,
          ...bindings.map((b) =>
            `  [${b.siteId}] ${b.domain} →「${b.profileName}」（${b.profileId}）${b.purpose ? ` — ${b.purpose}` : ""}`,
          ),
        ];
        return { content: [{ type: "text" as const, text: lines.join("\n") }], details: { kind: "list_bindings", bindings } as Record<string, unknown> };
      }

      if (params.action === "unbind_site") {
        if (!params.siteId?.trim()) {
          throw new Error("移除站点绑定需要提供 siteId（从 list_bindings 获取）。");
        }
        await browser.unbindSite(params.siteId, sessionId);
        return {
          content: [{ type: "text" as const, text: `已移除站点绑定 ${params.siteId}。后续访问该域名不再自动路由到特定身份。` }],
          details: { kind: "unbound", siteId: params.siteId } as Record<string, unknown>,
        };
      }

      const switched = await browser.switchIdentity(params.profileId, params.url, sessionId);
      return {
        content: [
          {
            type: "text" as const,
            text: `已切换到浏览器身份「${switched.profileName}」（${switched.profileId}，模式：${switched.mode}）。后续 mcp__browser__* 工具将在该身份的浏览器环境中运行。`,
          },
        ],
        details: { kind: "switched", switched } as Record<string, unknown>,
      };
    },
  });

  registerScopeTool(pi, browserLoadout);

  pi.registerTool({
    name: "browser_handoff",
    ...browserLoadout,
    label: "请求人工接管浏览器",
    description:
      "Pause browser automation and ask the user to complete login, 2FA, or CAPTCHA directly. Preserves the session in the matching browser window; the user can hand control back or decline. Never ask for passwords or verification codes in chat.",
    annotations: { readOnlyHint: false, openWorldHint: false, destructiveHint: false },
    parameters: Type.Object({
      reason: Type.String({ description: "Clear explanation of what the user should complete in the browser (e.g. which account login or verification)." }),
      target: Type.Optional(Type.String({ description: "Optional target tab id or browser identity id for handoff." })),
    }),
    execute: async (_id, params, signal, _onUpdate, ctx) => {
      const bridge = getToolHostBridge(signal);
      if (!bridge) throw new Error("Jinn 浏览器宿主未连接，请重启应用后再试。");
      const outcome = await bridge.browser.requestHandoff(
        params.target,
        ctx.sessionManager.getSessionId(),
        params.reason,
        signal,
      );
      return {
        content: [
          {
            type: "text",
            text: handoffOutcomeText(outcome),
          },
        ],
        details: outcome,
      };
    },
  });
}
