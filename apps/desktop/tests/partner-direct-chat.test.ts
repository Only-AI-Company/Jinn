import { chmodSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { expectLog } from "./helpers/strictLogs";
vi.mock("electron", () => ({ shell: { openPath: vi.fn(), showItemInFolder: vi.fn() } }));
import type {
  RuntimeExtension,
  RuntimeExtensionContext,
  RuntimeLaunchInput,
  RuntimeMessageInput,
  RuntimeWaitResult,
} from "../../../packages/host-sdk/src/runtimeExtension";
import type { PartnerConfig, ThreadRecord } from "../src/shared/domain";
import type { ChatImageAttachment, ChatResource } from "../src/shared/chatResource";
import { PartnerDirectChatService } from "../src/main/partners/partnerDirectChatService";
import { createRuntimeExtensionPartnerAdapter } from "../src/main/partners/runtimeExtensionBridge";
import type { PartnerDirectChatInput, PartnerRuntimeAdapter, PartnerRuntimeContext } from "../src/main/partners/runtimeRegistry";
import type { ConfigStore } from "../src/main/storage/configStore";
import type { JinnPaths } from "../src/main/storage/paths";
import type { JinnRepositories } from "../src/main/storage/repositories";
import { registerChatIpcHandlers } from "../src/main/ipc/chatIpc";
import type { ThreadService } from "../src/main/domain/threadService";
import { AttachmentService } from "../src/main/attachments/attachmentService";
import { runAcpPrompt } from "../src/main/partners/acpClient";
import { PartnerRuntimeRegistry } from "../src/main/partners/runtimeRegistry";
import type { PiSessionHost } from "../src/main/pi/sessionHost";
import type { PartnerManager } from "../src/main/partners/partnerManager";
import type { ResourceResolver } from "../src/main/domain/resourceResolver";
import type { TrustedIpcHandle } from "../src/main/ipc/trustedHandle";

const tempDirs: string[] = [];

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

function makeWorkspace(): { readonly root: string; readonly workspace: string; readonly paths: JinnPaths } {
  const root = mkdtempSync(join(tmpdir(), "jinn-direct-chat-"));
  tempDirs.push(root);
  const workspace = join(root, "ws");
  const sessionsDir = join(root, "sessions");
  mkdirSync(workspace, { recursive: true });
  mkdirSync(sessionsDir, { recursive: true });
  const paths = {
    homeDir: root,
    jinnDir: join(root, ".jinn"),
    sessionsDir,
    scratchDir: join(root, "scratch"),
  } as unknown as JinnPaths;
  return { root, workspace, paths };
}

function makePartner(overrides?: Partial<PartnerConfig>): PartnerConfig {
  return {
    id: "ext-worker",
    name: "外部伙伴",
    role: "worker",
    runtime: "custom-ext",
    description: "测试外部伙伴",
    model: null,
    promptFile: "partners/ext.md",
    allowedTools: null,
    defaultSkills: [],
    defaultCwd: null,
    enabled: true,
    ...overrides,
  };
}

function makeThread(id: string, partnerId: string, workspacePath: string): ThreadRecord {
  const now = new Date().toISOString();
  return {
    id,
    title: "测试直聊",
    partnerId,
    workspacePath,
    workspacePaths: [workspacePath],
    goalId: null,
    sessionFile: "",
    createdAt: now,
    updatedAt: now,
    lastActiveAt: now,
  } as unknown as ThreadRecord;
}

function makeHarness(
  partners: readonly PartnerConfig[],
  threads: readonly ThreadRecord[],
  adapters: ReadonlyMap<string, PartnerRuntimeAdapter>,
  redact: (text: string) => Promise<string> = async (text) => text,
  updateThread: () => Promise<void> = async () => undefined,
  attachments?: AttachmentService,
) {
  const { workspace, paths } = makeWorkspace();
  const threadMap = new Map(threads.map((t) => [t.id, { ...t, workspacePath: t.workspacePath || workspace, workspacePaths: t.workspacePaths.length ? t.workspacePaths : [workspace] }]));
  const partnerMap = new Map(partners.map((p) => [p.id, p]));
  const configStore = {
    getPartner: (id: string) => partnerMap.get(id),
    readPartnerPrompt: () => "你是资深工程师。",
    getWorkspaces: () => [workspace],
  } as unknown as ConfigStore;
  const repos = {
    getThread: async (id: string) => threadMap.get(id) ?? null,
    updateThread,
    getGoal: async () => null,
  } as unknown as JinnRepositories;
  const runtimeCtx = {
    paths,
    configStore,
    repos,
    appVersion: "2.0.0-test",
    redact,
  } as unknown as PartnerRuntimeContext;
  const service = new PartnerDirectChatService(
    paths,
    configStore,
    repos,
    (runtime) => adapters.get(runtime),
    () => runtimeCtx,
    redact,
    attachments,
  );
  return { service, workspace, paths, runtimeCtx };
}

function makeRuntimeContext(): RuntimeExtensionContext {
  return {
    mcp: {
      listTools: async () => [],
      callTool: async () => ({}),
    },
    oauth: {
      startLogin: async (spec) => ({ slotKey: spec.slotKey, expires: Date.now() + 60_000 }),
      getValidAccessToken: async () => null,
      listAccounts: async () => [],
      logout: async () => false,
    },
    secrets: {
      get: async () => null,
      set: async () => undefined,
      delete: async () => false,
    },
  };
}

describe("PartnerDirectChatService（基于 PartnerRuntimeAdapter.chatTurn 通用协议）", () => {
  it("任何实现 chatTurn 的外部运行时都自动支持直聊；未实现 chatTurn 的 runtime 不走直聊", async () => {
    const seenInputs: PartnerDirectChatInput[] = [];
    const customAdapter: PartnerRuntimeAdapter = {
      id: "custom-ext",
      name: "Custom Runtime",
      description: "test",
      probeGlobal: async () => ({ available: true, detail: "ok" }),
      checkPartnerHealth: async () => ({ ok: true, detail: "ok" }),
      run: async () => ({ status: "completed", summary: "ok", externalSessionId: null }),
      async chatTurn(input) {
        seenInputs.push(input);
        input.onDelta?.("片段1-");
        input.onDelta?.("片段2");
        return {
          text: "回复：SECRET_TOKEN_123",
          externalSessionId: input.externalSessionId ?? "ext-sess-1",
          resumeSupported: true,
        };
      },
    };
    const piAdapter: PartnerRuntimeAdapter = {
      id: "pi-session",
      name: "Pi",
      description: "builtin",
      probeGlobal: async () => ({ available: true, detail: "ok" }),
      checkPartnerHealth: async () => ({ ok: true, detail: "ok" }),
      run: async () => ({ status: "completed", summary: "ok", externalSessionId: null }),
    };

    const extPartner = makePartner({ id: "p-ext", runtime: "custom-ext" });
    const piPartner = makePartner({ id: "p-pi", runtime: "pi-session" });
    const tExt = makeThread("thr-ext", "p-ext", "");
    const tPi = makeThread("thr-pi", "p-pi", "");
    const { service } = makeHarness(
      [extPartner, piPartner],
      [tExt, tPi],
      new Map([["custom-ext", customAdapter], ["pi-session", piAdapter]]),
      async (text) => text.replace("SECRET_TOKEN_123", "[REDACTED]"),
    );

    expect(await service.isDirectChatThread("thr-ext")).toBe(true);
    expect(await service.isDirectChatThread("thr-pi")).toBe(false);

    const deltas: string[] = [];
    const first = await service.sendDirectChatMessage("thr-ext", "第一轮问题", {
      onDelta: (delta) => deltas.push(delta),
    });
    expect(first).toBe("回复：[REDACTED]");
    expect(deltas).toEqual(["回复：[REDACTED]"]);
    expect(seenInputs[0]?.externalSessionId).toBeNull();
    expect(seenInputs[0]?.localExecution).toBe("sandboxed");

    const second = await service.sendDirectChatMessage("thr-ext", "第二轮追问");
    expect(second).toBe("回复：[REDACTED]");
    expect(seenInputs[1]?.externalSessionId).toBe("ext-sess-1");

    const history = await service.loadDirectChatMessages("thr-ext");
    expect(history?.map((m) => [m.role, m.text])).toEqual([
      ["user", "第一轮问题"],
      ["assistant", "回复：[REDACTED]"],
      ["user", "第二轮追问"],
      ["assistant", "回复：[REDACTED]"],
    ]);
  });

  it("resumeSupported=false 时，下一轮自动把历史对话拼入 prompt", async () => {
    const prompts: string[] = [];
    const statelessAdapter: PartnerRuntimeAdapter = {
      id: "stateless",
      name: "Stateless",
      description: "test",
      probeGlobal: async () => ({ available: true, detail: "ok" }),
      checkPartnerHealth: async () => ({ ok: true, detail: "ok" }),
      run: async () => ({ status: "completed", summary: "ok", externalSessionId: null }),
      async chatTurn(input) {
        prompts.push(input.prompt);
        return { text: `答:${prompts.length}`, externalSessionId: null, resumeSupported: false };
      },
    };
    const partner = makePartner({ id: "p-s", runtime: "stateless" });
    const thread = makeThread("thr-s", "p-s", "");
    const { service } = makeHarness([partner], [thread], new Map([["stateless", statelessAdapter]]));

    await service.sendDirectChatMessage("thr-s", "你好");
    await service.sendDirectChatMessage("thr-s", "继续说");
    expect(prompts[0]).toBe("你好");
    expect(prompts[1]).toContain("你好");
    expect(prompts[1]).toContain("答:1");
    expect(prompts[1]).toContain("继续说");
  });

  it("读取旧 JSON 聊天历史但只把新回合追加到 journal", async () => {
    const prompts: string[] = [];
    const adapter: PartnerRuntimeAdapter = {
      id: "legacy-history",
      name: "Legacy History",
      description: "test",
      probeGlobal: async () => ({ available: true, detail: "ok" }),
      checkPartnerHealth: async () => ({ ok: true, detail: "ok" }),
      run: async () => ({ status: "completed", summary: "ok", externalSessionId: null }),
      async chatTurn(input) {
        prompts.push(input.prompt);
        return { text: "新回复", externalSessionId: "legacy-session-2", resumeSupported: false };
      },
    };
    const partner = makePartner({ id: "p-legacy", runtime: adapter.id });
    const thread = makeThread("thr-legacy", partner.id, "");
    const { service, paths } = makeHarness([partner], [thread], new Map([[adapter.id, adapter]]));
    const legacyPath = join(paths.sessionsDir, `${thread.id}.partner-chat.json`);
    const legacyMessages = [
      { id: "old-1", role: "user", authorName: "你", text: "旧问题", createdAt: "2026-01-01T00:00:00Z" },
      { id: "old-2", role: "assistant", authorName: partner.name, text: "旧回答", createdAt: "2026-01-01T00:00:01Z" },
    ];
    writeFileSync(legacyPath, JSON.stringify({ sessionId: "legacy-session-1", resumeSupported: false, messages: legacyMessages }));
    await service.sendDirectChatMessage(thread.id, "新问题");
    expect(prompts[0]).toContain("旧问题");
    expect(await service.loadDirectChatMessages(thread.id)).toHaveLength(4);
    const entries = readFileSync(legacyPath.replace(/\.json$/u, ".jsonl"), "utf8").trim().split("\n").map((line) => JSON.parse(line) as { messages: unknown[] });
    expect(entries).toHaveLength(1);
    expect(entries[0]?.messages).toHaveLength(2);
  });

  it("补全合法的无换行尾记录，并隔离截断的最后一行而保留此前历史", async () => {
    const adapter: PartnerRuntimeAdapter = {
      id: "tail-recovery",
      name: "Tail Recovery",
      description: "test",
      probeGlobal: async () => ({ available: true, detail: "ok" }),
      checkPartnerHealth: async () => ({ ok: true, detail: "ok" }),
      run: async () => ({ status: "completed", summary: "ok", externalSessionId: null }),
      async chatTurn() { return { text: "ok", externalSessionId: "s1", resumeSupported: true }; },
    };
    const partner = makePartner({ id: "p-tail", runtime: adapter.id });
    const thread = makeThread("thr-tail", partner.id, "");
    const { service, paths } = makeHarness([partner], [thread], new Map([[adapter.id, adapter]]));
    const historyPath = join(paths.sessionsDir, `${thread.id}.partner-chat.jsonl`);
    await service.sendDirectChatMessage(thread.id, "first");
    const validEntry = readFileSync(historyPath, "utf8").trimEnd();
    writeFileSync(historyPath, validEntry);
    expect(await service.loadDirectChatMessages(thread.id)).toHaveLength(2);
    expect(readFileSync(historyPath, "utf8").endsWith("\n")).toBe(true);

    writeFileSync(historyPath, `${readFileSync(historyPath, "utf8")}{"messages":`);
    expect(await service.loadDirectChatMessages(thread.id)).toHaveLength(2);
    expect(readdirSync(paths.sessionsDir).some((name) => name.startsWith(`${thread.id}.partner-chat.jsonl.corrupt-`))).toBe(true);
    expect(readFileSync(historyPath, "utf8").endsWith("\n")).toBe(true);
  });

  it("脱敏流式 delta，并保留超过 500 条的既有聊天历史", async () => {
    const adapter: PartnerRuntimeAdapter = {
      id: "redacted",
      name: "Redacted",
      description: "test",
      probeGlobal: async () => ({ available: true, detail: "ok" }),
      checkPartnerHealth: async () => ({ ok: true, detail: "ok" }),
      run: async () => ({ status: "completed", summary: "ok", externalSessionId: null }),
      async chatTurn(input) {
        input.onDelta?.("secret-");
        input.onDelta?.("value");
        return { text: "done", externalSessionId: null, resumeSupported: true, fallbackNotes: ["secret-value unavailable"] };
      },
    };
    const partner = makePartner({ id: "p-redacted", runtime: "redacted" });
    const thread = makeThread("thr-redacted", partner.id, "");
    const { service } = makeHarness([partner], [thread], new Map([["redacted", adapter]]), async (value) => value.replace(/secret-value/gu, "[redacted]"));
    const deltas: string[] = [];
    const fallbackNotes: string[][] = [];
    await service.sendDirectChatMessage(thread.id, "question", {
      onDelta: (delta) => deltas.push(delta),
      onFallbackNotes: (notes) => fallbackNotes.push([...notes]),
    });
    expect(deltas.join("")).not.toContain("secret-value");
    expect(fallbackNotes).toEqual([["[redacted] unavailable"]]);

    for (let index = 1; index < 251; index += 1) {
      await service.sendDirectChatMessage(thread.id, `question-${index}`);
    }
    expect(await service.loadDirectChatMessages(thread.id)).toHaveLength(502);
    service.deleteDirectChat(thread.id);
    expect(await service.loadDirectChatMessages(thread.id)).toEqual([]);
  });

  it("stopDirectChat 会触发 adapter 注册的取消回调且不写入脏记录", async () => {
    let cancelCalled = false;
    let releaseTurn!: () => void;
    const blockingAdapter: PartnerRuntimeAdapter = {
      id: "slow-ext",
      name: "Slow",
      description: "test",
      probeGlobal: async () => ({ available: true, detail: "ok" }),
      checkPartnerHealth: async () => ({ ok: true, detail: "ok" }),
      run: async () => ({ status: "completed", summary: "ok", externalSessionId: null }),
      async chatTurn(input) {
        input.registerCancel(() => {
          cancelCalled = true;
          releaseTurn();
        });
        await new Promise<void>((resolve) => {
          releaseTurn = resolve;
        });
        return { text: "late", externalSessionId: "s1", resumeSupported: true };
      },
    };
    const partner = makePartner({ id: "p-slow", runtime: "slow-ext" });
    const thread = makeThread("thr-slow", "p-slow", "");
    const { service } = makeHarness([partner], [thread], new Map([["slow-ext", blockingAdapter]]));

    const pending = service.sendDirectChatMessage("thr-slow", "长任务");
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(await service.hasActiveDirectChatForPartner(partner.id)).toBe(true);
    await expect(service.sendDirectChatMessage("thr-slow", "第二次发送")).rejects.toThrow(/正在回复/);
    service.stopDirectChat("thr-slow");
    await expect(pending).rejects.toThrow("伙伴对话已停止");
    expect(cancelCalled).toBe(true);
    expect(await service.loadDirectChatMessages("thr-slow")).toEqual([]);
  });

  it("线程元数据更新失败时仍回报已保存的聊天，避免触发重复外部执行", async () => {
    let calls = 0;
    const adapter: PartnerRuntimeAdapter = {
      id: "metadata-failure",
      name: "Metadata Failure",
      description: "test",
      probeGlobal: async () => ({ available: true, detail: "ok" }),
      checkPartnerHealth: async () => ({ ok: true, detail: "ok" }),
      run: async () => ({ status: "completed", summary: "ok", externalSessionId: null }),
      async chatTurn() {
        calls += 1;
        return { text: "saved reply", externalSessionId: "remote-1", resumeSupported: true };
      },
    };
    const partner = makePartner({ id: "p-metadata", runtime: adapter.id });
    const thread = makeThread("thr-metadata", partner.id, "");
    const { service } = makeHarness([partner], [thread], new Map([[adapter.id, adapter]]), undefined, async () => {
      throw new Error("metadata unavailable");
    });
    expectLog("Partner direct chat history saved but thread metadata update failed");
    await expect(service.sendDirectChatMessage(thread.id, "question")).resolves.toBe("saved reply");
    expect(await service.loadDirectChatMessages(thread.id)).toHaveLength(2);
    expect(calls).toBe(1);
  });
});

describe("伙伴返回的图片落盘（ACP agent_message_chunk image 块经 chatTurn 到时间线）", () => {
  /** A real 1×1 PNG: byte-identical enough for the image signature check on preview reads. */
  const TINY_PNG = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";

  function imageAdapter(id: string, outcome: { readonly text: string; readonly images: readonly ChatImageAttachment[] }): PartnerRuntimeAdapter {
    return {
      id,
      name: "Image Runtime",
      description: "test",
      probeGlobal: async () => ({ available: true, detail: "ok" }),
      checkPartnerHealth: async () => ({ ok: true, detail: "ok" }),
      run: async () => ({ status: "completed", summary: "ok", externalSessionId: null }),
      async chatTurn() {
        return { ...outcome, externalSessionId: "img-sess-1", resumeSupported: true };
      },
    };
  }

  function makeAttachments(): AttachmentService {
    const root = mkdtempSync(join(tmpdir(), "jinn-direct-chat-blobs-"));
    tempDirs.push(root);
    return new AttachmentService(join(root, "blobs"), join(root, "open"));
  }

  it("图片经附件存储落盘，助手消息挂资源卡，回调给出同一批卡片", async () => {
    const attachments = makeAttachments();
    const adapter = imageAdapter("img-runtime", {
      text: "画好了。",
      images: [{ dataBase64: TINY_PNG, mimeType: "image/png" }],
    });
    const partner = makePartner({ id: "p-img", runtime: adapter.id });
    const thread = makeThread("thr-img", partner.id, "");
    const { service } = makeHarness([partner], [thread], new Map([[adapter.id, adapter]]), undefined, undefined, attachments);

    const cards: ChatResource[] = [];
    await service.sendDirectChatMessage(thread.id, "画一只猫", {
      onAssistantResources: (resources) => cards.push(...resources),
    });

    expect(cards).toHaveLength(1);
    expect(cards[0]).toMatchObject({ kind: "image", mimeType: "image/png" });
    // 标准生成器（@shared/ids）的 token 是 base36；旧 uuid-slice id 仍可能在盘上，charset 取并集。
    expect(cards[0]?.id).toMatch(/^att-[0-9a-z-]+$/iu);

    // 同一批卡片已持久化在助手消息上，重开对话仍可读。
    const history = await service.loadDirectChatMessages(thread.id);
    const assistant = history?.find((message) => message.role === "assistant");
    expect(assistant?.resources).toHaveLength(1);
    expect(assistant?.resources?.[0]?.id).toBe(cards[0]?.id);

    // 落盘走的是通用附件存储：同一 att- 句柄可被预览 IPC 读出真实字节。
    const preview = attachments.readImagePreview(cards[0]!.id);
    expect(preview.startsWith("data:image/png;base64,iVBORw0KGgo")).toBe(true);
  });

  it("只有图没有文字的回答不再被「没有返回文本」拒绝", async () => {
    const attachments = makeAttachments();
    const adapter = imageAdapter("img-only", { text: "  ", images: [{ dataBase64: TINY_PNG, mimeType: "image/png" }] });
    const partner = makePartner({ id: "p-imgonly", runtime: adapter.id });
    const thread = makeThread("thr-imgonly", partner.id, "");
    const { service } = makeHarness([partner], [thread], new Map([[adapter.id, adapter]]), undefined, undefined, attachments);

    const answer = await service.sendDirectChatMessage(thread.id, "画一只猫");
    expect(answer).toBe("");
    const history = await service.loadDirectChatMessages(thread.id);
    const assistant = history?.find((message) => message.role === "assistant");
    expect(assistant?.resources).toHaveLength(1);
  });

  it("落盘失败的图片在消息里如实说明，不吞掉、不丢弃文字", async () => {
    const attachments = makeAttachments();
    // 超过 15MB 上限的图片：staging 必拒，消息里必须留下原因。
    const oversized = "A".repeat(22 * 1024 * 1024);
    const adapter = imageAdapter("img-fail", {
      text: "文字到了。",
      images: [{ dataBase64: oversized, mimeType: "image/png" }],
    });
    const partner = makePartner({ id: "p-imgfail", runtime: adapter.id });
    const thread = makeThread("thr-imgfail", partner.id, "");
    const { service } = makeHarness([partner], [thread], new Map([[adapter.id, adapter]]), undefined, undefined, attachments);

    const answer = await service.sendDirectChatMessage(thread.id, "画一只猫");
    expect(answer).toContain("文字到了。");
    expect(answer).toContain("未能保存");
    const history = await service.loadDirectChatMessages(thread.id);
    const assistant = history?.find((message) => message.role === "assistant");
    expect(assistant?.resources).toBeUndefined();
    expect(assistant?.text).toContain("未能保存");
  });
});

describe("runtimeExtensionBridge.chatTurn（通用 RuntimeExtension 直聊桥接）", () => {
  function makeStubExtension(waits: RuntimeWaitResult[]): {
    readonly extension: RuntimeExtension;
    readonly launches: RuntimeLaunchInput[];
    readonly sends: RuntimeMessageInput[];
    readonly cancels: string[];
  } {
    const launches: RuntimeLaunchInput[] = [];
    const sends: RuntimeMessageInput[] = [];
    const cancels: string[] = [];
    let waitIndex = 0;
    const extension: RuntimeExtension = {
      id: "t3",
      displayName: "T3 Code",
      capabilities: {
        discoverAgents: true,
        discoverModels: true,
        launch: true,
        send: true,
        read: true,
        wait: true,
        cancel: true,
        attachments: false,
        approvalHandoff: true,
        streamingEvents: false,
      },
      probe: async () => ({ available: true, authenticated: true, detail: "ok", capabilities: extension.capabilities }),
      discover: async () => [],
      async launch(_ctx, input) {
        launches.push(input);
        return { threadId: "ext-thread-1", runId: "run-1", link: "https://app.t3.codes/t/1" };
      },
      async send(_ctx, input) {
        sends.push(input);
        return { threadId: input.threadId, runId: "run-2" };
      },
      read: async () => ({ output: "from-read", link: "https://app.t3.codes/t/1" }),
      async wait() {
        const next = waits[Math.min(waitIndex, waits.length - 1)]!;
        waitIndex += 1;
        return next;
      },
      async cancel(_ctx, input) {
        cancels.push(input.threadId);
        return { requested: true, status: "cancelled" };
      },
    };
    return { extension, launches, sends, cancels };
  }

  it("首轮走 launch，次轮带 externalSessionId 走 send 续聊", async () => {
    const { extension, launches, sends } = makeStubExtension([
      { threadId: "ext-thread-1", runId: "run-1", status: "completed", needsUser: false, needsUserDetail: null, output: "第一轮完成", link: "https://app.t3.codes/t/1" },
      { threadId: "ext-thread-1", runId: "run-2", status: "completed", needsUser: false, needsUserDetail: null, output: "第二轮完成", link: "https://app.t3.codes/t/1" },
    ]);
    const adapter = createRuntimeExtensionPartnerAdapter(extension, makeRuntimeContext);
    const partner = makePartner({ runtime: "t3" });
    const ctx = { redact: async (t: string) => t } as unknown as PartnerRuntimeContext;

    const r1 = await adapter.chatTurn!(
      {
        partner,
        persona: "资深架构师",
        prompt: "检查仓库",
        cwd: "/tmp/ws",
        authorizedRoots: ["/tmp/ws"],
        externalSessionId: null,
        registerCancel: () => undefined,
        isCancelled: () => false,
      },
      ctx,
    );
    expect(r1).toEqual({ text: "第一轮完成", externalSessionId: "ext-thread-1", resumeSupported: true });
    expect(launches).toHaveLength(1);
    expect(sends).toHaveLength(0);

    const r2 = await adapter.chatTurn!(
      {
        partner,
        persona: "资深架构师",
        prompt: "继续优化",
        cwd: "/tmp/ws",
        authorizedRoots: ["/tmp/ws"],
        externalSessionId: r1.externalSessionId,
        registerCancel: () => undefined,
        isCancelled: () => false,
      },
      ctx,
    );
    expect(r2).toEqual({ text: "第二轮完成", externalSessionId: "ext-thread-1", resumeSupported: true });
    expect(launches).toHaveLength(1);
    expect(sends).toHaveLength(1);
    expect(sends[0]?.threadId).toBe("ext-thread-1");
  });

  it("遇到 needsUser 时返回人工处理提示并保留 externalSessionId 以便后续继续对话", async () => {
    const { extension } = makeStubExtension([
      { threadId: "ext-thread-1", runId: "run-1", status: "waiting", needsUser: true, needsUserDetail: "请确认执行 git push", link: "https://app.t3.codes/t/1" , output: null },
    ]);
    const adapter = createRuntimeExtensionPartnerAdapter(extension, makeRuntimeContext);
    const partner = makePartner({ runtime: "t3" });
    const ctx = { redact: async (t: string) => t } as unknown as PartnerRuntimeContext;

    const r = await adapter.chatTurn!(
      {
        partner,
        persona: "",
        prompt: "发布代码",
        cwd: "/tmp/ws",
        authorizedRoots: ["/tmp/ws"],
        externalSessionId: null,
        registerCancel: () => undefined,
        isCancelled: () => false,
      },
      ctx,
    );
    expect(r.externalSessionId).toBe("ext-thread-1");
    expect(r.resumeSupported).toBe(true);
    expect(r.text).toContain("请确认执行 git push");
    expect(r.text).toContain("https://app.t3.codes/t/1");
  });
});

describe("jinn:chat:updateThread 空会话切换 partnerId 保护", () => {
  function setupUpdateThread(opts: {
    readonly thread: ThreadRecord;
    readonly partners: readonly PartnerConfig[];
    readonly piMessages?: readonly unknown[];
    readonly directMessages?: readonly unknown[] | null;
  }) {
    let currentThread = opts.thread;
    const invalidated: string[] = [];
    const handlers = new Map<string, (...args: unknown[]) => unknown>();
    const handle = ((channel: string, fn: (...args: unknown[]) => unknown) => {
      handlers.set(channel, fn);
    }) as unknown as TrustedIpcHandle;
    const partnerMap = new Map(opts.partners.map((p) => [p.id, p]));
    registerChatIpcHandlers(
      {
        threads: {
          get: async (id: string) => (id === currentThread.id ? currentThread : null),
          patch: async (_id: string, patch: { readonly partnerId?: string; readonly title?: string }) => {
            currentThread = { ...currentThread, ...(patch.partnerId ? { partnerId: patch.partnerId } : {}), ...(patch.title ? { title: patch.title } : {}) };
            return currentThread;
          },
          list: async () => [currentThread],
        } as unknown as ThreadService,
        attachmentService: {} as unknown as AttachmentService,
        sessionHost: {
          loadThreadMessages: async () => opts.piMessages ?? [],
          invalidateThreadSession: (id: string) => { invalidated.push(id); },
        } as unknown as PiSessionHost,
        partnerManager: {
          loadDirectChatMessages: async () => opts.directMessages ?? null,
          getPartner: (id: string) => partnerMap.get(id),
        } as unknown as PartnerManager,
        resourceResolver: {} as unknown as ResourceResolver,
      },
      handle,
    );
    const updateThread = handlers.get("jinn:chat:updateThread")!;
    return { updateThread, invalidated };
  }

  it("空会话允许自由切换已启用伙伴，并失效旧会话缓存", async () => {
    const boss = makePartner({ id: "boss", name: "Jinn", role: "boss", runtime: "pi-session" });
    const alex = makePartner({ id: "alex", name: "Alex", runtime: "acp" });
    const thread = makeThread("thr-empty", "boss", "/tmp/ws");
    const { updateThread, invalidated } = setupUpdateThread({ thread, partners: [boss, alex], piMessages: [] });

    const updated = (await updateThread(null, "thr-empty", { partnerId: "alex" })) as ThreadRecord;
    expect(updated.partnerId).toBe("alex");
    expect(invalidated).toEqual(["thr-empty"]);
  });

  it("已有消息的会话禁止切换 partnerId；停用或不存在的伙伴同样拒绝", async () => {
    const boss = makePartner({ id: "boss", name: "Jinn", role: "boss", runtime: "pi-session" });
    const alex = makePartner({ id: "alex", name: "Alex", runtime: "acp" });
    const disabled = makePartner({ id: "off", name: "停用伙伴", runtime: "acp", enabled: false });
    const thread = makeThread("thr-used", "boss", "/tmp/ws");

    const used = setupUpdateThread({ thread, partners: [boss, alex], piMessages: [{ id: "m1" }] });
    await expect(used.updateThread(null, "thr-used", { partnerId: "alex" })).rejects.toThrow("对话已发送过消息，无法再切换对话伙伴");

    const empty = setupUpdateThread({ thread, partners: [boss, alex, disabled], piMessages: [] });
    await expect(empty.updateThread(null, "thr-used", { partnerId: "off" })).rejects.toThrow("已停用");
    await expect(empty.updateThread(null, "thr-used", { partnerId: "missing" })).rejects.toThrow("未找到伙伴");
  });
});

describe("Wave 2: external partner direct-chat attachments & native ACP images", () => {
  function writeFakeAcpAgent(dir: string, supportsImage: boolean): string {
    const script = join(dir, `fake-acp-${supportsImage ? "img" : "noimg"}.mjs`);
    writeFileSync(
      script,
      `#!${process.execPath}
import readline from "node:readline";
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === "initialize") {
    process.stdout.write(JSON.stringify({
      jsonrpc: "2.0",
      id: msg.id,
      result: {
        protocolVersion: 1,
        agentInfo: { name: "FakeACP", version: "1.0.0" },
        agentCapabilities: {
          promptCapabilities: { image: ${supportsImage ? "true" : "false"} },
        },
      },
    }) + "\\n");
    return;
  }
  if (msg.method === "session/new") {
    process.stdout.write(JSON.stringify({
      jsonrpc: "2.0",
      id: msg.id,
      result: { sessionId: "sess-img-1" },
    }) + "\\n");
    return;
  }
  if (msg.method === "session/prompt") {
    const blocks = msg.params?.prompt ?? [];
    const summary = blocks.map((b) => b.type === "image" ? \`img:\${b.mimeType}:\${b.data.length}\` : \`txt:\${b.text.length}\`).join(",");
    process.stdout.write(JSON.stringify({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId: msg.params.sessionId,
        update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: summary } },
      },
    }) + "\\n");
    process.stdout.write(JSON.stringify({
      jsonrpc: "2.0",
      id: msg.id,
      result: { stopReason: "end_turn" },
    }) + "\\n");
    return;
  }
  if (msg.method === "session/close") {
    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: {} }) + "\\n");
  }
});
`,
      "utf8",
    );
    chmodSync(script, 0o755);
    return script;
  }

  it("passes native image blocks to ACP agents that declare promptCapabilities.image and fails closed otherwise", async () => {
    const { root, workspace } = makeWorkspace();
    const imgAgent = writeFakeAcpAgent(root, true);
    const noImgAgent = writeFakeAcpAgent(root, false);
    const pngBase64 = Buffer.from("fake-png-bytes").toString("base64");

    const ok = await runAcpPrompt({
      command: imgAgent,
      cwd: workspace,
      authorizedRoots: [workspace],
      prompt: "看看这张图",
      images: [{ dataBase64: pngBase64, mimeType: "image/png", name: "screen.png" }],
      timeoutMs: 10_000,
    });
    expect(ok.text).toBe(`txt:5,img:image/png:${pngBase64.length}`);

    await expect(
      runAcpPrompt({
        command: noImgAgent,
        cwd: workspace,
        authorizedRoots: [workspace],
        prompt: "看看这张图",
        images: [{ dataBase64: pngBase64, mimeType: "image/png", name: "screen.png" }],
        timeoutMs: 10_000,
      }),
    ).rejects.toThrow(/promptCapabilities\.image/);
  });

  it("rejects images on headless CLI partners before spawning a process", async () => {
    const registry = new PartnerRuntimeRegistry();
    const cli = registry.get("cli");
    expect(cli?.chatTurn).toBeTypeOf("function");
    await expect(
      cli!.chatTurn!(
        {
          partner: makePartner({ id: "cli-p", name: "CLI 伙伴", runtime: "cli", cliPresetId: "claude-cli" }),
          persona: "",
          prompt: "看图",
          cwd: tmpdir(),
          authorizedRoots: [tmpdir()],
          externalSessionId: null,
          images: [{ dataBase64: "AAAA", mimeType: "image/png" }],
          registerCancel: () => undefined,
          isCancelled: () => false,
        },
        {} as unknown as PartnerRuntimeContext,
      ),
    ).rejects.toThrow(/不支持图片输入/);
  });

  it("extracts bounded document text for direct chat, isolates persisted history, and rejects opaque binaries before turn_start", async () => {
    const { root, workspace } = makeWorkspace();
    const attachmentService = new AttachmentService(join(root, "blobs"), join(root, "open-copies"));
    const mdAtt = await attachmentService.stageAttachment({
      fileName: "spec.md",
      mimeType: "text/markdown",
      dataBase64: Buffer.from("架构评审要点：解耦与幂等", "utf8").toString("base64"),
    });
    const binAtt = await attachmentService.stageAttachment({
      fileName: "archive.bin",
      mimeType: "application/octet-stream",
      dataBase64: Buffer.from([0x00, 0xff, 0x10, 0x20]).toString("base64"),
    });

    const receivedCalls: { readonly text: string; readonly attachmentContext?: string | null; readonly attachmentLabels?: readonly string[] }[] = [];
    const emitted: unknown[] = [];
    const handlers = new Map<string, (...args: unknown[]) => unknown>();
    const handle = ((channel: string, fn: (...args: unknown[]) => unknown) => {
      handlers.set(channel, fn);
    }) as unknown as TrustedIpcHandle;
    const thread = makeThread("thr-att", "acp-p", workspace);

    registerChatIpcHandlers(
      {
        threads: {
          get: async () => thread,
          list: async () => [thread],
        } as unknown as ThreadService,
        attachmentService,
        sessionHost: {
          emitEvent: (ev: unknown) => emitted.push(ev),
        } as unknown as PiSessionHost,
        partnerManager: {
          isDirectChatThread: async () => true,
          sendDirectChatMessage: async (_id: string, text: string, opts?: { attachmentContext?: string | null; attachmentLabels?: readonly string[] }) => {
            receivedCalls.push({ text, attachmentContext: opts?.attachmentContext, attachmentLabels: opts?.attachmentLabels });
            return "已阅文档";
          },
          consumeDirectChatCancellation: () => false,
        } as unknown as PartnerManager,
        resourceResolver: {
          renderText: async (t: string) => t,
        } as unknown as ResourceResolver,
      },
      handle,
    );

    const sendMessage = handlers.get("jinn:chat:sendMessage")!;
    // 1. Opaque binary without readable text fails closed BEFORE turn_start
    await expect(
      sendMessage(null, { threadId: "thr-att", text: "帮我看", attachmentIds: [binAtt.id] }),
    ).rejects.toThrow(/无法提取可读文本/);
    expect(emitted).toHaveLength(0);

    // 2. Readable markdown attachment extracts bounded text and sends cleanly
    const res = await sendMessage(null, { threadId: "thr-att", text: "", attachmentIds: [mdAtt.id] });
    expect(res).toBe("started");
    expect(receivedCalls).toHaveLength(1);
    expect(receivedCalls[0]?.attachmentContext).toContain("架构评审要点：解耦与幂等");
    expect(receivedCalls[0]?.attachmentLabels).toEqual(["spec.md"]);
  });

  it("allows attachment-only direct chat turns and keeps persisted history free of raw document dumps", async () => {
    const partner = makePartner({ id: "p-doc", name: "文档伙伴", runtime: "custom-ext" });
    const thread = makeThread("thr-doc", "p-doc", "");
    const seenPrompts: string[] = [];
    const adapter: PartnerRuntimeAdapter = {
      id: "custom-ext",
      name: "Custom",
      description: "",
      async probeGlobal() { return { available: true, detail: "ok" }; },
      async checkPartnerHealth() { return { ok: true, detail: "ok" }; },
      async run() { return { status: "completed", summary: "ok", externalSessionId: null }; },
      async chatTurn(input: PartnerDirectChatInput) {
        seenPrompts.push(input.prompt);
        return { text: "总结完成", externalSessionId: "ext-1", resumeSupported: true };
      },
    };
    const { service } = makeHarness([partner], [thread], new Map([["custom-ext", adapter]]));
    const reply = await service.sendDirectChatMessage("thr-doc", "", {
      attachmentContext: "[附带文档：spec.md]\n超大文档正文内容",
      attachmentLabels: ["spec.md"],
    });
    expect(reply).toBe("总结完成");
    expect(seenPrompts[0]).toContain("超大文档正文内容");
    const persisted = await service.loadDirectChatMessages("thr-doc");
    expect(persisted?.[0]?.text).toBe("[附带：spec.md]");
    expect(persisted?.[0]?.text).not.toContain("超大文档正文内容");
  });
});
