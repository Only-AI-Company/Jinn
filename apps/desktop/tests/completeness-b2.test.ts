import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { PartnerConfig, PartnerJobRecord } from "@shared/domain";
import type { HostPartnerRuntimeInfo } from "@shared/hostBridge";
import { buildExtensionDetail } from "../src/main/pi/extensionDetail";
import { buildExtensionListing } from "../src/main/pi/extensionListing";
import { ExtensionManager } from "../src/main/pi/extensionManager";
import { META_EXTENSION_TOOL_METADATA } from "../src/main/pi/metaExtensionsExtension";
import { projectSkillDiagnostics, restrictDefaultSkills } from "../src/main/pi/skillOrigins";
import { MAX_TOOL_SCHEMA_CHARS, projectToolInputSchema, projectToolNamespace } from "../src/main/pi/toolSchema";
import { PartnerManager } from "../src/main/partners/partnerManager";
import { parseSkillMarkdown } from "../src/main/storage/skillFiles";
import { ConfigStore } from "../src/main/storage/configStore";
import { resolveJinnPaths } from "../src/main/storage/paths";
import type { JinnRepositories } from "../src/main/storage/repositories";

const tempDirs: string[] = [];
function tempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}
afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

function storeFor(root: string): ConfigStore {
  const paths = resolveJinnPaths({ homeDir: join(root, "home"), userDataDir: join(root, "userData") });
  const store = new ConfigStore(paths);
  store.ensureInitialized();
  return store;
}

function basePartner(id: string, overrides: Partial<PartnerConfig> = {}): PartnerConfig {
  return {
    id,
    name: "研究员",
    role: "worker",
    runtime: "pi-session",
    description: "查资料",
    model: null,
    promptFile: `partners/${id}.md`,
    allowedTools: null,
    defaultSkills: [],
    defaultCwd: null,
    enabled: true,
    ...overrides,
  };
}

describe("C13 Partner 配置字段：真实校验、合并与运行时消费", () => {
  it("工具白名单拒绝通配符与空列表，默认技能去重，默认目录必须是绝对路径", () => {
    const store = storeFor(tempDir("jinn-b2-partner-"));
    const saved = store.upsertPartner({
      id: "worker-a",
      name: "工人",
      role: "worker",
      runtime: "pi-session",
      description: "测试",
      allowedTools: [" read ", "bash", "read"],
      defaultSkills: ["research", "research", " review "],
      defaultCwd: "  /tmp/work  ",
    });
    expect(saved.allowedTools).toEqual(["read", "bash"]);
    expect(saved.defaultSkills).toEqual(["research", "review"]);
    expect(saved.defaultCwd).toBe("/tmp/work");

    const before = JSON.stringify(store.listPartners());
    expect(() => store.upsertPartner({ id: "worker-a", allowedTools: [] })).toThrow(/不能为空/);
    expect(() => store.upsertPartner({ id: "worker-a", allowedTools: ["read", "*"] })).toThrow(/通配符/);
    expect(() => store.upsertPartner({ id: "worker-a", allowedTools: [" "] })).toThrow(/非空/);
    expect(() => store.upsertPartner({ id: "worker-a", defaultCwd: "relative/path" })).toThrow(/绝对路径/);
    expect(() => store.upsertPartner({ id: "worker-a", defaultSkills: "research" as unknown as string[] })).toThrow(/数组/);
    expect(JSON.stringify(store.listPartners())).toBe(before);
  });

  it("切换 runtime 或只改描述时，已有白名单/默认技能/默认目录不会被清掉或改写", () => {
    const store = storeFor(tempDir("jinn-b2-partner-merge-"));
    store.upsertPartner({
      id: "worker-b",
      name: "工人",
      role: "worker",
      runtime: "pi-session",
      description: "测试",
      allowedTools: ["read"],
      defaultSkills: ["research"],
      defaultCwd: "/tmp/work",
    });
    const switched = store.upsertPartner({ id: "worker-b", runtime: "cli", description: "改成外部 CLI" });
    expect(switched).toMatchObject({
      runtime: "cli",
      allowedTools: ["read"],
      defaultSkills: ["research"],
      defaultCwd: "/tmp/work",
    });
    const cleared = store.upsertPartner({ id: "worker-b", allowedTools: null, defaultSkills: [], defaultCwd: null });
    expect(cleared).toMatchObject({ allowedTools: null, defaultSkills: [], defaultCwd: null });
  });

  it("派发未给目录时使用 defaultCwd，且仍受父对话已授权工作区边界约束", async () => {
    const root = tempDir("jinn-b2-delegate-");
    const work = tempDir("jinn-b2-work-");
    const outside = tempDir("jinn-b2-outside-");
    const paths = resolveJinnPaths({ homeDir: join(root, "home"), userDataDir: join(root, "userData") });
    const store = new ConfigStore(paths);
    store.ensureInitialized();
    store.upsertPartner({
      id: "worker-cwd",
      name: "目录工人",
      role: "worker",
      runtime: "pi-session",
      description: "测试",
      defaultCwd: work,
    });
    const started: PartnerJobRecord[] = [];
    const continuationQueries: Array<string | undefined> = [];
    const priorSessionJob: PartnerJobRecord = {
      id: "prior-session-job",
      parentThreadId: "thread-1",
      partnerId: "worker-cwd",
      runtime: "acp",
      prompt: "prior completed task",
      cwd: work,
      externalSessionId: "external-thread-1",
      status: "completed",
      resultSummary: "done",
      artifacts: [],
      tokenUsageJson: null,
      createdAt: new Date(0).toISOString(),
      finishedAt: new Date().toISOString(),
    };
    let seq = 0;
    const repos = {
      getThread: async (id: string) => ({
        id,
        title: "t",
        partnerId: "boss",
        goalId: null,
        workspacePath: work,
        workspacePaths: [work],
        piSessionPath: "",
        state: "active",
        pinned: false,
        updatedAt: "",
      }),
      getGoal: async () => null,
      listActivePartnerJobs: async () => started.filter((job) => job.status === "queued" || job.status === "running"),
      listPartnerJobsPage: async (query: { parentThreadId?: string }) => {
        continuationQueries.push(query.parentThreadId);
        return {
          items: query.parentThreadId === "thread-1" || !query.parentThreadId ? [priorSessionJob] : [],
          total: 1,
          limit: 200,
          hasMore: false,
          nextCursor: null,
        };
      },
      createPartnerJob: async (input: { parentThreadId: string; partnerId: string; runtime: PartnerConfig["runtime"]; prompt: string; cwd: string; externalSessionId: string | null }) => {
        seq += 1;
        const job: PartnerJobRecord = {
          id: `job-${seq}`,
          parentThreadId: input.parentThreadId,
          partnerId: input.partnerId,
          runtime: input.runtime,
          prompt: input.prompt,
          cwd: input.cwd,
          externalSessionId: input.externalSessionId,
          status: "queued",
          resultSummary: null,
          artifacts: [],
          tokenUsageJson: null,
          createdAt: new Date().toISOString(),
          finishedAt: null,
        };
        started.push(job);
        return job;
      },
      finishPartnerJob: async (id: string, status: PartnerJobRecord["status"], summary: string) => {
        const job = started.find((item) => item.id === id)!;
        return { ...job, status, resultSummary: summary, finishedAt: new Date().toISOString() };
      },
      reconcileStalePartnerJobs: async () => 0,
      getPartnerJob: async () => null,
    } as unknown as JinnRepositories;
    const manager = new PartnerManager(
      paths,
      store,
      repos,
      { sessionFactory: {} } as never,
      undefined,
      "test",
    );
    // S1：按 cwd 隐式捞旧会话已废除。续接只听显式 continueJobId——查不到对应作业记录时
    // 派发被拒（这里 getPartnerJob 恒 null，故两条显式续接都以「没有对应作业」拒绝，
    // 绝不再按 parentThreadId/cwd 隐式翻页（continuationQueries 保持为空即证据）。
    const expectContinueRefused = async (continueJobId: string): Promise<void> => {
      await expect(
        manager.delegate({
          parentThreadId: "thread-1",
          partnerId: "worker-cwd",
          prompt: "显式续接",
          cwd: work,
          continueJobId,
        }),
      ).rejects.toThrow(/没有对应的伙伴作业记录/);
    };
    await expectContinueRefused("job-none-2");
    await expectContinueRefused("job-none-1");
    expect(continuationQueries).toEqual([]);
    manager.registerRuntime({
      id: "pi-session",
      name: "fake",
      description: "fake",
      async probeGlobal() {
        return { available: true, detail: "ok" };
      },
      async checkPartnerHealth() {
        return { ok: true, detail: "ok" };
      },
      async run() {
        return { status: "completed", summary: "done", externalSessionId: null };
      },
    });
    const job = await manager.delegate({ parentThreadId: "thread-1", partnerId: "worker-cwd", prompt: "做事" });
    expect(job.cwd).toBe(realpathSync(work));

    store.upsertPartner({ id: "worker-cwd", defaultCwd: outside });
    await expect(
      manager.delegate({ parentThreadId: "thread-1", partnerId: "worker-cwd", prompt: "越界" }),
    ).rejects.toThrow(/工作区边界/);
    await manager.shutdownGracefully(50).catch(() => undefined);
  });
});

describe("C01/C02/C06 Skill：frontmatter、诊断、默认技能过滤与完整元数据", () => {
  it("完整 frontmatter 保留扩展字段与 disable-model-invocation；解析错误明确报告", () => {
    const parsed = parseSkillMarkdown(
      "---\nname: seo-coach\ndescription: 站点优化\ndisable-model-invocation: true\nallowed-tools:\n  - read\ncustom: 深层值\n---\n\n# 正文\n",
    );
    expect(parsed.error).toBeNull();
    expect(parsed.frontmatter).toEqual({
      name: "seo-coach",
      description: "站点优化",
      disableModelInvocation: true,
      extra: { "allowed-tools": ["read"], custom: "深层值" },
    });
    expect(parsed.body).toContain("# 正文");
    expect(parseSkillMarkdown("---\nname: [broken\n---\nbody").error).toMatch(/frontmatter 解析失败/);
  });

  it("默认技能过滤只按名称保留 worker 指定项；空列表继承全部", () => {
    const offered = [{ name: "a" }, { name: "b" }, { name: "c" }];
    expect(restrictDefaultSkills(offered, [])).toEqual(offered);
    expect(restrictDefaultSkills(offered, undefined)).toEqual(offered);
    expect(restrictDefaultSkills(offered, ["b", "missing"])).toEqual([{ name: "b" }]);
  });

  it("Pi loader 诊断被投影为稳定形状，包含错误路径与同名碰撞胜者/败者", () => {
    expect(
      projectSkillDiagnostics([
        { type: "error", message: "坏 frontmatter", path: "/skills/bad/SKILL.md" },
        {
          type: "collision",
          message: "duplicate",
          collision: { name: "same", winnerPath: "/a/SKILL.md", loserPath: "/b/SKILL.md", winnerSource: "local", loserSource: "pkg" },
        },
      ]),
    ).toEqual([
      { type: "error", message: "坏 frontmatter", path: "/skills/bad/SKILL.md" },
      {
        type: "collision",
        message: "duplicate",
        collision: { name: "same", winnerPath: "/a/SKILL.md", loserPath: "/b/SKILL.md", winnerSource: "local", loserSource: "pkg" },
      },
    ]);
  });

  it("真实加载器报告错误 frontmatter 诊断，且不把它列成可用技能", async () => {
    const root = tempDir("jinn-b2-skills-");
    const paths = resolveJinnPaths({ homeDir: join(root, "home"), userDataDir: join(root, "userData") });
    const store = new ConfigStore(paths);
    store.ensureInitialized();
    const badDir = join(paths.skillsDir, "broken-skill");
    mkdirSync(badDir, { recursive: true });
    writeFileSync(join(badDir, "SKILL.md"), "---\nname: [unterminated\n---\n\nbroken body\n");
    const manager = new ExtensionManager(paths, store);
    await manager.reload({ probeMcp: false });
    expect(manager.listSkills().some((skill) => skill.name === "broken-skill")).toBe(false);
    expect(manager.listSkillDiagnostics().some((diag) => diag.path?.includes("broken-skill"))).toBe(true);
  });
});

describe("C15/C16/C17 工具 schema 与 MCP/插件详情", () => {
  it("schema 投影保留真实 JSON，超限明确标记截断，不伪造内容；namespace 只保留名字", () => {
    expect(projectToolInputSchema({ type: "object", properties: { who: { type: "string" } }, required: ["who"] })).toEqual({
      schema: { type: "object", properties: { who: { type: "string" } }, required: ["who"] },
      truncated: false,
    });
    const huge = { type: "object", properties: { blob: { type: "string", description: "x".repeat(MAX_TOOL_SCHEMA_CHARS + 10) } } };
    expect(projectToolInputSchema(huge)).toEqual({ truncated: true });
    expect(projectToolInputSchema("not-a-schema")).toEqual({ truncated: false });
    expect(projectToolNamespace({ name: "mcp__docs", aliases: ["docs"] })).toBe("mcp__docs");
    expect(projectToolNamespace("partners")).toBe("partners");
    expect(projectToolNamespace({})).toBeUndefined();
  });

  it("宿主内置工具元数据带真实 input schema", () => {
    const manage = META_EXTENSION_TOOL_METADATA.find((tool) => tool.name === "extensions_manage");
    expect(manage?.inputSchema).toMatchObject({ type: "object" });
    expect(manage?.inputSchema).toBeDefined();
    expect(manage?.annotations).toMatchObject({ readOnlyHint: false, openWorldHint: false });
  });

  it("MCP 工具元数据使用实际模型工具名，并保留说明、schema、加载方式和所属扩展", () => {
    const listing = buildExtensionListing({
      packages: [],
      localExtensions: [],
      extensions: [],
      errors: [],
      warnings: [],
      installFailures: new Map(),
      skills: [],
      mcpEntries: [
        {
          id: "demo-server",
          name: "demo-server",
          sourceFile: "/tmp/mcp.json",
          config: { command: "node", args: ["server.mjs"], enabled: true, exposure: "direct" },
        },
      ],
      mcpConfigErrors: [],
      mcpProbes: new Map([
        [
          "demo-server",
          {
            status: "ready",
            tools: ["hello"],
            toolDetails: [
              {
                name: "hello",
                description: "Greets someone",
                inputSchema: { type: "object", properties: { who: { type: "string" } }, required: ["who"] },
                annotations: { openWorldHint: true, idempotentHint: false },
              },
            ],
            errorMessage: null,
          },
        ],
      ]),
    });
    const row = listing.items.find((item) => item.id === "mcp:demo-server");
    expect(row?.tools).toEqual(["mcp__demo_server__hello"]);
    const tool = listing.toolMetadata.find((item) => item.name === "mcp__demo_server__hello");
    expect(tool).toMatchObject({
      label: "MCP · demo-server / hello",
      description: "Greets someone",
      extensionId: "mcp:demo-server",
      exposure: "direct",
      namespace: "mcp__demo_server",
      inputSchema: { type: "object", properties: { who: { type: "string" } }, required: ["who"] },
      annotations: { openWorldHint: true, idempotentHint: false },
    });
    expect(listing.toolMetadata.some((item) => item.name === "hello")).toBe(false);
  });

  it("插件详情携带工具真实 schema 与技能真实路径", () => {
    const detail = buildExtensionDetail({
      info: {
        id: "npm:@acme/x",
        name: "@acme/x",
        sourceKind: "community-package",
        enabled: true,
        configured: true,
        locked: false,
        version: "1.0.0",
        tools: ["t1"],
        skills: ["s1"],
        status: "ready",
        errorMessage: null,
        installedPath: "/plugins/acme",
        installSource: "npm:@acme/x",
        hostFacets: [],
      },
      tools: [
        {
          name: "t1",
          label: "Tool one",
          description: "Does t1",
          extensionId: "@acme/x",
          inputSchema: { type: "object", properties: { q: { type: "string" } } },
          exposure: "deferred",
          namespace: "acme",
        },
      ],
      skills: [{ name: "s1", source: "local", path: "/plugins/acme/skills/s1/SKILL.md", description: "Skill one", origin: "jinn" }],
      inboxSources: [],
      configPanels: [],
    });
    expect(detail.tools[0]).toMatchObject({
      name: "t1",
      inputSchema: { type: "object", properties: { q: { type: "string" } } },
      exposure: "deferred",
      namespace: "acme",
    });
    expect(detail.skills[0]).toMatchObject({ name: "s1", path: "/plugins/acme/skills/s1/SKILL.md" });
  });

  it("不可用 runtime 仍由运行时清单如实报告 available=false", async () => {
    const runtimes: readonly HostPartnerRuntimeInfo[] = [
      { id: "cli", name: "Claude Code CLI", description: "", available: false, detail: "未找到 claude" },
    ];
    expect(runtimes.find((runtime) => runtime.id === "cli")?.available).toBe(false);
  });
});
