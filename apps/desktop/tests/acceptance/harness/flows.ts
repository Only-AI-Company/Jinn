import type { ScriptedModel } from "./scriptedModel";
import type { AppWindow } from "./ui";

/** The key the acceptance run gives the app. Not a key of anything; it only has to be kept secret. */
export const FAKE_KEY = "sk-acceptance-5f3e-not-a-real-key";

export const PROVIDER_NAME = "替身模型";
export const PROVIDER_ID = "stand-in";
export const MODEL_ID = "stand-in";

export interface Bridge {
  <T>(call: string): Promise<T>;
}

interface ThreadSummary {
  readonly id: string;
  readonly title: string;
  readonly updatedAt: string;
  readonly workspacePath: string | null;
}

interface WireMessage {
  readonly tool_call_id?: string;
  readonly role: string;
  readonly content: unknown;
}

const COMPOSER = { css: "textarea" };
export const FIRST_RUN_BANNER = "尚未配置模型密钥。填好常用服务商 API Key（存入 macOS 钥匙串）即可开始使用。";

/**
 * Adds a custom model service through the Settings page the way a person does — a name, an id, the
 * address, a key — then turns its one model on and makes it the default for conversations.
 */
export async function addCustomProviderThroughSettings(window: AppWindow, baseUrl: string): Promise<void> {
  // A previous test may have left Settings open: its left column has no app-wide "设置" entry.
  if (await window.exists({ name: "返回", role: "button" })) {
    await window.clickWhenVisible({ name: "返回", role: "button" });
  }
  await window.clickWhenVisible({ name: "设置" });
  await window.clickWhenVisible({ name: "添加自定义服务商" });
  await window.waitForText("添加自定义模型服务");
  await window.screenshot("B1-add-provider-form");
  await window.fill({ placeholder: "例如：火山引擎 / 本地 Ollama" }, PROVIDER_NAME);
  await window.fill({ placeholder: "例如：volcengine" }, PROVIDER_ID);
  await window.fill({ placeholder: "例如：https://ark.cn-beijing.volces.com/api/v3" }, baseUrl);
  await window.fill({ placeholder: "sk-...（绝不明文写入配置）" }, FAKE_KEY);
  await window.click({ name: "添加服务商" });
  await window.waitForText(`已添加「${PROVIDER_NAME}」`);
  await window.clickWhenVisible({ role: "button", nameContains: PROVIDER_ID });
  await window.waitForText("模型目录与开关（已启用 0 / 共 1）");
  await window.clickWhenVisible({ role: "switch", name: `启用 ${MODEL_ID}` });
  await window.waitForText("模型目录与开关（已启用 1 / 共 1）");
  // The service said nothing about what the model takes; the person says it sees images.
  await window.clickWhenVisible({ role: "switch", name: `接受图片 ${MODEL_ID}` });
  await window.waitUntilGone({ text: "未说明" }, 10_000);
  await window.screenshot("B1-provider-detail");
  await window.waitFor({ css: `[role="switch"][aria-label="接受图片 ${MODEL_ID}"][aria-checked="true"]` });
  await window.clickWhenVisible({ name: "选择模型" });
  await window.clickWhenVisible({ role: "option", nameContains: MODEL_ID });
  await window.waitForText(`已切换默认模型为 ${PROVIDER_ID}/${MODEL_ID}`);
  // Settings has its own left column; its back button returns to where it was opened from. These
  // scenarios configure a provider before talking, so end on the conversation, not wherever that was.
  await window.clickWhenVisible({ name: "返回", role: "button" });
  await returnToCurrentConversation(window);
  await window.waitUntilGone({ text: FIRST_RUN_BANNER });
}

/** Return to the existing conversation through its history row (or the global shortcut if hidden). */
export async function returnToCurrentConversation(window: AppWindow): Promise<void> {
  if (await window.exists({ name: "展开侧栏", role: "button" })) {
    await window.clickWhenVisible({ name: "展开侧栏", role: "button" });
  }
  const row = { css: 'aside button[data-current-thread="true"]' };
  const searchBtn = { nameContains: "搜索", role: "button" } as const;
  const paletteItem = { text: "返回当前对话", within: { css: '[role="dialog"][aria-label="全局快速跳转"]' } };
  // The conversation's own composer: the page of a conversation carries its reference. Any textarea
  // would do until the inbox quick capture opened one of its own, and this stood still there.
  const composer = "Boolean(document.querySelector('[data-resource-ref^=\"thread:\"] textarea'))";

  for (let attempt = 0; attempt < 3; attempt += 1) {
    try {
      // A conversation still being opened has no composer yet ("正在准备对话…"): after a
      // navigation it gets the time it takes to be ready.
      await window.waitUntil(composer, attempt === 0 ? 1_500 : 20_000);
      return;
    } catch {
      // Not on the conversation composer yet; navigate below.
    }
    // A palette or dialog left open by the step before keeps everything under it from a pointer.
    await window.press("Escape");
    // The conversation that was open can be gone since — deleted while it was the open one — and
    // the page then says it is preparing a conversation for good, with no row marked as current.
    const newestRow = { css: "aside button[data-thread-id]", nth: 0 } as const;
    if (await window.exists(row)) {
      await window.clickWhenVisible(row);
    } else if (await window.exists(newestRow)) {
      await window.clickWhenVisible(newestRow);
    } else if (await window.exists(searchBtn)) {
      await window.clickWhenVisible(searchBtn);
      if (await window.exists(paletteItem)) {
        await window.clickWhenVisible(paletteItem);
      } else {
        await window.press("Escape");
      }
    } else {
      throw new Error("Neither the conversation's row nor the search button can be reached, so there is no way back to the conversation.");
    }
  }
  await window.waitUntil(composer, 20_000);
}

/** Open the named conversation even when the sidebar is collapsed to its icon rail. */
export async function openNamedConversation(window: AppWindow, bridge: Bridge, title: string): Promise<void> {
  const threads = await bridge<ThreadSummary[]>("chat.listThreads()");
  const thread = threads.find(item => item.title === title);
  if (!thread) throw new Error(`Conversation not found: ${title}`);
  await returnToCurrentConversation(window);
  const composer = `[data-resource-ref="thread:${thread.id}"] textarea`;
  if (await window.exists({ css: composer })) return;
  const row = { css: `button[data-thread-id="${thread.id}"]` };
  if (!(await window.exists(row)) && await window.exists({ name: "展开侧栏" })) {
    await window.clickWhenVisible({ name: "展开侧栏" });
  }
  if (!(await window.exists(row)) && await window.exists({ role: "tab", name: "目标" })) {
    await window.clickWhenVisible({ role: "tab", name: "目标" });
  }
  await window.clickWhenVisible(row);
  await window.waitUntil(`Boolean(document.querySelector(${JSON.stringify(composer)}))`, 10_000);
}

/** The conversation open now, by what the app keeps about it. */
export async function currentThread(bridge: Bridge): Promise<ThreadSummary> {
  const threads = await bridge<ThreadSummary[]>("chat.listThreads()");
  const newest = threads.reduce<ThreadSummary | null>(
    (latest, thread) => (!latest || thread.updatedAt > latest.updatedAt ? thread : latest),
    null,
  );
  if (!newest) throw new Error("There is no conversation yet.");
  return newest;
}

/**
 * Binds a workspace directory to the newest conversation. The last step of what the directory
 * picker does (`pickDirectory` → the same `updateThread` call); the native panel itself is not driven.
 */
export async function bindWorkspace(window: AppWindow, bridge: Bridge, path: string): Promise<ThreadSummary> {
  const thread = await currentThread(bridge);
  await bridge(`chat.updateThread(${JSON.stringify(thread.id)}, { workspacePath: ${JSON.stringify(path)} })`);
  // The window reads its conversations again, as it does on start, so the directory shows in the composer.
  await window.page.evaluate("window.__jinnReloadMarker = true; window.location.reload()");
  await window.waitUntil("!window.__jinnReloadMarker && typeof window.jinn === 'object' && Boolean(document.body) && document.querySelectorAll('button').length > 3", 30_000);
  await window.waitForText(path.split("/").pop() ?? path, 15_000);
  return thread;
}

/** Types into the composer and presses Enter. */
export async function send(window: AppWindow, text: string): Promise<void> {
  await window.fill(COMPOSER, text);
  await window.press("Enter");
}

/**
 * Rollout rework: the inbox's quick capture folds below the list (design pass). A real person
 * clicks it open before typing — the test does the same, directly setting `open` so the call is
 * idempotent whether the panel is folded, open, or already holding restored content.
 */
export async function expandQuickCapture(window: AppWindow): Promise<void> {
  await window.page.evaluate("(() => { const d = document.querySelector('details'); if (d && !d.open) d.open = true; })()");
}

export function composer(): { readonly css: string } {
  return COMPOSER;
}

/** The text a reply of the stand-in model carries, to find a request by. */
export function lastRequestText(request: Record<string, unknown>): string {
  const messages = request.messages as Array<{ role: string; content: unknown }> | undefined;
  const last = messages?.[messages.length - 1];
  return typeof last?.content === "string" ? last.content : JSON.stringify(last?.content ?? "");
}

/** What a wire message says, whichever of the two shapes the dialect uses. */
export function wireText(content: unknown): string {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content
      .map((part) => (part && typeof part === "object" && "text" in part ? String((part as { text: unknown }).text) : JSON.stringify(part)))
      .join("\n");
  }
  return JSON.stringify(content);
}

const wireMessages = (request: Record<string, unknown> | undefined): WireMessage[] =>
  (request?.messages as WireMessage[] | undefined) ?? [];

/**
 * The host's own note that names the address of a message. It rides along as a user-role message
 * right after what the person typed, so every reading of "what the person said" steps over it.
 */
const isHostNote = (message: WireMessage): boolean => wireText(message.content).startsWith("[原始输入引用]");

/** The last message of a request and what it says: the person's words at the start of a turn, a tool's result after a call. */
export function lastWireMessage(request: Record<string, unknown>): { readonly role: string; readonly text: string } | undefined {
  const last = wireMessages(request).filter((message) => !isHostNote(message)).at(-1);
  return last ? { role: last.role, text: wireText(last.content) } : undefined;
}

/** The last thing one request carries as coming from the person or another part of the app: the words of the turn being run. */
export function turnOpeningWords(request: Record<string, unknown>): string | undefined {
  const last = wireMessages(request).filter((message) => message.role === "user" && !isHostNote(message)).at(-1);
  return last ? wireText(last.content) : undefined;
}

/** Whether the request was made for a session whose system prompt carries `marker`: a worker's own persona tells its requests apart. */
export function speaksWith(request: Record<string, unknown>, marker: string): boolean {
  return wireMessages(request).some((message) => message.role === "system" && wireText(message.content).includes(marker));
}

/** What the app told the model as the results of its tool calls, in order — in a request, the newest by default. */
export function toolTexts(model: ScriptedModel, request: Record<string, unknown> | undefined = model.requests[model.requests.length - 1]): string[] {
  return wireMessages(request)
    .filter((message) => message.role === "tool")
    .map((message) => wireText(message.content));
}

/** Search calls may interleave with actions. Require the actual receipt for this call. */
export function toolReceipt(model: ScriptedModel, id: string, since = model.requests.length - 1): string {
  // Earlier receipts may leave the context during long turns. Use the first
  // delivery after the specified request boundary, never a prior turn.
  const message = model.requests.slice(since).flatMap(wireMessages)
    .find(item => item.role === "tool" && item.tool_call_id === id);
  if (!message) throw new Error(`Missing tool receipt for ${id}`);
  return wireText(message.content);
}

/** The tools the app offered the model in a request (the newest by default), by name. */
export function toolNames(model: ScriptedModel, request: Record<string, unknown> | undefined = model.requests[model.requests.length - 1]): string[] {
  const tools = (request?.tools as Array<{ function?: { name?: string } }> | undefined) ?? [];
  return tools.map((tool) => tool.function?.name ?? "").filter((name) => name.length > 0);
}

/** Everything the app ever told the model as a tool result, joined (a later request repeats the earlier results). */
export function toolResults(model: ScriptedModel): string {
  return model.requests.flatMap((request) => toolTexts(model, request)).join("\n");
}

/** The last thing the app sent the model as coming from the person. */
export function lastUserText(model: ScriptedModel): string {
  const users = model.requests.flatMap((request) => wireMessages(request).filter((message) => message.role === "user" && !isHostNote(message)));
  return wireText(users[users.length - 1]?.content);
}

/**
 * What a person does to mean a delete: the first click opens the button, the tick next to it deletes.
 * (Clicking the button itself again takes the delete back.)
 */
export async function confirmDelete(window: AppWindow, label: string, confirmLabel = "确认删除"): Promise<void> {
  await window.clickWhenVisible({ name: label });
  await window.waitUntil(
    `Array.from(document.querySelectorAll('[aria-label=${JSON.stringify(label)}]')).some((el) => el.getAttribute('aria-expanded') === 'true')`,
    3_000,
  );
  await window.clickWhenVisible({ name: confirmLabel });
  await window.waitUntil(`document.querySelector('[aria-label=${JSON.stringify(confirmLabel)}]') === null`, 3_000);
}

/**
 * The ref of a control in the *newest* page reading. A ref lasts as long as its element and the
 * page it was read on; the one `browser_open` returned may belong to a page that has since gone.
 */
export function newestRef(text: string, needle: string): string | undefined {
  for (const result of text.split("\n---\n").reverse()) {
    if (!result.includes("## ") && !result.includes("[UNTRUSTED")) continue;
    const line = result.split("\n").find((candidate) => candidate.includes(needle) && /\[ref=e\d+\]/.test(candidate));
    if (line) return /\[ref=(e\d+)\]/.exec(line)?.[1];
  }
  return undefined;
}
