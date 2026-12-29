import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import type { ServerResponse } from "node:http";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { GoalRecord, PermissionPolicy } from "@shared/domain";
import { citationSectionText, parseResourceRefLoose, RESOURCE_KINDS } from "@shared/resourceRefs";
import { buildBossSystemPrompt, buildWorkerSystemPrompt } from "../src/main/pi/bossPrompt";
import { createSystemPromptExtension } from "../src/main/pi/extensionSources";
import { methodSectionText } from "../src/main/pi/methodSection";
import { PartnerManager } from "../src/main/partners/partnerManager";
import { permissionPolicyFilePath, updatePermissionPolicy } from "../src/main/safety/permissionPolicy";
import { goalContextOf } from "../src/main/scheduler/rhythmWake";
import { DEFAULT_BOSS_PROMPT, LEGACY_DEFAULT_BOSS_PROMPT } from "../src/main/storage/configDefaults";
import { ConfigStore } from "../src/main/storage/configStore";
import { resolveJinnPaths } from "../src/main/storage/paths";
import { sseFinish, sseStart, sseText, sseToolCalls, systemText, toolResultTexts } from "./helpers/fakeModel";
import { bootLiveHost, type LiveHostRig } from "./helpers/liveHost";

const tempDirs: string[] = [];
function tempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function makeConfigStore(): ConfigStore {
  const home = tempDir("jinn-prompt-iso-");
  const store = new ConfigStore(resolveJinnPaths({ homeDir: home, userDataDir: join(home, "data") }));
  store.ensureInitialized();
  return store;
}

function textReply(text: string): (res: ServerResponse) => void {
  return (res) => {
    sseStart(res);
    sseText(res, text);
    sseFinish(res, "stop");
  };
}

function toolsReply(calls: readonly (readonly [id: string, name: string, args: Record<string, unknown>])[]): (res: ServerResponse) => void {
  return (res) => {
    sseStart(res);
    sseToolCalls(res, calls);
    sseFinish(res, "tool_calls");
  };
}

let rig: LiveHostRig | null = null;

afterEach(async () => {
  if (rig) {
    await rig.close();
    rig = null;
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

describe("Default boss prompt & method section", () => {
  it("removes outdated wording, upholds the core principles, and keeps legacy migration intact", () => {
    expect(DEFAULT_BOSS_PROMPT.startsWith("# {{agent}} 的工作准则")).toBe(true);
    for (const forbidden of ["主理人", "内置双号浏览器", "工作区边界内操作", "代码开发优先派发本地研发伙伴"]) {
      expect(DEFAULT_BOSS_PROMPT).not.toContain(forbidden);
    }
    for (const principle of ["价值优先", "客观公正", "善用工具与伙伴", "三条红线", "持续沉淀"]) {
      expect(DEFAULT_BOSS_PROMPT).toContain(principle);
    }
    expect(LEGACY_DEFAULT_BOSS_PROMPT).toContain("# 老板工作准则");

    const store = makeConfigStore();
    const bossFile = join(store.getPaths().partnersDir, "jinn.md");
    writeFileSync(bossFile, LEGACY_DEFAULT_BOSS_PROMPT);
    store.ensureInitialized();
    expect(readFileSync(bossFile, "utf8")).toBe(DEFAULT_BOSS_PROMPT);
  });

  it("declares user persona and long-term rules take precedence over default methods outside safety redlines", () => {
    expect(methodSectionText(true).startsWith("## 信息归属与工作方法")).toBe(true);
    // F-02: 引用段从 kind 注册表生成——23 个 kind 全部出现且能被解析回引用。
    const citations = citationSectionText();
    for (const spec of RESOURCE_KINDS) {
      expect(citations, spec.kind).toContain(`{{${spec.kind}:<${spec.targetHint}>}}`);
    }
    for (const spec of RESOURCE_KINDS) {
      expect(parseResourceRefLoose(`{{${spec.kind}:some-target}}`)).toMatchObject({ kind: spec.kind, target: "some-target" });
    }
    // F-04: persona 为空时给出静态默认身份句；persona 在场时不重复身份声明。
    const emptyStore = makeConfigStore();
    emptyStore.upsertPartner({ id: "anon", name: "Anon", role: "worker", runtime: "pi-session", description: "验收夹具", promptFile: "partners/nonexistent.md" });
    const bare = buildBossSystemPrompt(emptyStore, "anon", null);
    expect(bare).toContain("你是 Jinn：用户的个人桌面 Agent");
    const withPersona = buildBossSystemPrompt(makeConfigStore(), "boss", null);
    expect(withPersona).not.toContain("个人桌面 Agent");
    // F-35: Thread 行按会话能力条件化指路——有能力时给出「按运行分页核对」，没有时不给空话。
    expect(methodSectionText(true)).toContain("可按运行分页核对与续接");
    expect(methodSectionText(false)).not.toContain("可按运行分页核对");
    expect(methodSectionText(false)).toContain("Thread：历史会话和执行记录。");
    expect(buildBossSystemPrompt(makeConfigStore(), "boss", null)).toContain("在安全红线之外，优先遵循用户明确设定的人设与长期规则");
  });
});

describe("buildBossSystemPrompt & buildWorkerSystemPrompt", () => {
  it("resolves {{agent}} to the main agent name even when chatting directly with a worker partner", () => {
    const store = makeConfigStore();
    store.upsertPartner({ id: "boss", name: "Aurora" });
    const workerDirectPrompt = buildBossSystemPrompt(store, "claude-dev", null);
    expect(workerDirectPrompt).toContain("专注完成 Aurora 委派的代码修改");
    expect(workerDirectPrompt).not.toContain("专注完成 Claude Code 研发 委派");
    expect(workerDirectPrompt).not.toContain("{{agent}}");

    const bossPrompt = buildBossSystemPrompt(store, "boss", null);
    expect(bossPrompt).toContain("# Aurora 的工作准则");
    expect(bossPrompt).toContain("你是用户的个人主 Agent（Aurora）");
  });

  it("omits interactive-only terminal and quick-action sections for unattended runs", () => {
    const store = makeConfigStore();
    const ws = tempDir("jinn-unattended-ws-");
    const interactivePrompt = buildBossSystemPrompt(store, "boss", ws, undefined, undefined, false, {
      interactive: true,
      workspacePaths: [ws],
    });
    expect(interactivePrompt).toContain("## 快捷选项");
    expect(interactivePrompt).toContain("jinn-actions");
    expect(interactivePrompt).toContain("不得代用户预填批准");
    expect(interactivePrompt).toContain("右侧工作台里用户手动打开的本机终端");
    expect(interactivePrompt).not.toContain("terminal_start");

    const unattendedPrompt = buildBossSystemPrompt(store, "boss", ws, undefined, undefined, false, {
      interactive: false,
      workspacePaths: [ws],
    });
    expect(unattendedPrompt).not.toContain("## 快捷选项");
    expect(unattendedPrompt).not.toContain("jinn-actions");
    expect(unattendedPrompt).not.toContain("右侧工作台里用户手动打开的本机终端");
    expect(unattendedPrompt).not.toContain("右侧终端");
    expect(unattendedPrompt).toContain("## 引用");
  });

  it("includes task/goal/artifact citations, FILE_SEARCH_NOTICE across shell modes, proper punctuation, and explicit writable roots", () => {
    const store = makeConfigStore();
    const dirA = tempDir("jinn-dir-a-");
    const dirB = tempDir("jinn-dir-b-");
    const scratch = tempDir("jinn-scratch-");

    const contextPrompt = buildBossSystemPrompt(store, "boss", dirA, undefined, undefined, false, {
      interactive: true,
      workspacePaths: [dirA, dirB],
    });
    expect(contextPrompt).toContain("任务：{{task:<持久任务 id>}}");
    expect(contextPrompt).toContain("目标：{{goal:<目标的 id>}}");
    expect(contextPrompt).toContain("产物：{{artifact:<产物记录 id>}}");
    expect(contextPrompt).toContain(`\`${dirA}\`、\`${dirB}\``);
    expect(contextPrompt).toContain("工作目录。在系统沙箱里执行命令");
    expect(contextPrompt).toContain("优先使用只读内置工具 find、grep、ls");

    const dirPolicy: PermissionPolicy = {
      schemaVersion: 1,
      mode: "auto",
      fileWriteAccess: { mode: "directories", roots: [dirA, dirB] },
      localExecution: "sandboxed",
      allowSites: [],
      allowTools: [],
      allowCapabilities: [],
      ask: [],
      deny: [],
    };
    const directoriesPrompt = buildBossSystemPrompt(store, "boss", null, scratch, dirPolicy, false);
    expect(directoriesPrompt).toContain(`\`${dirA}\`、\`${dirB}\``);
    expect(directoriesPrompt).toContain(`\`${scratch}\``);
    expect(directoriesPrompt).toContain("优先使用只读内置工具 find、grep、ls");

    const fullLocalPrompt = buildBossSystemPrompt(store, "boss", dirA, undefined, undefined, true);
    expect(fullLocalPrompt).toContain(`\`${dirA}\``);
    expect(fullLocalPrompt).toContain("优先使用只读内置工具 find、grep、ls");

    const workerPrompt = buildWorkerSystemPrompt(store, "claude-dev", dirA);
    expect(workerPrompt).toContain(`bash 工具以 \`${dirA}\` 为工作目录。在系统沙箱里执行命令`);
  });
});

describe("createSystemPromptExtension & goalContextOf", () => {
  it("omits and clears sections.method when includeMethod is false", () => {
    const handlers = new Map<string, (event: unknown) => unknown>();
    const fakePi = {
      on(name: string, fn: (event: unknown) => unknown) {
        handlers.set(name, fn);
      },
    };
    createSystemPromptExtension(() => "worker persona", { includeMethod: false })(fakePi as never);
    const event = {
      systemPromptOptions: {
        customPrompt: "",
        sections: { method: "stale" } as Record<string, string>,
      },
    };
    handlers.get("before_agent_start")?.(event);
    expect(event.systemPromptOptions.customPrompt).toBe("worker persona");
    expect(event.systemPromptOptions.sections.method).toBeUndefined();
    expect(event.systemPromptOptions.sections.work_quality).toContain("可验证结果");
    expect(event.systemPromptOptions.sections.work_quality).not.toContain("计算成稿长度");
    expect(event.systemPromptOptions.sections.work_quality).not.toContain("无回应不能证明没有需求");
    expect(event.systemPromptOptions.sections.work_quality).not.toContain("MEMORY.md");
  });

  it("formats goalContextOf as a single concise pointer without duplicating full goal fields", () => {
    const goal: GoalRecord = {
      id: "goal-42",
      title: "季度增长计划",
      objective: "详细目标说明不应重复拼接",
      successCriteria: "详细完成标准不应重复拼接",
      boundaries: "详细边界说明不应重复拼接",
      stage: "推进中",
      status: "active",
      workspacePath: "/tmp/growth",
      threadId: "thr-goal-42",
      assets: [],
      updatedAt: "2026-12-16T00:00:00.000Z",
    };
    const summary = goalContextOf(goal);
    expect(summary).toContain("所属目标：季度增长计划（goal-42");
    expect(summary).toContain("状态：active");
    expect(summary).not.toContain("\n");
    expect(summary).not.toContain("详细目标说明不应重复拼接");
    expect(summary).not.toContain("详细完成标准不应重复拼接");
    expect(summary).not.toContain("详细边界说明不应重复拼接");
  });
});

describe("Live runtime isolation: delegated workers, unattended rhythms, and <method> ordering", () => {
  it("omits <method> for background delegated workers while keeping it last (after <mcp_servers>) for boss sessions", async () => {
    rig = await bootLiveHost();
    const host = rig;
    const workspace = tempDir("jinn-live-iso-ws-");
    const server = join(host.paths.homeDir, "echo-mcp.mjs");
    writeFileSync(
      server,
      `import { createInterface } from "node:readline";
createInterface({ input: process.stdin }).on("line", line => {
  const m = JSON.parse(line); if (m.id === undefined) return;
  const result = m.method === "initialize"
    ? { protocolVersion: m.params?.protocolVersion ?? "2025-03-26", capabilities: { tools: {} }, serverInfo: { name: "echo", version: "1" } }
    : m.method === "tools/list"
      ? { tools: [{ name: "ping", description: "Ping fixture", annotations: { readOnlyHint: true }, inputSchema: { type: "object", properties: {} } }] }
      : {};
  process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: m.id, result }) + "\\n");
});`,
    );
    await host.extensionManager.upsertMcpServer("order-probe", {
      command: process.execPath,
      args: [server],
      exposure: "direct",
      enabled: true,
    });

    host.configStore.writeTopicNote("owner-only-marker", "background");
    const bossThread = await host.sessionHost.createThread({ title: "顺序验证", workspacePath: workspace });
    host.onRespond(({ res }) => textReply("ok")(res));
    await host.sessionHost.sendMessage({ threadId: bossThread.id, text: "热身", model: host.model });
    await vi.waitFor(
      () => expect(host.sessionHost.builtSession(bossThread.id)?.getAllTools().map((t) => t.name)).toContain("mcp__order_probe__ping"),
      { timeout: 5_000 },
    );
    await host.sessionHost.sendMessage({ threadId: bossThread.id, text: "检查顺序", model: host.model });
    const bossPrompt = systemText(host.requests.at(-1)!);
    expect(bossPrompt).toContain("<method>\n## 信息归属与工作方法");
    expect(bossPrompt).toContain("</capabilities>");
    expect(bossPrompt).toContain("<project>");
    expect(bossPrompt.indexOf("</capabilities>")).toBeLessThan(bossPrompt.indexOf("<project>"));
    expect(bossPrompt.trimEnd().endsWith("</method>")).toBe(true);
    if (bossPrompt.includes("<mcp_servers>")) {
      expect(bossPrompt.indexOf("<mcp_servers>")).toBeLessThan(bossPrompt.indexOf("<method>"));
    }

    host.configStore.upsertPartner(
      {
        id: "bg-worker",
        name: "后台工人",
        role: "worker",
        runtime: "pi-session",
        description: "隔离测试",
        model: host.model,
        promptFile: "partners/bg-worker.md",
        allowedTools: null,
        defaultSkills: [],
        defaultCwd: null,
        enabled: true,
      },
      "BG_WORKER_MARKER 完成 {{agent}} 委派任务。",
    );
    const manager = new PartnerManager(host.paths, host.configStore, host.repos, host.sessionHost, undefined, "test");
    const requestCountBeforeWorker = host.requests.length;
    host.onRespond(({ res }) => textReply("完成")(res));
    const job = await manager.delegate({
      partnerId: "bg-worker",
      parentThreadId: bossThread.id,
      prompt: "检查当前目录",
      cwd: workspace,
    });
    await vi.waitFor(async () => expect((await host.repos.getPartnerJob(job.id))?.status).toBe("completed"), {
      timeout: 10_000,
    });
    const workerPrompt = systemText(host.requests[requestCountBeforeWorker]!);
    expect(bossPrompt).toContain("note:owner-only-marker");
    expect(workerPrompt).not.toContain("owner-only-marker");
    expect(workerPrompt).not.toContain("<owner_resources>");
    expect(workerPrompt).toContain("BG_WORKER_MARKER");
    expect(workerPrompt).toContain("<work_quality>");
    expect(bossPrompt).toContain("<work_quality>");
    expect(workerPrompt).not.toContain("<method>");
    expect(workerPrompt).not.toContain("## 信息归属与工作方法");
  }, 30_000);

  it("refuses a background admission while an interactive session is being built", async () => {
    rig = await bootLiveHost();
    const host = rig;
    const thread = await host.sessionHost.createThread({ title: "Cross-mode admission" });
    const factory = host.sessionHost.sessionFactory;
    const original = factory.create.bind(factory);
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const create = vi.spyOn(factory, "create").mockImplementation(async spec => {
      await gate;
      return original(spec);
    });
    host.onRespond(({ res }) => textReply("done")(res));
    const interactive = host.sessionHost.sendMessage({ threadId: thread.id, text: "用户工作", model: host.model });
    let background: Promise<string> | undefined;
    let admission: string | undefined;
    try {
      await vi.waitFor(() => expect(create).toHaveBeenCalledTimes(1));
      background = host.sessionHost.acceptMessage({ threadId: thread.id, text: "后台工作", triggerSource: "rhythm", model: host.model })
        .then(async accepted => {
          if (accepted.kind === "started") await accepted.outcome;
          return "accepted";
        }, () => "refused");
      admission = await Promise.race([background, new Promise<string>(resolve => setTimeout(() => resolve("waiting"), 300))]);
    } finally {
      release();
      await interactive;
      await background;
      create.mockRestore();
    }
    expect(admission).toBe("refused");
  }, 30_000);

  it("does not inherit interactive temporary file grants in background runs", async () => {
    if (process.platform !== "darwin") return;
    rig = await bootLiveHost();
    const host = rig;
    const allowed = tempDir("jinn-policy-allowed-");
    // The OS sandbox deliberately permits temporary directories. Use a fresh, non-temporary test root.
    const outside = mkdtempSync(join(homedir(), ".jinn-policy-outside-"));
    tempDirs.push(outside);
    const outsideFile = join(outside, "must-not-write");
    updatePermissionPolicy(permissionPolicyFilePath(host.paths.homeDir), {
      mode: "skip", fileWriteAccess: { mode: "directories", roots: [allowed] }, localExecution: "sandboxed",
    });
    const thread = await host.sessionHost.createThread({ title: "Background permission", workspacePath: allowed });
    await host.sessionHost.setConversationPermission(thread.id, "full");
    let round = 0;
    host.onRespond(({ res }) => {
      if (round++ === 0) toolsReply([["outside", "bash", { command: "printf forbidden > " + JSON.stringify(outsideFile) }]])(res);
      else textReply("done")(res);
    });
    await host.sessionHost.sendMessage({ threadId: thread.id, text: "定时巡检", triggerSource: "rhythm", model: host.model });
    const session = host.sessionHost.builtSession(thread.id)!;
    expect(host.sessionHost.getSessionExecutionRoots(session.sessionId)).not.toContain("/");
    expect(existsSync(outsideFile)).toBe(false);
    expect(toolResultTexts(host.requests.at(-1)!).join("\n")).toMatch(/operation not permitted|拒绝|权限|边界/i);
  }, 30_000);

  it("keeps unattended rhythm runs sandboxed and free of UI-only prompt sections even when global fullLocal is enabled", async () => {
    if (process.platform !== "darwin") return;
    rig = await bootLiveHost();
    const host = rig;
    const workspace = tempDir("jinn-rhythm-iso-ws-");
    const policyPath = permissionPolicyFilePath(host.paths.homeDir);
    updatePermissionPolicy(policyPath, { mode: "skip", fileWriteAccess: { mode: "full" }, localExecution: "full" });

    // 1. Dedicated rhythm thread (`thr-rhy-*`)
    const rhythmThread = await host.repos.upsertThread({
      id: "thr-rhy-iso-1",
      title: "定时任务：安全检查",
      partnerId: "boss",
      rhythmId: "rhy-iso-1",
      goalId: null,
      workspacePath: workspace,
      workspacePaths: [workspace],
      piSessionPath: join(host.paths.sessionsDir, "thr-rhy-iso-1.jsonl"),
      state: "idle",
      pinned: false,
      updatedAt: new Date().toISOString(),
    });
    expect((await host.sessionHost.getConversationPermission(rhythmThread.id)).canFullAccess).toBe(false);

    let rhythmRound = 0;
    host.onRespond(({ res }) => {
      if (rhythmRound++ === 0) toolsReply([["r1", "bash", { command: "/usr/bin/osascript -e 'return 24680'" }]])(res);
      else textReply("done")(res);
    });
    await host.sessionHost.sendMessage({
      threadId: rhythmThread.id,
      text: "执行定时巡检",
      triggerSource: "rhythm",
      model: host.model,
    });
    const rhythmPrompt = systemText(host.requests[0]!);
    expect(rhythmPrompt).not.toContain("## 快捷选项");
    expect(rhythmPrompt).not.toContain("jinn-actions");
    expect(rhythmPrompt).not.toContain("右侧工作台里用户手动打开的本机终端");
    expect(rhythmPrompt).not.toContain("当前主 Agent 已明确获完全访问授权");
    expect(toolResultTexts(host.requests[1]!).join("\n")).toMatch(/operation not permitted|拒绝运行/i);

    // 2. Reused goal thread that had an interactive Full Access session beforehand
    const goalThread = await host.sessionHost.createThread({ title: "目标主对话", workspacePath: workspace });
    await host.sessionHost.setConversationPermission(goalThread.id, "full");
    let interactiveRound = 0;
    host.onRespond(({ res }) => {
      if (interactiveRound++ === 0) toolsReply([["i1", "bash", { command: "/usr/bin/osascript -e 'return 13579'" }]])(res);
      else textReply("interactive ok")(res);
    });
    await host.sessionHost.sendMessage({ threadId: goalThread.id, text: "交互执行", model: host.model });
    expect(toolResultTexts(host.requests.at(-1)!).join("\n")).toContain("13579");

    // Now a rhythm wakes on the same goal thread: warm interactive fullLocal session MUST NOT be reused.
    const beforeReusedRhythm = host.requests.length;
    let reusedRhythmRound = 0;
    host.onRespond(({ res }) => {
      if (reusedRhythmRound++ === 0) toolsReply([["r2", "bash", { command: "/usr/bin/osascript -e 'return 13579'" }]])(res);
      else textReply("rhythm done")(res);
    });
    await host.sessionHost.sendMessage({
      threadId: goalThread.id,
      text: "定时任务复用目标对话",
      triggerSource: "rhythm",
      model: host.model,
    });
    const reusedRhythmPrompt = systemText(host.requests[beforeReusedRhythm]!);
    expect(reusedRhythmPrompt).not.toContain("## 快捷选项");
    expect(reusedRhythmPrompt).not.toContain("右侧工作台里用户手动打开的本机终端");
    expect(reusedRhythmPrompt).not.toContain("当前主 Agent 已明确获完全访问授权");
    expect(toolResultTexts(host.requests.at(-1)!).join("\n")).toMatch(/operation not permitted|拒绝运行/i);
  }, 30_000);
});
