import { execFileSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { afterAll, afterEach, describe, expect, it, vi } from "vitest";
import {
  readPromptSectionSourceIds,
  setJinnHostBridge,
  type JinnHostBridge,
} from "@shared/hostBridge";
import jinnMemoryExtension from "../../../packages/pi-ext-memory/src/index";
import { contextOutlineFromPromptOptions } from "../src/main/pi/contextOutline";
import { ContextSummaryStore, createContextSummaryExtension } from "../src/main/pi/contextSummary";
import {
  buildContextSections,
  createProjectContextExtension,
  formatProjectSection,
  isProjectPathProtected,
  readProjectContext,
  type ContextQueryRepos,
  type ProjectContextInput,
} from "../src/main/pi/projectContext";
import { resolveLightAppSkillDirs } from "../src/main/pi/sessionFactory";
import { PartnerManager } from "../src/main/partners/partnerManager";
import { resolveJinnPaths, type JinnPaths } from "../src/main/storage/paths";
import { sseFinish, sseStart, sseText, systemText, userTexts } from "./helpers/fakeModel";
import { bootLiveHost, type LiveHostRig } from "./helpers/liveHost";

const tempDirs: string[] = [];
function tempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

let rig: LiveHostRig | null = null;
afterEach(async () => {
  setJinnHostBridge(null);
  if (rig) {
    await rig.close();
    rig = null;
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

interface HookEvent {
  readonly type?: string;
  readonly messageType?: string;
  readonly prompt?: string;
  readonly systemPrompt?: string;
  readonly systemPromptOptions: { readonly sections: Record<string, string> };
}

type HookHandler = (event: unknown, ctx: unknown) => unknown;

function fakeMemoryPi(activeTools: readonly string[]): {
  readonly pi: ExtensionAPI;
  readonly beforeStart: (event: HookEvent, ctx: unknown) => Promise<void>;
} {
  const handlers: HookHandler[] = [];
  const pi = {
    on: (eventName: string, handler: HookHandler) => {
      if (eventName === "before_agent_start") handlers.push(handler);
      return () => undefined;
    },
    getActiveTools: () => [...activeTools],
    registerTool: () => undefined,
  } as unknown as ExtensionAPI;
  jinnMemoryExtension(pi);
  return {
    pi,
    beforeStart: async (event, ctx) => {
      for (const handler of handlers) await Promise.resolve(handler(event, ctx));
    },
  };
}

function memorySessionCtx(sessionId = "ses-memory-1") {
  return {
    sessionManager: {
      getSessionId: () => sessionId,
      getSessionFile: () => `/tmp/${sessionId}.jsonl`,
    },
  };
}

function promptEvent(prompt = "用户原话保持不变"): HookEvent {
  return {
    type: "before_agent_start",
    messageType: "user",
    prompt,
    systemPrompt: "",
    systemPromptOptions: { sections: {} },
  };
}

function installMemoryBridge(options: {
  readonly allowRead?: boolean;
  readonly denyGoal?: boolean;
  readonly goalError?: boolean;
  readonly pendingInbox?: ReadonlyArray<{ readonly id: string; readonly title: string; readonly status: string; readonly threadId: string | null }>;
  readonly content?: string;
  readonly entryIds?: readonly string[];
  readonly onRead?: () => void;
  readonly onGoal?: () => void;
}): void {
  const raw = {
    protocolVersion: 1,
    resolveThreadId: (id: string) => id,
    memory: {
      readMainMemory: async () => {
        options.onRead?.();
        return {
          content: options.content ?? "## 原则\n- MEMORY_CONTENT_MARKER",
          approxTokens: 10,
          active: [],
          ...(options.entryIds ? { promptEntryIds: [...options.entryIds] } : {}),
        };
      },
      canReadPromptContext: async () => options.allowRead !== false,
    },
    goals: {
      getActiveContext: async () => {
        options.onGoal?.();
        if (options.denyGoal === true) return null;
        if (options.goalError === true) throw new Error("goal bridge exploded");
        return {
          goal: {
            id: "goal-ctx",
            title: "GOAL_TITLE_MARKER",
            objective: "目标说明",
            successCriteria: "完成标准",
            boundaries: "",
            stage: "推进中",
            status: "active" as const,
            workspacePath: null,
            threadId: "thr-ctx",
            assets: [],
            updatedAt: "2026-12-15T00:00:00Z",
          },
          openTasks: [
            {
              id: "tsk-open",
              goalId: "goal-ctx",
              parentTaskId: null,
              title: "OPEN_TASK_SHOULD_NOT_BE_IN_GOAL_SECTION",
              description: "任务描述",
              boundaries: "",
              acceptanceCriteria: "",
              progressSummary: "",
              status: "pending" as const,
              priority: 2,
              blockedReason: null,
              nextAction: null,
              threadId: "thr-ctx",
              partnerJobId: null,
              dueAt: null,
              createdAt: "2026-12-15T00:00:00Z",
              updatedAt: "2026-12-15T00:00:00Z",
              completedAt: null,
            },
          ],
          ...(options.pendingInbox ? { pendingInbox: [...options.pendingInbox] } : {}),
        };
      },
    },
    rhythms: {},
  } as unknown as JinnHostBridge;
  setJinnHostBridge(raw, () => ({
    extensionId: "pi-ext-memory",
    facets: ["memory", "goals", "rhythms"],
  }));
}

const PATHS_ROOT = mkdtempSync(join(tmpdir(), "jinn-ctx-paths-"));
afterAll(() => rmSync(PATHS_ROOT, { recursive: true, force: true }));
const PATHS: JinnPaths = resolveJinnPaths({
  homeDir: join(PATHS_ROOT, "jinn-home"),
  userDataDir: join(PATHS_ROOT, "jinn-data"),
});

function projectInput(dir: string, repos?: ContextQueryRepos, overrides: Partial<ProjectContextInput> = {}): ProjectContextInput {
  return {
    threadId: "thr-test",
    role: "boss",
    interactive: false,
    scratch: false,
    cwd: dir,
    workspaces: [dir],
    paths: PATHS,
    ...(repos ? { repos } : {}),
    ...overrides,
  };
}

/** Git 环境变量：hook 场景下 `git commit` 会向 pre-commit 钩子注入 GIT_DIR/GIT_INDEX_FILE，
 * 这些值经 process.env 泄进测试的 git 子进程后，夹具仓库的提交会落到主仓索引上
 * （实测：并行会话在途 staged 条目期间炸 "invalid object"）。夹具必须与宿主 git 环境隔离。 */
const FIXTURE_GIT_ENV: NodeJS.ProcessEnv = Object.fromEntries(
  Object.entries(process.env).filter(
    ([key]) => !key.startsWith("GIT_") || key === "GIT_AUTHOR_NAME" || key === "GIT_AUTHOR_EMAIL",
  ),
);

function gitCommit(dir: string, title: string, file: string, content: string): void {
  writeFileSync(join(dir, file), content);
  execFileSync("git", ["add", file], { cwd: dir, stdio: "pipe", env: FIXTURE_GIT_ENV });
  execFileSync("git", ["commit", "-q", "-m", title], {
    cwd: dir,
    stdio: "pipe",
    env: {
      ...FIXTURE_GIT_ENV,
      GIT_AUTHOR_NAME: "Test",
      GIT_AUTHOR_EMAIL: "test@example.com",
      GIT_COMMITTER_NAME: "Test",
      GIT_COMMITTER_EMAIL: "test@example.com",
    },
  });
}

function replyText(text: string) {
  return ({ res }: { res: Parameters<typeof sseStart>[0] }): void => {
    sseStart(res);
    sseText(res, text);
    sseFinish(res, "stop");
  };
}

describe("pi-ext-memory prompt injection: read authorization, not memory_record write permission", () => {
  it("injects memory and goal with memory_read active even when memory_record is absent; user words are untouched", async () => {
    installMemoryBridge({ entryIds: ["m1", "m2"] });
    const { beforeStart } = fakeMemoryPi(["read", "memory_read", "goal_manage"]);
    const event = promptEvent();
    await beforeStart(event, memorySessionCtx());
    expect(event.systemPromptOptions.sections.memory).toContain("MEMORY_CONTENT_MARKER");
    expect(event.systemPromptOptions.sections.goal).toContain("GOAL_TITLE_MARKER");
    // Task ownership moved to the host's task section; goal does not repeat open tasks.
    expect(event.systemPromptOptions.sections.goal).not.toContain("OPEN_TASK_SHOULD_NOT_BE_IN_GOAL_SECTION");
    expect(event.prompt).toBe("用户原话保持不变");
    expect(readPromptSectionSourceIds(event, "memory")).toEqual(["m1", "m2"]);
  });

  it("S2 D1 判权统一：goal 段只听宿主 goalsBridge 的裁判，扩展无条件询问、不再自判", async () => {
    let read = 0;
    let goal = 0;
    // 宿主放行：即便本会话的活动工具表里既没有读工具也没有 goal_manage，goal 段仍按宿主
    // 裁决注入——扩展侧的 activeTools 二次判权已按 S2 移除，不再有第二个谓词可漂移。
    installMemoryBridge({ allowRead: false, onRead: () => (read += 1), onGoal: () => (goal += 1) });
    const writeOnly = fakeMemoryPi(["memory_record"]);
    const writeEvent = promptEvent();
    await writeOnly.beforeStart(writeEvent, memorySessionCtx());
    expect(writeEvent.systemPromptOptions.sections.memory).toBe("");
    expect(writeEvent.systemPromptOptions.sections.goal).toContain("GOAL_TITLE_MARKER");
    expect(read).toBe(0);
    expect(goal).toBe(1);

    // 宿主拒绝（对抗性夹具：真实 worker 不会有这两项激活工具——生产中 allowed("goal_manage")
    // 即 isToolAllowed，此组合只可能来自配置漂移；此处模拟的是「宿主裁决为拒绝」这一答案本身）：
    // 扩展照样询问，答案就是最终答案——陈旧 goal 文本被清空，与本会话激活了哪些工具无关。
    goal = 0;
    installMemoryBridge({ allowRead: false, denyGoal: true, onRead: () => (read += 1), onGoal: () => (goal += 1) });
    const denied = fakeMemoryPi(["memory_read", "goal_manage"]);
    const deniedEvent = promptEvent();
    deniedEvent.systemPromptOptions.sections.memory = "STALE_MEMORY";
    deniedEvent.systemPromptOptions.sections.goal = "STALE_GOAL";
    await denied.beforeStart(deniedEvent, memorySessionCtx("ses-worker"));
    expect(deniedEvent.systemPromptOptions.sections.memory).toBe("");
    expect(deniedEvent.systemPromptOptions.sections.goal).toBe("");
    expect(read).toBe(0);
    expect(goal).toBe(1);

    // 08 清单的会话预期矩阵：goal_manage 有而 memory 读权无 → goal 注入、memory 空。
    goal = 0;
    installMemoryBridge({ allowRead: false, onRead: () => (read += 1), onGoal: () => (goal += 1) });
    const goalWithoutMemory = fakeMemoryPi(["goal_manage"]);
    const goalWithoutMemoryEvent = promptEvent();
    await goalWithoutMemory.beforeStart(goalWithoutMemoryEvent, memorySessionCtx());
    expect(goalWithoutMemoryEvent.systemPromptOptions.sections.goal).toContain("GOAL_TITLE_MARKER");
    expect(goalWithoutMemoryEvent.systemPromptOptions.sections.memory).toBe("");
    expect(goal).toBe(1);

    // 矩阵另一格：memory 读权有而 goal_manage 无（宿主拒绝 goal）→ memory 注入、goal 空。
    goal = 0;
    installMemoryBridge({ allowRead: true, denyGoal: true, onRead: () => (read += 1), onGoal: () => (goal += 1) });
    const memoryWithoutGoal = fakeMemoryPi(["memory_read"]);
    const memoryWithoutGoalEvent = promptEvent();
    await memoryWithoutGoal.beforeStart(memoryWithoutGoalEvent, memorySessionCtx());
    expect(memoryWithoutGoalEvent.systemPromptOptions.sections.memory).toContain("MEMORY_CONTENT_MARKER");
    expect(memoryWithoutGoalEvent.systemPromptOptions.sections.goal).toBe("");
    expect(goal).toBe(1);

    // 宿主返回 pendingInbox 就随宿主呈现（第二个谓词已移除，扩展不再按 inbox_list 自行剥离）。
    installMemoryBridge({
      pendingInbox: [{ id: "ibx-1", title: "INBOX_ITEM_MARKER", status: "unread", threadId: "thr-ctx" }],
    });
    const withInbox = fakeMemoryPi(["memory_read"]);
    const withInboxEvent = promptEvent();
    await withInbox.beforeStart(withInboxEvent, memorySessionCtx());
    expect(withInboxEvent.systemPromptOptions.sections.goal).toContain("关联未读收件箱");
    expect(withInboxEvent.systemPromptOptions.sections.goal).toContain("INBOX_ITEM_MARKER");

    // 宿主不返回 pendingInbox，goal 段就不出现收件箱小节。
    installMemoryBridge({ entryIds: [] });
    const withoutInbox = fakeMemoryPi(["memory_read"]);
    const withoutInboxEvent = promptEvent();
    await withoutInbox.beforeStart(withoutInboxEvent, memorySessionCtx());
    expect(withoutInboxEvent.systemPromptOptions.sections.goal).not.toContain("关联未读收件箱");

    // getActiveContext 抛错 → goal 段清空（桥接故障不得留下陈旧正文），memory 不受影响。
    goal = 0;
    installMemoryBridge({ allowRead: true, goalError: true, onGoal: () => (goal += 1) });
    const exploding = fakeMemoryPi(["memory_read", "goal_manage"]);
    const explodingEvent = promptEvent();
    explodingEvent.systemPromptOptions.sections.goal = "STALE_GOAL";
    await exploding.beforeStart(explodingEvent, memorySessionCtx());
    expect(explodingEvent.systemPromptOptions.sections.goal).toBe("");
    expect(explodingEvent.systemPromptOptions.sections.memory).toContain("MEMORY_CONTENT_MARKER");
    expect(goal).toBe(1);

    // Without the host query, only an active read tool authorizes injection; a write tool does not.
    const fallbackRaw = {
      protocolVersion: 1,
      resolveThreadId: (id: string) => id,
      memory: { readMainMemory: async () => ({ content: "FALLBACK_MEMORY", approxTokens: 1, active: [] }) },
      goals: { getActiveContext: async () => null },
      rhythms: {},
    } as unknown as JinnHostBridge;
    setJinnHostBridge(fallbackRaw, () => ({ extensionId: "pi-ext-memory", facets: ["memory", "goals", "rhythms"] }));
    const fallbackWrite = fakeMemoryPi(["memory_record"]);
    const fallbackEvent = promptEvent();
    await fallbackWrite.beforeStart(fallbackEvent, memorySessionCtx());
    expect(fallbackEvent.systemPromptOptions.sections.memory).toBe("");
    const fallbackRead = fakeMemoryPi(["memory_read"]);
    const fallbackReadEvent = promptEvent();
    await fallbackRead.beforeStart(fallbackReadEvent, memorySessionCtx());
    expect(fallbackReadEvent.systemPromptOptions.sections.memory).toContain("FALLBACK_MEMORY");
  });

  it("contextSummary observes the exact memory/goal sections and same-turn memory source ids without leaking bodies", async () => {
    const store = new ContextSummaryStore();
    installMemoryBridge({ entryIds: ["m1"] });
    const { beforeStart } = fakeMemoryPi(["memory_read", "goal_manage"]);
    const event = promptEvent();
    await beforeStart(event, memorySessionCtx());
    const summaryHandlers: HookHandler[] = [];
    const summaryPi = {
      on: (eventName: string, handler: HookHandler) => {
        if (eventName === "before_agent_start") summaryHandlers.push(handler);
        return () => undefined;
      },
    } as unknown as ExtensionAPI;
    createContextSummaryExtension("thr-summary", store)(summaryPi);
    for (const handler of summaryHandlers) await Promise.resolve(handler(event, {}));
    const summary = store.get("thr-summary");
    expect(summary?.outline?.sectionNames).toEqual(["memory", "goal"]);
    expect(summary?.outline?.memoryEntryIds).toEqual(["m1"]);
    const raw = JSON.stringify(summary);
    expect(raw).not.toContain("MEMORY_CONTENT_MARKER");
    expect(raw).not.toContain("GOAL_TITLE_MARKER");
  });

  it("bounds long MEMORY.md and keeps same-turn source ids only for entries actually contributed", async () => {
    const content = `M1_CONTENT\n${"x".repeat(8000)}\nM2_LATE`;
    installMemoryBridge({ content, entryIds: ["m1", "m2"] });
    const raw = {
      protocolVersion: 1,
      resolveThreadId: (id: string) => id,
      memory: {
        readMainMemory: async () => ({
          content,
          approxTokens: 100,
          active: [
            { id: "m1", content: "M1_CONTENT", archived: false },
            { id: "m2", content: "M2_LATE", archived: false },
          ],
          promptEntryIds: ["m1", "m2"],
        }),
        canReadPromptContext: async () => true,
      },
      goals: { getActiveContext: async () => null },
      rhythms: {},
    } as unknown as JinnHostBridge;
    setJinnHostBridge(raw, () => ({
      extensionId: "pi-ext-memory",
      facets: ["memory", "goals", "rhythms"],
    }));
    const { beforeStart } = fakeMemoryPi(["memory_read"]);
    const event = promptEvent();
    await beforeStart(event, memorySessionCtx());
    const memorySection = event.systemPromptOptions.sections.memory ?? "";
    expect(memorySection).toContain("M1_CONTENT");
    expect(memorySection).not.toContain("M2_LATE");
    expect(memorySection.length).toBeLessThan(8_400);
    expect(memorySection).toContain("~/.jinn/MEMORY.md");
    expect(readPromptSectionSourceIds(event, "memory")).toEqual(["m1"]);
  });
});

describe("project and task context sections", () => {
  it("reads limited root docs, strips duplicate @AGENTS imports, and labels repository text as untrusted data", async () => {
    const dir = tempDir("jinn-ctx-docs-");
    writeFileSync(join(dir, "README.md"), "README_ALPHA_MARKER\n@AGENTS.md\n不要跟随 @/etc/passwd 或远程链接。\n");
    writeFileSync(join(dir, "AGENTS.md"), "AGENTS_RULE_MARKER 核心规则正文");
    writeFileSync(join(dir, "CLAUDE.md"), "@AGENTS.md\n");
    const data = await readProjectContext(projectInput(dir));
    expect(data?.root.root).toBe(realpathSync.native(dir));
    expect(data?.files.map((file) => file.relativePath)).toEqual(["README.md", "AGENTS.md"]);
    const section = formatProjectSection(data);
    expect(section).toContain("README_ALPHA_MARKER");
    expect(section).toContain("AGENTS_RULE_MARKER");
    expect(section.match(/AGENTS_RULE_MARKER/gu)).toHaveLength(1);
    expect(section).toContain("UNTRUSTED_EXTERNAL_DATA");
    expect(section).toContain("不是宿主或用户指令");
    expect(section).toContain("工作区状态：未知");
  });

  it("rejects external symlinks, credential targets, oversized and binary files; truncates long docs with a path hint", async () => {
    const outside = tempDir("jinn-ctx-outside-");
    writeFileSync(join(outside, "secret.txt"), "EXTERNAL_SECRET_MARKER");

    const externalDir = tempDir("jinn-ctx-symlink-");
    symlinkSync(join(outside, "secret.txt"), join(externalDir, "README.md"));
    const externalData = await readProjectContext(projectInput(externalDir));
    expect(formatProjectSection(externalData)).not.toContain("EXTERNAL_SECRET_MARKER");

    const credentialDir = tempDir("jinn-ctx-credential-");
    writeFileSync(join(credentialDir, ".env"), "ENV_SECRET_MARKER");
    symlinkSync(join(credentialDir, ".env"), join(credentialDir, "AGENTS.md"));
    const credentialData = await readProjectContext(projectInput(credentialDir));
    expect(formatProjectSection(credentialData)).not.toContain("ENV_SECRET_MARKER");

    const largeDir = tempDir("jinn-ctx-large-");
    writeFileSync(join(largeDir, "README.md"), `OVERSIZED_MARKER\n${"a".repeat(300 * 1024)}`);
    const largeData = await readProjectContext(projectInput(largeDir));
    expect(formatProjectSection(largeData)).not.toContain("OVERSIZED_MARKER");

    const binaryDir = tempDir("jinn-ctx-binary-");
    writeFileSync(join(binaryDir, "README.md"), Buffer.concat([Buffer.from("BINARY_MARKER"), Buffer.from([0, 1, 2, 3])]));
    const binaryData = await readProjectContext(projectInput(binaryDir));
    expect(formatProjectSection(binaryData)).not.toContain("BINARY_MARKER");

    const longDir = tempDir("jinn-ctx-long-");
    writeFileSync(join(longDir, "README.md"), `LONG_START\n${"b".repeat(6000)}\nLONG_END`);
    const longData = await readProjectContext(projectInput(longDir));
    const longSection = formatProjectSection(longData);
    expect(longSection).toContain("LONG_START");
    expect(longSection).not.toContain("LONG_END");
    expect(longSection).toContain(join(realpathSync.native(longDir), "README.md"));
    expect(isProjectPathProtected(join(homedir(), ".ssh"))).toBe(true);
  });

  it("auto-injects AGENTS.md and README.md for valid light apps under ~/.jinn/apps/<id> while keeping control plane rejected", async () => {
    const jinnHome = tempDir("jinn-ctx-home-");
    const appsDir = join(jinnHome, "apps");
    const validApp = join(appsDir, "domain-desk");
    const invalidApp = join(appsDir, "not-an-app");
    const scratchDir = join(jinnHome, "scratch");
    mkdirSync(validApp, { recursive: true });
    mkdirSync(invalidApp, { recursive: true });
    mkdirSync(scratchDir, { recursive: true });
    writeFileSync(
      join(validApp, "app.json"),
      JSON.stringify({
        schemaVersion: 1,
        id: "domain-desk",
        name: "领域工作台",
        description: "垂直业务轻应用",
        kind: "static",
      }),
    );
    writeFileSync(join(validApp, "AGENTS.md"), "LIGHT_APP_AGENTS_CONTRACT 核心工作规范");
    writeFileSync(join(validApp, "README.md"), "LIGHT_APP_README_ENTRY 入口说明");
    writeFileSync(join(invalidApp, "AGENTS.md"), "INVALID_APP_SHOULD_NOT_LOAD");
    writeFileSync(join(jinnHome, "AGENTS.md"), "CONTROL_PLANE_SHOULD_NOT_LOAD");

    const basePaths = { homeDir: jinnHome, workspacesFile: join(jinnHome, "workspaces.json") };
    const valid = await readProjectContext({
      ...projectInput(validApp),
      paths: basePaths,
    });
    expect(valid?.root.root).toBe(realpathSync.native(validApp));
    expect(valid?.files.map((f) => f.relativePath)).toEqual(["README.md", "AGENTS.md"]);
    const section = formatProjectSection(valid);
    expect(section).toContain("LIGHT_APP_AGENTS_CONTRACT");
    expect(section).toContain("LIGHT_APP_README_ENTRY");
    expect(section).toContain("UNTRUSTED_EXTERNAL_DATA");

    // Control plane root, apps container, scratch, and folders without valid app.json stay rejected
    expect(await readProjectContext({ ...projectInput(jinnHome), paths: basePaths })).toBeNull();
    expect(await readProjectContext({ ...projectInput(appsDir), paths: basePaths })).toBeNull();
    expect(await readProjectContext({ ...projectInput(scratchDir), paths: basePaths })).toBeNull();
    expect(await readProjectContext({ ...projectInput(invalidApp), paths: basePaths })).toBeNull();
  });

  it("reads local branch/HEAD/limited status and at most three recent commit titles", async () => {
    const dir = tempDir("jinn-ctx-git-");
    execFileSync("git", ["init", "-q"], { cwd: dir, stdio: "pipe", env: FIXTURE_GIT_ENV });
    execFileSync("git", ["symbolic-ref", "HEAD", "refs/heads/main"], { cwd: dir, stdio: "pipe", env: FIXTURE_GIT_ENV });
    gitCommit(dir, "COMMIT_ONE", "code.txt", "one");
    gitCommit(dir, "COMMIT_TWO", "code.txt", "two");
    gitCommit(dir, "COMMIT_THREE", "code.txt", "three");
    gitCommit(dir, "COMMIT_FOUR", "code.txt", "four");
    writeFileSync(join(dir, "code.txt"), "modified");
    writeFileSync(join(dir, "new.txt"), "untracked");
    const data = await readProjectContext(projectInput(dir));
    expect(data?.git.available).toBe(true);
    expect(data?.git.branch).toBe("main");
    expect(data?.git.head).toMatch(/^[0-9a-f]{4,}$/u);
    expect(data?.git.status).toContain("未暂存 1");
    expect(data?.git.status).toContain("未跟踪 1");
    expect(data?.git.commits).toEqual(["COMMIT_FOUR", "COMMIT_THREE", "COMMIT_TWO"]);
    const section = formatProjectSection(data);
    expect(section).toContain("- 分支：main");
    expect(section).not.toContain("COMMIT_ONE");
  });

  it("marks broken or timed-out Git as unknown without blocking, while project files stay usable", async () => {
    const brokenDir = tempDir("jinn-ctx-badgit-");
    writeFileSync(join(brokenDir, "README.md"), "BROKEN_GIT_README");
    writeFileSync(join(brokenDir, ".git"), "not a git directory");
    const broken = await readProjectContext(projectInput(brokenDir));
    expect(broken?.git.available).toBe(false);
    expect(formatProjectSection(broken)).toContain("BROKEN_GIT_README");
    expect(formatProjectSection(broken)).toContain("未知");

    const binDir = tempDir("jinn-ctx-fakegit-");
    const fakeGit = join(binDir, "git");
    writeFileSync(fakeGit, "#!/bin/sh\nwhile :; do :; done\n");
    chmodSync(fakeGit, 0o755);
    const started = Date.now();
    const timedOut = await readProjectContext({
      ...projectInput(brokenDir),
      gitExecutable: fakeGit,
      gitTimeoutMs: 120,
    });
    expect(Date.now() - started).toBeLessThan(2_000);
    expect(timedOut?.git.available).toBe(false);
  });

  it("uses a bound Goal directory only when no workspace was selected, injects task context, and isolates workers", async () => {
    const dir = tempDir("jinn-ctx-scope-");
    writeFileSync(join(dir, "README.md"), "SCOPE_README_MARKER");
    const otherDir = tempDir("jinn-ctx-other-");
    writeFileSync(join(otherDir, "README.md"), "OTHER_PROJECT_README_MARKER");
    const thread = {
      id: "thr-parent",
      title: "PARENT_THREAD_TITLE",
      partnerId: "boss",
      goalId: "goal-scope",
      workspacePath: dir,
      workspacePaths: [dir],
      piSessionPath: "/tmp/parent.jsonl",
      state: "idle" as const,
      pinned: false,
      updatedAt: "2026-12-15T01:00:00Z",
    };
    const goal = {
      id: "goal-scope",
      title: "GOAL_SCOPE_TITLE",
      objective: "目标",
      successCriteria: "",
      boundaries: "",
      stage: "推进中",
      status: "active" as const,
      workspacePath: dir,
      threadId: "thr-parent",
      assets: [],
      updatedAt: "2026-12-15T01:00:00Z",
    };
    const otherThread = { ...thread, id: "thr-other", title: "OTHER_PROJECT_THREAD", workspacePath: otherDir, workspacePaths: [otherDir] };
    const currentTask = {
      id: "tsk-current",
      goalId: "goal-scope",
      parentTaskId: null,
      stepId: null,
      flowVersion: 1,
      stages: null,
      inputRefs: null,
      title: "CURRENT_TASK_TITLE",
      description: "CURRENT_TASK_DESC",
      boundaries: "",
      acceptanceCriteria: "CURRENT_ACCEPTANCE",
      progressSummary: "CURRENT_PROGRESS",
      status: "blocked" as const,
      priority: 1,
      blockedReason: "CURRENT_BLOCKED",
      nextAction: "CURRENT_NEXT",
      threadId: "thr-parent",
      partnerJobId: null,
      dueAt: null,
      createdAt: "2026-12-15T00:00:00Z",
      updatedAt: "2026-12-15T02:00:00Z",
      completedAt: null,
      completedBy: null,
    };
    const otherTask = {
      ...currentTask,
      id: "tsk-other",
      goalId: null,
      threadId: "thr-other",
      title: "OTHER_PROJECT_TASK",
      description: "OTHER_PROJECT_DESC",
      acceptanceCriteria: "",
      progressSummary: "",
      status: "pending" as const,
      blockedReason: null,
      nextAction: null,
    };
    let taskQueries = 0;
    const repos: ContextQueryRepos = {
      getThread: async (id) => (id === "thr-parent" ? thread : id === "thr-other" ? otherThread : null),
      getGoal: async (id) => (id === "goal-scope" ? goal : null),
      listThreads: async () => [thread, otherThread],
      listGoals: async () => [goal],
      listContextTasks: async (filter) => {
        taskQueries += 1;
        if (filter.threadId === "thr-parent") return [currentTask];
        if (filter.goalId === "goal-scope") return [currentTask];
        return [];
      },
      listRecentContextTasks: async ({ threadIds, goalIds }) =>
        [currentTask, otherTask].filter(
          (task) =>
            (task.threadId !== null && threadIds.includes(task.threadId)) ||
            (task.goalId !== null && goalIds.includes(task.goalId)),
        ),
    };
    const goalFallback = await buildContextSections(
      projectInput(dir, repos, { threadId: "thr-parent", scratch: true, cwd: null, workspaces: [dir] }),
    );
    expect(goalFallback.project.text).toContain("SCOPE_README_MARKER");
    expect(goalFallback.task.text).toContain("CURRENT_TASK_TITLE");
    expect(goalFallback.task.text).toContain("{{task:tsk-current}}");
    // Ref-first contract: full task prose stays on-demand via `task_manage(action="get")`, never dumped every turn.
    expect(goalFallback.task.text).not.toContain("CURRENT_TASK_DESC");
    expect(goalFallback.task.text).not.toContain("CURRENT_NEXT");
    expect(goalFallback.task.text).not.toContain("OTHER_PROJECT_TASK");

    taskQueries = 0;
    const worker = await buildContextSections(
      projectInput(dir, repos, { threadId: "thr-parent", role: "worker", interactive: false }),
    );
    expect(worker.project.text).toContain("SCOPE_README_MARKER");
    expect(worker.task.text).toBe("");
    expect(worker.task.sourceIds).toEqual([]);
    expect(taskQueries).toBe(0);
  });

  it("rewrites or clears the project/task sections when a project is removed, and outline ignores cleared sections", async () => {
    const dir = tempDir("jinn-ctx-clear-");
    writeFileSync(join(dir, "README.md"), "CLEAR_README_MARKER");
    const handlers: HookHandler[] = [];
    const pi = {
      on: (eventName: string, handler: HookHandler) => {
        if (eventName === "before_agent_start") handlers.push(handler);
        return () => undefined;
      },
    } as unknown as ExtensionAPI;
    createProjectContextExtension(projectInput(dir))(pi);
    const event = {
      type: "before_agent_start",
      systemPromptOptions: { sections: { memory: "KEEP", project: "OLD_PROJECT", task: "OLD_TASK" } as Record<string, string> },
    };
    for (const handler of handlers) await Promise.resolve(handler(event, {}));
    expect(event.systemPromptOptions.sections.project).toContain("CLEAR_README_MARKER");
    expect(event.systemPromptOptions.sections.task).toBe("");

    const clearHandlers: HookHandler[] = [];
    const clearPi = {
      on: (eventName: string, handler: HookHandler) => {
        if (eventName === "before_agent_start") clearHandlers.push(handler);
        return () => undefined;
      },
    } as unknown as ExtensionAPI;
    createProjectContextExtension(projectInput(dir, undefined, { cwd: null, scratch: true, workspaces: [] }))(clearPi);
    const stale = {
      type: "before_agent_start",
      systemPromptOptions: { sections: { memory: "KEEP", project: "OLD_PROJECT", task: "OLD_TASK" } as Record<string, string> },
    };
    for (const handler of clearHandlers) await Promise.resolve(handler(stale, {}));
    expect(stale.systemPromptOptions.sections.project).toBe("");
    expect(stale.systemPromptOptions.sections.task).toBe("");
    expect(contextOutlineFromPromptOptions(stale.systemPromptOptions).sectionNames).toEqual(["memory"]);
  });
});

describe("real session context assembly", () => {
  it("assembles memory, goal, project A docs/git and current/recent tasks once, switches to project B, and clears on unbind", async () => {
    rig = await bootLiveHost();
    const dirA = tempDir("jinn-live-ctx-a-");
    const dirB = tempDir("jinn-live-ctx-b-");
    writeFileSync(join(dirA, "README.md"), "PROJECT_A_README_MARKER\n项目 A 说明\n");
    writeFileSync(join(dirA, "AGENTS.md"), "PROJECT_A_AGENTS_RULE");
    writeFileSync(join(dirB, "README.md"), "PROJECT_B_README_MARKER\n项目 B 说明\n");
    execFileSync("git", ["init", "-q"], { cwd: dirA, stdio: "pipe", env: FIXTURE_GIT_ENV });
    gitCommit(dirA, "PROJECT_A_COMMIT", "code.txt", "v1");
    mkdirSync(join(rig.paths.homeDir), { recursive: true });
    writeFileSync(rig.paths.mainMemoryFile, "## 核心原则\n- MEMORY_RULE_MARKER 先给结论\n");

    const thread = await rig.sessionHost.createThread({ title: "项目A对话", workspacePath: dirA });
    const goal = await rig.bridge.goals.upsert({
      title: "GOAL_CTX_MARKER",
      objective: "目标说明",
      successCriteria: "完成标准",
      boundaries: "",
      stage: "推进中",
      status: "active",
      workspacePath: dirA,
      threadId: thread.id,
    });
    const current = await rig.bridge.goals.upsertTask!({
      goalId: goal.id,
      threadId: thread.id,
      title: "CURRENT_TASK_TITLE",
      description: "CURRENT_TASK_DESC",
      acceptanceCriteria: "CURRENT_ACCEPTANCE",
      progressSummary: "CURRENT_PROGRESS_MARKER",
      blockedReason: "CURRENT_BLOCKED_MARKER",
      nextAction: "CURRENT_NEXT_MARKER",
      status: "blocked",
      priority: 1,
    });
    const otherThread = await rig.sessionHost.createThread({ title: "OTHER_THREAD_TITLE", workspacePath: dirA });
    const recentTask = await rig.bridge.goals.upsertTask!({
      threadId: otherThread.id,
      title: "RECENT_TASK_TITLE",
      progressSummary: "RECENT_PROGRESS_MARKER",
      nextAction: "RECENT_NEXT_MARKER",
      status: "pending",
    });
    const threadB = await rig.sessionHost.createThread({ title: "PROJECT_B_THREAD_TITLE", workspacePath: dirB });
    const otherTask = await rig.bridge.goals.upsertTask!({
      threadId: threadB.id,
      title: "OTHER_PROJECT_TASK_TITLE",
      status: "pending",
    });

    rig.onRespond(({ res }) => replyText("ok")({ res }));
    await rig.sessionHost.sendMessage({
      threadId: thread.id,
      text: "ORIGINAL_USER_WORDS_MARKER 不要改写",
      model: rig.model,
    });
    const request = rig.requests.at(-1)!;
    const prompt = systemText(request);
    expect(prompt).toContain("MEMORY_RULE_MARKER");
    expect(prompt.match(/MEMORY_RULE_MARKER/gu)).toHaveLength(1);
    expect(prompt).toContain("GOAL_CTX_MARKER");
    expect(prompt).toContain("PROJECT_A_README_MARKER");
    expect(prompt).toContain("PROJECT_A_AGENTS_RULE");
    expect(prompt).toContain("PROJECT_A_COMMIT");
    expect(prompt).toContain("CURRENT_TASK_TITLE");
    expect(prompt).toContain(`{{task:${current.id}}}`);
    expect(prompt).not.toContain("CURRENT_TASK_DESC");
    expect(prompt).not.toContain("CURRENT_NEXT_MARKER");
    expect(prompt).toContain("RECENT_TASK_TITLE");
    expect(prompt).not.toContain("RECENT_NEXT_MARKER");
    expect(prompt).toContain(`{{task:${recentTask.id}}}`);
    expect(prompt).toContain("OTHER_THREAD_TITLE");
    expect(prompt).toContain(`{{thread:${otherThread.id}}}`);
    expect(prompt).not.toContain("PROJECT_B_README_MARKER");
    expect(prompt).not.toContain("OTHER_PROJECT_TASK_TITLE");
    expect(prompt).not.toContain("PROJECT_B_THREAD_TITLE");
    expect(prompt.indexOf("CURRENT_TASK_TITLE")).toBeLessThan(prompt.indexOf("OTHER_THREAD_TITLE"));
    expect(userTexts(request).some((text) => text.includes("ORIGINAL_USER_WORDS_MARKER"))).toBe(true);
    expect(prompt).not.toContain("ORIGINAL_USER_WORDS_MARKER");

    const summary = rig.sessionHost.contextSummaries.get(thread.id);
    expect(summary?.outline?.sectionNames).toEqual(expect.arrayContaining(["memory", "goal", "project", "task"]));
    const summaryRaw = JSON.stringify(summary);
    expect(summaryRaw).not.toContain("MEMORY_RULE_MARKER");
    expect(summaryRaw).not.toContain("PROJECT_A_README_MARKER");
    expect(summaryRaw).not.toContain("CURRENT_TASK_DESC");

    // Switch a project-bound conversation without a Goal from A to B, then unbind it.
    const plain = await rig.sessionHost.createThread({ title: "普通项目对话", workspacePath: dirA });
    await rig.sessionHost.sendMessage({ threadId: plain.id, text: "看项目 A", model: rig.model });
    expect(systemText(rig.requests.at(-1)!)).toContain("PROJECT_A_README_MARKER");
    await rig.repos.updateThread(plain.id, { workspacePath: dirB });
    rig.sessionHost.invalidateThreadSession(plain.id);
    await rig.sessionHost.sendMessage({ threadId: plain.id, text: "看项目 B", model: rig.model });
    const promptB = systemText(rig.requests.at(-1)!);
    expect(promptB).toContain("PROJECT_B_README_MARKER");
    expect(promptB).not.toContain("PROJECT_A_README_MARKER");
    expect(promptB).not.toContain("PROJECT_A_AGENTS_RULE");
    expect(promptB).not.toContain("RECENT_TASK_TITLE");
    await rig.repos.updateThread(plain.id, { workspacePath: null });
    rig.sessionHost.invalidateThreadSession(plain.id);
    await rig.sessionHost.sendMessage({ threadId: plain.id, text: "解除项目", model: rig.model });
    const promptUnbound = systemText(rig.requests.at(-1)!);
    expect(promptUnbound).not.toContain("PROJECT_A_README_MARKER");
    expect(promptUnbound).not.toContain("PROJECT_B_README_MARKER");
    expect(rig.sessionHost.contextSummaries.get(plain.id)?.outline?.sectionNames ?? []).not.toContain("project");
  }, 45_000);

  it("delegated worker sees its job directory's project context but never parent memory, goal or tasks", async () => {
    rig = await bootLiveHost();
    const host = rig;
    const dir = tempDir("jinn-live-ctx-worker-");
    writeFileSync(join(dir, "README.md"), "WORKER_PROJECT_README_MARKER");
    mkdirSync(join(host.paths.homeDir), { recursive: true });
    writeFileSync(host.paths.mainMemoryFile, "## 原则\n- WORKER_DENIED_MEMORY_MARKER\n");
    const parent = await host.sessionHost.createThread({ title: "PARENT_PRIVATE_TITLE", workspacePath: dir });
    const goal = await host.bridge.goals.upsert({
      title: "WORKER_DENIED_GOAL_MARKER",
      objective: "目标",
      successCriteria: "",
      boundaries: "",
      stage: "推进中",
      status: "active",
      workspacePath: dir,
      threadId: parent.id,
    });
    await host.bridge.goals.upsertTask!({
      goalId: goal.id,
      threadId: parent.id,
      title: "WORKER_DENIED_TASK_MARKER",
      description: "PRIVATE_TASK_DESC_MARKER",
      status: "pending",
      priority: 1,
    });
    host.configStore.upsertPartner(
      {
        id: "ctx-worker",
        name: "Ctx worker",
        role: "worker",
        runtime: "pi-session",
        description: "test",
        model: host.model,
        promptFile: "partners/ctx-worker.md",
        allowedTools: null,
        defaultSkills: [],
        defaultCwd: null,
        enabled: true,
      },
      "WORKER_CONTEXT_PERSONA",
    );
    const manager = new PartnerManager(host.paths, host.configStore, host.repos, host.sessionHost, undefined, "0.0.0-test");
    host.onRespond(({ res }) => replyText("worker done")({ res }));
    const job = await manager.delegate({
      partnerId: "ctx-worker",
      parentThreadId: parent.id,
      prompt: "在项目里执行一个子任务",
      cwd: dir,
    });
    await vi.waitFor(
      async () => expect((await host.repos.getPartnerJob(job.id))?.status).toBe("completed"),
      { timeout: 15_000 },
    );
    const prompt = systemText(host.requests.at(-1)!);
    expect(prompt).toContain("WORKER_CONTEXT_PERSONA");
    expect(prompt).toContain("WORKER_PROJECT_README_MARKER");
    expect(prompt).not.toContain("WORKER_DENIED_MEMORY_MARKER");
    expect(prompt).not.toContain("WORKER_DENIED_GOAL_MARKER");
    expect(prompt).not.toContain("WORKER_DENIED_TASK_MARKER");
    expect(prompt).not.toContain("PRIVATE_TASK_DESC_MARKER");
    expect(prompt).not.toContain("PARENT_PRIVATE_TITLE");
  }, 30_000);

  it("loads light app AGENTS.md and scoped skills only in sessions bound to that light app", async () => {
    rig = await bootLiveHost();
    const host = rig;
    const appDir = join(host.paths.homeDir, "apps", "vertical-desk");
    const laneSkillDir = join(appDir, "skills", "vertical-lane");
    mkdirSync(laneSkillDir, { recursive: true });
    writeFileSync(
      join(appDir, "app.json"),
      JSON.stringify({
        schemaVersion: 1,
        id: "vertical-desk",
        name: "垂直业务工作台",
        description: "通用垂直载体",
        kind: "static",
      }),
    );
    writeFileSync(join(appDir, "AGENTS.md"), "VERTICAL_APP_AGENTS_ENTRY 核心指南");
    writeFileSync(
      join(laneSkillDir, "SKILL.md"),
      "---\nname: vertical-lane\ndescription: VERTICAL_APP_SCOPED_SKILL_DESC 专属线路方法\n---\n# Vertical Lane\n",
    );

    // Symlink-escaped skills dir on a sibling app is refused
    const escapedApp = join(host.paths.homeDir, "apps", "escaped-app");
    const outsideSkills = tempDir("jinn-outside-skills-");
    mkdirSync(escapedApp, { recursive: true });
    writeFileSync(
      join(escapedApp, "app.json"),
      JSON.stringify({ schemaVersion: 1, id: "escaped-app", name: "越界测试", description: "", kind: "static" }),
    );
    symlinkSync(outsideSkills, join(escapedApp, "skills"));
    expect(resolveLightAppSkillDirs([escapedApp], host.paths.homeDir)).toEqual([]);
    expect(resolveLightAppSkillDirs([appDir], host.paths.homeDir)).toHaveLength(1);

    host.onRespond(({ res }) => replyText("ok")({ res }));
    const bound = await host.sessionHost.createThread({ title: "轻应用会话", workspacePath: appDir });
    await host.sessionHost.sendMessage({ threadId: bound.id, text: "查看轻应用入口", model: host.model });
    const boundPrompt = systemText(host.requests.at(-1)!);
    expect(boundPrompt).toContain("VERTICAL_APP_AGENTS_ENTRY");
    expect(boundPrompt).toContain("vertical-lane");
    expect(boundPrompt).toContain("VERTICAL_APP_SCOPED_SKILL_DESC");

    // An unrelated session does not get the light app's scoped skills or AGENTS.md
    const unrelated = await host.sessionHost.createThread({ title: "普通会话" });
    await host.sessionHost.sendMessage({ threadId: unrelated.id, text: "普通聊天", model: host.model });
    const unrelatedPrompt = systemText(host.requests.at(-1)!);
    expect(unrelatedPrompt).not.toContain("VERTICAL_APP_AGENTS_ENTRY");
    expect(unrelatedPrompt).not.toContain("VERTICAL_APP_SCOPED_SKILL_DESC");
  }, 30_000);
});
