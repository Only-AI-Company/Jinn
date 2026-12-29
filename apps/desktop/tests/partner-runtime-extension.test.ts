import { describe, expect, it } from "vitest";
import type {
  RuntimeExtension,
  RuntimeExtensionContext,
  RuntimeLaunchInput,
  RuntimeLaunchResult,
  RuntimeWaitResult,
} from "@jinn/host-sdk";
import type { PartnerConfig, PartnerJobRecord } from "../src/shared/domain";
import type { PartnerRuntimeContext } from "../src/main/partners/runtimeRegistry";
import { createRuntimeExtensionPartnerAdapter, isRuntimeExtensionKind } from "../src/main/partners/runtimeExtensionBridge";

interface RecordedEvent {
  readonly jobId: string;
  readonly type: string;
  readonly summary: string;
}

function makeExtension(overrides?: Partial<RuntimeExtension> & {
  readonly launchError?: Error;
  readonly waits?: readonly RuntimeWaitResult[];
}): { extension: RuntimeExtension; launches: RuntimeLaunchInput[]; cancels: string[]; findThreadCalls: { serverId: string; title: string; clientRequestId?: string }[] } {
  const launches: RuntimeLaunchInput[] = [];
  const cancels: string[] = [];
  const findThreadCalls: { serverId: string; title: string; clientRequestId?: string }[] = [];
  const base: RuntimeExtension = {
    id: "t3",
    displayName: "T3 Code",
    capabilities: {
      discoverAgents: true, discoverModels: true, launch: true, send: true, read: true,
      wait: true, cancel: true, attachments: false, approvalHandoff: true, streamingEvents: false,
    },
    async probe() {
      return { available: true, authenticated: true, detail: "ok", capabilities: base.capabilities };
    },
    async discover() {
      return [{ id: "claudeAgent/claude-opus-5-5", name: "Claude · Claude Opus 5.5", provider: "claudeAgent", model: "claude-opus-5-5" }];
    },
    async launch(_context, input) {
      launches.push(input);
      if (overrides?.launchError) throw overrides.launchError;
      return { threadId: "mcp:launch:abc", runId: "run:1", link: "https://app.t3.codes/x" };
    },
    async send(_context, input) {
      return { threadId: input.threadId, runId: "run:2" };
    },
    async read() {
      return { output: "fallback-read", link: null };
    },
    async wait() {
      return { threadId: "mcp:launch:abc", runId: "run:1", status: "completed", needsUser: false, needsUserDetail: null, output: "done", link: "https://app.t3.codes/x" };
    },
    async cancel(_context, input) {
      cancels.push(input.threadId);
      return { requested: true, status: "cancelled" };
    },
    async findThread(_context, input) {
      findThreadCalls.push(input);
      return overrides?.findThread ? overrides.findThread(_context, input) : null;
    },
  };
  const patched = { ...base, ...Object.fromEntries(Object.entries(overrides ?? {}).filter(([key]) => key !== "launchError" && key !== "waits")) } as RuntimeExtension;
  if (overrides?.waits) {
    let index = 0;
    let failures = 0;
    patched.wait = async () => {
      const next = overrides.waits![Math.min(index, overrides.waits!.length - 1)]!;
      index += 1;
      return next;
    };
    void failures;
  }
  return { extension: patched, launches, cancels, findThreadCalls };
}

function makeJob(overrides?: Partial<PartnerJobRecord>): PartnerJobRecord {
  return {
    id: "job-abc123",
    parentThreadId: "thread-1",
    partnerId: "partner-t3",
    runtime: "t3",
    prompt: "First line of the objective\nmore detail",
    cwd: "/Users/demo/code/Jinn",
    expectedOutput: null,
    contextRefs: [],
    dispatchManifestJson: null,
    externalSessionId: null,
    status: "running",
    resultSummary: null,
    artifacts: [],
    tokenUsageJson: null,
    createdAt: new Date().toISOString(),
    finishedAt: null,
    ...overrides,
  };
}

const PARTNER: PartnerConfig = {
  id: "partner-t3",
  name: "T3 伙伴",
  role: "worker",
  runtime: "t3",
  description: "",
  model: { provider: "claudeAgent", modelId: "claude-opus-5-5" },
  promptFile: "partners/partner-t3.md",
  allowedTools: null,
  defaultSkills: [],
  defaultCwd: null,
  enabled: true,
};

function makeCtx(events: RecordedEvent[]): PartnerRuntimeContext {
  return {
    appVersion: "test",
    redact: async (text: string) => `redacted(${text.slice(0, 8)})`,
    repos: {
      appendPartnerJobEvent: async (jobId: string, type: string, summary: string) => {
        events.push({ jobId, type, summary });
      },
      setPartnerJobExternalSession: async () => undefined,
    },
  } as unknown as PartnerRuntimeContext;
}

const MCP: RuntimeExtensionContext = {
  mcp: { listTools: async () => [], callTool: async () => ({}) },
  oauth: {
    startLogin: async ({ slotKey }) => ({ slotKey, expires: Date.now() + 60_000 }),
    getValidAccessToken: async () => null,
    listAccounts: async () => [],
    logout: async () => false,
  },
  secrets: { get: async () => null, set: async () => undefined, delete: async () => false },
};
const FAST = { reconcileAttempts: 1, reconcileRetryPauseMs: 1, maxWaitFailures: 3, waitRetryPauseMs: 1 };

describe("runtime extension partner bridge", () => {
  it("refuses a read-only partner even when the runtime can hand approvals to Jinn", async () => {
    const events: RecordedEvent[] = [];
    const { extension, launches } = makeExtension();
    extension.probe = async () => ({
      available: true,
      authenticated: true,
      detail: "connected",
      capabilities: { ...extension.capabilities, approvalHandoff: true },
    });
    const adapter = createRuntimeExtensionPartnerAdapter(extension, () => MCP, FAST);
    await expect(
      adapter.run(makeJob(), { ...PARTNER, readOnlyWorkspace: true }, "", makeCtx(events), () => undefined, () => false),
    ).rejects.toThrow("无法声明强制只读执行");
    expect(launches).toHaveLength(0);
  });
  it("accepts arbitrary stable Partner extension IDs and rejects built-in or malformed IDs", () => {
    expect(isRuntimeExtensionKind("example.partner-worker")).toBe(true);
    expect(isRuntimeExtensionKind("pi-session")).toBe(false);
    expect(isRuntimeExtensionKind("acp")).toBe(false);
    expect(isRuntimeExtensionKind(" ")).toBe(false);
    expect(isRuntimeExtensionKind(" t3 ")).toBe(false);
  });

  it("bridges extension-owned setup fields, connection status and connect callbacks", async () => {
    const serverIds: string[] = [];
    const setupValues: Readonly<Record<string, string>>[] = [];
    const { extension } = makeExtension({
      setup: {
        fields: [{ key: "endpoint", label: "Endpoint", type: "text", required: true }],
        async status(_context, serverId) {
          serverIds.push(serverId);
          return { state: "needs_login", detail: "Sign in required." };
        },
        async connect(_context, serverId, values) {
          serverIds.push(serverId);
          setupValues.push(values);
          return { state: "connected", detail: "Connected." };
        },
      },
    });
    const adapter = createRuntimeExtensionPartnerAdapter(extension, () => MCP);
    if (!adapter.getConnectionStatus || !adapter.setupConnection) throw new Error("Generic setup callbacks were not bridged.");

    expect(adapter.setupFields).toEqual([{ key: "endpoint", label: "Endpoint", type: "text", required: true }]);
    await expect(adapter.getConnectionStatus()).resolves.toMatchObject({ state: "needs_login" });
    await expect(adapter.setupConnection({ endpoint: "https://example.test/mcp" })).resolves.toMatchObject({ state: "connected" });
    expect(serverIds).toEqual(["t3", "t3"]);
    expect(setupValues).toEqual([{ endpoint: "https://example.test/mcp" }]);
  });

  it("dispatches through the selected extension ID without a vendor allowlist", async () => {
    const { extension, launches } = makeExtension({ id: "example.partner-worker", displayName: "Example Partner" });
    const adapter = createRuntimeExtensionPartnerAdapter(extension, () => MCP);
    await adapter.run(
      makeJob({ runtime: "example.partner-worker" }),
      { ...PARTNER, runtime: "example.partner-worker", runtimeServerId: null },
      "",
      makeCtx([]),
      () => undefined,
      () => false,
    );
    expect(adapter.id).toBe("example.partner-worker");
    expect(launches[0]?.serverId).toBe("example.partner-worker");
  });  it("does not claim the first discovered model is T3's current default", async () => {
    const { extension } = makeExtension();
    const adapter = createRuntimeExtensionPartnerAdapter(extension, () => MCP);
    const probe = await adapter.probeSessionConfig?.({ ...PARTNER, model: null }, makeCtx([]), false);
    const modelOption = probe?.options?.find((option) => option.id === "model");
    expect(modelOption?.current).toBeNull();
    expect(modelOption?.choices?.[0]?.current).toBe(false);
  });

  it("runs a job to completion: links the thread, records events and returns the redacted output", async () => {
    const events: RecordedEvent[] = [];
    const { extension, launches, cancels } = makeExtension();
    const adapter = createRuntimeExtensionPartnerAdapter(extension, () => MCP);
    const outcome = await adapter.run(
      makeJob(),
      PARTNER,
      "",
      makeCtx(events),
      () => undefined,
      () => false,
    );
    expect(outcome).toMatchObject({ status: "completed", externalSessionId: "mcp:launch:abc" });
    expect(outcome.summary).toContain("redacted(");
    expect(launches[0]).toMatchObject({
      serverId: "t3",
      clientRequestId: "jinn:job-abc123",
      title: "First line of the objective",
      requireApproval: false,
      model: { provider: "claudeAgent", modelId: "claude-opus-5-5" },
    });
    expect(events.map((event) => event.type)).toEqual(["dispatch_sent", "external_thread_linked", "completed"]);
    expect(cancels).toEqual([]);
  });

  it("normalizes the dialog's acp sentinel model before launch", async () => {
    const events: RecordedEvent[] = [];
    const { extension, launches } = makeExtension();
    const adapter = createRuntimeExtensionPartnerAdapter(extension, () => MCP);
    await adapter.run(
      makeJob(),
      { ...PARTNER, model: { provider: "acp", modelId: "claudeAgent/claude-sonnet-5-5" } },
      "",
      makeCtx(events),
      () => undefined,
      () => false,
    );
    expect(launches[0]!.model).toEqual({ provider: "claudeAgent", modelId: "claude-sonnet-5-5" });
  });

  it("maps needs_user with the pending detail and never claims completion", async () => {
    const events: RecordedEvent[] = [];
    const { extension } = makeExtension({
      waits: [{ threadId: "mcp:launch:abc", runId: "run:1", status: "waiting", needsUser: true, needsUserDetail: "运行终端命令: pnpm test", output: null, link: "https://app.t3.codes/x" }],
    });
    const adapter = createRuntimeExtensionPartnerAdapter(extension, () => MCP);
    const outcome = await adapter.run(makeJob(), PARTNER, "", makeCtx(events), () => undefined, () => false);
    expect(outcome.status).toBe("needs_user");
    expect(outcome.summary).toContain("pnpm test");
    expect(outcome.summary).toContain("不会替人批准");
    expect(events.some((event) => event.type === "needs_user")).toBe(true);
  });

  it("interrupts the external thread when the job is cancelled mid-wait", async () => {
    const events: RecordedEvent[] = [];
    const { extension, cancels } = makeExtension();
    let release: (() => void) | null = null;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    extension.wait = async () => {
      await gate;
      return { threadId: "mcp:launch:abc", runId: "run:1", status: "completed", needsUser: false, needsUserDetail: null, output: "done", link: null };
    };
    const adapter = createRuntimeExtensionPartnerAdapter(extension, () => MCP);
    let cancelFn: (() => void) | null = null;
    const running = adapter.run(
      makeJob(),
      PARTNER,
      "",
      makeCtx(events),
      (register) => {
        cancelFn = register;
      },
      () => false,
    );
    await new Promise((resolve) => setTimeout(resolve, 0));
    cancelFn!();
    release!();
    const outcome = await running;
    expect(outcome.status).toBe("cancelled");
    expect(outcome.summary).toContain("已请求外部任务中止");
    expect(cancels).toEqual(["mcp:launch:abc"]);
  });

  it("never launches when cancellation lands before dispatch, and says nothing was sent", async () => {
    const events: RecordedEvent[] = [];
    const { extension, launches, cancels } = makeExtension();
    const adapter = createRuntimeExtensionPartnerAdapter(extension, () => MCP);
    const outcome = await adapter.run(
      makeJob(),
      PARTNER,
      "",
      makeCtx(events),
      () => undefined,
      () => true, // already cancelled before run() was entered
    );
    expect(outcome.status).toBe("cancelled");
    expect(outcome.summary).toContain("尚未启动");
    expect(launches).toHaveLength(0);
    expect(cancels).toHaveLength(0);
    expect(events.some((event) => event.type === "cancelled")).toBe(true);
    expect(events.some((event) => event.type === "dispatch_sent")).toBe(false);
  });

  it("interrupts the just-linked thread when cancellation landed during the launch round-trip", async () => {
    const events: RecordedEvent[] = [];
    const { extension, cancels } = makeExtension();
    // Hold launch open: the cancel lands while it is in flight, before threadId is known.
    let release: (() => void) | null = null;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    extension.launch = async (context, input) => {
      await gate;
      return { threadId: "mcp:launch:abc", runId: "run:1", link: "https://app.t3.codes/x" };
    };
    extension.wait = async () => ({ threadId: "mcp:launch:abc", runId: "run:1", status: "completed", needsUser: false, needsUserDetail: null, output: "late", link: null });
    const adapter = createRuntimeExtensionPartnerAdapter(extension, () => MCP);
    let cancelFn: (() => void) | null = null;
    const running = adapter.run(
      makeJob(),
      PARTNER,
      "",
      makeCtx(events),
      (register) => {
        cancelFn = register;
      },
      () => false,
    );
    await new Promise((resolve) => setTimeout(resolve, 0));
    cancelFn!();
    release!();
    const outcome = await running;
    expect(outcome.status).toBe("cancelled");
    expect(outcome.summary).toContain("已请求外部任务中止");
    expect(cancels).toEqual(["mcp:launch:abc"]);
    expect(events.some((event) => event.type === "cancelled")).toBe(true);
  });

  it("reconciles an ambiguous launch by clientRequestId and keeps going", async () => {
    const events: RecordedEvent[] = [];
    const { extension, launches } = makeExtension({
      launchError: new Error("connection reset after request"),
    });
    const findThreadCalls: { serverId: string; title: string; clientRequestId?: string }[] = [];
    extension.findThread = async (_context, input) => {
      findThreadCalls.push(input);
      return input.clientRequestId === "jinn:job-abc123" ? { threadId: "mcp:launch:recovered", runId: null, link: null } : null;
    };
    const adapter = createRuntimeExtensionPartnerAdapter(extension, () => MCP, FAST);
    const outcome = await adapter.run(makeJob(), PARTNER, "", makeCtx(events), () => undefined, () => false);
    expect(launches).toHaveLength(1);
    expect(findThreadCalls[0]).toMatchObject({ serverId: "t3", clientRequestId: "jinn:job-abc123" });
    expect(outcome.externalSessionId).toBe("mcp:launch:recovered");
    expect(events.some((event) => event.type === "reconciled")).toBe(true);
    expect(events.some((event) => event.type === "reconciliation_required")).toBe(false);
  });

  it("refuses to continue when a failed launch cannot be reconciled, and records the unknown", async () => {
    const events: RecordedEvent[] = [];
    const { extension, launches } = makeExtension({ launchError: new Error("timeout") });
    const adapter = createRuntimeExtensionPartnerAdapter(extension, () => MCP, FAST);
    await expect(
      adapter.run(makeJob(), PARTNER, "", makeCtx(events), () => undefined, () => false),
    ).rejects.toThrow("timeout");
    expect(launches).toHaveLength(1);
    expect(events.some((event) => event.type === "reconciliation_required")).toBe(true);
    expect(events.some((event) => event.type === "dispatch_sent")).toBe(true);
  });

  it("tolerates transient wait failures and completes once the wait recovers", async () => {
    const events: RecordedEvent[] = [];
    const { extension, cancels } = makeExtension();
    let calls = 0;
    extension.wait = async () => {
      calls += 1;
      if (calls <= 2) throw new Error("MCP request timed out");
      return { threadId: "mcp:launch:abc", runId: "run:1", status: "completed", needsUser: false, needsUserDetail: null, output: "recovered", link: null };
    };
    const adapter = createRuntimeExtensionPartnerAdapter(extension, () => MCP, FAST);
    const outcome = await adapter.run(makeJob(), PARTNER, "", makeCtx(events), () => undefined, () => false);
    expect(outcome.status).toBe("completed");
    expect(outcome.summary).toContain("recovere");
    expect(cancels).toHaveLength(0);
  });

  it("stops the external run after persistent wait failures and records reconciliation instead of a bare failure", async () => {
    const events: RecordedEvent[] = [];
    const { extension, cancels } = makeExtension();
    extension.wait = async () => {
      throw new Error("MCP request timed out");
    };
    const adapter = createRuntimeExtensionPartnerAdapter(extension, () => MCP, FAST);
    const outcome = await adapter.run(makeJob(), PARTNER, "", makeCtx(events), () => undefined, () => false);
    expect(outcome.status).toBe("failed");
    expect(outcome.summary).toContain("连续 3 次等待失败");
    expect(cancels).toEqual(["mcp:launch:abc"]);
    expect(events.some((event) => event.type === "reconciliation_required")).toBe(true);
  });

  it("fails before launch when the dispatch manifest carries materialized local files (text-only MVP)", async () => {
    const events: RecordedEvent[] = [];
    const { extension, launches } = makeExtension();
    const adapter = createRuntimeExtensionPartnerAdapter(extension, () => MCP, FAST);
    const job = makeJob({
      dispatchManifestJson: JSON.stringify({
        schemaVersion: 1,
        createdAt: new Date().toISOString(),
        parentThreadId: "thread-1",
        objective: "x",
        expectedOutput: null,
        resources: [{ ref: "attachment:att-1", kind: "attachment", name: "shot.png", mimeType: "image/png", sizeBytes: 10, sha256: "ab", delivery: "materialized-file" }],
      }),
    });
    await expect(
      adapter.run(job, PARTNER, "", makeCtx(events), () => undefined, () => false),
    ).rejects.toThrow(/无法远程传输|未启动/u);
    expect(launches).toHaveLength(0);
    expect(events).toEqual([]);
  });
  it("fails before launch when the dispatch manifest carries a selected URL outside the Phase 1 scope", async () => {
    const events: RecordedEvent[] = [];
    const { extension, launches } = makeExtension();
    const adapter = createRuntimeExtensionPartnerAdapter(extension, () => MCP, FAST);
    const dispatchManifestJson = JSON.stringify({
      schemaVersion: 1,
      createdAt: new Date().toISOString(),
      parentThreadId: "thread-1",
      objective: "x",
      expectedOutput: null,
      resources: [{ ref: "url:https://example.com", kind: "url", name: "https://example.com", mimeType: null, sizeBytes: null, sha256: null, delivery: "external-url" }],
    });
    await expect(
      adapter.run(makeJob({ dispatchManifestJson }), PARTNER, "", makeCtx(events), () => undefined, () => false),
    ).rejects.toThrow(/首版只接收|未启动/u);
    expect(launches).toHaveLength(0);
    expect(events).toEqual([]);
  });

  it.each([
    ["invalid JSON", "{"],
    ["unknown manifest version", JSON.stringify({ schemaVersion: 2, resources: [] })],
    ["malformed resource", JSON.stringify({ schemaVersion: 1, resources: [{}] })],
  ])("fails closed for %s dispatch manifests before launching", async (_label, dispatchManifestJson) => {
    const events: RecordedEvent[] = [];
    const { extension, launches } = makeExtension();
    const adapter = createRuntimeExtensionPartnerAdapter(extension, () => MCP, FAST);
    await expect(
      adapter.run(makeJob({ dispatchManifestJson }), PARTNER, "", makeCtx(events), () => undefined, () => false),
    ).rejects.toThrow(/清单|资源/u);
    expect(launches).toHaveLength(0);
    expect(events).toEqual([]);
  });

  it("records reconciliation_required audit event when external cancel fails after launch", async () => {
    const events: RecordedEvent[] = [];
    let releaseWait!: (value: RuntimeWaitResult) => void;
    const waitGate = new Promise<RuntimeWaitResult>((resolve) => {
      releaseWait = resolve;
    });
    let cancelFn: (() => void) | undefined;
    const { extension } = makeExtension({
      async wait() {
        return waitGate;
      },
      async cancel() {
        throw new Error("remote abort rejected");
      },
    });
    const adapter = createRuntimeExtensionPartnerAdapter(extension, () => MCP, FAST);
    const runPromise = adapter.run(
      makeJob(),
      PARTNER,
      "",
      makeCtx(events),
      (fn) => {
        cancelFn = fn;
      },
      () => false,
    );
    await new Promise((r) => setTimeout(r, 10));
    cancelFn?.();
    releaseWait({
      threadId: "mcp:launch:abc",
      runId: "run:1",
      status: "cancelled",
      needsUser: false,
      needsUserDetail: null,
      output: null,
      link: null,
    });
    const result = await runPromise;
    expect(result.status).toBe("cancelled");
    expect(events.some((e) => e.type === "reconciliation_required")).toBe(true);
  });

  it("preserves head, tail reversal conclusion, and truncation marker for long outputs without marking short ones", async () => {
    const { formatWorkerOutputExcerpt } = await import("../src/main/partners/runtimeRegistry");

    const shortText = "  方案可行，建议先做小流量灰度。  ";
    const shortExcerpt = formatWorkerOutputExcerpt(shortText);
    expect(shortExcerpt).toBe("方案可行，建议先做小流量灰度。");
    expect(shortExcerpt).not.toContain("已截断");

    const conclusion = "综合以上风险，强烈建议不要执行该方案。";
    const longText = `开头分析：${"A".repeat(1200)}中间过程：${"B".repeat(1200)}${conclusion}`;
    const longExcerpt = formatWorkerOutputExcerpt(longText);
    expect(longExcerpt).toContain("开头分析：");
    expect(longExcerpt).toContain(conclusion);
    expect(longExcerpt).toContain(`已截断，共 ${longText.length} 字，尾段如下`);
  });
});
