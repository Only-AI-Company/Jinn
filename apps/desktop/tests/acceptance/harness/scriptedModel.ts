import { createServer, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { BROWSER_MCP_PREFIX } from "@jinn/host-sdk";
import { toolNames } from "./flows";
import { sseFinish, sseStart, sseText, sseToolCalls } from "../../helpers/fakeModel";

/** One scripted answer of the stand-in model. */
export interface ScriptedReply {
  readonly text?: string;
  readonly toolCalls?: ReadonlyArray<readonly [id: string, name: string, args: Record<string, unknown>]>;
  readonly finish?: "stop" | "tool_calls" | "length";
  /** Answer with an HTTP error instead of a completion. */
  readonly status?: number;
  /** Wait this long before answering. */
  readonly delayMs?: number;
  /** Answer with the text in pieces, a pause between them: an answer a person watches arriving. */
  readonly streamed?: { readonly chunks: readonly string[]; readonly gapMs: number };
}

/** A reply fixed in advance, or one decided when the request arrives (`seen` = how many requests came before). */
export type ReplySource =
  | ScriptedReply
  | ((request: Record<string, unknown>, seen: number) => ScriptedReply | Promise<ScriptedReply>);

export const DEFAULT_ANSWER = "这是替身模型的回答。";

// A callback runs on the HTTP server, outside Vitest's test promise. Retain the
// first error until the test boundary, including when a scenario expects a UI timeout.
const failures = new Map<ScriptedModel, Error>();

export function checkScriptFailures(): void {
  const errors = [...failures.values()];
  failures.clear();
  if (errors.length === 1) throw errors[0];
  if (errors.length) throw new AggregateError(errors, "Acceptance scripts failed");
}

/**
 * An OpenAI-compatible endpoint with a script: every request takes the next answer in line, and says
 * the same dialect Pi's `openai-completions` provider reads. It records every request it received, so
 * a test can read what the app told the model.
 */
export class ScriptedModel {
  readonly requests: Record<string, unknown>[] = [];
  private readonly authorizations = new Map<Record<string, unknown>, string>();

  private readonly queue: ReplySource[] = [];
  private fallback: ReplySource = () => ({ text: DEFAULT_ANSWER });

  check(): void {
    const failure = failures.get(this);
    if (failure) throw failure;
  }

  private server: Server | null = null;
  private urlValue = "";

  /** The base URL to give the app, once listening. */
  get url(): string | null {
    return this.server ? this.urlValue : null;
  }

  /** Queues the next answers, one per model request. */
  enqueue(...replies: ReplySource[]): this {
    this.queue.push(...replies);
    return this;
  }

  /** What is answered once the queue is empty. */
  whenEmpty(reply: ReplySource): this {
    this.fallback = reply;
    return this;
  }

  /** Forgets what was still queued. */
  clear(): this {
    this.queue.length = 0;
    return this;
  }

  /** Starts listening; returns the base URL to give the app (`…/v1`). */
  async listen(): Promise<string> {
    this.server = createServer((req, res) => {
      const url = req.url ?? "";
      if (req.method === "GET" && url.includes("/models")) {
        res.writeHead(200, { "Content-Type": "application/json" });
        // Says nothing about what the model takes, as most OpenAI-compatible services do not.
        res.end(JSON.stringify({ object: "list", data: [{ id: "stand-in", object: "model", owned_by: "acceptance" }] }));
        return;
      }
      let body = "";
      req.on("data", (chunk: Buffer) => {
        body += chunk.toString("utf8");
      });
      req.on("end", () => {
        this.answer(req, res, body).catch((error: unknown) => {
          if (!failures.has(this)) failures.set(this, error instanceof Error ? error : new Error(String(error)));
          this.clear().whenEmpty(() => ({ text: DEFAULT_ANSWER }));
          if (res.headersSent) return res.destroy();
          res.writeHead(400, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: { message: "Acceptance script failed" } }));
        });
      });
    });
    await new Promise<void>((resolve) => this.server?.listen(0, "127.0.0.1", () => resolve()));
    const port = (this.server?.address() as AddressInfo).port;
    this.urlValue = `http://127.0.0.1:${port}/v1`;
    return this.urlValue;
  }

  private async answer(req: import("node:http").IncomingMessage, res: ServerResponse, body: string): Promise<void> {
    this.check();
    const request = body ? (JSON.parse(body) as Record<string, unknown>) : {};
    this.requests.push(request);
    const header = req.headers.authorization;
    this.authorizations.set(request, Array.isArray(header) ? header.join(",") : (header ?? ""));
    const source = this.queue.shift() ?? this.fallback;
    const planned = typeof source === "function" ? await source(request, this.requests.length - 1) : source;
    if (res.destroyed || !res.writable) return;
    const reply = this.discoverBrowserTools(request, planned);
    if (reply.delayMs) await new Promise<void>((resolve) => setTimeout(resolve, reply.delayMs));
    // The app may have given up (Stop) while the answer was being held back.
    if (res.destroyed || !res.writable) return;
    if (reply.status !== undefined) {
      res.writeHead(reply.status, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: { message: "The stand-in model was told to fail.", type: "server_error" } }));
      return;
    }
    sseStart(res);
    if (reply.toolCalls && reply.toolCalls.length > 0) {
      sseToolCalls(res, reply.toolCalls);
      sseFinish(res, "tool_calls");
      return;
    }
    if (reply.streamed) {
      for (const piece of reply.streamed.chunks) {
        // The app may have given up (Stop) while the answer was still arriving.
        if (res.destroyed || !res.writable) return;
        sseText(res, piece);
        await new Promise<void>((resolve) => setTimeout(resolve, reply.streamed!.gapMs));
      }
      sseFinish(res, "stop");
      return;
    }
    sseText(res, reply.text ?? "");
    sseFinish(res, reply.finish ?? "stop");
  }

  // Only the scripted model adapts to deferred exposure. Pi must really return the
  // requested schemas on the next request. Never rerun a reply callback or retry a call.
  private discoverBrowserTools(request: Record<string, unknown>, planned: ScriptedReply): ScriptedReply {
    if (!planned.toolCalls?.length) return planned;
    const offered = toolNames(this, request);
    const missing = [...new Set(planned.toolCalls.map(([, name]) => name)
      .filter(name => name.startsWith(BROWSER_MCP_PREFIX) && !offered.includes(name)))];
    if (!missing.length) return planned;
    if (!offered.includes("tool_search")) throw new Error(`Cannot discover ${missing.join(", ")} without tool_search`);
    this.queue.unshift(next => {
      const schemas = toolNames(this, next);
      for (const name of missing) {
        if (!schemas.includes(name)) throw new Error(`tool_search did not expose ${name}`);
      }
      return planned;
    });
    return { toolCalls: missing.map((query, i) => [`discover-${this.requests.length}-${i}`, "tool_search", { query }]) };
  }

  /** The `Authorization` header the app sent with a request ("" when none). */
  authorizationOf(request: Record<string, unknown>): string {
    return this.authorizations.get(request) ?? "";
  }

  /** The requests received so far that carry `needle` anywhere in their body (as JSON text). */
  requestsContaining(needle: string): Record<string, unknown>[] {
    return this.requests.filter((request) => JSON.stringify(request).includes(needle));
  }

  async close(): Promise<void> {
    const server = this.server;
    if (!server) return;
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    this.server = null;
  }
}
