import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { addCustomProviderThroughSettings, currentThread, send, wireText } from "./harness/flows";
import { finish, launchApp, type LaunchedApp } from "./harness/launchApp";

/**
 * P1-2 first-request layering, on the real app (context-quality plan §5 P1-2).
 *
 * The plan's rule: an estimate must not impersonate billed tokens, and a fact may be stated twice
 * only when its two consumers need it twice. So this probe captures the actual wire requests of
 * four situations — first request, same-session follow-up, the next request after a capability is
 * added, and the next request after it is removed — plus a fresh unbound thread, and asserts the
 * acceptance invariants over them: the person's words appear exactly once and stay in order, the
 * capability section costs nothing until a capability changes, a removed source leaves no callable
 * residue, and a conversation with nothing to say about the person preloads nothing. Per-source
 * real byte counts and the inspector's estimates both land in the audit matrix; nothing here
 * enters the runtime.
 */

interface WireRequest {
  readonly messages?: readonly { readonly role?: string; readonly content?: unknown }[];
  readonly tools?: readonly { readonly function?: { readonly name?: string } }[];
}
interface PromptSource {
  readonly name: string;
  readonly chars: number;
}

const wireBody = (request: WireRequest): string => JSON.stringify(request);
const wireToolNames = (request: WireRequest): string[] =>
  (request.tools ?? []).map((tool) => tool.function?.name ?? "").filter(Boolean);
const toolBytes = (request: WireRequest): number => JSON.stringify(request.tools ?? []).length;
const systemChars = (request: WireRequest): number => {
  const system = (request.messages ?? []).find((message) => message.role === "system");
  return wireText(system?.content).length;
};

describe("P1-2 首次请求信息分层", () => {
  let app: LaunchedApp;
  let threadId = "";
  const requests: Record<string, WireRequest> = {};
  const sources: Record<string, PromptSource[]> = {};
  const mcpServer = join(import.meta.dirname, "harness", "standaloneMcp.mjs");

  async function turn(label: string, prompt: string): Promise<WireRequest> {
    app.model.enqueue({ text: "好的。" });
    await send(app.window, prompt);
    await app.window.waitForText("好的。", 30_000);
    await app.window.waitUntilGone({ name: "停止执行" }, 40_000);
    const request = app.model.requests[app.model.requests.length - 1]! as WireRequest;
    requests[label] = request;
    const summary = await app.bridge<{
      history?: readonly { debug?: { promptSources?: PromptSource[]; capabilityDiscovery?: { activeTools: string[]; deferredTools: string[]; totalRegistered: number; filteredOutCount: number } } }[];
    }>(`chat.getContextSummary(${JSON.stringify(threadId)})`);
    sources[label] = summary.history?.[0]?.debug?.promptSources ?? [];
    return request;
  }

  beforeAll(async () => {
    app = await launchApp({ env: { JINN_DEBUG_CONTEXT_INSPECTOR: "1" } });
    await addCustomProviderThroughSettings(app.window, app.model.url ?? "");
    app.model.clear();
    threadId = (await currentThread(app.bridge)).id;
  }, 120_000);

  afterAll(async () => {
    await finish(app);
  });

  test("首请求与同会话后续：原文各出现一次、顺序保持、区块名集合稳定、能力区零成本", async () => {
    const FIRST_PROMPT = "分层审计第一轮：请原样回复四个字，不要做别的。";
    const SECOND_PROMPT = "分层审计第二轮：还是原样回复四个字。";
    const first = await turn("first", FIRST_PROMPT);
    const second = await turn("second", SECOND_PROMPT);
    for (const [label, prompt] of [["first", FIRST_PROMPT], ["second", SECOND_PROMPT]] as const) {
      const messages = requests[label]!.messages ?? [];
      const body = wireBody(requests[label]!);
      // The person's own words appear exactly once on the whole wire — an echo in the system prompt
      // or an overview block would change what the model reads as the instruction.
      expect(body.split(prompt).length - 1, `${label}: the current prompt appears more than once`).toBe(1);
      // And the layer is known: inside a USER message, never the system prompt.
      const at = messages.findIndex((message) => wireText(message.content).includes(prompt));
      expect(at, `${label}: the prompt text is not on the wire`).toBeGreaterThan(0);
      expect(messages[at]!.role, `${label}: the prompt rides outside a user message`).toBe("user");
      // What follows the input may only be host notes ABOUT it — never a restatement.
      for (const later of messages.slice(at + 1)) {
        expect(wireText(later.content).startsWith("[原始输入引用]"), `${label}: a message after the input carries content instead of an address note`).toBe(true);
      }
    }
    // Order: system first, and the last message carries this turn's input WITH its stable address —
    // the raw-input note points at the stored message, so the original is always re-readable.
    const messages = requests.second!.messages ?? [];
    expect(messages[0]?.role).toBe("system");
    const lastNote = wireText(messages[messages.length - 1]?.content);
    expect(lastNote).toContain("[原始输入引用]");
    expect(lastNote).toMatch(/\{\{message:[^}]+\}\}/);
    // Without a capability change the section name set is stable, and the capability section —
    // the always-on discovery aid — costs exactly the same bytes as before.
    const namesOf = (source: PromptSource[]): readonly string[] => source.map((source) => source.name).sort();
    expect(namesOf(sources.first!)).toEqual(namesOf(sources.second!));
    const capabilityChars = (label: string): number => sources[label]!.find((source) => source.name === "capabilities")?.chars ?? 0;
    expect(capabilityChars("first")).toBeGreaterThan(0);
    expect(capabilityChars("second")).toBe(capabilityChars("first"));
    // The real bytes, recorded: tool schemas and system text are the two big lumps.
    expect(toolBytes(requests.first!)).toBe(toolBytes(requests.second!));
    expect(systemChars(requests.first!)).toBeGreaterThan(0);
  });

  test("能力加入后的下一请求：可见工具集合恰好长出该能力，其余前缀不动", async () => {
    await app.bridge(
      `settings.upsertMcpServer('p12-live', { command: ${JSON.stringify(process.execPath)}, args: [${JSON.stringify(mcpServer)}], description: "分层审计服务", exposure: "direct", enabled: true })`,
    );
    const grown = await turn("grown", "分层审计第三轮：请原样回复四个字。");
    const before = wireToolNames(requests.second!).sort();
    const after = wireToolNames(grown).sort();
    expect(after.filter((name) => !before.includes(name)).sort()).toEqual(["mcp__p12_live__hello", "mcp__p12_live__try_write"]);
    // The capability section is about DEFERRED discovery; a direct MCP server rides the wire tools,
    // so the always-on section must not pay for it.
    const capabilityChars = (label: string): number => sources[label]!.find((source) => source.name === "capabilities")?.chars ?? 0;
    expect(capabilityChars("grown")).toBe(capabilityChars("second"));
    expect(toolBytes(grown)).toBeGreaterThan(toolBytes(requests.second!));
    // The server's own description does not ride the wire for a direct server; its tools' schema does.
    expect(JSON.stringify(grown.tools)).toContain("Greets someone");
  });

  test("来源移除后的下一请求：可调用面、目录与元数据零残留", async () => {
    await app.bridge(`settings.removeMcpServer('p12-live')`);
    const removed = await turn("removed", "分层审计第四轮：请原样回复四个字。");
    expect(wireToolNames(removed).sort()).toEqual(wireToolNames(requests.second!).sort());
    expect(JSON.stringify(removed)).not.toContain("p12-live");
    expect(JSON.stringify(removed)).not.toContain("mcp__p12_live");
    const metadata = await app.bridge<{ readonly name: string; readonly description: string }[]>("settings.listToolMetadata()");
    expect(metadata.some((tool) => tool.name.startsWith("mcp__p12_live"))).toBe(false);
    // Name-only residue checks can be dodged by a renamed key: the description is probe vocabulary.
    expect(JSON.stringify(metadata)).not.toContain("分层审计服务");
  });

  test("无人可说的对话不预灌：个人区段缺席、审计矩阵落盘", async () => {
    // A fresh conversation with no project, no goal, no long-term memory of its own: the sidebar's
    // new-thread button is the person's way in, and it switches the current conversation.
    await app.window.clickWhenVisible({ css: '[data-sidebar-new-thread="true"]' });
    threadId = (await currentThread(app.bridge)).id;
    const blank = await turn("blank", "空白线审计：请原样回复四个字。");
    // Nothing about the person to say: the memory section must not be preloaded (it renders under
    // this exact heading when it has content).
    expect(JSON.stringify(blank)).not.toContain("用户长期记忆");
    // Same profile: the blank line's section set must be the baseline's exactly, byte for byte —
    // any section appearing (or growing) for a conversation with nothing to say is a preload.
    expect(Object.fromEntries(sources.blank!.map((source) => [source.name, source.chars]).sort())).toEqual(
      Object.fromEntries(sources.first!.map((source) => [source.name, source.chars]).sort()),
    );
    // Same profile, so the visible tool set returns to the baseline exactly.
    expect(wireToolNames(blank).sort()).toEqual(wireToolNames(requests.first!).sort());

    // The audit matrix: real bytes per layer, side by side with the inspector's estimates —
    // estimates are labelled as estimates, never summed into the real numbers.
    const labels = ["first", "second", "grown", "removed", "blank"] as const;
    const matrix = labels.map((label) => {
      const request = requests[label]!;
      const summarySources = sources[label]!;
      return {
        label,
        systemChars: systemChars(request),
        toolCount: wireToolNames(request).length,
        toolBytes: toolBytes(request),
        promptSources: summarySources.map((source) => ({ name: source.name, chars: source.chars })).sort((a, b) => b.chars - a.chars),
      };
    });
    writeFileSync(join(app.dirs.artifacts, "p12-request-matrix.json"), JSON.stringify(matrix, null, 2), "utf8");
    // Sanity of the record itself: the system prefix and the capability section survived every
    // situation unchanged in size — the drift this probe exists to catch would show here first.
    const capabilityChars = (label: string): number => sources[label]!.find((source) => source.name === "capabilities")?.chars ?? 0;
    expect(new Set(labels.map((label) => capabilityChars(label))).size).toBe(1);
    expect(new Set(labels.map((label) => systemChars(requests[label]!))).size).toBe(1);
  });
});
