import type { JinnHostBridge } from "./bridge";
import { isRefusingFacet } from "./scope";

/**
 * Every host call a tool waits on is bounded and cancellable, from one place.
 *
 * Pi's cancel is cooperative: it hands a tool an abort signal and still awaits the tool's return.
 * A host call that never settles would therefore keep a turn open forever. The host wraps the
 * bridge it registers with `withCallDeadlines`, and a tool that wants Stop to reach its call in
 * flight uses `getToolHostBridge(signal)`. A third-party extension that only calls
 * `getJinnHostBridge()` still gets the deadlines.
 */

interface CallSite {
  readonly namespace: string;
  readonly name: string;
}

type Call = (this: unknown, ...args: never[]) => unknown;

function isThenable(value: unknown): value is PromiseLike<unknown> {
  return typeof value === "object" && value !== null && typeof (value as PromiseLike<unknown>).then === "function";
}

/**
 * The same bridge with every function replaced by `wrap`'s version. Built from the bridge's own keys,
 * so the cast only restores the static type the object already has.
 */
function mapBridgeCalls(bridge: JinnHostBridge, wrap: (call: Call, at: CallSite) => Call): JinnHostBridge {
  const mapped: Record<string, unknown> = {
    protocolVersion: bridge.protocolVersion,
    resolveThreadId: bridge.resolveThreadId,
  };
  for (const [namespace, section] of Object.entries(bridge)) {
    if (namespace === "protocolVersion" || namespace === "resolveThreadId") continue;
    if (typeof section !== "object" || section === null) continue;
    // A facet that refuses keeps refusing as it is: there is nothing in it to bound.
    if (isRefusingFacet(section)) {
      mapped[namespace] = section;
      continue;
    }
    const wrappedSection: Record<string, unknown> = {};
    for (const [name, member] of Object.entries(section)) {
      wrappedSection[name] = typeof member === "function" ? wrap(member as Call, { namespace, name }) : member;
    }
    mapped[namespace] = wrappedSection;
  }
  return mapped as unknown as JinnHostBridge;
}

/**
 * Only calls that return a promise are wrapped; a synchronous member keeps returning what it returns.
 * `refuse`, when given, answers for the member without calling it.
 */
function mapAsyncCalls(
  bridge: JinnHostBridge,
  wrapPromise: (run: () => Promise<unknown>, at: CallSite) => Promise<unknown>,
  refuse?: () => Promise<never> | undefined,
): JinnHostBridge {
  return mapBridgeCalls(bridge, (call, at) =>
    function (this: unknown, ...args: never[]) {
      const refused = refuse?.();
      if (refused) return refused;
      const result = call.apply(this, args);
      return isThenable(result) ? wrapPromise(() => Promise.resolve(result), at) : result;
    },
  );
}

/** "A call was cancelled" — distinct from a failure of the call itself. */
export class HostCallAbortedError extends Error {
  constructor() {
    super("这次调用已取消：用户停止了这一轮，宿主不再等待它的结果。");
    this.name = "HostCallAbortedError";
  }
}

/** "A call did not return in time" — it may or may not have taken effect. */
export class HostCallDeadlineError extends Error {
  constructor(at: CallSite, deadlineMs: number) {
    super(
      `宿主操作「${at.namespace}.${at.name}」超过 ${Math.round(deadlineMs / 1000)} 秒没有返回，宿主不再等待；它可能已经生效，继续之前请先确认当前状态。`,
    );
    this.name = "HostCallDeadlineError";
    this.callSite = at;
  }
  readonly callSite: CallSite;
}

/**
 * A bridge whose every pending call rejects at once when `signal` aborts, whatever the underlying work does.
 * A call made after that is refused before it starts: the work behind it never begins.
 */
export function cancellableBridge(bridge: JinnHostBridge, signal: AbortSignal): JinnHostBridge {
  return mapAsyncCalls(
    bridge,
    (run) =>
      new Promise((resolve, reject) => {
        const onAbort = (): void => reject(new HostCallAbortedError());
        signal.addEventListener("abort", onAbort, { once: true });
        run().then(
          (value) => {
            signal.removeEventListener("abort", onAbort);
            resolve(value);
          },
          (error: unknown) => {
            signal.removeEventListener("abort", onAbort);
            reject(error);
          },
        );
      }),
    () => (signal.aborted ? Promise.reject(new HostCallAbortedError()) : undefined),
  );
}

export interface CallDeadlinePolicy {
  /** Deadline for every asynchronous bridge call that no override names. */
  readonly defaultMs: number;
  /**
   * Keys are `"namespace.method"` or `"namespace"` (the whole namespace). A number is that site's
   * deadline in milliseconds; `null` means no deadline.
   */
  readonly overrides: Readonly<Record<string, number | null>>;
}

/** The deadline (in milliseconds) for one call site: its own override, then its namespace's, then the default. */
export function deadlineFor(policy: CallDeadlinePolicy, at: CallSite): number | undefined {
  const own = policy.overrides[`${at.namespace}.${at.name}`];
  if (own !== undefined) return own ?? undefined;
  const namespace = policy.overrides[at.namespace];
  if (namespace !== undefined) return namespace ?? undefined;
  return policy.defaultMs;
}

/** A bridge whose every asynchronous call rejects with `HostCallDeadlineError` once its deadline passes. */
export function withCallDeadlines(bridge: JinnHostBridge, policy: CallDeadlinePolicy): JinnHostBridge {
  return mapAsyncCalls(bridge, (run, at) => {
    const deadlineMs = deadlineFor(policy, at);
    if (deadlineMs === undefined) return run();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const expired = new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => reject(new HostCallDeadlineError(at, deadlineMs)), deadlineMs);
    });
    return Promise.race([run(), expired]).finally(() => clearTimeout(timer));
  });
}
