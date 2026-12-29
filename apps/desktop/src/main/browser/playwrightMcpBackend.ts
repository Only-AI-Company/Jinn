import { createRequire } from "node:module";
import { basename, join } from "node:path";
import { pathToFileURL } from "node:url";

export interface PlaywrightMcpConfig {
  readonly browser?: {
    readonly cdpEndpoint?: string;
    readonly cdpTimeout?: number;
  };
  readonly capabilities?: readonly string[];
  readonly snapshot?: { readonly mode?: "full" | "none" };
  readonly codegen?: "typescript" | "python" | "java" | "csharp" | "none";
  readonly imageResponses?: "allow" | "omit" | "only";
  readonly filePaths?: "relative" | "absolute";
  readonly webmcp?: boolean;
  readonly allowUnrestrictedFileAccess?: boolean;
  readonly outputDir?: string;
  readonly timeouts?: {
    readonly action?: number;
    readonly navigation?: number;
    readonly settle?: number;
    readonly idle?: number;
  };
  readonly redactUrlParams?: readonly string[];
}

export interface JsonRpcMessage {
  readonly jsonrpc?: string;
  readonly id?: string | number | null;
  readonly method?: string;
  readonly params?: unknown;
  readonly result?: unknown;
  readonly error?: unknown;
}

export interface McpServerTransport {
  onmessage?: (message: JsonRpcMessage) => void;
  onclose?: () => void;
  onerror?: (error: Error) => void;
  start(): Promise<void>;
  close(): Promise<void>;
  send(message: JsonRpcMessage): Promise<void>;
}

export interface McpServerLike {
  connect(transport: McpServerTransport): Promise<void>;
  close(): Promise<void>;
}

export type ContextGetter = () => Promise<import("playwright").BrowserContext>;
export type CreateConnectionFn = (config?: PlaywrightMcpConfig, contextGetter?: ContextGetter) => Promise<McpServerLike>;

export interface PendingCall {
  readonly resolve: (response: JsonRpcMessage) => void;
  readonly reject: (error: Error) => void;
}

export interface ActiveMcpBackend {
  readonly id: string;
  readonly cdpEndpoint: string;
  readonly server: McpServerLike;
  readonly transport: McpServerTransport;
  readonly pending: Map<string | number, PendingCall>;
  nextInternalId: number;
  lastActiveAt: number;
}

/**
 * Playwright MCP tools withheld from the boss:
 * - `browser_run_code_unsafe`: arbitrary Node/Playwright script outside Jinn's rules.
 * - `browser_close`: closes every tab at once; single-tab close is `browser_tabs { action: "close" }`.
 * - `browser_network_requests` / `browser_network_request`: raw HTTP traffic inspection, noisy and token-heavy.
 * - `browser_emulate_media` / `browser_mouse_move_xy`: low-level testing primitives not needed for normal browsing.
 */
export const DISABLED_MCP_TOOLS = new Set([
  "browser_run_code_unsafe",
  "browser_close",
  "browser_network_requests",
  "browser_network_request",
  "browser_emulate_media",
  "browser_mouse_move_xy",
]);
export const OUTPUT_DIR_FILENAME_TOOLS = new Set(["browser_take_screenshot", "browser_pdf_save"]);

export function loadPlaywrightCreateConnection(): CreateConnectionFn {
  const req = createRequire(import.meta.url);
  const mod = req("@playwright/mcp") as { readonly createConnection?: CreateConnectionFn };
  if (typeof mod.createConnection !== "function") {
    throw new Error("未找到 @playwright/mcp 的 createConnection 入口，请重新安装依赖后重试。");
  }
  return mod.createConnection;
}

export function sanitizeMcpOutputFilename(raw: string, outputDir: string): string {
  const cleanBase = basename(raw.replace(/\\/gu, "/")).replace(/[^\w.\-\u4e00-\u9fa5]/gu, "_");
  const safe = cleanBase && cleanBase !== "." && cleanBase !== ".." ? cleanBase : `capture-${Date.now()}.png`;
  return join(outputDir, safe);
}

export async function createPlaywrightMcpBackend(
  createConnection: CreateConnectionFn,
  id: string,
  cdpEndpoint: string,
  outputDir: string,
  contextGetter?: ContextGetter,
): Promise<ActiveMcpBackend> {
  const config: PlaywrightMcpConfig = {
    browser: cdpEndpoint.trim() ? { cdpEndpoint, cdpTimeout: 30_000 } : { cdpTimeout: 30_000 },
    capabilities: ["core", "vision", "pdf"],
    snapshot: { mode: "none" },
    codegen: "none",
    imageResponses: "allow",
    filePaths: "absolute",
    webmcp: false,
    allowUnrestrictedFileAccess: true,
    outputDir,
    timeouts: { action: 20_000, navigation: 45_000, settle: 500, idle: 0 },
    redactUrlParams: ["access_token", "token", "code", "id_token", "api_key", "key"],
  };

  const server = await createConnection(config, contextGetter);
  const pending = new Map<string | number, PendingCall>();
  const transport: McpServerTransport = {
    async start(): Promise<void> {},
    async close(): Promise<void> {
      for (const call of pending.values()) call.reject(new Error("Playwright MCP 会话已关闭"));
      pending.clear();
    },
    async send(msg: JsonRpcMessage): Promise<void> {
      if (typeof msg.method === "string" && msg.id !== undefined && msg.id !== null) {
        const reply: JsonRpcMessage =
          msg.method === "roots/list"
            ? {
                jsonrpc: "2.0",
                id: msg.id,
                result: { roots: [{ uri: pathToFileURL(outputDir).href, name: "jinn-playwright-output" }] },
              }
            : { jsonrpc: "2.0", id: msg.id, error: { code: -32601, message: `Unsupported client method: ${msg.method}` } };
        queueMicrotask(() => transport.onmessage?.(reply));
        return;
      }
      if (msg.id !== undefined && msg.id !== null) {
        const call = pending.get(msg.id);
        if (call) {
          pending.delete(msg.id);
          call.resolve(msg);
        }
      }
    },
  };
  await server.connect(transport);
  return { id, cdpEndpoint, server, transport, pending, nextInternalId: 10, lastActiveAt: Date.now() };
}

export const PLAYWRIGHT_RPC_TIMEOUT_MS = 120_000;
/** The outer Pi request must outlive a cold CDP connection and the inner RPC deadline. */
export const BROWSER_MCP_CLIENT_TIMEOUT_SECONDS = 180;

export function sendBackendRpcAndAwait(
  backend: ActiveMcpBackend,
  message: JsonRpcMessage,
  signal: AbortSignal,
): Promise<JsonRpcMessage> {
  const requestId = message.id!;
  return new Promise<JsonRpcMessage>((resolve, reject) => {
    if (signal.aborted) {
      reject(new Error("浏览器请求已取消"));
      return;
    }
    const cleanup = (): void => {
      clearTimeout(timer);
      signal.removeEventListener("abort", onAbort);
      backend.pending.delete(requestId);
    };
    const cancel = (error: Error): void => {
      cleanup();
      // Match the original JSON-RPC id, including its type. The deadline is cancellation too.
      try {
        backend.transport.onmessage?.({
          jsonrpc: "2.0",
          method: "notifications/cancelled",
          params: { requestId },
        });
      } catch {
        // The transport may already have closed; the original deadline/abort still wins.
      } finally {
        reject(error);
      }
    };
    const onAbort = (): void => cancel(new Error("浏览器请求已取消"));
    const timer = setTimeout(() => {
      cancel(new Error(`Playwright MCP request timed out (${message.method ?? "unknown"})`));
    }, PLAYWRIGHT_RPC_TIMEOUT_MS);
    signal.addEventListener("abort", onAbort, { once: true });
    backend.pending.set(requestId, {
      resolve: (response) => {
        cleanup();
        resolve(response);
      },
      reject: (err) => {
        cleanup();
        reject(err);
      },
    });
    backend.lastActiveAt = Date.now();
    backend.transport.onmessage?.(message);
  });
}

export async function closePlaywrightMcpBackend(backend: ActiveMcpBackend): Promise<void> {
  for (const call of backend.pending.values()) call.reject(new Error("Playwright MCP 会话已重置"));
  backend.pending.clear();
  await backend.server.close().catch(() => undefined);
}
