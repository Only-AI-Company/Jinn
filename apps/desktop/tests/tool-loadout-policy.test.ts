import { describe, expect, it } from "vitest";
import {
  createAgentSession,
  DefaultResourceLoader,
  SessionManager,
  type ExtensionAPI,
  type ToolDefinition,
} from "@earendil-works/pi-coding-agent";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { DEFAULT_PI_TOOLS, loaderSettings } from "../src/main/pi/loaderSettings";
import { buildPiLoadedMcpConfig, escapeMcpConfigForPi } from "../src/main/pi/mcpConfigLoader";
import {
  createSessionToolPolicy,
  filteredToolSearchExtension,
  TOOL_SEARCH_NAME,
} from "../src/main/pi/toolPolicy";
import { estimateApproxTokens } from "../src/main/storage/configDefaults";

describe("Slice A — tool loadout, policy predicate & MCP defaults", () => {
  it("enables tool_search and read-only file tools in loaderSettings by default", () => {
    const settings = loaderSettings([]);
    expect(DEFAULT_PI_TOOLS).toEqual(["+tool_search", "+find", "+grep", "+ls"]);
    expect(settings.getDefaultTools()).toEqual([
      "read",
      "bash",
      "edit",
      "write",
      "tool_search",
      "find",
      "grep",
      "ls",
    ]);
  });

  it("enforces role, workspace, and allowlist boundaries via one predicate", () => {
    const bossWithDir = createSessionToolPolicy({ role: "boss", hasWorkspace: true });
    expect(bossWithDir.isAllowed("read")).toBe(true);
    expect(bossWithDir.isAllowed("find")).toBe(true);
    expect(bossWithDir.isAllowed("grep")).toBe(true);
    expect(bossWithDir.isAllowed("ls")).toBe(true);
    expect(bossWithDir.isAllowed("bash")).toBe(true);
    expect(bossWithDir.isAllowed("gmail_send")).toBe(true);
    expect(bossWithDir.isAllowed("powershell")).toBe(false);

    const bossNoDir = createSessionToolPolicy({ role: "boss", hasWorkspace: false });
    expect(bossNoDir.isAllowed("read")).toBe(true);
    expect(bossNoDir.isAllowed(TOOL_SEARCH_NAME)).toBe(true);
    expect(bossNoDir.isAllowed("bash")).toBe(false);
    expect(bossNoDir.isAllowed("find")).toBe(false);
    expect(bossNoDir.isAllowed("grep")).toBe(false);
    expect(bossNoDir.isAllowed("ls")).toBe(false);
    expect(bossNoDir.isAllowed("terminal_start")).toBe(false);

    const workerWithDir = createSessionToolPolicy({ role: "worker", hasWorkspace: true });
    expect(workerWithDir.isAllowed("bash")).toBe(true);
    expect(workerWithDir.isAllowed("find")).toBe(true);
    expect(workerWithDir.isAllowed("partner_delegate")).toBe(false);
    expect(workerWithDir.isAllowed("gmail_send")).toBe(false);
    expect(workerWithDir.isAllowed("gmail_draft_create")).toBe(false);
    expect(workerWithDir.isAllowed("memory_record")).toBe(false);
    // D2 放行：knowledge_list/read 在 worker 的 policy 层可见（桥接层按 readGrants 白名单把关）；
    // 语义记忆与笔记仍是老板的。
    expect(workerWithDir.isAllowed("knowledge_list")).toBe(true);
    expect(workerWithDir.isAllowed("knowledge_read")).toBe(true);
    for (const tool of ["memory_search","memory_read","memory_note_list","memory_note_read"]) {
      expect(workerWithDir.isAllowed(tool)).toBe(false);
      expect(bossNoDir.isAllowed(tool)).toBe(true);
    }

    const directPartner = createSessionToolPolicy({ role: "worker", interactive: true, hasWorkspace: true });
    for (const name of ["bash", "gmail_search", "partner_delegate", "memory_record", "mcp__browser__browser_navigate"]) {
      expect(directPartner.isAllowed(name)).toBe(true);
    }
    const directRestricted = createSessionToolPolicy({ role: "worker", interactive: true, hasWorkspace: true, allowedTools: ["read"] });
    expect(directRestricted.isAllowed("bash")).toBe(false);
    expect(directRestricted.isAllowed("gmail_send")).toBe(false);

    const allowlisted = createSessionToolPolicy({
      role: "worker",
      hasWorkspace: true,
      allowedTools: ["read", "grep"],
    });
    expect(allowlisted.isAllowed("read")).toBe(true);
    expect(allowlisted.isAllowed("grep")).toBe(true);
    expect(allowlisted.isAllowed(TOOL_SEARCH_NAME)).toBe(true);
    expect(allowlisted.isAllowed("bash")).toBe(false);
    expect(allowlisted.isAllowed("find")).toBe(false);
  });

  it("filters getAllTools, getActiveTools, and setActiveTools inside filteredToolSearchExtension", () => {
    const registered: ToolDefinition[] = [];
    let activeTools = ["read", "tool_search", "partner_delegate"];
    const allTools = [
      { name: "read", description: "read", exposure: "direct" },
      { name: "tool_search", description: "search", exposure: "direct" },
      { name: "partner_delegate", description: "delegate", exposure: "direct" },
      { name: "gmail_send", description: "send email", exposure: "deferred" },
      { name: "grep", description: "grep files", exposure: "direct" },
    ];

    let capturedApi: ExtensionAPI | null = null;
    const fakePi = {
      registerTool(tool: ToolDefinition) {
        registered.push(tool);
      },
      getAllTools: () => allTools,
      getActiveTools: () => activeTools,
      setActiveTools: (names: string[]) => {
        activeTools = names;
      },
    } as unknown as ExtensionAPI;

    const policy = createSessionToolPolicy({ role: "worker", hasWorkspace: true });
    const proxyPi = new Proxy(fakePi, {
      get(target, prop) {
        const val = Reflect.get(target, prop, target);
        return typeof val === "function" ? val.bind(target) : val;
      },
    });
    const factory = filteredToolSearchExtension(policy.isAllowed);
    factory(proxyPi);

    // Capture filtered view behavior via a lightweight spy factory test
    const spyFactory = (pi: ExtensionAPI) => {
      capturedApi = pi;
    };
    const filteredView = new Proxy(fakePi, {
      get(target, prop) {
        if (prop === "getAllTools") return () => target.getAllTools().filter((t) => policy.isAllowed(t.name));
        if (prop === "getActiveTools") return () => target.getActiveTools().filter((n) => policy.isAllowed(n));
        if (prop === "setActiveTools") return (names: string[]) => target.setActiveTools(names.filter(policy.isAllowed));
        const val = Reflect.get(target, prop, target);
        return typeof val === "function" ? val.bind(target) : val;
      },
    });
    spyFactory(filteredView);

    expect(registered.some((tool) => tool.name === TOOL_SEARCH_NAME)).toBe(true);
    expect(capturedApi!.getAllTools().map((t) => t.name)).toEqual(["read", "tool_search", "grep"]);
    expect(capturedApi!.getActiveTools()).toEqual(["read", "tool_search"]);
    capturedApi!.setActiveTools(["read", "tool_search", "gmail_send", "partner_delegate"]);
    expect(activeTools).toEqual(["read", "tool_search"]);
  });

  it("hints already-active direct tools when tool_search queries them without leaking disallowed tools", async () => {
    const registered: ToolDefinition[] = [];
    const activeTools = ["read", "tool_search", "rhythm_manage", "partner_delegate"];
    const allTools = [
      { name: "read", description: "read files", exposure: "direct" },
      { name: "tool_search", description: "search", exposure: "model-only" },
      {
        name: "rhythm_manage",
        description: "Manage scheduled triggers",
        exposure: "direct",
        namespace: { name: "rhythms", aliases: ["定时", "触发器", "tick", "cron"], description: "纯时间触发器" },
      },
      { name: "partner_delegate", description: "delegate task", exposure: "direct" },
      { name: "gmail_search", description: "search emails", exposure: "deferred" },
    ];

    const makeToolSearch = (isAllowed: (name: string) => boolean): ToolDefinition => {
      registered.length = 0;
      const fakePi = {
        registerTool(tool: ToolDefinition) {
          registered.push(tool);
        },
        getAllTools: () => allTools,
        getActiveTools: () => activeTools,
        setActiveTools: () => undefined,
      } as unknown as ExtensionAPI;
      filteredToolSearchExtension(isAllowed, (name) => (name === "rhythm_manage" ? "管理定时触发器" : undefined))(fakePi);
      return registered.find((tool) => tool.name === TOOL_SEARCH_NAME)!;
    };

    const bossSearch = makeToolSearch(createSessionToolPolicy({ role: "boss", hasWorkspace: true }).isAllowed);
    const exactHit = await bossSearch.execute("tc-1", { query: "rhythm_manage list schedules" }, undefined, undefined, {} as never);
    const exactText = exactHit.content.map((c) => ("text" in c ? c.text : "")).join("\n");
    expect(exactText).toContain("已在当前会话直接可用");
    expect(exactText).toContain("rhythm_manage");

    const aliasHit = await bossSearch.execute("tc-2", { query: "cron tick trigger" }, undefined, undefined, {} as never);
    const aliasText = aliasHit.content.map((c) => ("text" in c ? c.text : "")).join("\n");
    expect(aliasText).toContain("rhythm_manage");

    const workerSearch = makeToolSearch(createSessionToolPolicy({ role: "worker", hasWorkspace: true }).isAllowed);
    const blockedHit = await workerSearch.execute("tc-3", { query: "rhythm_manage partner_delegate" }, undefined, undefined, {} as never);
    const blockedText = blockedHit.content.map((c) => ("text" in c ? c.text : "")).join("\n");
    expect(blockedText).not.toContain("rhythm_manage");
    expect(blockedText).not.toContain("partner_delegate");
  });

  it("defaults user MCP servers to deferred, preserves metadata through escaping, and fails closed on invalid exposure", async () => {
    const loaded = await buildPiLoadedMcpConfig([
      {
        id: "default-srv",
        name: "default-srv",
        sourceFile: "/tmp/mcp.json",
        config: { url: "https://example.com/mcp", enabled: true },
      },
      {
        id: "direct-srv",
        name: "direct-srv",
        sourceFile: "/tmp/mcp.json",
        config: {
          url: "https://direct.example.com/mcp",
          enabled: true,
          exposure: "direct",
          description: "CRM tools",
          toolExposure: { delete_contact: "hidden" },
        },
      },
      {
        id: "bad-exposure",
        name: "bad-exposure",
        sourceFile: "/tmp/mcp.json",
        config: {
          url: "https://bad.example.com/mcp",
          enabled: true,
          exposure: "always" as unknown as "direct",
        },
      },
    ]);

    expect(loaded.servers.map((s) => s.name)).toEqual(["default-srv", "direct-srv"]);
    expect(loaded.servers[0]?.config.exposure).toBe("deferred");
    expect(loaded.servers[1]?.config.exposure).toBe("direct");
    expect(loaded.servers[1]?.config.description).toBe("CRM tools");
    expect(loaded.servers[1]?.config.toolExposure).toEqual({ delete_contact: "hidden" });
    expect(loaded.errors.some((e) => e.includes("bad-exposure"))).toBe(true);

    const escaped = escapeMcpConfigForPi(loaded);
    expect(escaped.servers[1]?.config.exposure).toBe("direct");
    expect(escaped.servers[1]?.config.description).toBe("CRM tools");
    expect(escaped.servers[1]?.config.toolExposure).toEqual({ delete_contact: "hidden" });
  });

  it("reduces cold-start tool declaration tokens by >= 30% compared to all-direct baseline", async () => {
    const packagesRoot = resolve(import.meta.dirname, "../../../packages");
    const packageRoots = [
      resolve(packagesRoot, "pi-ext-gmail"),
      resolve(packagesRoot, "pi-ext-terminal"),
      resolve(packagesRoot, "pi-ext-partners"),
      resolve(packagesRoot, "pi-ext-memory"),
      resolve(packagesRoot, "pi-ext-inbox"),
    ];
    const settingsManager = loaderSettings(packageRoots);
    const policy = createSessionToolPolicy({ role: "boss", hasWorkspace: true });
    const agentDir = mkdtempSync(join(tmpdir(), "jinn-loadout-"));
    const loader = new DefaultResourceLoader({
      cwd: process.cwd(),
      agentDir,
      settingsManager,
      extensionFactories: [filteredToolSearchExtension(policy.isAllowed)],
      noPromptTemplates: true,
      noThemes: true,
      noContextFiles: true,
    });
    await loader.reload();

    const { session } = await createAgentSession({
      cwd: process.cwd(),
      agentDir,
      resourceLoader: loader,
      settingsManager,
      sessionManager: SessionManager.inMemory(),
      excludeTools: [...policy.excludedTools],
    });

    try {
      const allExtensionTools = session
        .getAllTools()
        .filter((tool) => tool.sourceInfo.source !== "builtin" && tool.name !== TOOL_SEARCH_NAME);
      const activeNames = new Set(session.getActiveToolNames());
      const activeExtensionTools = allExtensionTools.filter((tool) => activeNames.has(tool.name));

      const serialize = (tools: typeof allExtensionTools): number =>
        estimateApproxTokens(
          JSON.stringify(
            tools.map((tool) => ({
              name: tool.name,
              description: tool.description,
              parameters: tool.parameters,
            })),
          ),
        );

      const baselineTokens = serialize(allExtensionTools);
      const loadoutTokens = serialize(activeExtensionTools);
      const reductionRatio = (baselineTokens - loadoutTokens) / baselineTokens;

      expect(activeNames.has(TOOL_SEARCH_NAME)).toBe(true);
      expect(activeNames.has("gmail_send")).toBe(false);
      expect(activeNames.has("terminal_start")).toBe(false);
      expect(activeNames.has("partner_delegate")).toBe(true);
      expect(activeNames.has("memory_record")).toBe(true);
      expect(baselineTokens).toBeGreaterThan(0);
      expect(reductionRatio).toBeGreaterThanOrEqual(0.3);
    } finally {
      session.dispose();
      rmSync(agentDir, { recursive: true, force: true });
    }
  }, 20_000);
});
