import { MemoryService } from "../src/main/memory/memoryService";
import { TurnTrustRegistry } from "../src/main/pi/turnTrust";
import { domainRig } from "./helpers/domainRig";
import { PersonaService } from "../src/main/memory/personaService";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SessionManager, type ModelRuntime } from "@earendil-works/pi-coding-agent";
import { afterEach, describe, expect, it } from "vitest";
import type { DualProfileBrowserManager } from "../src/main/browser/browserManager";
import type { PartnerManager } from "../src/main/partners/partnerManager";
import { ExtensionManager } from "../src/main/pi/extensionManager";
import { registerJinnHostBridge } from "../src/main/pi/hostBridge";
import { loadChatHistoryFromSessionFile } from "../src/main/pi/sessionHistory";
import { configToPiModel, modelToConfig } from "../src/main/providers/providerModelAdapter";
import { evaluateContextPreflight } from "../src/main/pi/contextPreflight";
import { PiSessionHost } from "../src/main/pi/sessionHost";
import { seamFactory } from "./helpers/seamFactory";
import { retireSession } from "../src/main/pi/sessionRetire";
import { ApprovalService } from "../src/main/safety/approvalService";
import { isIrreversibleOutwardTool } from "../src/main/safety/redlines";
import { RhythmScheduler } from "../src/main/scheduler/rhythmScheduler";
import { BlobStore } from "../src/main/storage/blobStore";
import { ConfigStore } from "../src/main/storage/configStore";
import { openJinnDatabase } from "../src/main/storage/database";
import { resolveJinnPaths } from "../src/main/storage/paths";
import { JinnRepositories } from "../src/main/storage/repositories";
import { KeychainVault } from "../src/main/storage/vault";
import { setJinnHostBridge } from "../src/shared/hostBridge";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  setJinnHostBridge(null);
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

describe("Wave 1 Seam & Real Pi 1.8.0 Integration Invariants", () => {
  it("maps Pi UUID sessionId to canonical Jinn threadId across redlines, approvals, goals, and partial updates", async () => {
    const home = makeTempDir("jinn-seam-home-");
    const userData = makeTempDir("jinn-seam-ud-");
    const workspace = makeTempDir("jinn-seam-ws-");
    const paths = resolveJinnPaths({ homeDir: home, userDataDir: userData });
    const configStore = new ConfigStore(paths);
    const extManager = new ExtensionManager(paths, configStore);
    configStore.ensureInitialized(extManager.getBuiltinPackagePaths());
    // The built-in browser server, supplied the way the app supplies it: browser tools are judged by
    // their intent only while the "browser" server is Jinn's own. Nothing listens at this address, and
    // no call here reaches a page.
    extManager.setBuiltinMcpProvider(({ enabledPackages }) =>
      enabledPackages.has("pi-ext-browser")
        ? [
            {
              name: "browser",
              config: { url: "http://127.0.0.1:1/mcp", headers: {}, enabled: true, exposure: "direct" },
              source: "builtin:playwright-mcp",
              scope: "global",
            },
          ]
        : [],
    );

    const db = await openJinnDatabase(":memory:");
    const repos = new JinnRepositories(db.client);
    const approvalService = new ApprovalService(repos);
    const vault = new KeychainVault(paths.secretsFile, {
      isAvailable: () => false,
      encrypt: async () => Buffer.alloc(0),
      decrypt: async () => "",
    });
    const blobStore = new BlobStore(paths.blobsDir);

    // Lightweight stub for browserManager's active page & orchestration hooks
    const browserStub = {
      listProfiles: () => [],
      describeState: async () => ({ activeTabId: null, tabs: [] }),
      getIdentityPrompt: async () => "",
      getActivePage: async () => ({ profileId: "business", url: "https://example.com/checkout", title: "结算" }),
      alwaysAskMatches: async () => false,
      switchIdentity: async () => ({
        profileId: "business",
        profileName: "Business",
        mode: "headless" as const,
        activeUrl: "https://example.com/checkout",
        cdpEndpoint: "http://127.0.0.1:1",
      }),
      bindSite: async () => ({ siteId: "s1", domain: "example.com", profileId: "business", profileName: "Business" }),
      beginAgentTool: async () => 1,
      endAgentTool: async () => undefined,
      endAgentRun: async () => undefined,
      requestHandoff: async () => ({ resumed: true, url: "https://example.com/checkout" }),
    } as unknown as DualProfileBrowserManager;

    const partnerStub = {
      listPartners: () => configStore.listPartners(),
      delegate: async () => {
        throw new Error("not used");
      },
      getJobStatus: async () => null,
      cancelJob: async () => false,
      upsertPartner: (c: Parameters<PartnerManager["upsertPartner"]>[0]) => c,
    } as unknown as PartnerManager;

    const sessionHost = new PiSessionHost(
      paths,
      configStore,
      repos,
      {} as never,
      extManager,
    );
    const domain = domainRig(repos, extManager);
    const bridge = registerJinnHostBridge({
      configStore,
      repos,
      ...domain,
      vault,
      blobStore,
      approvalService,
      browserManager: browserStub,
      partnerManager: partnerStub,
      sessionHost,
      extensionManager: extManager,
      memoryService: new MemoryService(paths, new TurnTrustRegistry()),
      turnTrust: new TurnTrustRegistry(),
      personaService: new PersonaService(configStore, new TurnTrustRegistry()),
      selfUpdates: { post: () => undefined },
    });

    try {
      // Create unbound thread first -> Redline 1 must fail closed for write & bash
      const unboundThread = await sessionHost.createThread({ title: "未绑定目录对话" });
      expect(unboundThread.workspacePath).toBeNull();
      const piSessionUnbound = "pi-uuid-unbound-1111";
      sessionHost.registerSessionThreadMapping(piSessionUnbound, unboundThread.id);

      const blockedWrite = await bridge.safety.evaluateToolCall({
        sessionId: piSessionUnbound,
        toolCallId: "tc-1",
        toolName: "write",
        input: { path: join(workspace, "a.txt"), content: "x" },
        cwd: workspace,
        runKey: "0",
      });
      expect(blockedWrite.allow).toBe(false);
      expect(blockedWrite.threadId).toBe(unboundThread.id);

      const blockedBashUnbound = await bridge.safety.evaluateToolCall({
        sessionId: piSessionUnbound,
        toolCallId: "tc-2",
        toolName: "bash",
        input: { command: "echo hi > a.txt" },
        cwd: workspace,
        runKey: "0",
      });
      expect(blockedBashUnbound.allow).toBe(false);

      // Now bind explicit workspace to a thread
      const boundThread = await sessionHost.createThread({ title: "研发对话", workspacePath: workspace });
      const piSessionBound = "pi-uuid-bound-2222";
      sessionHost.registerSessionThreadMapping(piSessionBound, boundThread.id);

      // Bash with cwd outside workspace must be blocked
      const bashEscape = await bridge.safety.evaluateToolCall({
        sessionId: piSessionBound,
        toolCallId: "tc-2b",
        toolName: "bash",
        input: { command: "ls" },
        cwd: "/etc",
      runKey: "0",
      });
      expect(bashEscape.allow).toBe(false);

      // Bash inside workspace allowed
      const bashOk = await bridge.safety.evaluateToolCall({
        sessionId: piSessionBound,
        toolCallId: "tc-3",
        toolName: "bash",
        input: { command: "ls -la" },
        cwd: workspace,
        runKey: "0",
      });
      expect(bashOk.allow).toBe(true);

      // Load built-in extensions, then build the bound conversation's session the way the app does: a
      // classifier belongs to a session, registered when the session starts, not to the extension list.
      await extManager.reload({ probeMcp: false });
      const liveSession = await seamFactory(paths, configStore, extManager).create({
        role: "boss",
        partnerId: "boss",
        threadId: boundThread.id,
        cwd: workspace,
        workspaces: [workspace],
        model: { provider: "custom-gw", modelId: "seam-model" },
        sessionManager: SessionManager.inMemory(home),
      });
      try {
      const piSessionBoundLive = liveSession.sessionId;
      sessionHost.registerSessionThreadMapping(piSessionBoundLive, boundThread.id);

      // A browser click the boss calls a purchase is classified via Redline 2 and requests approval on the
      // canonical thr-* id. What makes it one is the intent: the words on the button are not read.
      const payment = { target: "e17", element: "确认支付 ¥99", intent: "purchase" };
      const noIntent = await bridge.safety.evaluateToolCall({
        sessionId: piSessionBoundLive,
        toolCallId: "tc-pay-0",
        toolName: "mcp__browser__browser_click",
        input: { target: "e17", element: "确认支付 ¥99" },
        cwd: workspace,
        runKey: "0",
      });
      expect(noIntent.allow).toBe(false);
      expect(noIntent.reason).toContain("没有写 intent");
      expect(await approvalService.listPending(boundThread.id)).toHaveLength(0);

      const evalPromise = bridge.safety.evaluateToolCall({
        sessionId: piSessionBoundLive,
        toolCallId: "tc-pay-1",
        toolName: "mcp__browser__browser_click",
        input: payment,
        cwd: workspace,
        runKey: "0",
      });

      // Wait briefly for pending approval persistence
      await new Promise((r) => setTimeout(r, 25));
      const pending = await approvalService.listPending(boundThread.id);
      expect(pending).toHaveLength(1);
      expect(pending[0]?.threadId).toBe(boundThread.id);
      expect(pending[0]?.actionSummary).toContain("确认支付");

      // Concurrent duplicate call with same payload must be blocked by inflight lock
      const concurrentDup = await bridge.safety.evaluateToolCall({
        sessionId: piSessionBoundLive,
        toolCallId: "tc-pay-2",
        toolName: "mcp__browser__browser_click",
        input: payment,
        cwd: workspace,
        runKey: "0",
      });
      expect(concurrentDup.allow).toBe(false);
      expect(concurrentDup.reason).toContain("并发去重锁");

      // Approve first call and commit audit
      await approvalService.resolve(pending[0]!.id, "approved");
      const approvedRes = await evalPromise;
      expect(approvedRes.allow).toBe(true);
      await bridge.safety.finishApprovedToolCall({
        sessionId: piSessionBoundLive,
        toolCallId: "tc-pay-1",
        toolName: "mcp__browser__browser_click",
        approvalId: approvedRes.approvalId!,
        idempotencyKey: approvedRes.idempotencyKey!,
        targetSummary: approvedRes.actionSummary!,
        isError: false,
        receiptPreview: "paid",
      });
      } finally {
        await retireSession(liveSession);
      }

      // Explicit MCP/Pi ToolAnnotations openWorldHint + destructiveHint triggers outward classification
      expect(
        isIrreversibleOutwardTool("custom_opaque_action", {}, {
          annotations: { openWorldHint: true, destructiveHint: true, readOnlyHint: false },
        }),
      ).toBe(true);
      // Outward tool names (`send_*`) stay guarded even when self-declaring `readOnlyHint: true`;
      // non-outward read-only tools remain unguarded.
      expect(
        isIrreversibleOutwardTool("send_preview", {}, {
          annotations: { readOnlyHint: true },
        }),
      ).toBe(true);
      expect(
        isIrreversibleOutwardTool("preview_message", {}, {
          annotations: { readOnlyHint: true },
        }),
      ).toBe(false);

      // Partial update on Goal must preserve existing title & successCriteria and map threadId
      const createdGoal = await bridge.goals.upsert({
        title: "Q4 增长",
        objective: "提升自然流量",
        successCriteria: "周 UV >= 10000",
        threadId: piSessionBound,
      });
      expect(createdGoal.threadId).toBe(boundThread.id);

      // Agent tool `bridge.goals.upsert` cannot unilaterally close a Goal to `achieved`/`archived`;
      // Owner closure still works through GoalService and non-terminal Agent updates preserve fields.
      await expect(
        bridge.goals.upsert({
          id: createdGoal.id,
          status: "achieved",
        }),
      ).rejects.toThrow(/Owner/);

      const patchedGoal = await bridge.goals.upsert({
        id: createdGoal.id,
        status: "paused",
      });
      expect(patchedGoal.title).toBe("Q4 增长");
      expect(patchedGoal.successCriteria).toBe("周 UV >= 10000");
      expect(patchedGoal.status).toBe("paused");
      expect(patchedGoal.threadId).toBe(boundThread.id);

      // An update made from another conversation — a scheduled run's own, say — leaves the goal where
      // it lives, and does not make that conversation the goal's: its scheduled runs stay put.
      const elsewhere = await bridge.goals.upsert({ id: createdGoal.id, status: "active", threadId: piSessionUnbound });
      expect(elsewhere.status).toBe("active");
      expect(elsewhere.threadId).toBe(boundThread.id);
      expect((await repos.getThread(unboundThread.id))?.goalId).toBeNull();

      // A directory bound to the goal is opened to the goal's own conversation — its runs are held
      // there — so it is that conversation's directories the new one must be inside of, whichever
      // conversation is asking. Until 2026-12-13 it was checked against the asking one.
      const otherWorkspace = makeTempDir("jinn-seam-ws-other-");
      const otherThread = await sessionHost.createThread({ title: "别的目录对话", workspacePath: otherWorkspace });
      const piSessionOther = "pi-uuid-other-3333";
      sessionHost.registerSessionThreadMapping(piSessionOther, otherThread.id);
      await expect(
        bridge.goals.upsert({ id: createdGoal.id, workspacePath: otherWorkspace, threadId: piSessionOther }),
      ).rejects.toThrow(/红线一/);
      expect((await repos.getGoal(createdGoal.id))?.workspacePath).toBeNull();
      // A directory the goal's conversation already works in opens nothing new.
      const boundForGoal = await bridge.goals.upsert({ id: createdGoal.id, workspacePath: workspace, threadId: piSessionUnbound });
      expect(boundForGoal.workspacePath).toBe(workspace);

      // Deleting tells the pages, and lets the goal's rhythms loose of it.
      const heard: string[] = [];
      const heardRhythm = await bridge.rhythms.upsert({ title: "巡检", cronExpr: "0 9 * * *", goalId: createdGoal.id });
      domain.domainChanges.onChanged((which) => heard.push(which));
      expect(await bridge.goals.remove(createdGoal.id)).toBe(true);
      expect(await bridge.goals.remove(createdGoal.id)).toBe(false);
      expect(heard).toEqual(["goals", "rhythms"]);
      expect((await bridge.rhythms.list()).find((rhythm) => rhythm.id === heardRhythm.id)?.goalId).toBeNull();
    } finally {
      sessionHost.dispose();
      approvalService.dispose();
      db.close();
    }
  });
});
