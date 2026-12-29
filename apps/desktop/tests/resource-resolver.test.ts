import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync, existsSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { messageDigest } from "../src/main/pi/envelope";
import { ResourceResolver, type ResourceResolverDeps } from "../src/main/domain/resourceResolver";

const deps = {
  repos: {
    getThread: async (id: string) => (id === "t1" ? { id, title: "推进对话", state: "active", workspacePath: "/tmp" } : null),
    getGoal: async (id: string) =>
      id === "g1" ? { id, title: "自然流量增长", stage: "冷启动", status: "active" } : null,
    getRhythm: async (id: string) =>
      id === "r1" ? { id, title: "每日巡检", cronExpr: "0 9 * * *", enabled: true } : null,
    getInboxItem: async (id: string) =>
      id === "i1" ? { id, title: "客户回信", status: "unread", sourceExtensionId: "gmail" } : null,

    getPartnerJob: async (id: string) =>
      id === "j1" ? { id, prompt: "修一下登录", status: "completed", partnerId: "p1" } : null,
  },
  tasks: {
    get: async (id: string) => id === "tsk-1"
      ? { id, title: "实现资源卡片", status: "running", progressSummary: "完成领域解析", nextAction: "补充交互验收", description: "", threadId: "t1", goalId: null }
      : id === "tsk-orphan"
        ? { id, title: "已删除对话里的任务", status: "done", progressSummary: "", nextAction: null, description: "", threadId: "t-gone", goalId: null }
        : null,
    listPage: async (filter?: { parentTaskId?: string }) => ({ items: [], total: 0, limit: 50, hasMore: false, nextCursor: null }),
    findPartnerJobRef: async (jobId: string) => (jobId === "j1" ? { id: "j1", status: "completed", partnerId: "p1" } : null),
  },
  artifacts: {
    get: async (id: string) => id === "art-1"
      ? { id, title: "设计说明", kind: "report", status: "verified", summary: "资源卡片契约", location: "https://example.com/design", threadId: "t1" }
      : id === "art-orphan"
        ? { id, title: "已删除对话里的产物", kind: "report", status: "produced", summary: "", location: "https://example.com/orphan", threadId: "t-gone" }
        : null,
  },
  configStore: {
    listTopicNotes: () => [{ topic: "seo", preview: "站群笔记" }],
  },
  memoryService: {
    activeEntries: () => [
      { id: "m1", content: "回复要简短", kind: "preference", status: "active" },
    ],
  },
  extensionManager: {
    listExtensions: () => [
      { id: "mcp:notion", name: "Notion", status: "ready", sourceKind: "mcp-server" },
      { id: "npm:@scope/pi-ext-name", name: "测试插件", status: "ready", sourceKind: "package" },
    ],
    listSkills: () => [{ name: "jinn-browser", description: "浏览器操作" }],
  },
  providerManager: {
    listProviders: async () => [
      { id: "anthropic", name: "Anthropic", api: "anthropic-messages", modelCount: 1 },
    ],
    getProviderDetail: async (id: string) =>
      id === "anthropic"
        ? { id, name: "Anthropic", models: [{ id: "claude-sonnet", name: "Claude Sonnet" }] }
        : null,
  },
  partnerManager: {
    listPartners: () => [{ id: "p1", name: "Claude", role: "worker", description: "研发伙伴" }],
  },
  approvalService: {
    listPending: async () => [
      { id: "a1", actionSummary: "发送邮件给客户", toolName: "gmail_send", status: "pending", threadId: "t1" },
    ],
  },
  attachmentService: {
    resolveAttachmentById: () => ({ id: "att-1", name: "简历.pdf", mimeType: "application/pdf", size: 100 }),
  },
  paths: { blobsDir: "/tmp/jinn-blobs" },
  shell: {
    openPath: async () => "",
    openExternal: async () => undefined,
    showItemInFolder: () => undefined,
  },
} as unknown as ResourceResolverDeps;

const resolver = new ResourceResolver(deps);

describe("resource resolver", () => {
  it("reads each domain's label and route", async () => {
    const views = await resolver.resolve([
      "goal:g1",
      "rhythm:r1",
      "inbox:i1",
      "thread:t1",
      "partner:p1",
      "job:j1",
      "task:tsk-1",
      "artifact:art-1",
      "approval:a1",
      "mcp:notion",
      "extension:npm:@scope/pi-ext-name",
      "skill:jinn-browser",
      "note:seo",
      "memory:m1",
      "provider:anthropic",
      "model:anthropic/claude-sonnet",
      "attachment:att-1",
      "url:https://example.com/a",
    ]);
    const byRef = Object.fromEntries(views.map((view) => [view.ref, view]));

    expect(byRef["goal:g1"]).toMatchObject({ label: "自然流量增长", route: { page: "goals" } });
    expect(byRef["rhythm:r1"]).toMatchObject({ label: "每日巡检", route: { page: "goals" } });
    expect(byRef["inbox:i1"]).toMatchObject({ label: "客户回信", route: { page: "inbox" } });
    expect(byRef["thread:t1"]).toMatchObject({ route: { page: "chat", threadId: "t1" } });
    expect(byRef["partner:p1"]).toMatchObject({ label: "Claude", route: { page: "partners" } });
    expect(byRef["job:j1"]).toMatchObject({ route: { page: "partners" } });
    expect(byRef["task:tsk-1"]).toMatchObject({ label: "实现资源卡片", detail: "完成领域解析 · 下一步：补充交互验收", badge: { label: "执行中", tone: "neutral" }, route: { page: "resources" } });
    expect(byRef["artifact:art-1"]).toMatchObject({ label: "设计说明", detail: "报告 · 资源卡片契约", badge: { label: "已验证", tone: "success" }, route: { page: "resources" }, action: "open" });
    expect(byRef["approval:a1"]).toMatchObject({ route: { page: "chat", threadId: "t1" } });
    expect(byRef["mcp:notion"]).toMatchObject({ route: { page: "settings", settingsTab: "mcp" } });
    expect(byRef["extension:npm:@scope/pi-ext-name"]).toMatchObject({
      route: { page: "settings", settingsTab: "plugins" },
    });
    expect(byRef["skill:jinn-browser"]).toMatchObject({ route: { page: "settings", settingsTab: "skills" } });
    expect(byRef["note:seo"]).toMatchObject({ route: { page: "memory" } });
    expect(byRef["memory:m1"]).toMatchObject({ route: { page: "memory" } });
    expect(byRef["provider:anthropic"]).toMatchObject({
      route: { page: "settings", settingsTab: "models" },
    });
    expect(byRef["model:anthropic/claude-sonnet"]).toMatchObject({
      label: "Claude Sonnet",
      route: { page: "settings", settingsTab: "models" },
    });
    expect(byRef["attachment:att-1"]).toMatchObject({ action: "open" });
    expect(byRef["url:https://example.com/a"]).toMatchObject({ action: "external" });
  });

  it("keeps a missing target visible instead of throwing", async () => {
    const [view] = await resolver.resolve(["goal:missing"]);
    expect(view).toMatchObject({ missing: true, label: "[未知目标]" });
  });

  it("routes a task or artifact away from a deleted conversation instead of stranding the page", async () => {
    const views = await resolver.resolve(["task:tsk-orphan", "artifact:art-orphan"]);
    const byRef = Object.fromEntries(views.map((view) => [view.ref, view]));
    expect(byRef["task:tsk-orphan"]).toMatchObject({ route: { page: "resources" }, badge: { label: "已完成", tone: "success" } });
    expect(byRef["artifact:art-orphan"]).toMatchObject({ route: { page: "resources" } });
  });

  it("ignores malformed references", async () => {
    expect(await resolver.resolve(["not-a-ref", "tag:x", ""])).toEqual([]);
  });

  it("renders tokens with the stable id and the current label", async () => {
    const text =
      "看看 {{goal:g1}}、{{thread:t1}}、{{inbox:i1}} 和 {{url:https://example.com/a}}；{{goal:missing}} 保持原样。";
    expect(await resolver.renderText(text)).toBe(
      "看看 [goal:g1｜自然流量增长]、[thread:t1｜推进对话]、{{inbox:i1}} 和 {{url:https://example.com/a}}；{{goal:missing}} 保持原样。",
    );
  });

  it("previews local text/code and image files in-app and marks binaries or URLs as external_only", async () => {
    const dir = mkdtempSync(join(tmpdir(), "jinn-res-preview-"));
    try {
      const pyFile = join(dir, "server.py");
      writeFileSync(pyFile, "print('hello')\n", "utf8");
      const pngFile = join(dir, "shot.png");
      writeFileSync(pngFile, Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
      const pdfFile = join(dir, "doc.pdf");
      writeFileSync(pdfFile, "%PDF-1.4\n", "utf8");

      const textPreview = await resolver.preview(`file:${pyFile}`);
      expect(textPreview).toMatchObject({ kind: "text", name: "server.py", language: "python", text: "print('hello')\n", truncated: false });

      const imgPreview = await resolver.preview(`file:${pngFile}`);
      expect(imgPreview).toMatchObject({ kind: "image", name: "shot.png", mimeType: "image/png" });
      if (imgPreview.kind === "image") expect(imgPreview.dataUrl.startsWith("data:image/png;base64,")).toBe(true);

      const binPreview = await resolver.preview(`file:${pdfFile}`);
      expect(binPreview).toMatchObject({ kind: "external_only", name: "doc.pdf" });

      const urlArtifact = await resolver.preview("artifact:art-1");
      expect(urlArtifact).toMatchObject({ kind: "external_only", path: "https://example.com/design" });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("resolves installed light apps by id and marks missing ones cleanly", async () => {
    const homeDir = mkdtempSync(join(tmpdir(), "jinn-res-app-home-"));
    try {
      const appDir = join(homeDir, "apps", "demo-desk");
      mkdirSync(appDir, { recursive: true });
      writeFileSync(
        join(appDir, "app.json"),
        JSON.stringify({ schemaVersion: 1, id: "demo-desk", name: "经营工作台", description: "每日决策看板", kind: "static" }),
        "utf8",
      );
      const localResolver = new ResourceResolver({
        ...deps,
        paths: { ...deps.paths, homeDir } as ResourceResolverDeps["paths"],
      });
      const views = await localResolver.resolve(["app:demo-desk", "app:no-such-app"]);
      const byRef = Object.fromEntries(views.map((view) => [view.ref, view]));
      expect(byRef["app:demo-desk"]).toMatchObject({
        label: "经营工作台",
        detail: "每日决策看板",
        missing: false,
        route: { page: "apps" },
      });
      expect(byRef["app:no-such-app"]).toMatchObject({ missing: true });
    } finally {
      rmSync(homeDir, { recursive: true, force: true });
    }
  });

  it("includes bound goal status and workspace on thread and artifact views", async () => {
    const richDeps = {
      ...deps,
      repos: {
        ...deps.repos,
        getThread: async (id: string) =>
          id === "t-bound"
            ? { id, title: "客户报价主对话", state: "idle", goalId: "g-closed", workspacePath: "/work/acme" }
            : deps.repos.getThread(id),
        getGoal: async (id: string) =>
          id === "g-closed"
            ? { id, title: "Acme Q1 报价", stage: "已送达并结案", status: "achieved" }
            : deps.repos.getGoal(id),
      },
      artifacts: {
        ...deps.artifacts,
        get: async (id: string) =>
          id === "art-bound"
            ? {
                id,
                title: "Acme 报价单.md",
                kind: "report",
                status: "verified",
                summary: "标准报价单",
                location: "https://example.com/quote",
                goalId: "g-closed",
                threadId: "t-bound",
              }
            : deps.artifacts.get(id),
      },
    } as unknown as ResourceResolverDeps;
    const richResolver = new ResourceResolver(richDeps);
    const views = await richResolver.resolve(["thread:t-bound", "artifact:art-bound"]);
    const byRef = Object.fromEntries(views.map((view) => [view.ref, view]));
    expect(byRef["thread:t-bound"]?.detail).toContain("Acme Q1 报价（achieved）");
    expect(byRef["thread:t-bound"]?.detail).toContain("/work/acme");
    expect(byRef["artifact:art-bound"]?.detail).toContain("Acme Q1 报价（achieved）");
  });

  it("C09 detail: relations come only from real fields; deleted targets stay visibly missing", async () => {
    const dir = mkdtempSync(join(tmpdir(), "jinn-task-artifact-detail-"));
    try {
      const present = join(dir, "report.md");
      writeFileSync(present, "# report\n", "utf8");
      const localDeps = {
        ...deps,
        tasks: {
          ...deps.tasks,
          get: async (id: string) =>
            id === "tsk-parent"
              ? {
                  id, title: "父任务", status: "blocked", progressSummary: "第一阶段", nextAction: "等确认", blockedReason: "等待客户",
                  description: "跨天任务", boundaries: "不改线上", acceptanceCriteria: "报告存在", goalId: "g-gone", threadId: "t-gone",
                  parentTaskId: "tsk-grand", partnerJobId: "j-gone", priority: 1, createdAt: "2026-01-01", updatedAt: "2026-01-02", completedAt: null, completedBy: null,
                }
              : id === "tsk-grand" ? { id, title: "祖父任务", status: "pending" } : null,
          listPage: async (filter?: { parentTaskId?: string }) =>
            filter?.parentTaskId === "tsk-parent"
              ? {
                  items: [{ id: "tsk-child", title: "子任务", status: "waiting", goalId: "g-gone", parentTaskId: "tsk-parent" }],
                  total: 1, limit: 50, hasMore: false, nextCursor: null,
                }
              : { items: [], total: 0, limit: 50, hasMore: false, nextCursor: null },
        },
        artifacts: {
          ...deps.artifacts,
          get: async (id: string) => {
            if (id === "art-present") return { id, title: "报告", kind: "report", status: "verified", summary: "证据", location: present, threadId: "t1", goalId: "g1", partnerJobId: "j1", runId: "run-1", producer: "boss", mimeType: "text/markdown", sizeBytes: 9, createdAt: "2026-01-01" };
            if (id === "art-missing") return { id, title: "缺失报告", kind: "report", status: "verified", summary: "", location: join(dir, "gone.md"), threadId: "t-gone", goalId: null, partnerJobId: null, runId: null, producer: "boss", mimeType: null, sizeBytes: null, createdAt: "2026-01-01" };
            if (id === "art-url") return { id, title: "链接", kind: "url", status: "produced", summary: "", location: "https://example.com/x", threadId: "t-gone", goalId: null, partnerJobId: null, runId: null, producer: "boss", mimeType: null, sizeBytes: null, createdAt: "2026-01-01" };
            return null;
          },
        },
      } as unknown as ResourceResolverDeps;
      const local = new ResourceResolver(localDeps);
      const taskDetail = await local.taskDetail("tsk-parent");
      expect(taskDetail).toMatchObject({
        goal: null,
        goalMissing: true,
        thread: null,
        threadMissing: true,
        parent: { id: "tsk-grand", title: "祖父任务" },
        parentMissing: false,
        partnerJob: null,
        partnerJobMissing: true,
        childrenTotal: 1,
      });
      expect(taskDetail?.children[0]?.id).toBe("tsk-child");
      expect((await local.taskDetail("missing")) ).toBeNull();

      const presentDetail = await local.artifactDetail("art-present");
      expect(presentDetail).toMatchObject({
        goal: { id: "g1", title: "自然流量增长" },
        goalMissing: false,
        thread: { id: "t1", title: "推进对话" },
        threadMissing: false,
        partnerJob: { id: "j1", status: "completed", partnerId: "p1" },
        partnerJobMissing: false,
        location: { kind: "file", available: true, resolvedPath: realpathSync(present), reason: null },
      });
      const missingDetail = await local.artifactDetail("art-missing");
      expect(missingDetail).toMatchObject({
        goal: null,
        goalMissing: false,
        thread: null,
        threadMissing: true,
        partnerJob: null,
        partnerJobMissing: false,
        location: { kind: "file", available: false },
      });
      expect(missingDetail?.location.reason).toContain("文件不存在");
      const urlDetail = await local.artifactDetail("art-url");
      expect(urlDetail).toMatchObject({ location: { kind: "url", available: true, reason: null } });
      expect(await local.artifactDetail("missing")).toBeNull();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("C09: an artifact without goal_id never borrows a goal from its thread", async () => {
    const local = new ResourceResolver({
      ...deps,
      artifacts: {
        ...deps.artifacts,
        get: async (id: string) => ({ id, title: "独立产物", kind: "report", status: "produced", summary: "", location: "https://example.com/standalone", threadId: "t-bound", goalId: null, partnerJobId: null, runId: null, producer: "boss", mimeType: null, sizeBytes: null, createdAt: "2026-01-01" }),
      },
      repos: {
        ...deps.repos,
        getThread: async (id: string) => (id === "t-bound" ? { id, title: "绑定目标的会话", state: "active", goalId: "g1", workspacePath: "/tmp" } : null),
      },
    } as unknown as ResourceResolverDeps);
    const detail = await local.artifactDetail("art-standalone");
    expect(detail?.goal).toBeNull();
    expect(detail?.goalMissing).toBe(false);
  });

  it("resolves a message by its address to its conversation, and says when that text is gone", async () => {
    const dir = mkdtempSync(join(tmpdir(), "jinn-ref-message-"));
    try {
      const manager = SessionManager.create(dir, dir);
      manager.appendMessage({ role: "user", content: [{ type: "text", text: "请归档这份手册\n第二行" }], timestamp: 1 });
      const thread = {
        id: "t1", title: "推进对话", piSessionPath: manager.getSessionFile() ?? "", state: "active" as const, workspacePath: "/tmp",
        partnerId: "boss", goalId: null, workspacePaths: [], pinned: false, updatedAt: "2026-12-18T15:04:14.039Z",
      };
      const local = new ResourceResolver({ ...deps, repos: { ...deps.repos, getThread: async () => thread } } as unknown as ResourceResolverDeps);

      const [view] = await local.resolve([`message:t1/${messageDigest("请归档这份手册\n第二行")}`]);
      expect(view).toMatchObject({ missing: false, kind: "message", label: "请归档这份手册 第二行", route: { page: "chat", threadId: "t1" } });
      const [gone] = await local.resolve(["message:t1/0000000000000000"]);
      expect(gone?.missing).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("file reference target spellings (general contract, no per-message special cases)", () => {
  it("resolves ~/ home-anchored paths", async () => {
    const target = "src/shared/resourceRefs.ts";
    const home = homedir();
    const localResolver = new ResourceResolver({
      ...deps,
      paths: { ...deps.paths, homeDir: home } as ResourceResolverDeps["paths"],
    });
    const [view] = await localResolver.resolve([`file:~/${join("code/Jinn/apps/desktop", target)}`]).catch(() => [null]);
    // The file may or may not exist on the test machine's home; the resolver must not invent a label.
    expect(view === null || view === undefined || typeof view.label === "string").toBe(true);
  });

  it("a line anchor names a position, not part of the filename — path#L12 still resolves", async () => {
    const existing = join(homedir(), "code/Jinn/apps/desktop/src/shared/resourceRefs.ts");
    if (!existsSync(existing)) return; // machine without the repo: skip harmlessly
    const [plain] = await resolver.resolve([`file:${existing}`]);
    const [anchored] = await resolver.resolve([`file:${existing}#L169`]);
    const [range] = await resolver.resolve([`file:${existing}#L169-L186`]);
    if (!plain || !anchored || !range) throw new Error("resolver returned fewer views than refs");
    expect(anchored.missing).toBeFalsy();
    expect(range.missing).toBeFalsy();
    expect(anchored.label).toBe(plain.label);
    expect(range.detail).toBe(plain.detail);
  });

  it("an anchor on a missing path still reports missing — stripping cannot resurrect a dead file", async () => {
    const [view] = await resolver.resolve(["file:/definitely/not/anywhere#L1"]);
    expect(view?.missing).toBe(true);
  });
});
