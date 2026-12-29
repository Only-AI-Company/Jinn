import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import {
  BROWSER_SCOPE_TOOL,
  getToolHostBridge,
  NOT_DONE_LEAD,
  SCOPABLE_INTENTS,
  scopeOutcomeText,
  scopeRequestOf,
  siteOfUrl,
  UNATTENDED_NOTE,
} from "../../host-sdk/src/index";

/** What the browser's three tools of their own share: how each is offered to the model. */
export interface BrowserToolLoadout {
  readonly exposure: "direct" | "deferred";
  readonly namespace: { readonly name: string; readonly aliases: readonly string[]; readonly description: string };
}

/**
 * The boss's own tool for asking, on one card, for a wider allowance: "全权交给你", "不用每步问我".
 * What the person said is the host's to decide; the tool names the page's site when none is given,
 * asks, and reports what came back — a request handed back because nobody is watching the run as a
 * call the host held back, so the conversation shows it waiting and the run's record counts it.
 */
export function registerScopeTool(pi: Pick<ExtensionAPI, "registerTool">, loadout: BrowserToolLoadout): void {
  pi.registerTool({
    name: BROWSER_SCOPE_TOOL,
    ...loadout,
    label: "请求一次授权",
    description:
      "Request a scoped browser authorization grant so selected action categories run without per-step prompts. " +
      "duration=run covers only the current run; duration=task spans runs only when bound to an active Task (send, authorize, and explicit task upload). " +
      "Money, deletion, public publishing, sharing, and bank/government sites still require per-step confirmation; scripts=true is run-only. " +
      "Does not override steps the user placed in 'Always ask me first'. " +
      "Use only when the user explicitly delegates a site/task; the response states exactly which sites and categories were granted or refused.",
    annotations: { readOnlyHint: false, openWorldHint: false, destructiveHint: false },
    parameters: Type.Object({
      site: Type.Optional(Type.String({ description: "Single site domain, e.g. notion.so (use either site or sites)." })),
      sites: Type.Optional(
        Type.Array(Type.String(), {
          description: "List of site domains, e.g. [\"notion.so\", \"linkedin.com\"]; defaults to the active page's domain. Bank/government sites are refused.",
        }),
      ),
      categories: Type.Array(Type.Union(SCOPABLE_INTENTS.map((intent) => Type.Literal(intent))), {
        description: `Action categories requested without per-step prompts: ${SCOPABLE_INTENTS.join(", ")}.`,
      }),
      reason: Type.Optional(Type.String({ description: "Why this grant is requested, or quote of the user's instruction." })),
      duration: Type.Optional(
        Type.Union([Type.Literal("run"), Type.Literal("task")], {
          description: "run = current run only (default); task = spans runs on a bound Task (send, authorize, and explicit upload=true; money, delete, publish, share still prompt).",
        }),
      ),
      upload: Type.Optional(Type.Boolean({ description: "For duration='task' only: also request file upload without per-step prompts on listed sites (not granted by default)." })),
      scripts: Type.Optional(Type.Boolean({ description: "Also request running page scripts (high-privilege, run-only)." })),
      goal: Type.Optional(Type.String({ description: "Summary of the task goal shown to the user; not parsed by host." })),
      constraints: Type.Optional(Type.String({ description: "User-stated boundaries (e.g. do-not-touch items, budget cap) shown to the user." })),
    }),
    execute: async (toolCallId, params, signal, _onUpdate, ctx) => {
      const bridge = getToolHostBridge(signal);
      if (!bridge) throw new Error("Jinn 浏览器宿主未连接，请重启应用后再试。");
      const sessionId = ctx.sessionManager.getSessionId();
      const named = [...(params.sites ?? []), ...(params.site ? [params.site] : [])].map((site) => site.trim()).filter(Boolean);
      const sites =
        named.length > 0
          ? named
          : [siteOfUrl((await bridge.browser.getActivePage(sessionId).catch(() => null))?.url ?? "")].filter(Boolean);
      const request = scopeRequestOf({
        sites,
        categories: params.categories,
        reason: params.reason,
        duration: params.duration,
        upload: params.upload,
        scripts: params.scripts,
        goal: params.goal,
        constraints: params.constraints,
      });
      if (!request) {
        throw new Error(
          `没有发出授权请求：需要一个网站（现在是「${sites.join("、") || "未打开网页"}」）和至少一类会被确认的操作（${SCOPABLE_INTENTS.join("、")}）。`,
        );
      }
      const decision = await bridge.browser.requestScope(sessionId, request, toolCallId);
      if (decision.parked === true) {
        // Nobody was watching the run to answer, so the request was handed back and waits for the
        // person. It is reported as a call the host held back — the same lead as any other — so the
        // conversation shows it waiting and the run's record counts it. Until 2026-12-14 it came back
        // as a call that went well, and the run ended as completed while a notification said a step
        // was waiting.
        throw new Error(`${NOT_DONE_LEAD}${UNATTENDED_NOTE}\n${scopeOutcomeText(request, decision)}`);
      }
      return { content: [{ type: "text" as const, text: scopeOutcomeText(request, decision) }], details: { ...decision } };
    },
  });
}
