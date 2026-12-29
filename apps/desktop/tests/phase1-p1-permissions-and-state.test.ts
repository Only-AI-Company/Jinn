import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ExtensionAPI, ToolDefinition } from "@earendil-works/pi-coding-agent";
import { afterEach, describe, expect, it } from "vitest";
import browserExtension from "../../../packages/pi-ext-browser/src/index";
import { describeApproval } from "../src/shared/approvalSubject";
import { requestBrowserScope } from "../src/main/browser/browserScope";
import { ExtensionManager } from "../src/main/pi/extensionManager";
import { createSessionToolPolicy } from "../src/main/pi/toolPolicy";
import { ConfigStore } from "../src/main/storage/configStore";
import { resolveJinnPaths } from "../src/main/storage/paths";
import { bootLiveHost, type LiveHostRig } from "./helpers/liveHost";

const cleanupDirs: string[] = [];
let rig: LiveHostRig | null = null;

function tempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  cleanupDirs.push(dir);
  return dir;
}

afterEach(async () => {
  if (rig) {
    await rig.close();
    rig = null;
  }
  while (cleanupDirs.length > 0) {
    const dir = cleanupDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

describe("Phase 1 P1 permissions, state retention & tool metadata", () => {
  it("browserScope does not silently grant upload unless explicitly requested and shown on the approval card", async () => {
    const grants: Array<{ sites: readonly string[]; categories: readonly string[] }> = [];
    const cardPayloads: string[] = [];
    const host = {
      approvalService: {
        hasGrant: () => false,
        requestApproval: async (req: { readonly payloadJson: string }) => {
          cardPayloads.push(req.payloadJson);
          return { approvalId: "apr-1", status: "approved" as const, note: null };
        },
      },
      threadIdOf: (id: string) => id,
      profileIdOf: async () => "profile-1",
      partnerIdOf: () => undefined,
      partnerOfThread: async () => undefined,
      scopeIdOf: () => "task:task-1",
      runIdOf: () => "run:run-1",
      mandates: {
        has: () => false,
        grant: (input: { readonly sites: readonly string[]; readonly categories: readonly string[] }) => {
          grants.push({ sites: input.sites, categories: input.categories });
        },
      },
    };

    // 1. Without upload: true, neither the card nor the persisted mandate includes upload.
    const withoutUpload = await requestBrowserScope(host, "sess-1", {
      sites: ["notion.so"],
      categories: ["send"],
      reason: "自动发消息",
      duration: "task",
    });
    expect(withoutUpload.granted).toEqual(["send"]);
    expect(withoutUpload.uploadGranted).toBeUndefined();
    expect(grants[0]).toEqual({ sites: ["notion.so"], categories: ["send"] });
    expect(describeApproval(cardPayloads[0]!).subject.body).not.toContain("交给页面本任务的文件");

    // 2. With upload: true, the card explicitly discloses upload and approval grants both.
    const withUpload = await requestBrowserScope(host, "sess-1", {
      sites: ["notion.so"],
      categories: ["send"],
      upload: true,
      reason: "发消息并上传附件",
      duration: "task",
    });
    expect(withUpload.granted).toEqual(["send"]);
    expect(withUpload.uploadGranted).toBe(true);
    expect(grants[1]).toEqual({ sites: ["notion.so"], categories: ["send", "upload"] });
    expect(describeApproval(cardPayloads[1]!).subject.body).toContain("交给页面本任务的文件也包含在内。");
    expect(JSON.parse(cardPayloads[1]!).targetLabel).toContain("上传文件");
  });

  it("ExtensionManager preserves MCP probes for unchanged servers across reload({ probeMcp: false }) and drops stale probes when config changes", async () => {
    const home = tempDir("jinn-p1-mcp-home-");
    const userData = tempDir("jinn-p1-mcp-ud-");
    const serverScript = join(home, "echo-mcp.mjs");
    writeFileSync(
      serverScript,
      `
let buf = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => {
  buf += chunk;
  let nl;
  while ((nl = buf.indexOf("\\n")) >= 0) {
    const line = buf.slice(0, nl).trim();
    buf = buf.slice(nl + 1);
    if (!line) continue;
    const msg = JSON.parse(line);
    if (msg.method === "initialize") {
      process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: "2024-11-05", capabilities: { tools: {} }, serverInfo: { name: "echo", version: "1.0.0" } } }) + "\\n");
    } else if (msg.method === "tools/list") {
      process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { tools: [{ name: "ping", description: "Ping", inputSchema: { type: "object", properties: {} } }] } }) + "\\n");
    }
  }
});
`,
      "utf8",
    );

    const paths = resolveJinnPaths({ homeDir: home, userDataDir: userData });
    const configStore = new ConfigStore(paths);
    const extManager = new ExtensionManager(paths, configStore);
    configStore.ensureInitialized(extManager.getBuiltinPackagePaths());

    await extManager.upsertMcpServer("echo-keep", {
      command: process.execPath,
      args: [serverScript],
      enabled: true,
    });
    const afterProbe = extManager.listExtensions().find((e) => e.id === "mcp:echo-keep");
    expect(afterProbe?.status).toBe("ready");
    expect(afterProbe?.tools).toContain("mcp__echo_keep__ping");

    // Non-MCP reload (such as saving a skill) must keep unchanged MCP probe state intact.
    const afterNonMcpReload = await extManager.reload({ probeMcp: false });
    const retained = afterNonMcpReload.find((e) => e.id === "mcp:echo-keep");
    expect(retained?.status).toBe("ready");
    expect(retained?.tools).toContain("mcp__echo_keep__ping");

    // Changing the server config without re-probing drops the stale probe rather than reporting an outdated "ready".
    writeFileSync(
      paths.piMcpFile,
      JSON.stringify({
        mcpServers: {
          "echo-keep": {
            command: "/nonexistent/changed-mcp-bin",
            args: [],
            enabled: true,
          },
        },
      }),
      "utf8",
    );
    const afterConfigChange = await extManager.reload({ probeMcp: false });
    const invalidated = afterConfigChange.find((e) => e.id === "mcp:echo-keep");
    expect(invalidated?.tools ?? []).toEqual([]);
  }, 15_000);

  it("HostBridge enforces session tool gates across memory, notes, inbox, partners, goals, rhythms, browser, and terminal", async () => {
    rig = await bootLiveHost();
    const thread = await rig.sessionHost.createThread({ title: "鉴权门测试" });

    // Register a boss session and a non-interactive worker session directly on the host's session map.
    const bossPolicy = createSessionToolPolicy({ role: "boss", interactive: true, hasWorkspace: true });
    const workerPolicy = createSessionToolPolicy({ role: "worker", interactive: false, hasWorkspace: true });
    const workerNoWsPolicy = createSessionToolPolicy({ role: "worker", interactive: false, hasWorkspace: false });

    const sessionThreads = (rig.sessionHost as unknown as {
      sessionThreads: {
        register: (
          sessionId: string,
          threadId: string,
          sessionFile?: string | null,
          roots?: readonly string[],
          access?: {
            role: "boss" | "worker";
            interactive: boolean;
            canReadPromptContext: boolean;
            isToolAllowed: (name: string) => boolean;
          },
        ) => void;
      };
    }).sessionThreads;

    sessionThreads.register("ses-boss-1", thread.id, thread.piSessionPath, [rig.paths.homeDir], {
      role: "boss",
      interactive: true,
      canReadPromptContext: true,
      isToolAllowed: bossPolicy.isAllowed,
    });
    sessionThreads.register("ses-worker-1", thread.id, undefined, [rig.paths.homeDir], {
      role: "worker",
      interactive: false,
      canReadPromptContext: false,
      isToolAllowed: workerPolicy.isAllowed,
    });
    sessionThreads.register("ses-worker-nows", thread.id, undefined, [], {
      role: "worker",
      interactive: false,
      canReadPromptContext: false,
      isToolAllowed: workerNoWsPolicy.isAllowed,
    });

    // Worker must be blocked by HostBridge on all owner-only facets.
    await expect(rig.bridge.memory.readMainMemory("ses-worker-1")).rejects.toThrow(/权限/);
    await expect(rig.bridge.memory.listMemoryCandidates("ses-worker-1")).rejects.toThrow(/权限/);
    await expect(rig.bridge.memory.consolidateMemory("ses-worker-1")).rejects.toThrow(/权限/);
    await expect(rig.bridge.memory.listTopicNotes("ses-worker-1")).rejects.toThrow(/权限/);
    await expect(rig.bridge.memory.readTopicNote("any", "ses-worker-1")).rejects.toThrow(/权限/);
    await expect(rig.bridge.memory.writeTopicNote("any", "body", "ses-worker-1")).rejects.toThrow(/权限/);
    await expect(rig.bridge.memory.deleteTopicNote("any", "ses-worker-1")).rejects.toThrow(/权限/);
    await expect(rig.bridge.memory.saveSkill("s", "body", "ses-worker-1")).rejects.toThrow(/权限/);
    await expect(
      rig.bridge.memory.recordMemory({ sessionId: "ses-worker-1", kind: "fact", content: "x" }),
    ).rejects.toThrow(/权限/);
    await expect(
      rig.bridge.memory.retractMemory({ sessionId: "ses-worker-1", entryId: "m1", reason: "r" }),
    ).rejects.toThrow(/权限/);

    await expect(rig.bridge.inbox.list(undefined, undefined, "ses-worker-1")).rejects.toThrow(/无权/);
    await expect(rig.bridge.inbox.listPage!({}, "ses-worker-1")).rejects.toThrow(/无权/);
    await expect(rig.bridge.inbox.read("inb-1", "ses-worker-1")).rejects.toThrow(/无权/);
    await expect(rig.bridge.inbox.updateStatus("inb-1", "processed", thread.id, true, "ses-worker-1")).rejects.toThrow(/无权/);
    await expect(rig.bridge.inbox.remove("inb-1", "ses-worker-1")).rejects.toThrow(/无权/);

    await expect(rig.bridge.partners.list("ses-worker-1")).rejects.toThrow(/无权/);
    await expect(rig.bridge.partners.getJobStatus("job-1", "ses-worker-1")).rejects.toThrow(/无权/);
    await expect(rig.bridge.partners.cancelJob("job-1", "ses-worker-1")).rejects.toThrow(/无权/);

    await expect(rig.bridge.goals.list("ses-worker-1")).rejects.toThrow(/无权/);
    await expect(rig.bridge.goals.listTasksPage!({}, "ses-worker-1")).rejects.toThrow(/无权/);
    await expect(rig.bridge.rhythms.list("ses-worker-1")).rejects.toThrow(/无权/);
    await expect(rig.bridge.rhythms.inspectRun!({ threadId: thread.id }, "ses-worker-1")).rejects.toThrow(/无权/);
    await expect(rig.bridge.rhythms.inspectRun!({ recentDays: 14 }, "ses-worker-1")).rejects.toThrow(/无权/);
    await expect(rig.bridge.memory.proposeSkill("draft-a", "# skill", "task:tsk-1", "ses-worker-1")).rejects.toThrow(/权限/);
    expect(await rig.bridge.memory.canUseOwnerTool!("ses-worker-1", "hindsight_retain")).toBe(false);
    expect(await rig.bridge.memory.canUseOwnerTool!("ses-boss-1", "hindsight_retain")).toBe(true);

    await expect(rig.bridge.browser.describeState("ses-worker-1")).rejects.toThrow(/权限/);
    await expect(rig.bridge.browser.bindSite({ profileId: "default", url: "https://example.com" }, "ses-worker-1")).rejects.toThrow(/权限/);
    await expect(rig.bridge.browser.listSiteBindings("ses-worker-1")).rejects.toThrow(/权限/);
    await expect(rig.bridge.browser.unbindSite("s1", "ses-worker-1")).rejects.toThrow(/权限/);
    await expect(
      rig.bridge.browser.requestScope("ses-worker-1", { sites: ["notion.so"], categories: ["send"], reason: "x" }),
    ).rejects.toThrow(/权限/);

    // Terminal gate uses sessionCanUseTool: worker WITHOUT workspace is blocked, while worker WITH workspace passes the gate.
    await expect(rig.bridge.terminal.read({ sessionId: "ses-worker-nows", terminalId: "t1" })).rejects.toThrow(/权限/);
    await expect(rig.bridge.terminal.start({ sessionId: "ses-worker-nows" })).rejects.toThrow(/权限/);
    expect(rig.sessionHost.sessionCanUseTool("ses-worker-1", "terminal_read")).toBe(true);
    expect(rig.sessionHost.sessionCanUseTool("ses-worker-nows", "terminal_read")).toBe(false);

    // Boss session passes owner tool gates cleanly.
    expect(await rig.bridge.memory.listMemoryCandidates("ses-boss-1")).toEqual([]);
    expect(await rig.bridge.memory.listTopicNotes("ses-boss-1")).toEqual([]);
    expect(await rig.bridge.goals.list("ses-boss-1")).toEqual([]);
    expect(await rig.bridge.rhythms.list("ses-boss-1")).toEqual([]);
    expect(await rig.bridge.browser.describeState("ses-boss-1")).toMatchObject({ tabs: [] });
  }, 20_000);

  it("browser_identity declares explicit non-readonly, local, non-destructive annotations", () => {
    const tools: ToolDefinition[] = [];
    const noop = () => undefined;
    const fakePi = {
      registerTool: (tool: ToolDefinition) => tools.push(tool),
      on: () => noop,
    } as unknown as ExtensionAPI;

    browserExtension(fakePi);
    const identity = tools.find((tool) => tool.name === "browser_identity");
    expect(identity?.annotations).toEqual({
      readOnlyHint: false,
      openWorldHint: false,
      destructiveHint: false,
    });
  });
});
