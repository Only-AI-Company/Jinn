import { execFile } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ExtensionAPI, ToolDefinition } from "@earendil-works/pi-coding-agent";
import { afterEach, describe, expect, it, vi } from "vitest";
import partnersExtension from "../../../packages/pi-ext-partners/src/index";
import type { PartnerConfig, PartnerJobRecord } from "../src/shared/domain";
import type { JinnHostBridge } from "../src/shared/hostBridge";
import { ACP_RUNTIME_PRESETS } from "../src/shared/runtimePresets";
import { AttachmentService } from "../src/main/attachments/attachmentService";
import { ArtifactRepository } from "../src/main/storage/artifactRepository";import { ResourceLeaseCoordinator } from "../src/main/domain/resourceLeaseCoordinator";
import { PartnerManager } from "../src/main/partners/partnerManager";
import type { PartnerRuntimeAdapter, PartnerRuntimeRunResult } from "../src/main/partners/runtimeRegistry";
import { requireSandboxedStart, sandboxedStart, type SandboxOptions } from "../src/main/safety/processSandbox";
import { isMacOsSandboxAvailable } from "../src/main/safety/seatbeltSandbox";
import { ConfigStore } from "../src/main/storage/configStore";
import { openJinnDatabase } from "../src/main/storage/database";
import { resolveJinnPaths } from "../src/main/storage/paths";
import { JinnRepositories } from "../src/main/storage/repositories";
import { setJinnHostBridge } from "../src/shared/hostBridge";
import { testScopeResolver } from "./helpers/testScope";

/**
 * P2：ACP 预设规范化、Seatbelt 内核只读工作区与 Antigravity 目录隔离、
 * 只读设计/审查并发与同资源池负载提示、伙伴管理页所需元数据。
 */

const tempDirs: string[] = [];
const liveDatabases: Array<{ close: () => void }> = [];

afterEach(() => {
  setJinnHostBridge(null);
  while (liveDatabases.length > 0) liveDatabases.pop()?.close();
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

function tempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

const CALL_CONTEXT = { sessionManager: { getSessionId: () => "sess-p2" } } as unknown as Parameters<ToolDefinition["execute"]>[4];

function loadPartnersTools(): Map<string, ToolDefinition> {
  const tools = new Map<string, ToolDefinition>();
  partnersExtension({
    on: () => undefined,
    registerTool: (tool: ToolDefinition) => void tools.set(tool.name, tool),
  } as unknown as ExtensionAPI);
  return tools;
}

function textOf(result: Awaited<ReturnType<ToolDefinition["execute"]>>): string {
  return result.content
    .filter((part): part is { type: "text"; text: string } => part.type === "text")
    .map((part) => part.text)
    .join("\n");
}

describe("ACP 一键预设与 Antigravity 隔离", () => {
  it("包含 Antigravity（ACP）官方 agy acp 预设，并保留 claude/codex/gemini 预设", () => {
    expect(ACP_RUNTIME_PRESETS.find((preset) => preset.id === "agy-acp")).toMatchObject({
      id: "agy-acp",
      name: "Antigravity（ACP）",
      description: expect.stringContaining("agy acp"),
      command: "agy",
      args: ["acp"],
      signInPaths: [".gemini/antigravity-cli", ".antigravity/settings.json"],
    });
    for (const id of ["claude-code-acp", "codex-acp", "gemini-acp"]) {
      expect(ACP_RUNTIME_PRESETS.some((preset) => preset.id === id), id).toBe(true);
    }
    // 不再内置 zcode-cli 预设。
    expect(ACP_RUNTIME_PRESETS.some((preset) => preset.id === "zcode-cli")).toBe(false);
  });
});

describe("Seatbelt 沙箱：Antigravity 目录放行与跨 Agent 隔离", () => {
  function sandboxHome(): string {
    const home = tempDir("jinn-acp-sandbox-home-");
    const files: readonly (readonly [string, string])[] = [
      [".gemini/antigravity-cli/config.json", "agy-config"],
      [".gemini/oauth_creds.json", "gemini-oauth"],
      [".antigravity/settings.json", "agy-settings"],
      [".codex/auth.json", "codex-auth"],
      [".claude/.credentials.json", "claude-cred"],
    ];
    for (const [rel, body] of files) {
      mkdirSync(join(home, rel, ".."), { recursive: true });
      writeFileSync(join(home, rel), body);
    }
    return home;
  }

  const readAttempt = (path: string): string =>
    `process.stdout.write(require("fs").readFileSync(${JSON.stringify(path)}, "utf8"))`;

  function readInSandbox(home: string, relPath: string, options: SandboxOptions): Promise<string> {
    return new Promise((resolve) => {
      const script = join(home, "read-attempt.cjs");
      writeFileSync(script, readAttempt(join(home, relPath)));
      const start = requireSandboxedStart(process.execPath, [script], [], options);
      execFile(start.command, [...start.args], { cwd: home }, (error, stdout) => {
        resolve(error ? "DENIED" : String(stdout));
      });
    });
  }

  it("agy acp 声明的 .gemini/antigravity-cli 与 .antigravity 可读放行，而 sibling 凭据及其他 Agent 目录保持隔离", async () => {
    if (!isMacOsSandboxAvailable()) return;
    const home = sandboxHome();
    const agyOptions: SandboxOptions = {
      kind: "worker",
      home,
      ownSignIns: [".gemini/antigravity-cli", ".antigravity/settings.json"],
      ownStateDirs: [".gemini/antigravity-cli", ".antigravity"],
    };
    expect(await readInSandbox(home, ".gemini/antigravity-cli/config.json", agyOptions)).toBe("agy-config");
    expect(await readInSandbox(home, ".antigravity/settings.json", agyOptions)).toBe("agy-settings");
    // Sibling OAuth credentials and other agents' dirs stay closed to this worker.
    expect(await readInSandbox(home, ".gemini/oauth_creds.json", agyOptions)).toBe("DENIED");
    expect(await readInSandbox(home, ".codex/auth.json", agyOptions)).toBe("DENIED");

    // Even when only the subpath `.gemini/antigravity-cli` is declared as own state (no sign-in file),
    // the parent `.gemini` rule must not block it while sibling rules stay enforced.
    const subpathOnly: SandboxOptions = { kind: "worker", home, ownStateDirs: [".gemini/antigravity-cli"] };
    expect(await readInSandbox(home, ".gemini/antigravity-cli/config.json", subpathOnly)).toBe("agy-config");
    expect(await readInSandbox(home, ".gemini/oauth_creds.json", subpathOnly)).toBe("DENIED");

    // Another agent owning its own directory cannot read Antigravity's state or its CLI directory.
    const otherAgent: SandboxOptions = {
      kind: "worker",
      home,
      ownSignIns: [".claude/.credentials.json"],
      ownStateDirs: [".claude"],
    };
    expect(await readInSandbox(home, ".antigravity/settings.json", otherAgent)).toBe("DENIED");
    expect(await readInSandbox(home, ".gemini/antigravity-cli/config.json", otherAgent)).toBe("DENIED");
  }, 20_000);

  it("readOnlyWorkspace 生成的 Seatbelt profile 不把工作区加入可写路径，仅保留 tmp 与自身状态目录", () => {
    const home = tempDir("jinn-acp-ro-home-");
    const workspace = "/Users/someone/jinn-readonly-project";
    const writable = sandboxedStart("/usr/local/bin/worker", [], [workspace], {
      home,
      ownStateDirs: [".agy-state"],
    });
    const readOnly = sandboxedStart("/usr/local/bin/worker", [], [workspace], {
      home,
      ownStateDirs: [".agy-state"],
      readOnlyWorkspace: true,
      readOnlyRoots: [workspace],
    });
    if (!isMacOsSandboxAvailable()) {
      expect(writable.kind).toBe("refused");
      expect(readOnly.kind).toBe("refused");
      return;
    }
    expect(writable.kind).toBe("sandboxed");
    expect(readOnly.kind).toBe("sandboxed");
    if (writable.kind !== "sandboxed" || readOnly.kind !== "sandboxed") return;
    const writableProfile = writable.start.args[1] ?? "";
    const readOnlyProfile = readOnly.start.args[1] ?? "";
    // Normal worker: workspace is writable.
    expect(writableProfile).toContain(`(subpath "${workspace}")`);
    // Read-only worker: workspace is absent from the write allowances; tmp and own state remain.
    expect(readOnlyProfile).toContain(`(deny file-write*\n  (subpath "${workspace}")\n)`);
    expect(readOnlyProfile).toContain(".agy-state");
    expect(readOnlyProfile).toContain("/private/tmp");
    expect(readOnlyProfile).toContain("(deny file-write*)");
    expect(readOnlyProfile).toContain(`(subpath "${workspace}")`);
  });
});

describe("PartnerManager：只读设计/审查并发与资源池负载", () => {
  async function bootPartnerStack(): Promise<{
    store: ConfigStore;
    repos: JinnRepositories;
    workspace: string;
    pm: PartnerManager;
    attachmentService: AttachmentService;
    dispatchedJobs: Map<string, PartnerJobRecord>;
  }> {
    const dir = tempDir("jinn-acp-partners-home-");
    const workspace = tempDir("jinn-acp-partners-ws-");
    const db = await openJinnDatabase(":memory:");
    liveDatabases.push({ close: () => db.close() });
    const paths = resolveJinnPaths({ homeDir: dir, userDataDir: join(dir, "data") });
    const store = new ConfigStore(paths);
    store.ensureInitialized();
    const repos = new JinnRepositories(db.client);
    const attachmentService = new AttachmentService(paths.blobsDir, join(paths.userDataDir, "open-copies"));
    const artifactRepository = new ArtifactRepository(db.client);
    await repos.upsertThread({
      id: "thr-acp",
      title: "设计并发",
      partnerId: "boss",
      goalId: null,
      workspacePath: workspace,
      workspacePaths: [workspace],
      piSessionPath: join(paths.sessionsDir, "thr-acp.jsonl"),
      state: "idle",
      pinned: false,
      updatedAt: new Date().toISOString(),
    });
    store.upsertPartner(
      {
        id: "designer-a",
        name: "设计 A",
        role: "worker",
        runtime: "acp",
        description: "架构设计与审查",
        capabilities: ["design", "review"],
        resourcePoolId: "design-pool",
        readOnlyWorkspace: true,
        acpCommand: "codex-acp",
        enabled: true,
      },
      "# 设计 A",
    );
    store.upsertPartner(
      {
        id: "designer-b",
        name: "设计 B",
        role: "worker",
        runtime: "acp",
        description: "独立方案与审查",
        capabilities: ["review"],
        resourcePoolId: "design-pool",
        readOnlyWorkspace: true,
        acpCommand: "agy",
        acpArgs: ["acp"],
        enabled: true,
      },
      "# 设计 B",
    );
    store.upsertPartner(
      {
        id: "designer-c",
        name: "Pi 设计 C",
        role: "worker",
        runtime: "pi-session",
        description: "Pi 只读设计",
        capabilities: ["design", "review"],
        resourcePoolId: "pi-design-pool",
        readOnlyWorkspace: true,
        enabled: true,
      },
      "# Pi 设计 C",
    );
    store.upsertPartner(
      {
        id: "designer-d",
        name: "Pi 设计 D",
        role: "worker",
        runtime: "pi-session",
        description: "Pi 只读审查",
        capabilities: ["review"],
        resourcePoolId: "pi-design-pool",
        readOnlyWorkspace: true,
        enabled: true,
      },
      "# Pi 设计 D",
    );
    store.upsertPartner(
      {
        id: "implementer",
        name: "实施工人",
        role: "worker",
        runtime: "cli",
        description: "代码实施",
        capabilities: ["implement"],
        resourcePoolId: "implement-pool",
        enabled: true,
      },
      "# 实施",
    );
    const pm = new PartnerManager(paths, store, repos, { sessionFactory: {} as never }, undefined, "2.0.0-test", undefined, undefined, attachmentService, artifactRepository);
    // 目录互斥与真实装配同源：ResourceLeaseCoordinator 是唯一事实源（S0 收敛）。
    pm.setLeaseCoordinator(new ResourceLeaseCoordinator(db.client));
    const held = new Map<string, (result: PartnerRuntimeRunResult) => void>();
    const dispatchedJobs = new Map<string, PartnerJobRecord>();
    const runtimeFor = (id: "acp" | "cli" | "pi-session"): PartnerRuntimeAdapter => ({
      id,
      name: id,
      description: id,
      probeGlobal: async () => ({ available: true, detail: "ok" }),
      checkPartnerHealth: async () => ({ ok: true, detail: "ok" }),
      run: (job) => {
        dispatchedJobs.set(job.id, job);
        return new Promise<PartnerRuntimeRunResult>((resolve) => {
          held.set(job.id, resolve);
        });
      },
    });
    pm.registerRuntime(runtimeFor("acp"));
    pm.registerRuntime(runtimeFor("cli"));
    pm.registerRuntime(runtimeFor("pi-session"));
    holdResolvers.set(pm, held);
    return { store, repos, workspace, pm, attachmentService, dispatchedJobs };
  }

  const holdResolvers = new WeakMap<PartnerManager, Map<string, (result: PartnerRuntimeRunResult) => void>>();

  async function waitForHeld(pm: PartnerManager, jobIds: readonly string[]): Promise<void> {
    const held = holdResolvers.get(pm);
    if (!held) throw new Error("no held map");
    const deadline = Date.now() + 5_000;
    while (!jobIds.every((id) => held.has(id))) {
      if (Date.now() > deadline) throw new Error(`partner adapter did not start: ${jobIds.join(",")}`);
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
  }

  function release(pm: PartnerManager, jobId: string): void {
    const resolve = holdResolvers.get(pm)?.get(jobId);
    if (!resolve) throw new Error(`job not held: ${jobId}`);
    holdResolvers.get(pm)?.delete(jobId);
    resolve({ status: "completed", summary: "完成", externalSessionId: null });
  }

  /** `waitJob` 的裸读可能落进租约事务提交后的短暂连接钉住窗口；与生产写路径同款退避重试。 */
  async function waitSettled(pm: PartnerManager, jobId: string): Promise<PartnerJobRecord | null> {
    let lastError: unknown = null;
    for (let attempt = 0; attempt < 20; attempt += 1) {
      try {
        return await pm.waitJob(jobId);
      } catch (error) {
        lastError = error;
        const code = (error as { code?: string }).code;
        if (code !== "TRANSACTION_ACTIVE" && !(error instanceof Error && error.message.includes("TRANSACTION_ACTIVE"))) throw error;
        await new Promise((resolve) => setTimeout(resolve, 25));
      }
    }
    throw lastError;
  }

  it("ACP 与 CLI 伙伴都只接收显式选择的附件/文件，且任务结束后清理暂存目录", async () => {
    const { pm, workspace, attachmentService, dispatchedJobs } = await bootPartnerStack();
    try {
      const selected = await attachmentService.stageAttachment({
        fileName: "architecture-notes.txt",
        mimeType: "text/plain",
        dataBase64: Buffer.from("selected ACP context").toString("base64"),
      });
      const acpJob = await pm.delegate({
        parentThreadId: "thr-acp", partnerId: "designer-a", prompt: "审查附件", expectedOutput: "给出风险清单",
        contextRefs: [`attachment:${selected.id}`], cwd: workspace,
      });
      await waitForHeld(pm, [acpJob.id]);
      const acpRun = dispatchedJobs.get(acpJob.id)!;
      expect(acpRun.prompt).toContain("Expected output");
      expect(acpRun.prompt).toContain(".jinn-partner-context");
      expect(acpRun.prompt).toContain("architecture-notes.txt");
      expect(acpRun.dispatchManifestJson).not.toContain(".jinn-partner-context");
      release(pm, acpJob.id);
      await pm.waitJob(acpJob.id);
      expect(existsSync(join(workspace, ".jinn-partner-context", acpJob.id))).toBe(false);

      const selectedFile = join(workspace, "selected-spec.md");
      writeFileSync(selectedFile, "selected CLI context");
      const cliJob = await pm.delegate({
        parentThreadId: "thr-acp", partnerId: "implementer", prompt: "实现规范", expectedOutput: "提交可运行实现",
        contextRefs: [`file:${selectedFile}`], cwd: workspace,
      });
      await waitForHeld(pm, [cliJob.id]);
      const cliRun = dispatchedJobs.get(cliJob.id)!;
      expect(cliRun.prompt).toContain("selected-spec.md");
      expect(cliRun.prompt).toContain("提交可运行实现");
      release(pm, cliJob.id);
      await pm.waitJob(cliJob.id);
      expect(existsSync(join(workspace, ".jinn-partner-context", cliJob.id))).toBe(false);
    } finally {
      pm.dispose();
    }
  });

  it("宿主强制只读的伙伴（Pi 沙箱与 Seatbelt 只读 ACP）可并发同一 cwd；写入型仍被结构化拦截", async () => {
    const { pm, repos, workspace } = await bootPartnerStack();
    try {
      const jobA = await pm.delegate({ parentThreadId: "thr-acp", partnerId: "designer-c", prompt: "出设计", cwd: workspace });
      const jobB = await pm.delegate({ parentThreadId: "thr-acp", partnerId: "designer-d", prompt: "出审查", cwd: workspace });
      await waitForHeld(pm, [jobA.id, jobB.id]);
      expect(jobA.id).not.toBe(jobB.id);

      // 只读 ACP 与只读 Pi 一样在宿主强制只读沙箱内运行，可共享同目录（shared_read）。
      const jobAcp = await pm.delegate({ parentThreadId: "thr-acp", partnerId: "designer-a", prompt: "ACP 审查", cwd: workspace });
      await waitForHeld(pm, [jobAcp.id]);
      expect(pm.activeResourcePoolCounts()).toEqual({ "pi-design-pool": 2, "design-pool": 1 });

      // 只读 + 写入：租约层结构化拦截（LEASE_BUSY），报错提示 .worktrees/<task> 隔离目录。
      await expect(
        pm.delegate({ parentThreadId: "thr-acp", partnerId: "implementer", prompt: "写实现", cwd: workspace }),
      ).rejects.toThrow(/已有运行中的伙伴任务[\s\S]*\.worktrees\/<task>/);

      release(pm, jobA.id);
      release(pm, jobB.id);
      release(pm, jobAcp.id);
      expect((await waitSettled(pm, jobA.id))?.status).toBe("completed");
      expect((await waitSettled(pm, jobB.id))?.status).toBe("completed");
      expect((await waitSettled(pm, jobAcp.id))?.status).toBe("completed");
      await vi.waitFor(() => expect(pm.activeResourcePoolCounts()).toEqual({}), { timeout: 3000 });

      // 反向：写入型运行时，只读伙伴也不能同目录并发。
      const jobW = await pm.delegate({ parentThreadId: "thr-acp", partnerId: "implementer", prompt: "写实现", cwd: workspace });
      await waitForHeld(pm, [jobW.id]);
      expect(pm.activeResourcePoolCounts()).toEqual({ "implement-pool": 1 });
      await expect(
        pm.delegate({ parentThreadId: "thr-acp", partnerId: "designer-c", prompt: "只读审查", cwd: workspace }),
      ).rejects.toThrow(/已有运行中的伙伴任务/);
      release(pm, jobW.id);
      expect((await waitSettled(pm, jobW.id))?.status).toBe("completed");
    } finally {
      pm.dispose();
    }
  });

  it("伙伴删除与委派串行，并拒绝删除有直聊或持久化活跃任务的伙伴", async () => {
    const { pm, repos, store, workspace } = await bootPartnerStack();
    try {
      const running = await pm.delegate({ parentThreadId: "thr-acp", partnerId: "designer-a", prompt: "等待完成", cwd: workspace });
      await waitForHeld(pm, [running.id]);
      await expect(pm.deletePartner("designer-a")).rejects.toThrow(/排队或运行中/);
      release(pm, running.id);
      await pm.waitJob(running.id);
      const queued = await repos.createPartnerJob({
        parentThreadId: "thr-acp",
        partnerId: "designer-a",
        runtime: "acp",
        prompt: "尚未启动",
        cwd: workspace,
        expectedOutput: null,
        contextRefs: [],
        dispatchManifestJson: null,
        externalSessionId: null,
        initialStatus: "queued",
      });
      await expect(pm.deletePartner("designer-a")).rejects.toThrow(/排队或运行中/);
      await repos.finishPartnerJob(queued.id, "cancelled", "测试结束", [], null);

      await repos.upsertThread({
        id: "thr-direct-delete",
        title: "正在直聊",
        partnerId: "designer-a",
        goalId: null,
        workspacePath: workspace,
        workspacePaths: [workspace],
        piSessionPath: join(store.getPaths().sessionsDir, "thr-direct-delete.jsonl"),
        state: "idle",
        pinned: false,
        updatedAt: new Date().toISOString(),
      });
      let enterChat!: () => void;
      let releaseChat!: () => void;
      const chatEntered = new Promise<void>((resolve) => { enterChat = resolve; });
      const chatRelease = new Promise<void>((resolve) => { releaseChat = resolve; });
      pm.registerRuntime({
        id: "acp",
        name: "acp",
        description: "direct chat test",
        probeGlobal: async () => ({ available: true, detail: "ok" }),
        checkPartnerHealth: async () => ({ ok: true, detail: "ok" }),
        run: async () => ({ status: "completed", summary: "ok", externalSessionId: null }),
        async chatTurn() {
          enterChat();
          await chatRelease;
          return { text: "已回复", externalSessionId: "direct-session", resumeSupported: true };
        },
      });
      const direct = pm.sendDirectChatMessage("thr-direct-delete", "问题");
      await chatEntered;
      await expect(pm.deletePartner("designer-a")).rejects.toThrow(/仍在直聊/);
      releaseChat();
      await expect(direct).resolves.toBe("已回复");
      await expect(pm.deletePartner("designer-a")).resolves.toBe(true);
    } finally {
      pm.dispose();
    }
  });

  it("显式 continueJobId 才续接：隐式按 cwd 续接已废除，跨伙伴绝不继承", async () => {
    const { pm, repos, workspace } = await bootPartnerStack();
    try {
      const seen: string[] = [];
      const seenDirectives: Array<{ mode: string; sessionRef?: string } | undefined> = [];
      const captureAdapter = {
        probeGlobal: async () => ({ available: true, detail: "ok" }),
        checkPartnerHealth: async () => ({ ok: true, detail: "ok" }),
        run: async (job: PartnerJobRecord, _p: unknown, _pe: unknown, _c: unknown, _r: unknown, _i: unknown, _o: unknown, directive?: { mode: string; sessionRef?: string }) => {
          seen.push(job.externalSessionId ?? "(none)");
          seenDirectives.push(directive);
          return { status: "completed" as const, summary: "完成", externalSessionId: `sess-${seen.length}` };
        },
      };
      // Both runtimes are replaced, so the command-line partner's job resolves too.
      pm.registerRuntime({ id: "acp", name: "acp", description: "acp", ...captureAdapter });
      pm.registerRuntime({ id: "cli", name: "cli", description: "cli", ...captureAdapter });

      const jobA = await pm.delegate({ parentThreadId: "thr-acp", partnerId: "designer-a", prompt: "第一轮", cwd: workspace });
      await pm.waitJob(jobA.id);
      await new Promise((resolve) => setTimeout(resolve, 5));
      for (let index = 0; index < 25; index += 1) {
        const job = await repos.createPartnerJob({
          parentThreadId: "thr-acp",
          partnerId: "designer-a",
          runtime: "acp",
          prompt: `另一个目录的历史 ${index}`,
          cwd: join(workspace, "other-directory"),
          expectedOutput: null,
          contextRefs: [],
          dispatchManifestJson: null,
          externalSessionId: null,
        });
        await repos.finishPartnerJob(job.id, "completed", "无会话", [], null);
      }
      // S1：普通委派默认 fresh——同目录的第二轮绝不隐式续接第一轮的会话。
      const jobB = await pm.delegate({ parentThreadId: "thr-acp", partnerId: "designer-a", prompt: "第二轮", cwd: workspace });
      await pm.waitJob(jobB.id);
      expect(seen).toEqual(["(none)", "(none)"]);
      expect(seenDirectives[1]?.mode ?? "fresh").not.toBe("resume");

      // 显式 continueJobId 才续接：引用第一轮自己的会话，指令带 resume + 引用。
      const jobE = await pm.delegate({
        parentThreadId: "thr-acp", partnerId: "designer-a", prompt: "显式续接", cwd: workspace,
        continueJobId: jobA.id,
      });
      await pm.waitJob(jobE.id);
      expect(seenDirectives[2]?.mode).toBe("resume");
      expect(seenDirectives[2]?.sessionRef).toBe("sess-1");

      // Another partner never inherits designer-a's session: a cross-partner continueJobId is refused.
      await expect(
        pm.delegate({ parentThreadId: "thr-acp", partnerId: "designer-b", prompt: "别的伙伴", cwd: workspace, continueJobId: jobA.id }),
      ).rejects.toThrow();
      const jobC = await pm.delegate({ parentThreadId: "thr-acp", partnerId: "designer-b", prompt: "别的伙伴", cwd: workspace });
      await pm.waitJob(jobC.id);
      expect(seen[3]).toBe("(none)");
      const jobD = await pm.delegate({ parentThreadId: "thr-acp", partnerId: "implementer", prompt: "CLI 伙伴", cwd: workspace });
      await pm.waitJob(jobD.id);
      expect(seen[4]).toBe("(none)");
    } finally {
      pm.dispose();
    }
  });

  it("失败/未终态的作业不能作显式续接种子：引用它一律拒绝派发", async () => {
    const { pm, workspace } = await bootPartnerStack();
    try {
      let outcome: PartnerRuntimeRunResult | null = null;
      pm.registerRuntime({
        id: "acp",
        name: "acp",
        description: "acp",
        probeGlobal: async () => ({ available: true, detail: "ok" }),
        checkPartnerHealth: async () => ({ ok: true, detail: "ok" }),
        run: async () => {
          if (outcome === null) {
            outcome = { status: "completed", summary: "完成", externalSessionId: "sess-good" };
          } else {
            outcome = { status: "failed", summary: "坏了", externalSessionId: null };
          }
          return outcome;
        },
      });
      const good = await pm.delegate({ parentThreadId: "thr-acp", partnerId: "designer-a", prompt: "好的一轮", cwd: workspace });
      await pm.waitJob(good.id);
      const failed = await pm.delegate({ parentThreadId: "thr-acp", partnerId: "designer-a", prompt: "坏的一轮", cwd: workspace });
      await pm.waitJob(failed.id);
      // S1：种子必须是终态且带会话引用——失败的作业两样都不满足，显式引用它拒绝派发，
      // 绝不静默改续更早的完成会话（那是隐式时代的猜法）。
      await expect(
        pm.delegate({ parentThreadId: "thr-acp", partnerId: "designer-a", prompt: "再来一轮", cwd: workspace, continueJobId: failed.id }),
      ).rejects.toThrow();
      // 显式引用完好的那一轮：合法续接。
      const next = await pm.delegate({ parentThreadId: "thr-acp", partnerId: "designer-a", prompt: "再来一轮", cwd: workspace, continueJobId: good.id });
      await pm.waitJob(next.id);
      expect(next.externalSessionId).toBeNull(); // delegate() 返回创建时行；引用在派发指令里。
    } finally {
      pm.dispose();
    }
  });

  it("partner_list 输出 capabilities、resourcePoolId、readOnlyWorkspace 与各资源池活跃任务数", async () => {
    const { store, pm, workspace } = await bootPartnerStack();
    try {
      const jobA = await pm.delegate({ parentThreadId: "thr-acp", partnerId: "designer-c", prompt: "出设计", cwd: workspace });
      const jobB = await pm.delegate({ parentThreadId: "thr-acp", partnerId: "designer-d", prompt: "出审查", cwd: workspace });
      await waitForHeld(pm, [jobA.id, jobB.id]);

      setJinnHostBridge(
        {
          protocolVersion: 1,
          resolveThreadId: (id: string) => id,
          safety: { registerRiskClassifier: () => undefined },
          partners: {
            list: async () => store.listPartners(),
            listRuntimes: async () => [],
            resourcePoolLoad: async () => pm.activeResourcePoolCounts(),
            activePartnerLoad: async () => pm.activePartnerCounts(),
            upsertPartner: async (upsert: Parameters<ConfigStore["upsertPartner"]>[0], promptMarkdown?: string) =>
              store.upsertPartner(upsert, promptMarkdown),
          },
        } as unknown as JinnHostBridge,
        testScopeResolver,
      );
      const tools = loadPartnersTools();
      const listResult = await tools
        .get("partner_list")!
        .execute("call-list", {}, new AbortController().signal, undefined, CALL_CONTEXT);
      const payload = JSON.parse(textOf(listResult)) as {
        partners: Array<{
          id: string;
          capabilities: string[];
          resourcePoolId: string | null;
          readOnlyWorkspace: boolean;
          activeJobs: number;
        }>;
        resourcePoolLoad: Record<string, number>;
      };
      expect(payload.resourcePoolLoad).toEqual({ "pi-design-pool": 2 });
      expect(payload.partners.find((partner) => partner.id === "designer-c")).toMatchObject({
        capabilities: ["design", "review"],
        resourcePoolId: "pi-design-pool",
        readOnlyWorkspace: true,
        activeJobs: 1,
      });
      expect(payload.partners.find((partner) => partner.id === "designer-d")).toMatchObject({
        capabilities: ["review"],
        resourcePoolId: "pi-design-pool",
        readOnlyWorkspace: true,
        activeJobs: 1,
      });
      expect(payload.partners.find((partner) => partner.id === "implementer")).toMatchObject({
        capabilities: ["implement"],
        resourcePoolId: "implement-pool",
        readOnlyWorkspace: false,
        activeJobs: 0,
      });

      // partner_manage writes the new metadata fields into ~/.jinn/partners.json.
      const manageResult = await tools
        .get("partner_manage")!
        .execute(
          "call-manage",
          {
            id: "designer-c",
            capabilities: ["design", "research"],
            resourcePoolId: "  google-antigravity  ",
            readOnlyWorkspace: false,
          },
          new AbortController().signal,
          undefined,
          CALL_CONTEXT,
        );
      const saved = JSON.parse(textOf(manageResult)) as PartnerConfig;
      expect(saved.capabilities).toEqual(["design", "research"]);
      expect(saved.resourcePoolId).toBe("google-antigravity");
      expect(saved.readOnlyWorkspace).toBe(false);
      const persisted = JSON.parse(readFileSync(join(store.getPaths().homeDir, "partners.json"), "utf8")) as PartnerConfig[];
      expect(persisted.find((partner) => partner.id === "designer-c")).toMatchObject({
        capabilities: ["design", "research"],
        resourcePoolId: "google-antigravity",
        readOnlyWorkspace: false,
      });

      release(pm, jobA.id);
      release(pm, jobB.id);
      await pm.waitJob(jobA.id);
      await pm.waitJob(jobB.id);
    } finally {
      pm.dispose();
    }
  });
});
