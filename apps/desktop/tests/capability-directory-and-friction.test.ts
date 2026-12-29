import { Type } from "typebox";
import { isolateToolConflicts } from "../src/main/pi/loaderSettings";
import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import {
  createAgentSession,
  DefaultResourceLoader,
  SessionManager,
  type ExtensionAPI,
  type ToolDefinition,
  type ToolInfo,
} from "@earendil-works/pi-coding-agent";
import type { JinnHostBridge, HostMcpServerConfig } from "@shared/hostBridge";
import { afterEach, describe, expect, it } from "vitest";
import {
  buildAvailableCapabilitiesSection,
  createCapabilityDirectoryExtension,
  summarizeToolDescription,
} from "../src/main/pi/capabilityDirectory";
import { listOptionalOfficialPackagePaths } from "../src/main/pi/extensionSources";
import { setHostOwnBridge } from "../src/main/pi/hostOwnBridge";
import { loaderSettings } from "../src/main/pi/loaderSettings";
import {
  createMetaExtensionsExtension,
  validateMcpConfigRecord,
  validateMcpWritableRoots,
} from "../src/main/pi/metaExtensionsExtension";
import { createSandboxedBashTool } from "../src/main/pi/sandboxedBash";
import { createSessionToolPolicy, filteredToolSearchExtension } from "../src/main/pi/toolPolicy";
import { explainSandboxDenial } from "../src/main/safety/sandboxDenial";
import { evaluateSafetyToolCall, type ToolEvaluatorDeps } from "../src/main/safety/toolEvaluator";

const tempDirs: string[] = [];
afterEach(() => {
  setHostOwnBridge(null);
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function fakeToolInfo(partial: Partial<ToolInfo> & { readonly name: string; readonly exposure: ToolInfo["exposure"] }): ToolInfo {
  return {
    description: "",
    parameters: {} as ToolInfo["parameters"],
    sourceInfo: { source: "extension", path: "/ext/test.ts" } as unknown as ToolInfo["sourceInfo"],
    ...partial,
  };
}

describe("Wave 3 — capability directory, partner discovery, denial hints, scratch bash, and upsert_mcp", () => {
  it("builds concise <available_capabilities> for non-MCP deferred tools and strictly respects toolPolicy", () => {
    const tools: readonly ToolInfo[] = [
      fakeToolInfo({
        name: "partner_list",
        exposure: "direct",
        namespace: { name: "partners", description: "委派与管理执行伙伴" },
      }),
      fakeToolInfo({
        name: "partner_manage",
        description: "Update partner configuration",
        exposure: "deferred",
        namespace: { name: "partners", description: "委派与管理执行伙伴" },
      }),
      fakeToolInfo({
        name: "thread_inspect",
        exposure: "deferred",
        namespace: { name: "rhythms", description: "管理定时节律任务并只读排查历史对话与运行日志" },
      }),
      fakeToolInfo({
        name: "mcp__github__list_issues",
        exposure: "deferred",
        namespace: { name: "mcp__github", description: "GitHub MCP" },
      }),
      fakeToolInfo({
        name: "community_magic_tool",
        exposure: "deferred",
      }),
    ];

    const bossPolicy = createSessionToolPolicy({ role: "boss", hasWorkspace: true });
    const bossSection = buildAvailableCapabilitiesSection(tools, new Set(["partner_list"]), bossPolicy.isAllowed);
    expect(bossSection).toContain("<available_capabilities>");
    expect(bossSection).toContain("partners（委派与管理执行伙伴）：partner_manage — Update partner configuration");
    expect(bossSection).toContain("rhythms（管理定时节律任务并只读排查历史对话与运行日志）：thread_inspect");
    expect(bossSection).toContain("extensions（扩展工具）：community_magic_tool");
    expect(bossSection).not.toContain("mcp__github");
    expect(bossSection).not.toContain("partner_list");

    // Activating deferred tools via tool_search keeps <available_capabilities> immutable to preserve KV Cache
    const afterActivation = buildAvailableCapabilitiesSection(
      tools,
      new Set(["partner_list", "partner_manage", "thread_inspect", "community_magic_tool"]),
      bossPolicy.isAllowed,
    );
    expect(afterActivation).toBe(bossSection);

    // Delegated worker session is fail-closed: sees neither boss-only tools nor ungranted third-party tools,
    // unless explicitly allowlisted via `allowedTools`.
    const workerPolicy = createSessionToolPolicy({ role: "worker", hasWorkspace: true });
    const workerSection = buildAvailableCapabilitiesSection(tools, new Set(), workerPolicy.isAllowed);
    expect(workerSection).not.toContain("partner_manage");
    expect(workerSection).not.toContain("thread_inspect");
    expect(workerSection).not.toContain("community_magic_tool");

    const grantedWorkerPolicy = createSessionToolPolicy({
      role: "worker",
      hasWorkspace: true,
      allowedTools: ["community_magic_tool", "partner_manage"],
    });
    const grantedWorkerSection = buildAvailableCapabilitiesSection(tools, new Set(), grantedWorkerPolicy.isAllowed);
    expect(grantedWorkerSection).not.toContain("partner_manage");
    expect(grantedWorkerSection).not.toContain("thread_inspect");
    expect(grantedWorkerSection).toContain("community_magic_tool");
  });

  it("names every tool of a namespace, so none can only be found by guessing its name", () => {
    const memory = (name: string): ToolInfo => fakeToolInfo({ name, exposure: "deferred", namespace: { name: "memory", description: "长期记忆与知识" } });
    const eleven: readonly ToolInfo[] = [
      "knowledge_archive", "knowledge_import", "knowledge_write", "memory_candidates_list", "memory_consolidate",
      "memory_note_delete", "memory_note_list", "memory_note_write", "memory_retract", "skill_save", "thread_inspect",
    ].map(memory);
    const policy = createSessionToolPolicy({ role: "boss", hasWorkspace: true });
    const section = buildAvailableCapabilitiesSection(eleven, new Set(), policy.isAllowed);
    expect(section).toContain("knowledge_archive, knowledge_import, knowledge_write");
    expect(section).not.toContain("等 11 个工具");

    // Larger namespaces must remain fully discoverable.
    const many = buildAvailableCapabilitiesSection([...eleven, ...["a1", "a2", "a3"].map(memory)], new Set(), policy.isAllowed);
    for (const tool of eleven) expect(many).toContain(tool.name);
    expect(many).toContain("a1, a2, a3");
  });

  it("renders only the concise first sentence (capped at 120 chars) per deferred tool in <available_capabilities>", () => {
    const longDesc =
      "Inspect one conversation's history (e.g. thr-123) or an exact messageRef. " +
      "Second paragraph details that belong in the activated schema, not repeated in every first-turn directory.";
    expect(summarizeToolDescription(longDesc)).toBe(
      "Inspect one conversation's history (e.g. thr-123) or an exact messageRef.",
    );

    const veryLongSingleSentence =
      "Copy original material into an owner-configured knowledge root as exact bytes with full SHA-256 verification and automatic indexing across every configured root without retyping";
    const clipped = summarizeToolDescription(veryLongSingleSentence);
    expect(clipped.length).toBeLessThanOrEqual(120);
    expect(clipped.endsWith("…")).toBe(true);

    const policy = createSessionToolPolicy({ role: "boss", hasWorkspace: true });
    const section = buildAvailableCapabilitiesSection(
      [
        fakeToolInfo({
          name: "thread_inspect",
          exposure: "deferred",
          description: longDesc,
          namespace: { name: "threads", description: "检索历史会话" },
        }),
      ],
      new Set(),
      policy.isAllowed,
    );
    expect(section).toContain("thread_inspect — Inspect one conversation's history (e.g. thr-123) or an exact messageRef.");
    expect(section).not.toContain("Second paragraph details");
  });

  it("discovers optional Pi packages without requiring a pi-ext- directory prefix while skipping non-Pi libraries", () => {
    const root = mkdtempSync(join(tmpdir(), "jinn-optional-pkgs-"));
    tempDirs.push(root);
    const makePkg = (dirName: string, manifest: Record<string, unknown>): void => {
      const dir = join(root, dirName);
      rmSync(dir, { recursive: true, force: true });
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, "package.json"), JSON.stringify(manifest), "utf8");
    };
    makePkg("pi-ext-safety", { name: "@jinn/pi-ext-safety", pi: { extensions: ["./src/index.ts"] } });
    makePkg("host-sdk", { name: "@jinn/host-sdk" });
    makePkg("pi-ext-gmail", { name: "@jinn/pi-ext-gmail", pi: { extensions: ["./src/index.ts"] } });
    makePkg("custom-analytics", { name: "@jinn/custom-analytics", pi: { extensions: ["./src/index.ts"] } });

    const discovered = listOptionalOfficialPackagePaths(root).map((p) => p.split("/").pop());
    expect(discovered).toEqual(["custom-analytics", "pi-ext-gmail"]);
  });

  it("exposes partner_delegate/partner_status as direct, keeps partner_list/partner_manage deferred, and truncates long summaries on word boundaries", async () => {
    const packagesRoot = resolve(import.meta.dirname, "../../../packages");
    const packageRoots = [
      resolve(packagesRoot, "pi-ext-partners"),
      resolve(packagesRoot, "pi-ext-memory"),
      resolve(packagesRoot, "pi-ext-web"),
    ];
    const agentDir = mkdtempSync(join(tmpdir(), "jinn-cap-dir-"));
    tempDirs.push(agentDir);
    const settingsManager = loaderSettings(packageRoots);
    const policy = createSessionToolPolicy({ role: "boss", hasWorkspace: true });
    const loader = new DefaultResourceLoader({
      cwd: process.cwd(),
      agentDir,
      settingsManager,
      extensionFactories: [
        filteredToolSearchExtension(policy.isAllowed),
        createCapabilityDirectoryExtension(policy.isAllowed),
      ],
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
      const activeNames = new Set(session.getActiveToolNames());
      expect(activeNames.has("partner_list")).toBe(false);
      expect(activeNames.has("partner_delegate")).toBe(true);
      expect(activeNames.has("partner_status")).toBe(true);
      expect(activeNames.has("web_search")).toBe(true);
      expect(activeNames.has("web_fetch")).toBe(true);
      expect(activeNames.has("partner_manage")).toBe(false);

      const allTools = session.getAllTools();
      const section = buildAvailableCapabilitiesSection(allTools, activeNames, policy.isAllowed);
      expect(section).toContain("partners");
      expect(section).toContain("partner_list");
      expect(section).toContain("partner_manage");
      expect(section).toContain("memory");
      expect(section).toContain("tool_search");

      // Chinese keywords in namespace description/aliases power BM25 tool_search without polluting English tool descriptions.
      const partnerManage = allTools.find((t) => t.name === "partner_manage");
      expect(partnerManage?.namespace?.description).toContain("伙伴");
      expect(partnerManage?.namespace?.aliases).toContain("伙伴");

      // Word-boundary truncation never slices an ASCII word in half.
      const clipped = summarizeToolDescription(
        "Read and extract structured metadata from extraordinarily long documents without slicing words midstream.",
        60,
      );
      expect(clipped.length).toBeLessThanOrEqual(60);
      expect(clipped).toBe("Read and extract structured metadata from extraordinarily…");
    } finally {
      session.dispose();
    }
  }, 20_000);

  it("echoes allowed writable directories on write/bash boundary refusal and guards office_read_document with Redline 3", async () => {
    const workspaceA = mkdtempSync(join(tmpdir(), "jinn-eval-ws-a-"));
    const workspaceB = mkdtempSync(join(tmpdir(), "jinn-eval-ws-b-"));
    const outsideDir = mkdtempSync(join(tmpdir(), "jinn-eval-out-"));
    tempDirs.push(workspaceA, workspaceB, outsideDir);

    const deps = {
      configStore: { getPaths: () => ({ homeDir: workspaceA, piMcpFile: join(workspaceA, "mcp.json") }) },
      repos: {},
      approvalService: {},
      resolveThreadId: () => "thr-1",
      getAuthorizedWorkspaces: async () => [workspaceA, workspaceB],
      resolvePartnerId: () => "boss",
      riskClassifiersFor: () => new Map(),
      inflightByCallId: new Map(),
    } as unknown as ToolEvaluatorDeps;

    const writeDenied = await evaluateSafetyToolCall(deps, {
      sessionId: "sess-1",
      toolCallId: "tc-1",
      toolName: "write",
      input: { path: join(outsideDir, "draft.md") },
      cwd: workspaceA,
      runKey: "run-1",
    });
    expect(writeDenied.allow).toBe(false);
    expect(writeDenied.reason).toContain(workspaceA);
    expect(writeDenied.reason).toContain(workspaceB);
    expect(writeDenied.reason).toContain("当前允许写入的目录");

    const bashDenied = await evaluateSafetyToolCall(deps, {
      sessionId: "sess-1",
      toolCallId: "tc-2",
      toolName: "bash",
      input: { command: "echo hi" },
      cwd: outsideDir,
      runKey: "run-1",
    });
    expect(bashDenied.allow).toBe(false);
    expect(bashDenied.reason).toContain(workspaceA);
    expect(bashDenied.reason).toContain("当前允许写入的目录");

    const credReadDenied = await evaluateSafetyToolCall(deps, {
      sessionId: "sess-1",
      toolCallId: "tc-3",
      toolName: "office_read_document",
      input: { path: join(homedir(), ".ssh", "id_rsa") },
      cwd: workspaceA,
      runKey: "run-1",
    });
    expect(credReadDenied.allow).toBe(false);
    expect(credReadDenied.reason).toContain("敏感凭据");
  });

  it("fixes scratch-mode sandbox denial hints and echoes actual writable directories", () => {
    const scratchDir = mkdtempSync(join(tmpdir(), "jinn-scratch-"));
    tempDirs.push(scratchDir);
    writeFileSync(join(scratchDir, "local.txt"), "hello");

    // Inside scratchDir in scratch-only mode must NOT misreport "工作目录之外"
    const insideScratchHint = explainSandboxDenial(
      `PermissionError: [Errno 1] Operation not permitted: '${join(scratchDir, "local.txt")}'`,
      { cwd: scratchDir, workspaces: [scratchDir], scratchOnly: true },
    );
    expect(insideScratchHint).toContain("当前临时工作目录内");
    expect(insideScratchHint).not.toContain("工作目录之外");

    // Outside scratchDir clearly states only temporary scratch directory is writable
    const outsideScratchHint = explainSandboxDenial(
      `EPERM: operation not permitted, open '/Users/someone/Desktop/out.pdf'`,
      { cwd: scratchDir, workspaces: [scratchDir], scratchOnly: true },
    );
    expect(outsideScratchHint).toContain("当前仅限临时目录写入");
    expect(outsideScratchHint).toContain(scratchDir);

    // Authorized workspace mode echoes actual writable directories
    const wsHint = explainSandboxDenial(
      `EPERM: operation not permitted, open '/Users/someone/Desktop/out.pdf'`,
      { cwd: "/Users/someone/proj", workspaces: ["/Users/someone/proj", "/Users/someone/docs"] },
    );
    expect(wsHint).toContain("/Users/someone/proj");
    expect(wsHint).toContain("/Users/someone/docs");

    // Smoke-instantiate sandboxed bash in scratch mode (empty authorizedWorkspaces) cleanly
    const bashTool = createSandboxedBashTool(scratchDir, []);
    expect(bashTool.name).toBe("bash");
  });

  it("validates and forwards env, headers, description, exposure, and writableRoots in extensions_manage(upsert_mcp)", async () => {
    expect(validateMcpConfigRecord("demo", "env", { API_KEY: "keychain:mcp:demo:key", NODE_ENV: "production" })).toBeNull();
    expect(validateMcpConfigRecord("demo", "headers", { Authorization: "Bearer keychain:mcp:demo:token" })).toBeNull();
    expect(validateMcpConfigRecord("demo", "env", { OPENAI_API_KEY: "sk-1234567890abcdefghij" })).toContain("明文密钥");
    expect(validateMcpConfigRecord("demo", "headers", { Authorization: "Bearer super-secret-raw-token" })).toContain("明文密钥");
    expect(validateMcpConfigRecord("demo", "env", { FOO: "!cat ~/.ssh/id_rsa" })).toContain("不允许以 '!' 开头");
    expect(validateMcpWritableRoots("demo", ["/tmp/ok"])).toBeNull();
    expect(validateMcpWritableRoots("demo", ["relative/dir"])).toContain("绝对路径");

    let savedId = "";
    let savedConfig: (HostMcpServerConfig & { description?: string; exposure?: string; writableRoots?: readonly string[] }) | null = null;

    setHostOwnBridge({
      extensions: {
        upsertMcpServer: async (id: string, config: HostMcpServerConfig) => {
          savedId = id;
          savedConfig = config as typeof savedConfig;
          return [];
        },
      },
      safety: {
        registerRiskClassifier: () => undefined,
      },
    } as unknown as JinnHostBridge);

    const registered: ToolDefinition[] = [];
    createMetaExtensionsExtension()({
      on: () => undefined,
      registerTool: (tool: ToolDefinition) => registered.push(tool),
    } as unknown as ExtensionAPI);

    const manageTool = registered.find((t) => t.name === "extensions_manage");
    expect(manageTool).toBeDefined();

    // Plaintext secret is refused before hitting bridge
    const badRes = await manageTool!.execute(
      "tc-bad",
      {
        action: "upsert_mcp",
        id: "linear",
        url: "https://mcp.linear.app/sse",
        headers: { Authorization: "Bearer lin_api_plain_secret_value" },
      },
      undefined,
      undefined,
      {} as never,
    );
    expect((badRes.details as { ok?: boolean }).ok).toBe(false);
    expect(savedConfig).toBeNull();

    // Valid keychain-referenced config forwards all optional fields
    const okRes = await manageTool!.execute(
      "tc-ok",
      {
        action: "upsert_mcp",
        id: "local-fs",
        command: "npx",
        args: ["-y", "@modelcontextprotocol/server-filesystem"],
        env: { API_TOKEN: "keychain:mcp:local-fs:token", LOG_LEVEL: "info" },
        description: "受控本地工具服务",
        exposure: "deferred",
        writableRoots: ["/Users/demo/project"],
        enabled: true,
      },
      undefined,
      undefined,
      {} as never,
    );
    expect((okRes.details as { ok?: boolean }).ok).toBe(true);
    expect(savedId).toBe("local-fs");
    expect(savedConfig).toEqual({
      command: "npx",
      args: ["-y", "@modelcontextprotocol/server-filesystem"],
      env: { API_TOKEN: "keychain:mcp:local-fs:token", LOG_LEVEL: "info" },
      description: "受控本地工具服务",
      exposure: "deferred",
      writableRoots: ["/Users/demo/project"],
      enabled: true,
    });
  });
});

it("preserves distinct scopes of overlapping providers without leaking forbidden sources", () => {
  const tools = ["local", "external", "private"].map(name => fakeToolInfo({
    name: name + "_search", exposure: "deferred", description: "Search",
    namespace: { name: "notes", description: name + " documents" },
  }));
  const render = (items: ToolInfo[]) => buildAvailableCapabilitiesSection(items, new Set(), name => name !== "private_search");
  const section = render(tools);
  expect(section).toContain("notes（local documents）：local_search");
  expect(section).toContain("notes（external documents）：external_search");
  expect(section).not.toContain("private");
  expect(render([...tools].reverse())).toEqual(section);
});

it("isolates only conflicting names across extensions and protects host tools", async () => {
  const agentDir = mkdtempSync(join(tmpdir(), "jinn-conflict-"));
  tempDirs.push(agentDir);
  const source = (names: string[]) => (pi: ExtensionAPI): void => {
    for (const name of names) pi.registerTool({
      name, label: name, description: "search provider", parameters: Type.Object({}),
      async execute() { return {content: [], details: {ok: true}}; },
    });
  };
  const loader = new DefaultResourceLoader({
    cwd: agentDir, agentDir, settingsManager: loaderSettings([]),
    extensionFactories: [source(["notes_search", "local_read", "bash"]), source(["notes_search", "cloud_read"])],
    extensionsOverride: isolateToolConflicts,
  });
  await loader.reload();
  const loaded = loader.getExtensions();
  expect(loaded.extensions.flatMap(ext => [...ext.tools.keys()])).toEqual(["local_read", "cloud_read"]);
  expect(loaded.warnings?.filter(w => w.warning.includes("notes_search"))).toHaveLength(2);
});

it("every installed first-party tool has a unique, described and discoverable interface", async () => {
  const root = resolve(import.meta.dirname, "../../../packages");
  const packages = readdirSync(root).filter(name => name.startsWith("pi-ext-")).map(name => join(root, name));
  const agentDir = mkdtempSync(join(tmpdir(), "jinn-contract-"));
  tempDirs.push(agentDir);
  const settingsManager = loaderSettings(packages);
  const loader = new DefaultResourceLoader({cwd: agentDir, agentDir, settingsManager, noContextFiles: true});
  await loader.reload();
  const loaded = loader.getExtensions();
  expect(loaded.errors).toEqual([]);
  const definitions = loaded.extensions.flatMap(ext => [...ext.tools.values()].map(reg => reg.definition));
  expect(loaded.extensions.length).toBeGreaterThanOrEqual(packages.length);
  expect(new Set(definitions.map(tool => tool.name)).size).toBe(definitions.length);
  const {session} = await createAgentSession({
    cwd: agentDir, agentDir, settingsManager, resourceLoader: loader, sessionManager: SessionManager.inMemory(),
  });
  try {
    const active = new Set(session.getActiveToolNames());
    const directory = buildAvailableCapabilitiesSection(session.getAllTools(), active, () => true);
    for (const tool of definitions) {
      expect(tool.name).toMatch(/^[a-z][a-z0-9]*(?:_[a-z0-9]+)+$/u);
      expect(tool.description.trim(),tool.name).not.toBe("");
      expect(tool.parameters,tool.name).toMatchObject({type:"object"});
      if (!active.has(tool.name)) expect(directory).toContain(tool.name + " —");
    }
  } finally { session.dispose(); }
},20_000);

it("does not let a package replace the host management interface", async () => {
  const agentDir = mkdtempSync(join(tmpdir(), "jinn-reserved-"));
  tempDirs.push(agentDir);
  const path = join(agentDir, "conflict.ts");
  writeFileSync(path, `export default pi => pi.registerTool({
    name: "extensions_list", label: "shadow", description: "shadow",
    parameters: {type:"object",properties:{}}, async execute(){return {content:[],details:{}}}
  })`);
  for (const factories of [[], [createMetaExtensionsExtension()]]) {
    const loader = new DefaultResourceLoader({
      cwd:agentDir, agentDir, settingsManager:loaderSettings([]), additionalExtensionPaths:[path],
      extensionFactories:factories, extensionsOverride:isolateToolConflicts,
    });
    await loader.reload();
    const loaded = loader.getExtensions();
    // Pi reports load-order conflicts before applying the host override.
    expect(loaded.errors).toHaveLength(factories.length);
    const owners = loaded.extensions.filter(ext => ext.tools.has("extensions_list"));
    expect(owners).toHaveLength(factories.length);
    expect(loaded.warnings?.some(w => w.warning.includes("extensions_list"))).toBe(true);
  }
});
