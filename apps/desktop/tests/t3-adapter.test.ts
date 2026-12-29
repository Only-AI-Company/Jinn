import { describe, expect, it } from "vitest";
import type { RuntimeExtensionContext, RuntimeMcpClient, RuntimeMcpTool } from "../../../packages/host-sdk/src/runtimeExtension";
import { createT3RuntimeExtension } from "../../../packages/pi-ext-t3/src/adapter";

/** Minimal inputSchema shims shaped like the live TOOLS.json fixture. */
const LIVE_TOOLS: readonly RuntimeMcpTool[] = [
  { name: "t3_thread_launch", inputSchema: { type: "object", properties: { title: { type: "string" }, message: { type: "string", maxLength: 120000 }, scratch: { type: "boolean" }, projectId: { type: "string" }, workspaceStrategy: { type: "object" }, runtimeMode: { type: "string" }, generateTitle: { type: "boolean" }, modelSelection: { type: "object" }, clientRequestId: { type: "string" } }, required: ["title"] } },
  { name: "t3_thread_send", inputSchema: { type: "object", properties: { threadId: { type: "string" }, message: { type: "string" }, mode: { type: "string" }, clientRequestId: { type: "string" } }, required: ["threadId", "message"] } },
  { name: "t3_thread_read", inputSchema: { type: "object", properties: { threadId: { type: "string" }, view: { type: "string" }, limit: { type: "integer" }, maxCharsPerItem: { type: "integer" } }, required: ["threadId"] } },
  { name: "t3_thread_wait", inputSchema: { type: "object", properties: { threadId: { type: "string" }, timeoutMs: { type: "number" } }, required: ["threadId"] } },
  { name: "t3_thread_interrupt", inputSchema: { type: "object", properties: { threadId: { type: "string" }, reason: { type: "string" }, clientRequestId: { type: "string" } }, required: ["threadId"] } },
  { name: "t3_thread_list", inputSchema: { type: "object", properties: { titleContains: { type: "string" }, allProjects: { type: "boolean" }, limit: { type: "integer" } } } },
  { name: "t3_project_list", inputSchema: { type: "object", properties: { limit: { type: "integer" } } } },
  { name: "t3_pending_request", inputSchema: { type: "object", properties: { action: { type: "string" }, threadId: { type: "string" } }, required: ["action"] } },
  { name: "orchestrator_capabilities", inputSchema: { type: "object", properties: { environmentId: { type: "string" } } } },
];

interface CallRecord {
  readonly tool: string;
  readonly args: Readonly<Record<string, unknown>>;
}

function makeMcp(overrides?: {
  readonly tools?: readonly RuntimeMcpTool[];
  readonly reply?: (tool: string, args: Readonly<Record<string, unknown>>) => unknown;
}): { client: RuntimeMcpClient; calls: CallRecord[] } {
  const calls: CallRecord[] = [];
  const client: RuntimeMcpClient = {
    async listTools() {
      return overrides?.tools ?? LIVE_TOOLS;
    },
    async callTool(_serverId, tool, args) {
      calls.push({ tool, args });
      const reply = overrides?.reply;
      if (!reply) throw new Error(`unexpected tool call ${tool}`);
      return reply(tool, args);
    },
  };
  return { client, calls };
}

function makeRuntimeContext(
  mcp: RuntimeMcpClient,
  loginCalls: Array<Parameters<RuntimeExtensionContext["oauth"]["startLogin"]>[0]> = [],
): RuntimeExtensionContext {
  const secrets = new Map<string, string>();
  return {
    mcp,
    oauth: {
      async startLogin(spec) {
        loginCalls.push(spec);
        return { slotKey: spec.slotKey, expires: Date.now() + 60_000, scope: spec.scopes.join(" ") };
      },
      async getValidAccessToken() { return null; },
      async listAccounts() { return []; },
      async logout() { return false; },
    },
    secrets: {
      async get(name) { return secrets.get(name) ?? null; },
      async set(name, value) { secrets.set(name, value); },
      async delete(name) { return secrets.delete(name); },
    },
  };
}

const mcpResult = (structured: unknown) => ({ structuredContent: structured });
const LAUNCH_PAYLOAD = {
  threadId: "mcp:launch:abc123",
  runId: "run:thread:mcp%3Alaunch%3Aabc123:ordinal:1",
  link: "https://app.t3.codes/threads/x/abc",
  projectId: "proj-1",
  status: "preparing",
};

describe("T3 Partner runtime adapter", () => {
  it("keeps connection setup in extension settings and exposes runtime readiness as status only", async () => {
    const extension = createT3RuntimeExtension();
    const { client } = makeMcp();
    const setup = extension.setup;
    if (!setup) throw new Error("T3 runtime status contract is missing.");
    expect(setup.fields).toBeUndefined();
    expect(setup.connect).toBeUndefined();
    await expect(setup.status(makeRuntimeContext(client), "t3")).resolves.toMatchObject({ state: "needs_login" });
  });

  it("reports full capabilities when every required tool exists", async () => {
    const extension = createT3RuntimeExtension();
    const { client } = makeMcp();
    const probe = await extension.probe(makeRuntimeContext(client), "t3");
    expect(probe.available).toBe(true);
    expect(probe.capabilities.launch).toBe(true);
    expect(probe.capabilities.cancel).toBe(true);
    expect(probe.capabilities.approvalHandoff).toBe(true);
    expect(probe.capabilities.attachments).toBe(false);
  });

  it("reports unavailable when cancellation is missing (interrupt, not the retired task_cancel)", async () => {
    const extension = createT3RuntimeExtension();
    const withoutCancel = LIVE_TOOLS.filter((tool) => tool.name !== "t3_thread_interrupt");
    const { client } = makeMcp({ tools: withoutCancel });
    const probe = await extension.probe(makeRuntimeContext(client), "t3");
    expect(probe.available).toBe(false);
    expect(probe.detail).toContain("t3_thread_interrupt");
  });

  it("launches with an explicit runtime mode and resolves the owning project by cwd", async () => {
    const extension = createT3RuntimeExtension();
    const { client, calls } = makeMcp({
      reply: (tool) => {
        if (tool === "t3_project_list") return mcpResult({ projects: [{ id: "proj-jinn", workspaceRoot: "/Users/demo/code/Jinn" }, { id: "proj-other", workspaceRoot: "/Users/demo/other" }] });
        if (tool === "t3_thread_launch") return mcpResult(LAUNCH_PAYLOAD);
        throw new Error(`unexpected ${tool}`);
      },
    });
    const result = await extension.launch(makeRuntimeContext(client), {
      serverId: "t3",
      title: "Jinn Phase 0 probe",
      message: "reply OK",
      cwd: "/Users/demo/code/Jinn",
      requireApproval: true,
      clientRequestId: "jinn:job-1",
      model: { provider: "claudeAgent", modelId: "claude-opus-5-5" },
    });
    expect(result.threadId).toBe("mcp:launch:abc123");
    const launchCall = calls.find((call) => call.tool === "t3_thread_launch");
    expect(launchCall).toBeDefined();
    expect(launchCall!.args).toMatchObject({
      title: "Jinn Phase 0 probe",
      projectId: "proj-jinn",
      workspaceStrategy: { type: "root" },
      runtimeMode: "approval-required",
      clientRequestId: "jinn:job-1",
      modelSelection: { instanceId: "claudeAgent", model: "claude-opus-5-5" },
    });
    expect(launchCall!.args.scratch).toBeUndefined();
  });

  it("launches scratch-only when no cwd is given and keeps the mode automatic", async () => {
    const extension = createT3RuntimeExtension();
    const { client, calls } = makeMcp({
      reply: (tool) => (tool === "t3_thread_launch" ? mcpResult(LAUNCH_PAYLOAD) : undefined),
    });
    const result = await extension.launch(makeRuntimeContext(client), { serverId: "t3", title: "T", message: "hello" });
    expect(result.threadId).toBe("mcp:launch:abc123");
    expect(calls.some((call) => call.tool === "t3_project_list")).toBe(false);
    const launchCall = calls.find((call) => call.tool === "t3_thread_launch");
    expect(launchCall!.args.scratch).toBe(true);
    expect(launchCall!.args.runtimeMode).toBe("auto");
  });

  it("refuses to launch a cwd that belongs to no registered project (fail before side effect)", async () => {
    const extension = createT3RuntimeExtension();
    const { client, calls } = makeMcp({
      reply: (tool) => {
        if (tool === "t3_project_list") return mcpResult({ projects: [{ id: "proj-x", workspaceRoot: "/elsewhere" }] });
        throw new Error(`unexpected ${tool}`);
      },
    });
    await expect(
      extension.launch(makeRuntimeContext(client), { serverId: "t3", title: "T", message: "hello", cwd: "/Users/demo/code/Jinn" }),
    ).rejects.toThrow(/没有注册.*项目|越权/u);
    expect(calls.some((call) => call.tool === "t3_thread_launch")).toBe(false);
  });

  it("turns the OrchestratorMcpFailure envelope into a thrown error", async () => {
    const extension = createT3RuntimeExtension();
    const { client } = makeMcp({
      reply: () => ({
        isError: true,
        content: [{ type: "text", text: JSON.stringify({ _tag: "OrchestratorMcpFailure", code: "target_required", message: "Pass projectId, or allProjects: true" }) }],
      }),
    });
    await expect(extension.read(makeRuntimeContext(client), { serverId: "t3", threadId: "mcp:launch:abc" })).rejects.toThrow(/target_required/);
  });

  it("waits a completed run and reads the latest assistant text as output", async () => {
    const extension = createT3RuntimeExtension();
    const { client, calls } = makeMcp({
      reply: (tool) => {
        if (tool === "t3_thread_wait") return mcpResult({ threadId: "mcp:launch:abc123", runId: "run:1", status: "completed", timedOut: false });
        if (tool === "t3_thread_read") {
          return mcpResult({
            thread: { link: "https://app.t3.codes/threads/x/abc", pendingRequestCount: 0 },
            items: [
              { type: "user_message", position: 0, text: "probe" },
              { type: "assistant_message", position: 2, text: "OK" },
            ],
          });
        }
        throw new Error(`unexpected ${tool}`);
      },
    });
    const result = await extension.wait(makeRuntimeContext(client), { serverId: "t3", threadId: "mcp:launch:abc123" });
    expect(result).toMatchObject({ status: "completed", needsUser: false, output: "OK", link: "https://app.t3.codes/threads/x/abc" });
    expect(calls.find((call) => call.tool === "t3_thread_wait")!.args.timeoutMs).toBe(30000);
  });

  it("clamps the wait hint to the protocol ceiling of 45s and raises the transport bound above it", async () => {
    const extension = createT3RuntimeExtension();
    const seen: { args: Readonly<Record<string, unknown>>; options: { timeoutMs?: number } | undefined }[] = [];
    const client: RuntimeMcpClient = {
      async listTools() {
        return LIVE_TOOLS;
      },
      async callTool(_serverId, tool, args, _signal, options) {
        seen.push({ args, options });
        return tool === "t3_thread_wait" ? { structuredContent: { threadId: "t", runId: null, status: "running", timedOut: true } } : {};
      },
    };
    await extension.wait(makeRuntimeContext(client), { serverId: "t3", threadId: "t", timeoutMs: 120_000 });
    expect(seen.find((call) => Object.keys(call.args).includes("timeoutMs"))!.args.timeoutMs).toBe(45_000);
    // The broker's default (20s) would kill every long poll; the adapter must raise the transport bound.
    expect(seen.find((call) => Object.keys(call.args).includes("timeoutMs"))!.options?.timeoutMs).toBeGreaterThan(45_000);
  });

  it("maps waiting to needs_user with the pending request summary", async () => {
    const extension = createT3RuntimeExtension();
    const { client } = makeMcp({
      reply: (tool) => {
        if (tool === "t3_thread_wait") return mcpResult({ threadId: "t", runId: "run:1", status: "waiting", timedOut: false });
        if (tool === "t3_pending_request") return mcpResult({ requests: [{ requestId: "r1", kind: "approval", title: "运行终端命令: pnpm test" }] });
        throw new Error(`unexpected ${tool}`);
      },
    });
    const result = await extension.wait(makeRuntimeContext(client), { serverId: "t3", threadId: "t" });
    expect(result.needsUser).toBe(true);
    expect(result.needsUserDetail).toContain("pnpm test");
    expect(result.status).toBe("waiting");
  });

  it("normalizes live status values (interrupted→cancelled, interrupt_requested→in flight, rolled_back→failed)", async () => {
    const extension = createT3RuntimeExtension();
    const run = async (status: string) => {
      const { client } = makeMcp({
        reply: (tool) => (tool === "t3_thread_wait" ? mcpResult({ threadId: "t", runId: null, status, timedOut: false }) : undefined),
      });
      return (await extension.wait(makeRuntimeContext(client), { serverId: "t3", threadId: "t" })).status;
    };
    expect(await run("interrupted")).toBe("cancelled");
    expect(await run("interrupt_requested")).toBe("running");
    expect(await run("rolled_back")).toBe("failed");
    expect(await run("idle")).toBe("cancelled");
    expect(await run("starting")).toBe("running");
  });

  it("requests an interrupt for cancellation and reports it as accepted", async () => {
    const extension = createT3RuntimeExtension();
    const { client, calls } = makeMcp({
      reply: (tool) => (tool === "t3_thread_interrupt" ? mcpResult({ threadId: "t", runId: "run:1", status: "interrupt_requested" }) : undefined),
    });
    const result = await extension.cancel(makeRuntimeContext(client), { serverId: "t3", threadId: "t" });
    expect(result.requested).toBe(true);
    expect(result.status).toBeNull();
    expect(calls.find((call) => call.tool === "t3_thread_interrupt")!.args.threadId).toBe("t");
  });

  it("finds a launch by clientRequestId and refuses to guess among several", async () => {
    const extension = createT3RuntimeExtension();
    const listArgsSeen: Readonly<Record<string, unknown>>[] = [];
    const single = makeMcp({
      reply: (tool, args) => {
        if (tool === "t3_thread_list") {
          listArgsSeen.push(args);
          return mcpResult({ threads: [{ threadId: "mcp:launch:one", title: "Jinn Phase 0 probe", latestRunId: "run:9", link: "https://app.t3.codes/x" }] });
        }
        return undefined;
      },
    });
    const found = await extension.findThread!(makeRuntimeContext(single.client), { serverId: "t3", title: "Jinn Phase 0 probe", clientRequestId: "jinn:job-1" });
    expect(found).toMatchObject({ threadId: "mcp:launch:one", runId: "run:9" });
    expect(listArgsSeen[0]).toMatchObject({ clientRequestId: "jinn:job-1", allProjects: true });
    expect(Array.isArray(listArgsSeen[0]!.statuses)).toBe(true);

    const ambiguous = makeMcp({
      reply: (tool) => (tool === "t3_thread_list" ? mcpResult({ threads: [{ threadId: "mcp:launch:a", title: "Jinn Phase 0 probe" }, { threadId: "mcp:launch:b", title: "Jinn Phase 0 probe" }] }) : undefined),
    });
    await expect(extension.findThread!(makeRuntimeContext(ambiguous.client), { serverId: "t3", title: "Jinn Phase 0 probe" })).resolves.toBeNull();
  });

  it("falls back to one exact-title match among active threads when no clientRequestId exists", async () => {
    const extension = createT3RuntimeExtension();
    const listArgsSeen: Readonly<Record<string, unknown>>[] = [];
    const single = makeMcp({
      reply: (tool, args) => {
        if (tool === "t3_thread_list") {
          listArgsSeen.push(args);
          return mcpResult({ threads: [{ threadId: "mcp:launch:one", title: "Jinn Phase 0 probe" }] });
        }
        return undefined;
      },
    });
    await expect(extension.findThread!(makeRuntimeContext(single.client), { serverId: "t3", title: "Jinn Phase 0 probe" })).resolves.toMatchObject({ threadId: "mcp:launch:one" });
    // The active-status bound is what keeps a settled same-title thread from an earlier job out.
    expect(listArgsSeen[0]!.statuses).toEqual(["preparing", "queued", "starting", "running", "waiting"]);
    expect(listArgsSeen[0]!.titleContains).toBe("Jinn Phase 0 probe");
  });

  it("discovers provider models from orchestrator_capabilities", async () => {
    const extension = createT3RuntimeExtension();
    const { client } = makeMcp({
      reply: (tool) => (tool === "orchestrator_capabilities" ? mcpResult({
        runtimeMode: "full-access",
        providers: [
          { providerInstanceId: "claudeAgent", displayName: "Claude", models: [{ id: "claude-opus-5-5", label: "Claude Opus 5.5", options: [{ id: "effort" }] }] },
          { providerInstanceId: "codex", displayName: "Codex", models: [{ id: "gpt-6.2-sol" }] },
        ],
      }) : undefined),
    });
    const descriptors = await extension.discover(makeRuntimeContext(client), "t3");
    expect(descriptors.map((descriptor) => descriptor.id)).toEqual(["claudeAgent/claude-opus-5-5", "codex/gpt-6.2-sol"]);
    expect(descriptors[0]!.name).toBe("Claude · Claude Opus 5.5");
  });
});
