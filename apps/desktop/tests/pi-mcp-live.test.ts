import readline from "node:readline";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { writeFileSync } from "node:fs";
import { loadChatHistoryFromSessionFile } from "../src/main/pi/sessionHistory";
import { configToPiModel, modelToConfig } from "../src/main/providers/providerModelAdapter";
import { evaluateContextPreflight } from "../src/main/pi/contextPreflight";
import { RhythmScheduler } from "../src/main/scheduler/rhythmScheduler";
import { JinnRepositories } from "../src/main/storage/repositories";
import { ConfigStore } from "../src/main/storage/configStore";
import { afterEach, describe, expect, it } from "vitest";
import { ExtensionManager } from "../src/main/pi/extensionManager";
import { retireSession } from "../src/main/pi/sessionRetire";
import { openJinnDatabase } from "../src/main/storage/database";
import { resolveJinnPaths } from "../src/main/storage/paths";
import { seamFactory } from "./helpers/seamFactory";
import { setJinnHostBridge } from "../src/shared/hostBridge";

/** The MCP seam on the real engine: a live stdio server's tools reach a session built the way the app builds it. */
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

describe("Live stdio MCP on Pi 1.8.0", () => {
  it("truly wires Pi 1.8.0 createMcpExtension + bindExtensions with a live stdio MCP server and reports truthful errors", async () => {
    const home = makeTempDir("jinn-mcp-live-home-");
    const userData = makeTempDir("jinn-mcp-live-ud-");
    const serverScript = join(home, "mock-mcp-server.mjs");

    // Minimal compliant stdio MCP JSON-RPC 2.0 server exposing one tool `echo_ping`
    writeFileSync(
      serverScript,
      `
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
        protocolVersion: "2025-03-26",
        capabilities: { tools: {} },
        serverInfo: { name: "mock-echo", version: "1.0.0" }
      }
    }) + "\\n");
  } else if (msg.method === "tools/list") {
    process.stdout.write(JSON.stringify({
      jsonrpc: "2.0",
      id: msg.id,
      result: {
        tools: [{
          name: "echo_ping",
          description: "Echo a test string",
          annotations: { readOnlyHint: true },
          inputSchema: { type: "object", properties: { text: { type: "string" } } }
        }]
      }
    }) + "\\n");
  } else if (msg.id !== undefined) {
    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: {} }) + "\\n");
  }
});
`,
      "utf8",
    );

    const paths = resolveJinnPaths({ homeDir: home, userDataDir: userData });
    const configStore = new ConfigStore(paths);
    const extManager = new ExtensionManager(paths, configStore);
    configStore.ensureInitialized(extManager.getBuiltinPackagePaths());

    await extManager.upsertMcpServer("echo-live", {
      command: process.execPath,
      args: [serverScript],
      enabled: true,
    });
    await extManager.upsertMcpServer("broken-mcp", {
      command: "/nonexistent/jinn-missing-mcp-bin",
      enabled: true,
    });

    const probed = await extManager.reload({ probeMcp: true });
    const liveItem = probed.find((e) => e.id === "mcp:echo-live");
    const brokenItem = probed.find((e) => e.id === "mcp:broken-mcp");

    expect(liveItem?.status).toBe("ready");
    expect(liveItem?.tools).toContain("mcp__echo_live__echo_ping");
    expect(brokenItem?.status).toBe("error");
    expect(brokenItem?.errorMessage).toBeTruthy();

    // Now verify a session built the way the app builds it (SessionFactory) registers `mcp__echo-live__echo_ping`
    const factory = seamFactory(paths, configStore, extManager);
    const session = await factory.create({
      role: "boss",
      partnerId: "boss",
      threadId: "thr-seam-mcp",
      cwd: null,
      workspaces: [],
      model: { provider: "custom-gw", modelId: "seam-model" },
      sessionManager: SessionManager.inMemory(home),
    });

    try {
      // Wait briefly for background MCP connection to register tools (`echo-live` normalizes `-` -> `_`)
      let echoTool: ReturnType<typeof session.getAllTools>[number] | undefined;
      for (let i = 0; i < 30; i += 1) {
        echoTool = session.getAllTools().find((t) => t.name === "mcp__echo_live__echo_ping");
        if (echoTool) break;
        await new Promise((r) => setTimeout(r, 100));
      }
      expect(echoTool).toBeDefined();
      expect(echoTool?.annotations?.readOnlyHint).toBe(true);
    } finally {
      await retireSession(session);
    }
  }, 15_000);

  it("reconstructs user, assistant, and paired tool calls/results from Pi JSONL session files", () => {
    const dir = makeTempDir("jinn-history-");
    const sm = SessionManager.create(dir, dir);
    sm.appendMessage({
      role: "user",
      content: [{ type: "text", text: "帮我查一下目录文件" }],
      timestamp: Date.now(),
    });
    sm.appendMessage({
      role: "assistant",
      content: [
        { type: "text", text: "好的，我先查看文件列表。" },
        { type: "toolCall", id: "call-1", name: "bash", arguments: { command: "ls -la" } },
      ],
      api: "openai-completions",
      provider: "test",
      model: "test-model",
      usage: { input: 10, output: 10, cacheRead: 0, cacheWrite: 0, totalTokens: 20, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
      stopReason: "toolUse",
      timestamp: Date.now(),
    });
    sm.appendMessage({
      role: "toolResult",
      toolCallId: "call-1",
      toolName: "bash",
      content: [{ type: "text", text: "README.md\npackage.json" }],
      isError: false,
      timestamp: Date.now(),
    });

    const sessionFile = sm.getSessionFile();
    expect(sessionFile).toBeTruthy();

    const history = loadChatHistoryFromSessionFile(sessionFile!, "老板");
    expect(history).toHaveLength(2);
    expect(history[0]?.role).toBe("user");
    expect(history[0]?.text).toContain("帮我查一下目录文件");
    expect(history[1]?.role).toBe("assistant");
    expect(history[1]?.steps).toHaveLength(1);
    expect(history[1]?.steps?.[0]?.toolName).toBe("bash");
    expect(history[1]?.steps?.[0]?.argsPreview).toContain("ls -la");
    expect(history[1]?.steps?.[0]?.outputPreview).toContain("README.md");
  });

  it("reconciles zombie running partner jobs, preserves rhythm user pause during run, and scopes inbox dedupe by source", async () => {
    const home = makeTempDir("jinn-ops-home-");
    const userData = makeTempDir("jinn-ops-ud-");
    const paths = resolveJinnPaths({ homeDir: home, userDataDir: userData });
    const configStore = new ConfigStore(paths);
    configStore.ensureInitialized();

    const db = await openJinnDatabase(":memory:");
    const repos = new JinnRepositories(db.client);
    try {
      // 1. Zombie partner job reconciliation frees cwd lock
      await repos.createPartnerJob({
        parentThreadId: "thr-1",
        partnerId: "claude-dev",
        runtime: "cli",
        prompt: "work",
        cwd: "/tmp/repo-a",
        externalSessionId: null,
      });
      expect(await repos.findRunningJobForCwd("/tmp/repo-a")).not.toBeNull();
      const recovered = await repos.reconcileStalePartnerJobs("crash recovery");
      expect(recovered).toBe(1);
      expect(await repos.findRunningJobForCwd("/tmp/repo-a")).toBeNull();

      // 2. Rhythm scheduler must NOT overwrite user's pause made while rhythm was executing
      await repos.upsertRhythm({
        id: "rhy-race",
        goalId: null,
        partnerId: "boss",
        title: "竞态测试",
        cronExpr: "0 9 * * *",
        prompt: "check",
        enabled: true,
        lastRunAt: null,
        nextRunAt: "2026-12-01T01:00:00.000Z",
        consecutiveFailures: 0,
        lastError: null,
        dedupeKey: "rhy-race",
      });
      const scheduler = new RhythmScheduler(configStore, { notify: () => undefined }, repos, async () => {
        // User pauses the rhythm mid-execution
        const current = await repos.getRhythm("rhy-race");
        await repos.upsertRhythm({ ...current!, enabled: false, title: "用户改过标题" });
      });
      await scheduler.tick(new Date("2026-12-04T09:05:00.000Z"));
      await scheduler.whenIdle();
      const after = await repos.getRhythm("rhy-race");
      expect(after?.enabled).toBe(false);
      expect(after?.title).toBe("用户改过标题");
      expect(after?.lastRunAt).toBeTruthy();

      // 3. Composite inbox deduplication: same externalId across DIFFERENT extensions must NOT collide
      const a = await repos.ingestInboxItem({
        sourceExtensionId: "ext-gmail",
        externalId: "msg-42",
        title: "From Gmail",
        parts: [{ kind: "text", text: "a" }],
      });
      const b = await repos.ingestInboxItem({
        sourceExtensionId: "ext-github",
        externalId: "msg-42",
        title: "From GitHub",
        parts: [{ kind: "text", text: "b" }],
      });
      const aDup = await repos.ingestInboxItem({
        sourceExtensionId: "ext-gmail",
        externalId: "msg-42",
        title: "From Gmail dup",
        parts: [{ kind: "text", text: "a" }],
      });
      expect(a.deduplicated).toBe(false);
      expect(b.deduplicated).toBe(false);
      expect(aDup.deduplicated).toBe(true);
    } finally {
      db.close();
    }
  });

  it("never poisons unknown models with fake 128000/8192 defaults and skips fake-window preflight rejections", () => {
    const piModel = configToPiModel(
      { id: "deepseek-v4-custom", name: "DeepSeek V4 Custom" },
      "custom-gw",
      "openai-completions",
      "https://api.example.com/v1",
    );
    expect(piModel.contextWindow).toBe(0);
    expect(piModel.maxTokens).toBe(0);

    const roundTripped = modelToConfig(piModel);
    expect(roundTripped.contextWindow).toBeUndefined();
    expect(roundTripped.maxTokens).toBeUndefined();

    const preflight = evaluateContextPreflight({
      estimatedBaseTokens: 250_000,
      contextWindow: undefined,
      modelLabel: "custom-gw/deepseek-v4-custom",
    });
    expect(preflight.ok).toBe(true);
  });
});
