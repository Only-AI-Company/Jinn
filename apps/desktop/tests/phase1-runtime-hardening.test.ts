/**
 * Layer: unit and integration contracts — single modules of the main process, with the network and
 * the model answered by the test.
 *
 * Keeps the invariants the runtime remediation rests on (how much a turn thinks, budgets, the
 * scheduler's grace, what the inspector shows). Nothing here asks a model to do anything: a green
 * run is not evidence that the system can be used, only that its parts keep their word.
 */
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { isOutwardShellCommand, headOf, tailOf, TOOL_TEXT_BUDGET_BYTES } from "../../../packages/host-sdk/src/index";
import { HOST_BRIDGE_CALL_DEADLINES } from "../src/main/pi/hostBridgePolicy";
import { cleanupIncompleteAttempt } from "../src/main/pi/inferenceRecovery";
import { createPagedReadTool } from "../src/main/pi/pagedRead";
import { resolveThinkingLevelForTier, type RuntimeModel } from "../src/main/providers/modelPolicy";
import { isIrreversibleOutwardTool } from "../src/main/safety/redlines";
import { ConfigStore } from "../src/main/storage/configStore";
import { resolveJinnPaths } from "../src/main/storage/paths";
import { openJinnDatabase } from "../src/main/storage/database";
import { JinnRepositories } from "../src/main/storage/repositories";
import { RhythmScheduler } from "../src/main/scheduler/rhythmScheduler";
import { ContextInspector } from "../src/main/pi/contextInspector";
import { filteredToolSearchExtension } from "../src/main/pi/toolPolicy";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("Phase 1 runtime & contract invariants", () => {
  it("prevents upward thinkingLevel clamping on flash models while keeping reasoning capability", () => {
    const glmFlash = {
      id: "glm-5.3-flash",
      provider: "zhipu",
      reasoning: true,
      thinkingLevelMap: { off: "off", low: "low", medium: null, high: "high" },
    } as unknown as RuntimeModel;
    // A person's own turn on a model with only low and high thinks in full: the order used to fall to
    // `low` here, and the first real-model run showed the turn no longer looking at the machine.
    // The tiers are spelled out in `tests/thinking-level-tiers.test.ts`.
    expect(resolveThinkingLevelForTier(glmFlash, "reasoning")).toBe("high");
    expect(resolveThinkingLevelForTier(glmFlash, "fast")).toBe("low");
    expect(resolveThinkingLevelForTier(glmFlash, "critical")).toBe("high");

    const claudeSonnet = {
      id: "claude-sonnet-4-6",
      provider: "anthropic",
      reasoning: true,
    } as unknown as RuntimeModel;
    expect(resolveThinkingLevelForTier(claudeSonnet, "reasoning")).toBe("medium");
    expect(resolveThinkingLevelForTier(claudeSonnet, "critical")).toBe("high");

    const nonReasoning = {
      id: "gpt-4o-mini",
      provider: "openai",
      reasoning: false,
    } as unknown as RuntimeModel;
    expect(resolveThinkingLevelForTier(nonReasoning, "reasoning")).toBe("off");
  });

  it("exempts partners.waitJob from the default 30s HostBridge deadline", () => {
    expect(HOST_BRIDGE_CALL_DEADLINES.overrides["partners.waitJob"]).toBeNull();
  });

  it("cleans up partial assistant + trailing toolResult tail on incomplete attempt", () => {
    const branch = [
      { type: "message", id: "e1", message: { role: "user", content: "do something" } },
      {
        type: "message",
        id: "e2",
        message: {
          role: "assistant",
          stopReason: "toolUse",
          content: [
            { type: "toolCall", id: "call-1", name: "read", arguments: {} },
            { type: "toolCall", id: "call-2", name: "bash", arguments: {} },
          ],
        },
      },
      {
        type: "message",
        id: "e3",
        message: { role: "toolResult", toolCallId: "call-1", toolName: "read", content: [{ type: "text", text: "ok" }] },
      },
    ];
    const edited: Array<{ id: string; replacement: unknown }> = [];
    const refreshContext = vi.fn();
    const fakeSession = {
      sessionManager: {
        getBranch: () => branch,
        appendContextEdit: (id: string, replacement: unknown) => {
          edited.push({ id, replacement });
        },
      },
      refreshContext,
    } as unknown as Parameters<typeof cleanupIncompleteAttempt>[0];

    const cleaned = cleanupIncompleteAttempt(fakeSession);
    expect(cleaned.omittedEntryIds).toEqual(["e2", "e3"]);
    expect(cleaned.omittedToolCallIds).toEqual(["call-1", "call-2"]);
    expect(refreshContext).toHaveBeenCalledTimes(1);
    expect(edited).toEqual([
      { id: "e2", replacement: null },
      { id: "e3", replacement: null },
    ]);
  });

  it("headOf and tailOf never split UTF-16 surrogate pairs", () => {
    const text = "😀😃😄😁😆";
    const h = headOf(text, 3);
    const t = tailOf(text, 3);
    // Neither string should contain an unpaired high/low surrogate.
    expect(/[\uD800-\uDFFF]/.test(h.replace(/[\uD800-\uDBFF][\uDC00-\uDFFF]/g, ""))).toBe(false);
    expect(/[\uD800-\uDFFF]/.test(t.replace(/[\uD800-\uDBFF][\uDC00-\uDFFF]/g, ""))).toBe(false);
  });

  it("pagedRead clamps limit and enforces byte budget on single minified long lines", async () => {
    const dir = makeTempDir("jinn-paged-read-");
    const longFile = join(dir, "minified.json");
    writeFileSync(longFile, "x".repeat(40_000), "utf8");
    const tool = createPagedReadTool(dir);
    const res = await tool.execute("call-1", { path: longFile, offset: 1, limit: 0 }, undefined, undefined, {} as never);
    const text = res.content[0]?.type === "text" ? res.content[0].text : "";
    expect(Buffer.byteLength(text, "utf8")).toBeLessThanOrEqual(TOOL_TEXT_BUDGET_BYTES);
    expect(text).toContain("单行内容超过单页预算");
  });

  it("shellRisk does not false-positive on safe local brace expansion while still blocking outward ones", () => {
    const safeCmd = "ls {a,b,c}{1,2,3}{x,y,z}{p,q,r}{m,n,o}";
    expect(isOutwardShellCommand(safeCmd)).toBe(false);
    const outwardCmd = "curl https://example.com/{a,b,c}{1,2,3}{x,y,z}{p,q,r}{m,n,o} -X POST";
    expect(isOutwardShellCommand(outwardCmd)).toBe(true);
  });

  it("does not gate standard-trust read-only MCP tools merely because readOnlyHint was omitted", () => {
    const mcpDefaultAnnotations = { openWorldHint: true, idempotentHint: false };
    expect(
      isIrreversibleOutwardTool(
        "mcp__tavily__tavily_search",
        { query: "stash proxy" },
        { annotations: mcpDefaultAnnotations, mcpTrust: "standard" },
      ),
    ).toBe(false);

    expect(
      isIrreversibleOutwardTool(
        "mcp__github__create_issue",
        { title: "bug" },
        { annotations: mcpDefaultAnnotations, mcpTrust: "standard" },
      ),
    ).toBe(true);
  });

  it("deduplicates duplicate built-in package paths by basename in ConfigStore.ensureInitialized", () => {
    const home = makeTempDir("jinn-cfg-dedupe-");
    const paths = resolveJinnPaths({ homeDir: home, userDataDir: join(home, "userdata") });
    const store = new ConfigStore(paths);
    mkdirSync(paths.piAgentDir, { recursive: true });
    writeFileSync(
      paths.piSettingsFile,
      JSON.stringify({
        packages: [
          "/old/worktree/packages/pi-ext-safety",
          "/another/copy/packages/pi-ext-safety",
          "npm:community-pkg",
        ],
        extensions: [],
        mcpServers: {},
      }),
      "utf8",
    );
    store.ensureInitialized(["/current/packages/pi-ext-safety", "/current/packages/pi-ext-web"]);
    const settings = store.readPiSettings();
    expect(settings.packages).toEqual([
      "/current/packages/pi-ext-safety",
      "/current/packages/pi-ext-web",
      "npm:community-pkg",
    ]);
  });

  it("RhythmScheduler respects misfire grace, boot grace, and interactive turn yielding", async () => {
    const home = makeTempDir("jinn-rhythm-p1-");
    const paths = resolveJinnPaths({ homeDir: home, userDataDir: join(home, "userdata") });
    const store = new ConfigStore(paths);
    store.ensureInitialized();
    const db = await openJinnDatabase(paths.databaseFile);
    const repos = new JinnRepositories(db.client);
    const now = new Date("2026-12-18T12:00:00.000Z");
    const ran: string[] = [];
    let interactiveBusy = true;

    // 1) Stale misfire (> 1h old) -> skipped, never executed.
    await repos.upsertRhythm({
      id: "rhy-misfire",
      dedupeKey: "rhy-misfire",
      title: "Misfired",
      prompt: "stale",
      cronExpr: "0 * * * *",
      timezone: "UTC",
      enabled: true,
      nextRunAt: new Date(now.getTime() - 2 * 60 * 60_000).toISOString(),
      lastRunAt: null,
      lastStatus: null,
      lastError: null,
      consecutiveFailures: 0,
      lastThreadId: null,
      goalId: null,
      partnerId: "boss",
      runningSince: null,
      timeoutMinutes: 10,
      action: null,
      actionInvalid: false,
    });
    // 2) Recently due (5m old) -> deferred while interactiveBusy, then runs when interactive finishes.
    await repos.upsertRhythm({
      id: "rhy-fresh",
      dedupeKey: "rhy-fresh",
      title: "Fresh",
      prompt: "fresh",
      cronExpr: "0 * * * *",
      timezone: "UTC",
      enabled: true,
      nextRunAt: new Date(now.getTime() - 5 * 60_000).toISOString(),
      lastRunAt: null,
      lastStatus: null,
      lastError: null,
      consecutiveFailures: 0,
      lastThreadId: null,
      goalId: null,
      partnerId: "boss",
      runningSince: null,
      timeoutMinutes: 10,
      action: null,
      actionInvalid: false,
    });

    const scheduler = new RhythmScheduler(
      store,
      { notify: () => undefined },
      repos,
      async (rhythm) => {
        ran.push(rhythm.id);
      },
      60_000,
      () => now,
      undefined,
      {
        misfireGraceMs: 60 * 60_000,
        isUserInteractiveBusy: () => interactiveBusy,
      },
    );

    const first = await scheduler.tick(now);
    expect(first).toEqual([]);
    const misfired = await repos.getRhythm("rhy-misfire");
    expect(misfired?.lastStatus).toBe("skipped");

    interactiveBusy = false;
    const second = await scheduler.tick(now);
    await scheduler.whenIdle();
    expect(second).toEqual(["rhy-fresh"]);
    expect(ran).toEqual(["rhy-fresh"]);
    db.close();
  });

  it("ContextInspector omits debug details by default and redacts secrets when debug mode is enabled", () => {
    const handlers = new Map<string, (event: unknown, ctx?: unknown) => unknown>();
    const fakePi = {
      on: (name: string, fn: (event: unknown, ctx?: unknown) => unknown) => handlers.set(name, fn),
      getAllTools: () => [
        { name: "read", exposure: "direct" },
        { name: "work_review", exposure: "deferred" },
      ],
      getActiveTools: () => ["read"],
      getThinkingLevel: () => "low",
    };

    const offInspector = new ContextInspector({ isDebugEnabled: () => false });
    offInspector.extension("thr-off")(fakePi as never);
    handlers.get("before_provider_request")?.({ payload: { model: "glm-5.3-flash", system: "secret sk-1234567890abcdef1234567890" } }, { model: { id: "glm-5.3-flash", contextWindow: 128000 } });
    expect(offInspector.get("thr-off")?.debug).toBeUndefined();

    handlers.clear();
    const onInspector = new ContextInspector({ isDebugEnabled: () => true });
    onInspector.extension("thr-on", { filteredOutCount: () => 3 })(fakePi as never);
    handlers.get("before_agent_start")?.({
      systemPromptOptions: { sections: { memory: "api_key=sk-1234567890abcdef1234567890" } },
    });
    handlers.get("before_provider_request")?.(
      {
        payload: {
          model: "glm-5.3-flash",
          temperature: 0.2,
          tools: [{ name: "read", description: "read files", input_schema: { type: "object" } }],
          messages: [{ role: "user", content: "Authorization: Bearer sk-1234567890abcdef1234567890" }],
        },
      },
      { model: { id: "glm-5.3-flash", contextWindow: 128000 } },
    );
    handlers.get("message_end")?.({
      message: {
        role: "assistant",
        model: "glm-5.3-flash",
        stopReason: "stop",
        content: [{ type: "text", text: "Done with token sk-1234567890abcdef1234567890" }],
        usage: { input: 100, output: 20, cacheRead: 10, cacheWrite: 0 },
      },
    });
    const view = onInspector.get("thr-on");
    expect(view?.debug).toBeDefined();
    expect(view?.debug?.modelParams.thinkingLevel).toBe("low");
    expect(view?.debug?.capabilityDiscovery?.filteredOutCount).toBe(3);
    expect(view?.debug?.capabilityDiscovery?.deferredTools).toEqual(["work_review"]);
    expect(view?.debug?.payloadPreview).not.toContain("sk-1234567890abcdef1234567890");
    expect(view?.debug?.promptSources[0]?.preview).not.toContain("sk-1234567890abcdef1234567890");
    expect(view?.debug?.executionResult?.responsePreview).not.toContain("sk-1234567890abcdef1234567890");
  });

  it("filteredToolSearchExtension folds namespace.aliases into searchable description", () => {
    const spy = vi.fn();
    let capturedTools: Array<{ name: string; namespace?: { description?: string } }> = [];
    const fakePi = {
      registerTool: (def: { execute: (...args: unknown[]) => unknown }) => {
        spy(def);
      },
      getAllTools: () => [
        {
          name: "asset_add",
          description: "Add asset",
          exposure: "deferred",
          parameters: { type: "object", properties: {} },
          namespace: { name: "assets", description: "Manage assets", aliases: ["台账", "资产"] },
        },
      ],
      getActiveTools: () => [],
      setActiveTools: vi.fn(),
    };
    const ext = filteredToolSearchExtension(() => true);
    ext(fakePi as never);
    expect(spy).toHaveBeenCalledTimes(1);
    const toolDef = spy.mock.calls[0]![0] as {
      execute: (id: string, params: { query: string }) => Promise<{ details: { loaded: string[] } }>;
    };
    return toolDef.execute("id", { query: "台账" }).then((res) => {
      capturedTools = fakePi.getAllTools();
      expect(capturedTools[0]?.namespace?.description).toBe("Manage assets");
      expect(res.details.loaded).toContain("asset_add");
    });
  });
});
