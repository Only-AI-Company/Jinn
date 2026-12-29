import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import type { ExtensionAPI, ToolDefinition } from "@earendil-works/pi-coding-agent";
import { afterEach, describe, expect, it, vi } from "vitest";
import { expectLog } from "./helpers/strictLogs";
import hindsightExtension from "../../../packages/pi-ext-hindsight/src/index";
import { setJinnHostBridge, getJinnHostBridge, type JinnHostBridge } from "../../../packages/host-sdk/src/index";
import { MemoryService } from "../src/main/memory/memoryService";
import { MemorySearchIndex } from "../src/main/memory/memorySearchIndex";
import { PartnerManager } from "../src/main/partners/partnerManager";
import { TurnTrustRegistry } from "../src/main/pi/turnTrust";
import {
  clearConversationPermissionPresets,
  permissionPolicyFilePath,
  setConversationPermissionPreset,
  updatePermissionPolicy,
} from "../src/main/safety/permissionPolicy";
import { ConfigStore } from "../src/main/storage/configStore";
import { openJinnDatabase } from "../src/main/storage/database";
import { resolveJinnPaths } from "../src/main/storage/paths";
import { JinnRepositories } from "../src/main/storage/repositories";
import {
  createPersonalSkill,
  restoreTrashedSkill,
  skillFilePolicy,
  trashPersonalSkill,
} from "../src/main/storage/skillFiles";

const cleanupDirs: string[] = [];

function tempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  cleanupDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (cleanupDirs.length > 0) {
    const dir = cleanupDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

describe("Phase 1 P1 backend hardening regressions", () => {
  it("PartnerManager.delegate honors per-thread effectivePermissionPolicy, redacts failure summaries, and avoids double finishPartnerJob on shutdown", async () => {
    const root = tempDir("jinn-p1-partner-");
    const paths = resolveJinnPaths({ homeDir: join(root, "home"), userDataDir: join(root, "ud") });
    const externalDir = join(root, "external-repo");
    mkdirSync(externalDir, { recursive: true });
    const configStore = new ConfigStore(paths);
    configStore.ensureInitialized([]);
    const db = await openJinnDatabase(":memory:");

    const policyPath = permissionPolicyFilePath(paths.homeDir);
    updatePermissionPolicy(policyPath, { fileWriteAccess: { mode: "directories", roots: [] } });

    try {
      const repos = new JinnRepositories(db.client);
      const now = "2026-12-20T00:00:00.000Z";
      await repos.upsertThread({
        id: "thr-preset",
        title: "独立预设对话",
        partnerId: "boss",
        goalId: null,
        workspacePath: null,
        workspacePaths: [],
        piSessionPath: join(paths.sessionsDir, "thr-preset.jsonl"),
        state: "idle",
        pinned: false,
        updatedAt: now,
      });
      // Grant conversation-level "full" preset even though global policy has no roots.
      setConversationPermissionPreset(policyPath, "thr-preset", "full");

      configStore.upsertPartner({
        id: "mock-worker",
        name: "模拟伙伴",
        role: "worker",
        runtime: "cli",
        description: "test worker",
        enabled: true,
      });

      let runCount = 0;
      let finishCalls = 0;
      const origFinish = repos.finishPartnerJob.bind(repos);
      repos.finishPartnerJob = (async (...args) => {
        finishCalls += 1;
        return origFinish(...args);
      }) as typeof repos.finishPartnerJob;

      const manager = new PartnerManager(
        paths,
        configStore,
        repos,
        { sessionFactory: {} as never },
        undefined,
        "2.0.0",
        async (text) => text.replace(/sk-secret-[a-z0-9]+/gi, "[REDACTED]"),
      );

      let releaseHung!: () => void;
      manager.registerRuntime({
        id: "cli",
        name: "Mock CLI",
        description: "mock",
        probeGlobal: async () => ({ available: true, detail: "ok" }),
        checkPartnerHealth: async () => ({ ok: true, detail: "ok" }),
        run: async (_job, _partner, _persona, _ctx, onCancel) => {
          runCount += 1;
          if (runCount === 1) {
            throw new Error("upstream failed with api_key=sk-secret-abc123xyz");
          }
          // Second run: hangs until cancelled, then resolves cleanly after a short delay.
          return new Promise((resolve) => {
            releaseHung = () => resolve({ status: "cancelled", summary: "late resolve", externalSessionId: null });
            onCancel(() => {
              setTimeout(() => releaseHung(), 20);
            });
          });
        },
      });

      // 1. Delegate into externalDir succeeds because thread preset is "full" (effectivePermissionPolicy).
      // The failure log itself must carry the redacted text, never the raw secret.
      expectLog("failed before completion: upstream failed with api_key=[REDACTED]");
      const job1 = await manager.delegate({
        parentThreadId: "thr-preset",
        partnerId: "mock-worker",
        prompt: "run 1",
        cwd: externalDir,
      });
      const settled1 = await manager.waitJob(job1.id);
      expect(settled1?.status).toBe("failed");
      expect(settled1?.resultSummary).not.toContain("sk-secret-abc123xyz");
      expect(settled1?.resultSummary).toContain("[REDACTED]");

      // 2. Shutdown gracefully: cooperates with executeJob and calls finishPartnerJob exactly once for job2.
      finishCalls = 0;
      const job2 = await manager.delegate({
        parentThreadId: "thr-preset",
        partnerId: "mock-worker",
        prompt: "run 2",
        cwd: externalDir,
      });
      await new Promise((r) => setTimeout(r, 20));
      await manager.shutdownGracefully(1_000);
      expect(finishCalls).toBe(1);
      const settled2 = await repos.getPartnerJob(job2.id);
      expect(settled2?.status).toBe("cancelled");
      expect(settled2?.resultSummary).toContain("应用关闭");
    } finally {
      clearConversationPermissionPresets(policyPath);
      db.close();
    }
  });

  it("hindsight_mental_models enforces authoritative scope on both list and refresh", async () => {
    const tools = new Map<string, ToolDefinition>();
    const refreshedIds: string[] = [];
    const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
      if (url.includes("/mental-models?")) {
        return new Response(
          JSON.stringify({
            items: [
              { id: "mm-global", name: "Global", content: "global summary", tags: ["global"] },
              { id: "mm-goal-a", name: "Goal A", content: "goal a summary", tags: ["goal:a"] },
              { id: "mm-goal-b", name: "Goal B", content: "goal b secret", tags: ["goal:b"] },
              { id: "mm-untagged", name: "Untagged", content: "legacy untagged" },
            ],
            total: 4,
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      if (url.includes("/refresh") && init?.method === "POST") {
        const match = /\/mental-models\/([^/]+)\/refresh/.exec(url);
        if (match?.[1]) refreshedIds.push(decodeURIComponent(match[1]));
        return new Response(JSON.stringify({ success: true }), { status: 200 });
      }
      return new Response("{}", { status: 200 });
    });

    const originalFetch = globalThis.fetch;
    globalThis.fetch = fetchMock as unknown as typeof fetch;

    const fakeBridge = {
      protocolVersion: 1,
      resolveThreadId: (id: string) => id,
      cursors: {
        get: async (_ext: string, key: string) => {
          if (key === "config:enabled") return { cursorValue: "true" };
          if (key === "config:baseUrl") return { cursorValue: "http://127.0.0.1:8888" };
          if (key === "config:bankId") return { cursorValue: "jinn-test" };
          return null;
        },
        set: async () => ({ cursorValue: "" }),
      },
      memory: {
        resolveSessionScope: async () => ({ goalId: "a", projectRoot: null }),
        setOrdinaryLearningDelegated: async () => undefined,
        onMemoryChanged: () => () => undefined,
      },
      lifecycle: { register: () => undefined, control: async () => ({ ok: true, message: "" }) },
      ui: { registerExtensionConfig: () => undefined, unregisterExtensionConfig: () => undefined },
      secrets: { get: async () => null, set: async () => undefined, listNames: async () => [], delete: async () => false },
      goals: {},
      safety: {},
    } as unknown as JinnHostBridge;

    const prevBridge = getJinnHostBridge();
    setJinnHostBridge(fakeBridge, () => ({
      extensionId: "pi-ext-hindsight",
      facets: ["cursors", "memory", "lifecycle", "ui", "secrets", "goals", "safety"],
    }));

    try {
      const fakePi = {
        registerTool: (tool: ToolDefinition) => tools.set(tool.name, tool),
        on: () => () => undefined,
      } as unknown as ExtensionAPI;
      await hindsightExtension(fakePi);

      const mmTool = tools.get("hindsight_mental_models");
      expect(mmTool).toBeDefined();
      const ctx = { sessionManager: { getSessionId: () => "ses-goal-a", getSessionFile: () => undefined } } as never;

      // 1. list only returns models in current scope (global + goal:a), never goal:b or untagged.
      const listed = await mmTool!.execute("c1", { action: "list" }, undefined, undefined, ctx);
      const visibleIds = ((listed.details as { models: Array<{ id: string }> }).models ?? []).map((m) => m.id);
      expect(visibleIds).toEqual(["mm-global", "mm-goal-a"]);

      // 2. refresh on out-of-scope model (goal:b) or untagged model is refused without calling POST /refresh.
      const deniedB = await mmTool!.execute("c2", { action: "refresh", id: "mm-goal-b" }, undefined, undefined, ctx);
      expect((deniedB.details as { ok: boolean }).ok).toBe(false);
      expect(refreshedIds).toEqual([]);

      const deniedUntagged = await mmTool!.execute("c3", { action: "refresh", id: "mm-untagged" }, undefined, undefined, ctx);
      expect((deniedUntagged.details as { ok: boolean }).ok).toBe(false);
      expect(refreshedIds).toEqual([]);

      // 3. refresh on in-scope model (goal:a) succeeds.
      const allowedA = await mmTool!.execute("c4", { action: "refresh", id: "mm-goal-a" }, undefined, undefined, ctx);
      expect((allowedA.details as { ok: boolean }).ok).toBe(true);
      expect(refreshedIds).toEqual(["mm-goal-a"]);
    } finally {
      globalThis.fetch = originalFetch;
      setJinnHostBridge(prevBridge);
    }
  });

  it("MemoryService serializes saveHuman and restore with record writes", async () => {
    const dir = tempDir("jinn-p1-mem-serial-");
    const paths = { mainMemoryFile: join(dir, "MEMORY.md"), memoryDir: join(dir, "memory") };
    const trust = new TurnTrustRegistry();
    const service = new MemoryService(paths, trust);

    trust.begin("s1", "user", "记住", false);
    const p1 = service.record({ sessionId: "s1", threadId: "t1", kind: "rule", content: "规则甲" });
    const p2 = service.saveHuman("# 手写区\n保留备注\n", "并发手改");
    const p3 = service.record({ sessionId: "s1", threadId: "t1", kind: "rule", content: "规则乙" });
    await Promise.all([p1, p2, p3]);

    const view = service.view();
    expect(view.content).toContain("保留备注");
    expect(view.content).toContain("规则乙");
    expect(view.versions.length).toBeGreaterThanOrEqual(4);

    // Restore is also async/serialized and recovers cleanly even when entries.json is corrupted.
    const targetVersion = view.versions[1]!.versionId;
    writeFileSync(join(paths.memoryDir, "entries.json"), "{ corrupted");
    await expect(service.saveHuman("# 损坏时拒绝", "should fail")).rejects.toThrow(/读不出来/);
    const restored = await service.restore(targetVersion, "从损坏恢复");
    expect(restored).not.toBeNull();
    await expect(service.record({ sessionId: "s1", threadId: "t1", kind: "fact", content: "恢复后新事实" })).resolves.toMatchObject({
      mode: "applied",
    });
  });

  it("restoreTrashedSkill preserves skill names ending in -<digits> and handles same-millisecond trash collisions", () => {
    const home = tempDir("jinn-p1-skill-slug-");
    const policy = skillFilePolicy(home, join(home, "skills"));

    for (const slug of ["gpt-4", "phase-2", "seo-2026", "2026-plan"]) {
      const created = createPersonalSkill(policy, slug, `# ${slug}\n\nbody\n`);
      const trashed = trashPersonalSkill(policy, created);
      expect(trashed.trashed).toBe(true);
      const restored = restoreTrashedSkill(policy, trashed.trashPath!);
      expect(basename(dirname(restored))).toBe(slug);
      expect(existsSync(restored)).toBe(true);
    }

    // Verify .dup2 collision prefix is stripped cleanly without truncating -4 suffix.
    const dupTrash = join(policy.trashDir, "2026-12-20T12-34-56-789Z.dup2-gpt-4");
    mkdirSync(dupTrash, { recursive: true });
    writeFileSync(join(dupTrash, "SKILL.md"), "---\nname: gpt-4\ndescription: dup\n---\n");
    rmSync(join(policy.skillsDir, "gpt-4"), { recursive: true, force: true });
    const restoredDup = restoreTrashedSkill(policy, dupTrash);
    expect(basename(dirname(restoredDup))).toBe("gpt-4");
  });

  it("MemorySearchIndex.syncNow() settles cleanly without throwing CLIENT_CLOSED when closed mid-sync", async () => {
    const dir = tempDir("jinn-p1-search-close-");
    const index = new MemorySearchIndex({
      databaseFile: join(dir, "memory-index.sqlite"),
      mainMemoryFile: join(dir, "MEMORY.md"),
      memoryDir: join(dir, "memory"),
      skillsDir: join(dir, "skills"),
    });
    const pending = index.syncNow();
    index.close();
    await expect(pending).resolves.toMatchObject({ indexed: expect.any(Number) });
    await expect(index.syncNow()).resolves.toEqual({ indexed: 0, skipped: 0, removed: 0 });
  });
});
