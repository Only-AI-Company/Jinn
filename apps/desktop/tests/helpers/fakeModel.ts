import type { ServerResponse } from "node:http";

/** Scripted pieces of an OpenAI-compatible streaming response — the dialect Pi's `openai-completions` API reads. */

function chunk(res: ServerResponse, delta: Record<string, unknown>, finishReason: string | null, usage?: Record<string, unknown>): void {
  const payload: Record<string, unknown> = {
    id: `chatcmpl-${Math.random().toString(36).slice(2, 8)}`,
    object: "chat.completion.chunk",
    created: Math.floor(Date.now() / 1000),
    model: "live-model",
    choices: [{ index: 0, delta, finish_reason: finishReason }],
  };
  if (usage) payload.usage = usage;
  res.write(`data: ${JSON.stringify(payload)}\n\n`);
}

/** Opens the stream. Call once per response, before any other `sse*` piece. */
export function sseStart(res: ServerResponse): void {
  res.writeHead(200, {
    "Content-Type": "text/event-stream; charset=utf-8",
    "Cache-Control": "no-cache",
    Connection: "keep-alive",
  });
}

export function sseThinking(res: ServerResponse, text: string): void {
  chunk(res, { role: "assistant", reasoning_content: text }, null);
}

export function sseText(res: ServerResponse, text: string): void {
  chunk(res, { role: "assistant", content: text }, null);
}

export function sseToolCalls(
  res: ServerResponse,
  calls: ReadonlyArray<readonly [id: string, name: string, args: Record<string, unknown>]>,
): void {
  chunk(
    res,
    {
      role: "assistant",
      tool_calls: calls.map(([id, name, args], index) => ({
        index,
        id,
        type: "function",
        function: { name, arguments: JSON.stringify(args) },
      })),
    },
    null,
  );
}

export function sseFinish(
  res: ServerResponse,
  reason: "stop" | "tool_calls" | "length",
  usage: readonly [promptTokens: number, completionTokens: number] = [100, 20],
): void {
  chunk(res, {}, reason, {
    prompt_tokens: usage[0],
    completion_tokens: usage[1],
    total_tokens: usage[0] + usage[1],
  });
  res.write("data: [DONE]\n\n");
  res.end();
}

type WireMessage = { role?: string; content?: unknown };

function messagesOf(request: Record<string, unknown>, roles: readonly string[]): WireMessage[] {
  return (request.messages as WireMessage[]).filter((message) => roles.includes(message.role ?? ""));
}

function textBlocks(content: unknown): string[] {
  if (typeof content === "string") return [content];
  if (!Array.isArray(content)) return [];
  return content.flatMap((block) =>
    typeof block === "object" && block !== null && (block as { type?: unknown }).type === "text"
      ? [String((block as { text?: unknown }).text)]
      : [],
  );
}

/** Text of a request's user-role messages, in order (the last is the steer just delivered). */
/** What the person sent. The host's own note naming a message's address rides along as a user-role message; it is not typed. */
export function userTexts(request: Record<string, unknown>): string[] {
  return messagesOf(request, ["user"])
    .flatMap((message) => textBlocks(message.content))
    .filter((text) => !text.startsWith("[原始输入引用]"));
}

/** Image parts in a request's user-role messages (Pi's internal `image` block is `image_url` on the wire). */
export function imageBlockCount(request: Record<string, unknown>): number {
  return messagesOf(request, ["user"])
    .flatMap((message) => (Array.isArray(message.content) ? message.content : []))
    .filter((block) => {
      const type = typeof block === "object" && block !== null ? (block as { type?: unknown }).type : undefined;
      return type === "image" || type === "image_url";
    })
    .length;
}

/** Text of a request's tool-result messages, in order — what the model reads next. */
export function toolResultTexts(request: Record<string, unknown>): string[] {
  return messagesOf(request, ["tool"]).flatMap((message) => textBlocks(message.content));
}

/** The full system / developer prompt of a request. */
export function systemText(request: Record<string, unknown>): string {
  return messagesOf(request, ["system", "developer"]).flatMap((message) => textBlocks(message.content)).join("\n");
}

export function toolNamesOf(request: Record<string, unknown>): string[] {
  return ((request.tools as Array<{ function: { name: string } }> | undefined) ?? []).map((tool) => tool.function.name);
}
