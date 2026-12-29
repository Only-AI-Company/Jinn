import { randomBytes, randomUUID } from "node:crypto";
import { mkdirSync } from "node:fs";
import { createServer, type IncomingMessage, type Server as HttpServer, type ServerResponse } from "node:http";
import { BROWSER_SESSION_HEADER, type PiLoadedMcpServerEntry } from "../pi/mcpConfigLoader";
import {
  BROWSER_MCP_CLIENT_TIMEOUT_SECONDS,
  closePlaywrightMcpBackend,
  createPlaywrightMcpBackend,
  DISABLED_MCP_TOOLS,
  loadPlaywrightCreateConnection,
  sanitizeMcpOutputFilename,
  sendBackendRpcAndAwait,
  type ActiveMcpBackend,
  type CreateConnectionFn,
  type JsonRpcMessage,
} from "./playwrightMcpBackend";
import { argumentsForPlaywright, presentPlaywrightTools } from "./playwrightToolSurface";
import { browserSessionKey, type BrowserRuntimeTarget } from "./browserRuntime";
import { browserMcpUrlViolation } from "./browserUrl";

export type { JsonRpcMessage };

export type ProfileCdpRouteTarget = BrowserRuntimeTarget;

/**
 * Runs the tool on an identity's own backend. `signal` replaces the request's own signal when the host
 * cuts the call short. `insteadOf` runs another of the browser's tools on the same backend — what a
 * repair needs when the page must be read again before the call is made a second time.
 */
export type PlaywrightToolExecute = (
  target?: ProfileCdpRouteTarget,
  signal?: AbortSignal,
  insteadOf?: { readonly tool: string; readonly arguments: Readonly<Record<string, unknown>> },
) => Promise<JsonRpcMessage>;

export type PlaywrightToolCallInterceptor = (
  toolName: string,
  args: Readonly<Record<string, unknown>>,
  signal: AbortSignal,
  execute: PlaywrightToolExecute,
  sessionId?: string,
) => Promise<JsonRpcMessage>;

const SESSION_IDLE_TTL_MS = 30 * 60 * 1000;

function readRequestBody(req: IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    req.on("error", reject);
  });
}

/**
 * Hosts Microsoft's official `@playwright/mcp` behind an authenticated loopback Streamable HTTP
 * endpoint wired into Pi 1.8.0's native `createMcpExtension`, with 1-to-1 dedicated Playwright
 * backends per browser identity so switching profiles never drops live Chrome connections.
 */
export class PlaywrightMcpHost {
  private httpServer: HttpServer | null = null;
  private listenPort = 0;
  private readonly authToken = randomBytes(24).toString("hex");
  /** Tool calls being answered, by request id, so a cancellation can end the one it names. */
  private readonly inflightCalls = new Map<string, AbortController>();
  private readonly sessions = new Map<string, ActiveMcpBackend>();
  private readonly creatingSessions = new Map<string, Promise<ActiveMcpBackend>>();
  private readonly profileBackends = new Map<string, ActiveMcpBackend>();
  private readonly creatingProfileBackends = new Map<string, Promise<ActiveMcpBackend>>();
  /** Bumped on evict/reset and on every new backend request, so superseded creations discard themselves. */
  private readonly profileBackendSeq = new Map<string, number>();
  private closed = false;
  private readonly createConnection: CreateConnectionFn;

  constructor(
    private readonly defaultCdpEndpoint: string,
    private readonly outputDir: string,
    private readonly onToolCall?: PlaywrightToolCallInterceptor,
    private readonly profileOutputDir?: (profileId: string) => string,
  ) {
    mkdirSync(outputDir, { recursive: true });
    this.createConnection = loadPlaywrightCreateConnection();
  }

  async start(): Promise<string> {
    if (this.httpServer && this.listenPort > 0) return this.url();
    const server = createServer((req, res) => {
      void this.handleHttp(req, res);
    });
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(0, "127.0.0.1", () => {
        server.off("error", reject);
        resolve();
      });
    });
    const addr = server.address();
    if (!addr || typeof addr === "string") {
      server.close();
      throw new Error("无法启动内置 Playwright MCP 本地服务。");
    }
    this.httpServer = server;
    this.listenPort = addr.port;
    return this.url();
  }

  url(): string {
    if (!this.listenPort) throw new Error("内置 Playwright MCP 服务尚未启动。");
    return `http://127.0.0.1:${this.listenPort}/mcp`;
  }

  toPiMcpEntry(): PiLoadedMcpServerEntry {
    return {
      name: "browser",
      config: {
        url: this.url(),
        headers: { Authorization: `Bearer ${this.authToken}` },
        enabled: true,
        exposure: "deferred",
        timeout: BROWSER_MCP_CLIENT_TIMEOUT_SECONDS,
      },
      source: "builtin:playwright-mcp",
      scope: "global",
    };
  }

  /** Cleanly closes and evicts ONLY the direct Playwright backend bound to `profileId`. */
  async evictProfileBackend(profileId: string, threadId?: string): Promise<void> {
    if (threadId) return this.evictBackend(browserSessionKey(profileId, threadId));
    const keys = [...this.trackedProfileIds()].filter(key => key === profileId || key.startsWith(profileId + "/"));
    await Promise.all(keys.map(key => this.evictBackend(key)));
  }

  async evictThread(threadId: string): Promise<void> {
    const keys = [...this.trackedProfileIds()].filter(key => key.endsWith("/" + encodeURIComponent(threadId)));
    await Promise.all(keys.map(key => this.evictBackend(key)));
  }

  private async evictBackend(profileId: string): Promise<void> {
    this.bumpProfileBackendSeq(profileId);
    const existing = this.profileBackends.get(profileId);
    if (!existing) return;
    this.profileBackends.delete(profileId);
    await closePlaywrightMcpBackend(existing);
  }

  /** Evicts all per-profile Playwright backends while keeping Pi's HTTP MCP control sessions intact. */
  async evictAllProfileBackends(): Promise<void> {
    for (const profileId of this.trackedProfileIds()) this.bumpProfileBackendSeq(profileId);
    const backends = Array.from(this.profileBackends.values());
    this.profileBackends.clear();
    await Promise.all(backends.map((backend) => closePlaywrightMcpBackend(backend)));
  }

  async resetSessions(): Promise<void> {
    for (const profileId of this.trackedProfileIds()) this.bumpProfileBackendSeq(profileId);
    const all = [...this.sessions.values(), ...this.profileBackends.values()];
    this.sessions.clear();
    this.profileBackends.clear();
    await Promise.all(all.map((backend) => closePlaywrightMcpBackend(backend)));
  }

  async close(): Promise<void> {
    this.closed = true;
    await this.resetSessions();
    const server = this.httpServer;
    this.httpServer = null;
    this.listenPort = 0;
    if (!server) return;
    await new Promise<void>((resolve) => {
      server.close(() => resolve());
    });
  }

  private bumpProfileBackendSeq(profileId: string): number {
    const next = (this.profileBackendSeq.get(profileId) ?? 0) + 1;
    this.profileBackendSeq.set(profileId, next);
    return next;
  }

  private trackedProfileIds(): Set<string> {
    const ids = new Set<string>(this.profileBackends.keys());
    for (const key of this.creatingProfileBackends.keys()) ids.add(key.split("::")[0] ?? key);
    return ids;
  }

  private pruneIdleSessions(): void {
    const cutoff = Date.now() - SESSION_IDLE_TTL_MS;
    for (const [id, session] of this.sessions) {
      if (session.pending.size === 0 && session.lastActiveAt < cutoff) {
        this.sessions.delete(id);
        void closePlaywrightMcpBackend(session);
      }
    }
  }

  private async handleHttp(req: IncomingMessage, res: ServerResponse): Promise<void> {
    if (req.headers.authorization !== `Bearer ${this.authToken}`) {
      res.writeHead(401, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: "Unauthorized" }));
      return;
    }

    this.pruneIdleSessions();
    const sessionIdHeader = typeof req.headers["mcp-session-id"] === "string" ? req.headers["mcp-session-id"] : "";

    if (req.method === "DELETE") {
      const existing = sessionIdHeader ? this.sessions.get(sessionIdHeader) : undefined;
      if (existing) {
        this.sessions.delete(existing.id);
        await closePlaywrightMcpBackend(existing);
      }
      res.writeHead(200);
      res.end();
      return;
    }

    if (req.method !== "POST") {
      res.writeHead(405, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: "Method Not Allowed" }));
      return;
    }

    let message: JsonRpcMessage;
    try {
      message = JSON.parse(await readRequestBody(req)) as JsonRpcMessage;
    } catch {
      res.writeHead(400, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: "Invalid JSON-RPC payload" }));
      return;
    }

    const abortController = new AbortController();
    const onClose = (): void => {
      if (!res.writableEnded) abortController.abort();
    };
    res.once("close", onClose);

    // Request ids are only unique within one connection, so a call is known by its session too.
    const callKey = message.id === undefined || message.id === null ? null : `${sessionIdHeader ?? ""}#${String(message.id)}`;
    if (callKey && message.method === "tools/call") this.inflightCalls.set(callKey, abortController);

    try {
      let session = sessionIdHeader ? this.sessions.get(sessionIdHeader) : undefined;
      if (!session) {
        if (sessionIdHeader && message.method !== "initialize") {
          res.writeHead(404, { "content-type": "application/json" });
          res.end(JSON.stringify({ error: "MCP session not found or expired" }));
          return;
        }
        session = await this.getOrCreateSession(sessionIdHeader || randomUUID());
      }
      session.lastActiveAt = Date.now();

      const responseHeaders: Record<string, string> = {
        "content-type": "application/json",
        "mcp-session-id": session.id,
      };

      if (message.id === undefined || message.id === null) {
        session.transport.onmessage?.(message);
        res.writeHead(202, responseHeaders);
        res.end();
        return;
      }

      const sessionContext = req.headers[BROWSER_SESSION_HEADER];
      const reply = await this.dispatchRequest(session, message, abortController.signal, typeof sessionContext === "string" ? sessionContext : undefined);
      if (!res.writableEnded) {
        res.writeHead(200, responseHeaders);
        res.end(JSON.stringify(reply));
      }
    } catch (error) {
      if (!res.writableEnded) {
        res.writeHead(500, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            jsonrpc: "2.0",
            id: message.id ?? null,
            error: { code: -32603, message: error instanceof Error ? error.message : String(error) },
          }),
        );
      }
    } finally {
      res.off("close", onClose);
      if (callKey) this.inflightCalls.delete(callKey);
      // Pi's client does not drop the request when Stop is pressed; it posts this notification. It is
      // what ends the call on this side — without it the operation runs on and holds the browser.
      // A notification has no id of its own, so it is answered here and nowhere else.
      if (message.method === "notifications/cancelled") {
        const requestId = (message.params as { readonly requestId?: unknown } | undefined)?.requestId;
        this.inflightCalls.get(`${sessionIdHeader ?? ""}#${String(requestId)}`)?.abort();
        if (!res.writableEnded) {
          res.writeHead(202);
          res.end();
        }
      }
    }
  }

  private async dispatchRequest(
    session: ActiveMcpBackend,
    message: JsonRpcMessage,
    signal: AbortSignal,
    sessionId?: string,
  ): Promise<JsonRpcMessage> {
    if (message.method === "tools/call") {
      const params = (message.params ?? {}) as { readonly name?: string; readonly arguments?: Record<string, unknown> };
      const toolName = typeof params.name === "string" ? params.name : "";
      if (DISABLED_MCP_TOOLS.has(toolName)) {
        return {
          jsonrpc: "2.0",
          id: message.id ?? null,
          result: {
            isError: true,
            content: [
              {
                type: "text",
                text: `安全红线已禁用 ${toolName}（不在沙箱内执行任意宿主机代码）。请改用页面内沙箱执行的 browser_evaluate，或标准交互工具 browser_click / browser_press_key / browser_type。`,
              },
            ],
          },
        };
      }
      const rawArgs = params.arguments && typeof params.arguments === "object" ? { ...params.arguments } : {};
      const urlViolation = browserMcpUrlViolation(toolName, rawArgs);
      if (urlViolation) {
        return {
          jsonrpc: "2.0",
          id: message.id ?? null,
          result: {
            isError: true,
            content: [
              {
                type: "text",
                text: `### Error\nError: ${urlViolation}。浏览器工具只允许打开 http/https 网页（或 about:blank），不会打开本地文件或自定义协议。`,
              },
            ],
          },
        };
      }
      // Contain EVERY tool's `filename` argument inside `outputDir` (not just screenshot/pdf) so
      // `browser_snapshot` / `browser_find` / `browser_evaluate` / `browser_console_messages` can
      // never write outside the artifacts directory under `allowUnrestrictedFileAccess: true`.
      const forward: PlaywrightToolExecute = async (target, hostSignal, insteadOf) => {
        const callSignal = hostSignal ?? signal;
        const outputDir = target ? this.profileOutputDir?.(browserSessionKey(target.profileId, target.threadId)) ?? this.outputDir : this.outputDir;
        const forwardedArgs = { ...(insteadOf?.arguments ?? rawArgs) };
        if (typeof forwardedArgs.filename === "string" && forwardedArgs.filename.trim()) {
          forwardedArgs.filename = sanitizeMcpOutputFilename(forwardedArgs.filename.trim(), outputDir);
        }
        // The declared intent stays with the host; the selected identity owns the output file.
        const outgoing: JsonRpcMessage = {
          ...message,
          params: { ...params, name: insteadOf?.tool ?? toolName, arguments: argumentsForPlaywright(forwardedArgs) },
        };
        if (!target) return sendBackendRpcAndAwait(session, outgoing, callSignal);
        const backend = await this.getOrCreateProfileBackend(target);
        const internalId = backend.nextInternalId++;
        const reply = await sendBackendRpcAndAwait(backend, { ...outgoing, id: internalId }, callSignal);
        return { ...reply, id: message.id ?? null };
      };
      if (!this.onToolCall) return forward();
      const intercepted = await this.onToolCall(toolName, rawArgs, signal, forward, sessionId);
      // Host-generated errors/receipts must answer the same JSON-RPC request too.
      return { ...intercepted, id: message.id ?? null };
    }

    const reply = await sendBackendRpcAndAwait(session, message, signal);
    return message.method === "tools/list" ? presentPlaywrightTools(reply) : reply;
  }

  private getOrCreateSession(id: string): Promise<ActiveMcpBackend> {
    const existing = this.sessions.get(id);
    if (existing) return Promise.resolve(existing);
    const inFlight = this.creatingSessions.get(id);
    if (inFlight) return inFlight;
    let resolveTracked!: Promise<ActiveMcpBackend>;
    const creating = createPlaywrightMcpBackend(this.createConnection, id, this.defaultCdpEndpoint, this.outputDir)
      .then(async (backend) => {
        if (this.closed) {
          await closePlaywrightMcpBackend(backend);
          throw new Error("Playwright MCP 会话已关闭，请重试。");
        }
        this.sessions.set(id, backend);
        return backend;
      })
      .finally(() => {
        if (this.creatingSessions.get(id) === resolveTracked) this.creatingSessions.delete(id);
      });
    resolveTracked = creating;
    this.creatingSessions.set(id, creating);
    return creating;
  }

  private async getOrCreateProfileBackend(target: ProfileCdpRouteTarget): Promise<ActiveMcpBackend> {
    const { cdpEndpoint, contextGetter } = target;
    const profileId = browserSessionKey(target.profileId, target.threadId);
    if (this.closed) throw new Error("Playwright MCP 服务已关闭，请重新启动浏览器。");
    const existing = this.profileBackends.get(profileId);
    if (existing && existing.cdpEndpoint === cdpEndpoint) {
      existing.lastActiveAt = Date.now();
      return existing;
    }
    if (existing && existing.cdpEndpoint !== cdpEndpoint) {
      await this.evictBackend(profileId);
    }
    const key = `${profileId}::${cdpEndpoint}`;
    const inFlight = this.creatingProfileBackends.get(key);
    if (inFlight) return inFlight;
    const seq = this.bumpProfileBackendSeq(profileId);
    let resolveTracked!: Promise<ActiveMcpBackend>;
    const creating = (async (): Promise<ActiveMcpBackend> => {
      let backend: ActiveMcpBackend | null = null;
      try {
        backend = await createPlaywrightMcpBackend(
          this.createConnection,
          `profile:${profileId}`,
          cdpEndpoint,
          this.profileOutputDir?.(profileId) ?? this.outputDir,
          contextGetter,
        );
        if (this.closed || this.profileBackendSeq.get(profileId) !== seq) {
          throw new Error("浏览器后端已被新的请求替换，请重试。");
        }
        await sendBackendRpcAndAwait(
          backend,
          {
            jsonrpc: "2.0",
            id: 1,
            method: "initialize",
            params: {
              protocolVersion: "2024-11-05",
              capabilities: {},
              clientInfo: { name: "jinn-profile-bridge", version: "2.0.0" },
            },
          },
          new AbortController().signal,
        );
        if (this.closed || this.profileBackendSeq.get(profileId) !== seq) {
          throw new Error("浏览器后端已被新的请求替换，请重试。");
        }
        backend.transport.onmessage?.({ jsonrpc: "2.0", method: "notifications/initialized" });
        const current = this.profileBackends.get(profileId);
        if (current && current !== backend) await closePlaywrightMcpBackend(current);
        this.profileBackends.set(profileId, backend);
        return backend;
      } catch (error) {
        if (backend) await closePlaywrightMcpBackend(backend).catch(() => undefined);
        throw error;
      }
    })().finally(() => {
      if (this.creatingProfileBackends.get(key) === resolveTracked) this.creatingProfileBackends.delete(key);
    });
    resolveTracked = creating;
    this.creatingProfileBackends.set(key, creating);
    return creating;
  }
}
