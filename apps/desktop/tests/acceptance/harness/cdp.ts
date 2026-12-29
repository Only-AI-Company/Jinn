/**
 * The piece of the Chrome DevTools Protocol the acceptance suite uses: evaluate in the page, send
 * input, take screenshots, read console errors. One connection to one target (a page, or the browser).
 */

export interface CdpEvent {
  readonly method: string;
  readonly params: unknown;
}

interface SocketLike {
  send(data: string): void;
  close(): void;
  addEventListener(type: "message", listener: (event: { data: string }) => void): void;
  addEventListener(type: "open" | "error" | "close", listener: () => void): void;
}
type SocketConstructor = new (url: string) => SocketLike;

interface Pending {
  readonly method: string;
  readonly resolve: (value: unknown) => void;
  readonly reject: (error: Error) => void;
}

export class CdpConnection {
  /** Everything the target reported since the connection opened (console, exceptions, log entries). */
  readonly events: CdpEvent[] = [];

  private nextId = 0;
  private readonly pending = new Map<number, Pending>();
  private closed = false;

  private constructor(private readonly socket: SocketLike) {
    socket.addEventListener("message", (event) => this.onMessage(event.data));
    socket.addEventListener("close", () => this.onClosed());
    socket.addEventListener("error", () => this.onClosed());
  }

  static connect(url: string): Promise<CdpConnection> {
    const Socket = (globalThis as unknown as { WebSocket?: SocketConstructor }).WebSocket;
    if (!Socket) return Promise.reject(new Error("This Node has no global WebSocket; Node 22 or later is needed."));
    return new Promise((resolve, reject) => {
      const socket = new Socket(url);
      const connection = new CdpConnection(socket);
      socket.addEventListener("open", () => resolve(connection));
      socket.addEventListener("error", () => reject(new Error(`Could not connect to ${url}`)));
    });
  }

  private onMessage(data: string): void {
    const message = JSON.parse(data) as { id?: number; method?: string; params?: unknown; result?: unknown; error?: unknown };
    if (message.id !== undefined) {
      const waiter = this.pending.get(message.id);
      if (!waiter) return;
      this.pending.delete(message.id);
      if (message.error) waiter.reject(new Error(`${waiter.method}: ${JSON.stringify(message.error)}`));
      else waiter.resolve(message.result);
      return;
    }
    if (message.method) this.events.push({ method: message.method, params: message.params });
  }

  private onClosed(): void {
    this.closed = true;
    for (const waiter of this.pending.values()) waiter.reject(new Error(`${waiter.method}: the connection closed`));
    this.pending.clear();
  }

  send<T>(method: string, params: Record<string, unknown> = {}): Promise<T> {
    if (this.closed) return Promise.reject(new Error(`${method}: the connection is closed`));
    const id = ++this.nextId;
    return new Promise<T>((resolve, reject) => {
      this.pending.set(id, { method, resolve: (value) => resolve(value as T), reject });
      this.socket.send(JSON.stringify({ id, method, params }));
    });
  }

  /** Runs `expression` in the page and returns its value. Throws with the page's own error text. */
  async evaluate<T>(expression: string): Promise<T> {
    const result = await this.send<{ result: { value?: unknown }; exceptionDetails?: { text?: string; exception?: { description?: string } } }>(
      "Runtime.evaluate",
      { expression, awaitPromise: true, returnByValue: true },
    );
    if (result.exceptionDetails) {
      const details = result.exceptionDetails;
      throw new Error(`In the page: ${details.exception?.description ?? details.text ?? "unknown error"}`);
    }
    return result.result.value as T;
  }

  close(): void {
    if (!this.closed) this.socket.close();
    this.onClosed();
  }
}
