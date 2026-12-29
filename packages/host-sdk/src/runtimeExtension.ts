/** Provider-neutral contracts for externally hosted Partner runtimes. No vendor SDKs belong here. */
import type { HostPartnerRuntimeConnectionStatus, HostPartnerRuntimeSetupField } from "./records";

export interface RuntimeMcpTool {
  readonly name: string;
  readonly description?: string;
  readonly inputSchema?: Readonly<Record<string, unknown>>;
}

export interface RuntimeMcpClient {
  listTools(serverId: string, signal?: AbortSignal): Promise<readonly RuntimeMcpTool[]>;
  /**
   * `options.timeoutMs` raises the broker's default per-call bound for one call — for tools that
   * legitimately hold the connection (a bounded wait). The broker still clamps the total.
   */
  callTool(serverId: string, toolName: string, args: Readonly<Record<string, unknown>>, signal?: AbortSignal, options?: { readonly timeoutMs?: number }): Promise<unknown>;
}

export interface RuntimeExtensionContext {
  readonly mcp: RuntimeMcpClient;
  readonly oauth: {
    startLogin(spec: {
      readonly slotKey: string;
      readonly authorizationEndpoint: string;
      readonly tokenEndpoint: string;
      readonly clientId: string;
      readonly clientSecret?: string;
      readonly scopes: readonly string[];
      readonly extraAuthParams?: Readonly<Record<string, string>>;
      readonly callbackPath?: string;
      readonly label?: string;
      readonly signal?: AbortSignal;
    }): Promise<{ readonly slotKey: string; readonly expires: number; readonly scope?: string }>;
    getValidAccessToken(slotKey: string): Promise<string | null>;
    listAccounts(prefix?: string): Promise<readonly { readonly slotKey: string; readonly expires: number; readonly scope?: string; readonly label?: string }[]>;
    logout(slotKey: string): Promise<boolean>;
  };
  readonly secrets: {
    get(name: string): Promise<string | null>;
    set(name: string, value: string): Promise<void>;
    delete(name: string): Promise<boolean>;
  };
}

export type RuntimeExtensionHostServices = Pick<RuntimeExtensionContext, "oauth" | "secrets">;

export interface RuntimeCapabilitySet {
  readonly discoverAgents: boolean;
  readonly discoverModels: boolean;
  readonly launch: boolean;
  readonly send: boolean;
  readonly read: boolean;
  readonly wait: boolean;
  readonly cancel: boolean;
  readonly attachments: boolean;
  readonly approvalHandoff: boolean;
  readonly streamingEvents: boolean;
}

export interface RuntimeProbeResult {
  readonly available: boolean;
  readonly authenticated: boolean | null;
  readonly detail: string;
  readonly capabilities: RuntimeCapabilitySet;
}

export interface RuntimeAgentDescriptor {
  readonly id: string;
  readonly name: string;
  readonly provider?: string;
  readonly model?: string;
  readonly metadata?: Readonly<Record<string, unknown>>;
}

export interface RuntimeLaunchInput {
  readonly serverId: string;
  /** The external thread's title; every runtime requires one to launch. */
  readonly title: string;
  /** The first prompt; omit for an idle thread. */
  readonly message?: string;
  /**
   * The workspace the job is bound to. The runtime resolves it against its own project model and
   * must refuse the launch when it cannot honor this scope — never fall back to an unrelated one.
   */
  readonly cwd?: string;
  /** True when the job must not act without approval (Jinn's read-only posture). */
  readonly requireApproval?: boolean;
  /** The model the job should run on, in Jinn's own shape; the runtime maps it to its catalogue. */
  readonly model?: Readonly<{ readonly provider: string; readonly modelId: string }>;
  /**
   * Idempotency key for the launch. A retry with the same key must reach the same thread instead
   * of launching a duplicate — this is the only defense against an ambiguous launch timeout.
   */
  readonly clientRequestId?: string;
  readonly signal?: AbortSignal;
}

export interface RuntimeMessageInput {
  readonly serverId: string;
  readonly threadId: string;
  readonly message: string;
  readonly mode?: "auto" | "queue" | "steer" | "restart";
  readonly clientRequestId?: string;
  readonly signal?: AbortSignal;
}

export interface RuntimeThreadInput {
  readonly serverId: string;
  readonly threadId: string;
  readonly signal?: AbortSignal;
}

/** Bounded wait hint per call; runtimes clamp to whatever their protocol allows. */
export interface RuntimeWaitInput extends RuntimeThreadInput {
  readonly timeoutMs?: number;
}

/** Run-level status, normalized. Terminal: completed / failed / cancelled. `waiting` is the human-handoff state. */
export type RuntimeRunStatus =
  | "preparing"
  | "queued"
  | "running"
  | "waiting"
  | "completed"
  | "failed"
  | "cancelled";

export function isRuntimeRunTerminal(status: RuntimeRunStatus): boolean {
  return status === "completed" || status === "failed" || status === "cancelled";
}

export interface RuntimeLaunchResult {
  readonly threadId: string;
  readonly runId: string | null;
  /** Human-facing URL for the external thread, when the runtime has one. */
  readonly link: string | null;
}

export interface RuntimeSendResult {
  readonly threadId: string;
  readonly runId: string | null;
}

export interface RuntimeReadResult {
  /** The latest assistant text of the thread; null when nothing has answered yet. */
  readonly output: string | null;
  readonly link: string | null;
}

export interface RuntimeWaitResult {
  readonly threadId: string;
  readonly runId: string | null;
  readonly status: RuntimeRunStatus;
  /** True when the run is holding for a human (approval, question, review). */
  readonly needsUser: boolean;
  /** What exactly is being asked of the human, when needsUser is true. */
  readonly needsUserDetail: string | null;
  /** Final output once the run completed; null before that. */
  readonly output: string | null;
  readonly link: string | null;
}

export interface RuntimeCancelResult {
  /** True when the runtime accepted a cancel request; false when there was nothing to cancel. */
  readonly requested: boolean;
  readonly status: RuntimeRunStatus | null;
}

export interface RuntimeExtension {
  readonly id: string;
  readonly displayName: string;
  readonly capabilities: RuntimeCapabilitySet;
  /** Optional extension-owned connection status and, when supported, setup controls. */
  readonly setup?: {
    readonly fields?: readonly HostPartnerRuntimeSetupField[];
    status(context: RuntimeExtensionContext, serverId: string): Promise<HostPartnerRuntimeConnectionStatus>;
    connect?(context: RuntimeExtensionContext, serverId: string, values: Readonly<Record<string, string>>): Promise<HostPartnerRuntimeConnectionStatus>;
  };
  /** The configured MCP server id this runtime drives when a partner names none. */
  readonly defaultServerId?: string;
  probe(context: RuntimeExtensionContext, serverId: string, signal?: AbortSignal): Promise<RuntimeProbeResult>;
  discover(context: RuntimeExtensionContext, serverId: string, args?: Readonly<Record<string, unknown>>, signal?: AbortSignal): Promise<readonly RuntimeAgentDescriptor[]>;
  launch(context: RuntimeExtensionContext, input: RuntimeLaunchInput): Promise<RuntimeLaunchResult>;
  send(context: RuntimeExtensionContext, input: RuntimeMessageInput): Promise<RuntimeSendResult>;
  read(context: RuntimeExtensionContext, input: RuntimeThreadInput): Promise<RuntimeReadResult>;
  wait(context: RuntimeExtensionContext, input: RuntimeWaitInput): Promise<RuntimeWaitResult>;
  cancel(context: RuntimeExtensionContext, input: RuntimeThreadInput): Promise<RuntimeCancelResult>;
  /**
   * Finds the external thread one launch belongs to — the reconciliation path when a launch timed
   * out ambiguously. Matches by the launch's `clientRequestId` first and only falls back to the
   * exact title among *active* (non-terminal) threads, so a settled same-title thread from an
   * earlier job is never adopted. Returns the one match, or null when there is none or it is
   * ambiguous; never guesses among several candidates.
   */
  findThread?(context: RuntimeExtensionContext, input: { readonly serverId: string; readonly title: string; readonly clientRequestId?: string }, signal?: AbortSignal): Promise<RuntimeLaunchResult | null>;
}

/** What a Pi Package declares to contribute one external Partner runtime. */
export interface RuntimeExtensionModule {
  default: () => RuntimeExtension;
}
