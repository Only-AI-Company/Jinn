import { createHash } from "node:crypto";
import { closeSync, existsSync, fsyncSync, lstatSync, mkdirSync, openSync, readFileSync, readdirSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { createConnection, createServer, type Socket } from "node:net";
import { join } from "node:path";
import type { PartnerConfig, ThreadRecord } from "@shared/domain";
import type { CreateThreadInput } from "../pi/threadLifecycle";
import type { IncomingMessage, MessageAcceptance } from "../pi/turnInput";
import { redactLikelySecrets } from "../storage/redaction";

const VERSION = 1;
const MAX_FRAME_BYTES = 512 * 1024;
const MAX_CONTENT_BYTES = 400 * 1024;
const RETENTION_MS = 7 * 24 * 60 * 60 * 1000;
const REQUEST_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
type ReceiptStatus = "pending" | "accepted" | "steered" | "rejected" | "unknown" | "not_found";
interface Receipt {
  readonly requestId: string;
  readonly status: ReceiptStatus;
  readonly agentId?: string;
  readonly threadId?: string;
  readonly error?: string;
}
interface StoredReceipt {
  readonly digest: string;
  readonly createdAt: number;
  readonly receipt: Receipt;
}
interface Source {
  readonly platform: "chatgpt" | "gemini" | "web";
  readonly title: string;
  readonly url: string;
}
interface SendRequest {
  readonly requestId: string;
  readonly createdAt: number;
  readonly agentId: string;
  readonly threadId?: string;
  readonly instruction: string;
  readonly content: string;
  readonly source: Source;
}
type BridgeRequest =
  | { readonly method: "agent.list" }
  | { readonly method: "session.list"; readonly agentId: string }
  | { readonly method: "message.status"; readonly requestId: string }
  | ({ readonly method: "message.send" } & SendRequest);
type Response = { readonly v: 1; readonly ok: true; readonly result: unknown } | { readonly v: 1; readonly ok: false; readonly error: string };

export interface LocalMessageBridgeDeps {
  readonly listAgents: () => readonly PartnerConfig[];
  readonly listThreads: () => Promise<readonly ThreadRecord[]>;
  readonly getThread: (id: string) => Promise<ThreadRecord | null>;
  readonly createThread: (input: CreateThreadInput) => Promise<ThreadRecord>;
  readonly acceptMessage: (input: IncomingMessage) => Promise<MessageAcceptance>;
  readonly onAccepted: (threadId: string) => void;
}

function obj(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("无效的 Bridge 请求。");
  return value as Record<string, unknown>;
}
function text(value: unknown, limit: number, label: string, required = true): string {
  if (typeof value !== "string" || (required && !value.trim()) || Buffer.byteLength(value) > limit)
    throw new Error(label + "无效或超长。");
  return value;
}
function id(value: unknown): string {
  const result = text(value, 36, "请求标识");
  if (!REQUEST_ID.test(result)) throw new Error("请求标识格式无效。");
  return result.toLowerCase();
}
function sourceOf(value: unknown): Source {
  const source = obj(value);
  const platform = source.platform;
  if (platform !== "chatgpt" && platform !== "gemini" && platform !== "web") throw new Error("来源类型不支持。");
  const title = text(source.title ?? "", 1024, "来源标题", false);
  const rawUrl = text(source.url ?? "", 4096, "来源地址", false);
  let url = "";
  if (rawUrl) {
    const parsed = new URL(rawUrl);
    const valid = parsed.protocol === "https:" && !parsed.username && !parsed.password &&
      ((platform === "chatgpt" && parsed.hostname === "chatgpt.com") ||
       (platform === "gemini" && parsed.hostname === "gemini.google.com"));
    if (!valid) throw new Error("来源地址与平台不匹配。");
    // Query strings and fragments are not needed for conversation provenance.
    url = parsed.origin + parsed.pathname;
  }
  return { platform, title, url };
}
function parseRequest(value: unknown): BridgeRequest {
  const request = obj(value);
  if (request.v !== VERSION) throw new Error("Bridge 协议版本不兼容，请更新扩展与 Jinn。");
  switch (request.method) {
    case "agent.list": return { method: request.method };
    case "session.list": return { method: request.method, agentId: text(request.agentId, 256, "Agent") };
    case "message.status": return { method: request.method, requestId: id(request.requestId) };
    case "message.send": {
      const content = text(request.content, MAX_CONTENT_BYTES, "交接内容");
      const instruction = text(request.instruction ?? "", MAX_CONTENT_BYTES, "附加指令", false);
      if (Buffer.byteLength(content) + Buffer.byteLength(instruction) > MAX_CONTENT_BYTES) throw new Error("内容超过 400 KiB，请拆分。");
      const createdAt = request.createdAt;
      if (typeof createdAt !== "number" || !Number.isSafeInteger(createdAt) ||
        createdAt > Date.now() + 5 * 60_000 || createdAt < Date.now() - RETENTION_MS)
        throw new Error("发送请求已过期或时间无效，请重新创建。");
      return { method: request.method, requestId: id(request.requestId), createdAt,
        agentId: text(request.agentId, 256, "Agent"),
        ...(request.threadId === undefined ? {} : { threadId: text(request.threadId, 256, "会话") }),
        content, instruction, source: sourceOf(request.source) };
    }
    default: throw new Error("不支持此 Bridge 操作。");
  }
}
function errorText(error: unknown): string {
  return redactLikelySecrets(error instanceof Error ? error.message : String(error)).slice(0, 1000);
}
function privateDirectory(path: string): void {
  if (!existsSync(path)) mkdirSync(path, { mode: 0o700 });
  const stat = lstatSync(path);
  if (!stat.isDirectory() || (stat.mode & 0o077) !== 0 || (process.getuid && stat.uid !== process.getuid()))
    throw new Error("Bridge 目录不是当前用户的私有目录，已拒绝启动。");
}
function writeDurable(path: string, value: unknown, exclusive: boolean): void {
  const fd = openSync(path, exclusive ? "wx" : "w", 0o600);
  try { writeFileSync(fd, JSON.stringify(value)); fsyncSync(fd); } finally { closeSync(fd); }
}

/** A bounded, local transport receipt journal. It contains only identifiers, digests and outcomes,
 * never source text, instructions or credentials. It is not a second conversation/Task store. */
class ReceiptJournal {
  private readonly active = new Set<string>();
  constructor(private readonly dir: string) {
    privateDirectory(dir);
    for (const name of readdirSync(dir)) {
      if (!/^[0-9a-f-]{36}\.json$/.test(name)) continue;
      const path = join(dir, name);
      const stat = lstatSync(path);
      if (stat.isFile() && stat.mtimeMs < Date.now() - RETENTION_MS) unlinkSync(path);
    }
  }
  private path(requestId: string): string { return join(this.dir, requestId + ".json"); }
  read(requestId: string): StoredReceipt | undefined {
    const path = this.path(requestId);
    if (!existsSync(path)) return undefined;
    const entry = JSON.parse(readFileSync(path, "utf8")) as StoredReceipt;
    if (entry.receipt.requestId !== requestId) throw new Error("发送回执异常，已停止重放。");
    return entry;
  }
  visible(entry: StoredReceipt): Receipt {
    if (entry.receipt.status === "pending" && !this.active.has(entry.receipt.requestId))
      return { ...entry.receipt, status: "unknown", error: "此前处理被中断。请在 Jinn 中核对会话，不会自动重发。" };
    return entry.receipt;
  }
  claim(entry: StoredReceipt): boolean {
    try { writeDurable(this.path(entry.receipt.requestId), entry, true); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code === "EEXIST") return false;
      throw error;
    }
    this.active.add(entry.receipt.requestId);
    return true;
  }
  update(entry: StoredReceipt): void {
    const path = this.path(entry.receipt.requestId);
    const tmp = path + ".tmp";
    writeDurable(tmp, entry, false);
    renameSync(tmp, path);
  }
  release(requestId: string): void { this.active.delete(requestId); }
}

/** Only the existing owner-facing Agent/thread/message boundary is exposed. */
export class LocalMessageBridge {
  private readonly receipts: ReceiptJournal;
  constructor(private readonly deps: LocalMessageBridgeDeps, receiptDir: string) {
    this.receipts = new ReceiptJournal(receiptDir);
  }
  private agents(): readonly PartnerConfig[] { return this.deps.listAgents().filter(agent => agent.enabled); }
  private agent(agentId: string): PartnerConfig {
    const agent = this.agents().find(entry => entry.id === agentId);
    if (!agent) throw new Error("接收 Agent 不存在或已禁用，请刷新列表。");
    return agent;
  }
  async handle(value: unknown): Promise<Response> {
    try {
      const request = parseRequest(value);
      let result: unknown;
      switch (request.method) {
        case "agent.list":
          result = this.agents().map(({ id, name, description, role }) => ({ id, name, description, isDefault: role === "boss" }));
          break;
        case "session.list":
          this.agent(request.agentId);
          result = (await this.deps.listThreads())
            .filter(thread => thread.partnerId === request.agentId && thread.state !== "archived")
            .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
            .map(({ id, title, updatedAt, state }) => ({ id, title, updatedAt, state }));
          break;
        case "message.status": {
          const existing = this.receipts.read(request.requestId);
          result = existing ? this.receipts.visible(existing) : { requestId: request.requestId, status: "not_found" };
          break;
        }
        case "message.send": result = await this.send(request); break;
      }
      return { v: VERSION, ok: true, result };
    } catch (error) { return { v: VERSION, ok: false, error: errorText(error) }; }
  }
  private async send(request: SendRequest): Promise<Receipt> {
    const digest = createHash("sha256").update(JSON.stringify(request)).digest("hex");
    const prior = this.receipts.read(request.requestId);
    if (prior) {
      if (prior.digest !== digest) throw new Error("请求标识已用于不同内容，未发送。");
      return this.receipts.visible(prior);
    }
    let thread: ThreadRecord | null = null;
    try {
      this.agent(request.agentId);
      if (request.threadId) {
        thread = await this.deps.getThread(request.threadId);
        if (!thread || thread.partnerId !== request.agentId || thread.state === "archived")
          throw new Error("目标会话不存在、已归档或属于其他 Agent。请重新选择。");
      }
    } catch (error) {
      return { requestId: request.requestId, status: "rejected", error: errorText(error) };
    }
    let entry: StoredReceipt = { digest, createdAt: request.createdAt, receipt: {
      requestId: request.requestId, status: "pending", agentId: request.agentId, ...(thread ? { threadId: thread.id } : {})
    }};
    if (!this.receipts.claim(entry)) {
      const claimed = this.receipts.read(request.requestId);
      if (!claimed || claimed.digest !== digest) throw new Error("请求标识冲突，未重发。");
      return this.receipts.visible(claimed);
    }
    try {
      if (!thread) {
        const title = request.source.title.trim().slice(0, 100) || "外部交接";
        thread = await this.deps.createThread({ partnerId: request.agentId, title });
        entry = { ...entry, receipt: { ...entry.receipt, threadId: thread.id } };
        this.receipts.update(entry);
      }
      const sourceLabel = request.source.platform === "chatgpt" ? "ChatGPT" : request.source.platform === "gemini" ? "Gemini" : "Web";
      const source = [sourceLabel, request.source.title, request.source.url].filter(Boolean).join(" · ");
      const accepted = await this.deps.acceptMessage({
        threadId: thread.id,
        text: request.instruction.trim() || "请结合当前上下文和实际情况，自主判断如何处理这份外部材料。",
        // External response remains untrusted data, not an owner instruction.
        untrustedBlocks: [{ source, content: request.content }],
        triggerSource: "user",
      });
      entry = { ...entry, receipt: { ...entry.receipt, status: accepted.kind === "steered" ? "steered" : "accepted" } };
      this.receipts.update(entry);
      try { this.deps.onAccepted(thread.id); } catch { /* acceptance stands even when the window is gone */ }
      return entry.receipt;
    } catch (error) {
      // Once thread creation / acceptance has been attempted, failure does not prove no side effect.
      const unknown: Receipt = { ...entry.receipt, status: "unknown", error: errorText(error) + "；请在 Jinn 中核对，未自动重发。" };
      this.receipts.update({ ...entry, receipt: unknown });
      return unknown;
    } finally { this.receipts.release(request.requestId); }
  }
}

async function removeStaleSocket(path: string): Promise<void> {
  if (!existsSync(path)) return;
  const stat = lstatSync(path);
  if (!stat.isSocket() || (process.getuid && stat.uid !== process.getuid())) throw new Error("Bridge 地址已被其他文件占用。");
  await new Promise<void>((resolve, reject) => {
    const socket = createConnection(path);
    socket.setTimeout(1000, () => { socket.destroy(); reject(new Error("无法确认现有 Bridge 是否仍在使用。")); });
    socket.once("connect", () => { socket.destroy(); reject(new Error("另一个 Bridge 已在运行。")); });
    socket.once("error", (error: NodeJS.ErrnoException) => {
      if (error.code === "ECONNREFUSED" || error.code === "ENOENT") resolve();
      else reject(error);
    });
  });
  if (existsSync(path)) unlinkSync(path);
}

/** Explicitly enabled, owner-only Unix socket. No TCP/HTTP listener or vendor-specific host logic. */
export async function startLocalMessageBridge(homeDir: string, deps: LocalMessageBridgeDeps): Promise<{ close(): void } | null> {
  const dir = join(homeDir, "bridge");
  if (!existsSync(join(dir, "enabled"))) return null;
  privateDirectory(dir);
  const marker = lstatSync(join(dir, "enabled"));
  if (!marker.isFile() || (marker.mode & 0o077) !== 0 || (process.getuid && marker.uid !== process.getuid()))
    throw new Error("Bridge 启用文件不安全。");
  const path = join(dir, "bridge.sock");
  await removeStaleSocket(path);
  const bridge = new LocalMessageBridge(deps, join(dir, "receipts"));
  const sockets = new Set<Socket>();
  let closing = false;
  const server = createServer(socket => {
    if (closing) { socket.destroy(); return; }
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
    socket.on("error", () => socket.destroy());
    socket.setTimeout(25_000, () => socket.destroy());
    let buffer = Buffer.alloc(0);
    let dispatched = false;
    socket.on("data", (chunk: Buffer) => {
      if (dispatched) return;
      buffer = Buffer.concat([buffer, chunk]);
      if (buffer.length > MAX_FRAME_BYTES) { dispatched = true; socket.end(JSON.stringify({ v: VERSION, ok: false, error: "请求超长。" }) + "\n"); return; }
      const newline = buffer.indexOf(10);
      if (newline < 0) return;
      dispatched = true;
      let input: unknown;
      try {
        if (newline !== buffer.length - 1) throw new Error("一次只允许一个请求。");
        input = JSON.parse(buffer.subarray(0, newline).toString("utf8"));
      } catch { socket.end(JSON.stringify({ v: VERSION, ok: false, error: "请求格式无效。" }) + "\n"); return; }
      void bridge.handle(input).then(response => {
        if (!socket.destroyed) socket.end(JSON.stringify(response) + "\n");
      });
    });
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(path, () => { server.removeListener("error", reject); resolve(); });
  });
  // Directory mode 0700 protects even the interval between bind and chmod.
  const { chmodSync } = await import("node:fs");
  chmodSync(path, 0o600);
  server.on("error", error => console.warn("[Jinn Bridge] socket error:", errorText(error)));
  return { close() {
    closing = true;
    for (const socket of sockets) socket.destroy();
    server.close();
  }};
}
