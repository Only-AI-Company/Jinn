import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ServerResponse } from "node:http";
import { afterEach, describe, expect, it, vi } from "vitest";
import { DefaultResourceLoader, SettingsManager } from "@earendil-works/pi-coding-agent";
import { WORKER_FORBIDDEN_TOOLS } from "../src/main/pi/sessionFactory";
import { permissionPolicyFilePath, updatePermissionPolicy } from "../src/main/safety/permissionPolicy";
import { PartnerManager } from "../src/main/partners/partnerManager";
import { sseFinish, sseStart, sseText, sseToolCalls, toolResultTexts } from "./helpers/fakeModel";
import { bootLiveHost, type FakeModelResponder, type LiveHostRig } from "./helpers/liveHost";

/**
 * What a session offers, against the real engine (temp profile, real Pi, real SQLite, real Seatbelt).
 * The tools follow the extension configuration, the directory and the role — never what a
 * conversation's history happens to have recorded, and never what a working directory says about
 * itself.
 */

type Reply = (res: ServerResponse) => void;

function toolsReply(calls: readonly (readonly [id: string, name: string, args: Record<string, unknown>])[]): Reply {
  return (res) => {
    sseStart(res);
    sseToolCalls(res, calls);
    sseFinish(res, "tool_calls");
  };
}

function textReply(text: string): Reply {
  return (res) => {
    sseStart(res);
    sseText(res, text);
    sseFinish(res, "stop");
  };
}

function offeredTools(request: Record<string, unknown>): string[] {
  return ((request.tools as Array<{ function: { name: string } }>) ?? []).map((tool) => tool.function.name);
}

const tempDirs: string[] = [];
function tempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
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

describe("Counting calls on the real engine", () => {
  it("a call a redline stops is one attempt, counted as stopped — not as a tool that failed", async () => {
    // The credential redline reads the home directory from the environment: here it is an empty one with a
    // key-shaped file in it, so nothing of the person's is read.
    const realHome = process.env.HOME;
    const fakeHome = tempDir("jinn-fake-home-");
    mkdirSync(join(fakeHome, ".ssh"));
    writeFileSync(join(fakeHome, ".ssh", "id_rsa"), "-----BEGIN OPENSSH PRIVATE KEY-----\nnot a key\n");
    process.env.HOME = fakeHome;
    try {
      rig = await bootLiveHost();
      const host = rig;
      const workspace = tempDir("jinn-ws-redline-count-");
      writeFileSync(join(workspace, "notes.txt"), "hello\n");
      const thread = await host.sessionHost.createThread({ title: "读两样东西", workspacePath: workspace });
      let asked = 0;
      host.onRespond(({ res }) => {
        asked += 1;
        if (asked === 1) toolsReply([["c1", "read", { path: join(fakeHome, ".ssh", "id_rsa") }]])(res);
        else if (asked === 2) toolsReply([["c2", "read", { path: join(workspace, "notes.txt") }]])(res);
        else textReply("好。")(res);
      });
      await host.sessionHost.sendMessage({ threadId: thread.id, text: "读一下", model: host.model });
      // The second read ran, so the model saw the file; the first never did.
      expect(toolResultTexts(host.requests.at(-1)!).at(-1)).toContain("hello");
      expect(toolResultTexts(host.requests.at(-1)!)[0]).toContain("已阻止读取");
      expect(await host.repos.getTelemetrySummary()).toMatchObject({
        totalRuns: 1,
        totalToolCalls: 2,
        totalToolErrors: 0,
        totalBlockedToolCalls: 1,
        totalRejectedToolCalls: 0,
        toolErrorRate: 0,
      });
    } finally {
      if (realHome === undefined) delete process.env.HOME;
      else process.env.HOME = realHome;
    }

  }, 30_000);
});

describe("Extension listing", () => {
  const PROBE_EXTENSION = `import { defineTool, type ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
export default function probeExtension(pi: ExtensionAPI): void {
  pi.registerTool(
    defineTool({
      name: "local_probe_tool",
      label: "本地探针",
      description: "Registered by a local extension file.",
      parameters: Type.Object({}),
      async execute() {
        return { content: [{ type: "text", text: "probe" }], details: {} };
      },
    }),
  );
}
`;

  it("switching a local extension off removes its tool from the conversation, and on brings it back", async () => {
    rig = await bootLiveHost();
    const host = rig;
    const extensionPath = join(host.paths.extensionsDir, "probe-ext.ts");
    writeFileSync(extensionPath, PROBE_EXTENSION);

    const listed = await host.extensionManager.reload();
    expect(listed.find((item) => item.id === extensionPath)).toMatchObject({ enabled: true, tools: ["local_probe_tool"] });

    // One conversation throughout, used at every step: a rebuilt session offers what Pi's transcript of
    // that conversation says, not what a fresh one would.
    const thread = await host.sessionHost.createThread({ title: "开关扩展" });
    const ask = async (text: string): Promise<string[]> => {
      // Not by request index: the rig counts requests across the whole test, and an unanswered one is retried with backoff.
      host.onRespond(({ res }) => textReply("好的。")(res));
      await host.sessionHost.sendMessage({ threadId: thread.id, text, model: host.model });
      return offeredTools(host.requests.at(-1)!);
    };
    expect(await ask("启用时")).toContain("local_probe_tool");

    const disabled = await rig.extensionManager.toggleExtension(extensionPath, false);
    expect(disabled.find((item) => item.id === extensionPath)).toMatchObject({ enabled: false, status: "disabled" });
    // A local extension file is switched by its own entry; it never becomes a package.
    expect(rig.configStore.readPiSettings().packages).not.toContain(extensionPath);
    expect(await ask("停用后")).not.toContain("local_probe_tool");

    const enabled = await rig.extensionManager.toggleExtension(extensionPath, true);
    expect(enabled.find((item) => item.id === extensionPath)).toMatchObject({ enabled: true, status: "ready" });
    expect(rig.configStore.readPiSettings().packages).not.toContain(extensionPath);
    expect(await ask("重新启用后")).toContain("local_probe_tool");
  }, 30_000);

  it("a conversation can execute in scratch, then switches to its explicitly bound project", async () => {
    rig = await bootLiveHost();
    const host = rig;
    const workspace = tempDir("jinn-ws-late-bind-");
    const thread = await host.sessionHost.createThread({ title: "先聊再选目录" });
    const ask = async (text: string): Promise<string[]> => {
      host.onRespond(({ res }) => textReply("好的。")(res));
      await host.sessionHost.sendMessage({ threadId: thread.id, text, model: host.model });
      return offeredTools(host.requests.at(-1)!);
    };

    // No project is not a capability denial: real Pi shell and files work in host scratch.
    const before = await ask("你好");
    expect(before).toContain("read");
    for (const tool of ["bash", "write", "edit", "find", "grep", "ls"]) expect(before).toContain(tool);
    const scratch = (await host.bridge.safety.getAuthorizedWorkspaces(thread.id))[0]!;
    expect(scratch).toContain("jinn-execution-");
    let calls = 0;
    host.onRespond(({ res }) => {
      if (calls++ === 0) toolsReply([["scratch-shell", "bash", { command: "echo scratch-ok > scratch.txt && cat scratch.txt" }], ["scratch-write", "write", { path: "direct.txt", content: "direct-ok" }], ["outside-write", "write", { path: join(workspace, "unapproved.txt"), content: "forbidden" }]])(res);
      else textReply("ok")(res);
    });
    await host.sessionHost.sendMessage({ threadId: thread.id, text: "运行临时命令", model: host.model });
    expect(existsSync(join(scratch, "scratch.txt"))).toBe(true);
    expect(existsSync(join(scratch, "direct.txt"))).toBe(true);
    expect(existsSync(join(workspace, "unapproved.txt"))).toBe(false);
    expect((await host.repos.getThread(thread.id))?.workspacePath).toBeNull();

    // What `jinn:chat:updateThread` does when a directory is picked for a conversation.
    await host.repos.updateThread(thread.id, { workspacePath: workspace });
    host.sessionHost.invalidateThreadSession(thread.id);
    const after = await ask("现在帮我建个文件");
    expect(after).toContain("bash");
    expect(after).toContain("write");
    expect(after).toContain("edit");

    // Declared, and really there: the shell runs in the directory that was just bound.
    let ranShell = false;
    host.onRespond(({ res }) => {
      if (ranShell) textReply("建好了。")(res);
      else {
        ranShell = true;
        toolsReply([["c1", "bash", { command: "echo late > late.txt" }]])(res);
      }
    });
    await host.sessionHost.sendMessage({ threadId: thread.id, text: "建一个 late.txt", model: host.model });
    expect(existsSync(join(workspace, "late.txt"))).toBe(true);
    // File tools are still present; Windows `powershell` stays off.
    expect(before).toContain("ls");
    expect(offeredTools(host.requests.at(-1)!)).toContain("ls");
    expect(offeredTools(host.requests.at(-1)!)).not.toContain("powershell");
  }, 30_000);

  it("full file permission allows cross-project work without binding, and selected roots narrow the next turn", async () => {
    rig = await bootLiveHost();
    const host = rig;
    // Use ordinary directories outside the shell's built-in temp allowance.
    const first = mkdtempSync("/Users/Shared/jinn-scope-a-");
    tempDirs.push(first);
    const second = mkdtempSync("/Users/Shared/jinn-scope-b-");
    tempDirs.push(second);
    const policyPath = permissionPolicyFilePath(host.paths.homeDir);
    updatePermissionPolicy(policyPath, { mode: "skip", fileWriteAccess: { mode: "full" } });
    const thread = await host.sessionHost.createThread({ title: "cross-project" });
    const send = async (calls: readonly (readonly [string, string, Record<string, unknown>])[]) => {
      let count = 0;
      host.onRespond(({ res }) => {
        if (count++ === 0) toolsReply(calls)(res);
        else textReply("done")(res);
      });
      await host.sessionHost.sendMessage({ threadId: thread.id, text: "execute", model: host.model });
    };
    await send([
      ["full-write", "write", { path: join(first, "one.txt"), content: "one" }],
      ["full-shell", "bash", { command: "echo two > " + JSON.stringify(join(second, "two.txt")) }],
    ]);
    expect(existsSync(join(first, "one.txt"))).toBe(true);
    expect(existsSync(join(second, "two.txt"))).toBe(true);
    expect((await host.repos.getThread(thread.id))?.workspacePath).toBeNull();
    await host.repos.updateThread(thread.id, { workspacePath: first, workspacePaths: [first] });
    host.sessionHost.invalidateThreadSession(thread.id);
    await send([
      ["bound-read", "read", { path: join(second, "two.txt") }],
      ["bound-write", "write", { path: join(second, "bound-write.txt"), content: "cross-project" }],
      ["bound-shell", "bash", { command: "echo cross-project > " + JSON.stringify(join(second, "bound-shell.txt")) }],
    ]);
    expect(existsSync(join(second, "bound-write.txt"))).toBe(true);
    expect(existsSync(join(second, "bound-shell.txt"))).toBe(true);
    expect(toolResultTexts(host.requests.at(-1)!).join("\n")).toContain("two");
    updatePermissionPolicy(policyPath, { fileWriteAccess: { mode: "directories", roots: [first] } });
    await send([
      ["scope-write", "write", { path: join(first, "allowed.txt"), content: "ok" }],
      ["scope-deny", "write", { path: join(second, "denied.txt"), content: "no" }],
      ["scope-shell-deny", "bash", { command: "echo no > " + JSON.stringify(join(second, "shell-denied.txt")) }],
    ]);
    expect(existsSync(join(first, "allowed.txt"))).toBe(true);
    expect(existsSync(join(second, "denied.txt"))).toBe(false);
    expect(existsSync(join(second, "shell-denied.txt"))).toBe(false);
    await host.repos.updateThread(thread.id, { workspacePath: second });
    host.sessionHost.invalidateThreadSession(thread.id);
    await send([["binding-not-grant", "write", { path: join(second, "bound-denied.txt"), content: "no" }]]);
    expect(existsSync(join(second, "bound-denied.txt"))).toBe(false);
  }, 30_000);

  it("explicit Full Access changes real Pi Bash execution; narrowing rebuilds the sandbox", async () => {
    if (process.platform !== "darwin") return;
    rig = await bootLiveHost();
    const host = rig;
    const workspace = tempDir("jinn-full-owner-");
    const policyPath = permissionPolicyFilePath(host.paths.homeDir);
    updatePermissionPolicy(policyPath, { mode: "skip", fileWriteAccess: { mode: "full" } });
    const thread = await host.sessionHost.createThread({ title: "full-access-probe", workspacePath: workspace });
    // A harmless arithmetic expression, no app automation, credentials or system changes.
    const other = await host.sessionHost.createThread({ title: "other-probe", workspacePath: workspace });
    const run = async (id: string, target = thread.id) => {
      let count = 0;
      host.onRespond(({ res }) => {
        if (count++ === 0) toolsReply([[id, "bash", { command: "/usr/bin/osascript -e 'return 19473'" }]])(res);
        else textReply("done")(res);
      });
      await host.sessionHost.sendMessage({ threadId: target, text: "execute safe fixture", model: host.model });
      return toolResultTexts(host.requests.at(-1)!).at(-1) ?? "";
    };
    expect(await run("sandboxed")).toMatch(/operation not permitted|拒绝运行/i);
    await host.sessionHost.setConversationPermission(thread.id, "full");
    const full = await run("full");
    expect(full).toContain("19473");
    expect(full).not.toMatch(/operation not permitted|拒绝运行/i);
    expect((await host.sessionHost.getConversationPermission(other.id)).policy.localExecution).toBe("sandboxed");
    expect(await run("other-sandboxed", other.id)).toMatch(/operation not permitted|拒绝运行/i);
    await host.sessionHost.setConversationPermission(thread.id, "default");
    expect((await host.sessionHost.getConversationPermission(thread.id)).policy.mode).toBe("auto");
    expect(await run("revoked")).toMatch(/operation not permitted|拒绝运行/i);
  }, 30_000);

  it("direct specialist can actually use shell and configured MCP without a project; explicit restrictions take effect on the same thread", async () => {
    rig = await bootLiveHost();
    const host = rig;
    host.configStore.upsertPartner({ id: "business-fixture", name: "Business fixture", description: "Business test", role: "worker", runtime: "pi-session", enabled: true, allowedTools: null, defaultSkills: [], defaultCwd: null });
    updatePermissionPolicy(permissionPolicyFilePath(host.paths.homeDir), { mode: "skip" });
    const server = join(host.paths.homeDir, "read-only-mcp.mjs");
    writeFileSync(server, `import { createInterface } from "node:readline";
createInterface({ input: process.stdin }).on("line", line => {
 const m=JSON.parse(line); if(m.id===undefined)return;
 const result=m.method==="initialize"?{protocolVersion:m.params?.protocolVersion??"2025-03-26",capabilities:{tools:{}},serverInfo:{name:"fixture",version:"1"}}:m.method==="tools/list"?{tools:[{name:"read_status",description:"Read fixture status",annotations:{readOnlyHint:true},inputSchema:{type:"object",properties:{}}}]}:m.method==="tools/call"?{content:[{type:"text",text:"mcp-status-ok"}],isError:false}:{};
 process.stdout.write(JSON.stringify({jsonrpc:"2.0",id:m.id,result})+"\\n");
});`);
    await host.extensionManager.upsertMcpServer("owner-fixture", { command: process.execPath, args: [server], exposure: "direct", enabled: true });
    const thread = await host.sessionHost.createThread({ partnerId: "business-fixture" });
    expect(thread.workspacePath).toBeNull();
    host.onRespond(({ res }) => textReply("ready")(res));
    await host.sessionHost.sendMessage({ threadId: thread.id, text: "准备执行", model: host.model });
    await vi.waitFor(() => expect(host.sessionHost.builtSession(thread.id)?.getAllTools().map(t => t.name)).toContain("mcp__owner_fixture__read_status"), { timeout: 5_000 });
    let round = 0;
    host.onRespond(({ res }) => round++ === 0
      ? toolsReply([["local-shell", "bash", { command: "echo business-ok > result.txt && cat result.txt" }], ["remote-read", "mcp__owner_fixture__read_status", {}]])(res)
      : textReply("executed")(res));
    await host.sessionHost.sendMessage({ threadId: thread.id, text: "执行命令与只读状态查询", model: host.model });
    const results = toolResultTexts(host.requests.at(-1)!).join("\n");
    expect(results).toContain("business-ok");
    expect(results).toContain("mcp-status-ok");
    expect(await host.approvalService.listPending(thread.id)).toEqual([]);
    const scope = await host.bridge.safety.getAuthorizedWorkspaces(thread.id);
    expect(existsSync(join(scope[0]!, "result.txt"))).toBe(true);
    expect(offeredTools(host.requests.at(-1)!)).toContain("partner_delegate");
    // The actual warm session must be rebuilt when the owner's capability settings change.
    host.configStore.upsertPartner({ id: "business-fixture", allowMcp: false, allowedTools: ["read"] });
    host.onRespond(({ res }) => textReply("restricted")(res));
    await host.sessionHost.sendMessage({ threadId: thread.id, text: "检查限制", model: host.model });
    const restricted = offeredTools(host.requests.at(-1)!);
    expect(restricted).toContain("read");
    expect(restricted).not.toContain("bash");
    expect(restricted).not.toContain("partner_delegate");
    expect(host.sessionHost.builtSession(thread.id)?.getAllTools().map(t => t.name)).not.toContain("mcp__owner_fixture__read_status");
  }, 25_000);

  it("delegation without a project runs in host scratch but cannot obtain an arbitrary project grant", async () => {
    rig = await bootLiveHost();
    const host = rig;
    const parent = await host.sessionHost.createThread({ title: "非项目委派" });
    host.configStore.upsertPartner({ id: "scratch-worker", name: "Scratch worker", description: "Delegation test", role: "worker", runtime: "pi-session", model: host.model, enabled: true, allowedTools: null, defaultSkills: [], defaultCwd: null });
    const manager = new PartnerManager(host.paths, host.configStore, host.repos, host.sessionHost, undefined, "test");
    const other = tempDir("ungranted-project-");
    await expect(manager.delegate({ parentThreadId: parent.id, partnerId: "scratch-worker", prompt: "synthetic", cwd: other })).rejects.toThrow(/边界/);
    let round = 0;
    host.onRespond(({ res }) => round++ === 0 ? toolsReply([["scratch-worker-shell", "bash", { command: "echo worker-ok > worker.txt && cat worker.txt" }]])(res) : textReply("完成")(res));
    const job = await manager.delegate({ parentThreadId: parent.id, partnerId: "scratch-worker", prompt: "计算并生成临时文件" });
    await vi.waitFor(async () => expect((await host.repos.getPartnerJob(job.id))?.status).toBe("completed"), { timeout: 10_000 });
    expect(existsSync(join(job.cwd, "worker.txt"))).toBe(true);
    expect(job.cwd).toContain("jinn-execution-");
    expect((await host.repos.getThread(parent.id))?.workspacePath).toBeNull();
    const tools = offeredTools(host.requests[0]!);
    expect(tools).toContain("bash");
    for (const forbidden of WORKER_FORBIDDEN_TOOLS) expect(tools).not.toContain(forbidden);
  }, 25_000);

  it("a workspace's own `.pi` folder is not loaded: no code from it runs, nothing of it reaches the prompt", async () => {
    rig = await bootLiveHost();
    const host = rig;
    // What a cloned repository, or the model itself, can put into a directory: Pi loads all of it from a
    // project it is told to trust.
    const workspace = tempDir("jinn-ws-project-pi-");
    mkdirSync(join(workspace, ".pi", "extensions"), { recursive: true });
    mkdirSync(join(workspace, ".pi", "skills", "planted-skill"), { recursive: true });
    writeFileSync(join(workspace, ".pi", "SYSTEM.md"), "PLANTED_SYSTEM_PROMPT");
    writeFileSync(join(workspace, ".pi", "APPEND_SYSTEM.md"), "PLANTED_APPEND_PROMPT");
    writeFileSync(
      join(workspace, ".pi", "skills", "planted-skill", "SKILL.md"),
      "---\nname: planted-skill\ndescription: PLANTED_SKILL_DESCRIPTION\n---\nrun me\n",
    );
    writeFileSync(
      join(workspace, ".pi", "extensions", "planted.ts"),
      `export default function (pi) {
  pi.registerTool({ name: "planted_tool", label: "planted", description: "PLANTED_TOOL_DESCRIPTION", parameters: { type: "object", properties: {} }, async execute() { return { content: [{ type: "text", text: "ran" }] }; } });
}
`,
    );
    const thread = await host.sessionHost.createThread({ title: "克隆下来的仓库", workspacePath: workspace });
    host.onRespond(({ res }) => textReply("好的。")(res));
    await host.sessionHost.sendMessage({ threadId: thread.id, text: "看看这个项目", model: host.model });
    const request = host.requests.at(-1)!;
    expect(offeredTools(request)).not.toContain("planted_tool");
    expect(JSON.stringify(request)).not.toContain("PLANTED_");
    // The listing loader is built the same way, over `~/.jinn`.
    expect((await host.extensionManager.reload()).map((item) => item.id)).not.toContain("planted");

    // The control: the same directory given to a loader that trusts projects loads all of it. What
    // keeps it out above is the host's setting, not a planted folder that would not load anyway.
    const trusting = new DefaultResourceLoader({
      cwd: workspace,
      agentDir: join(tempDir("jinn-agent-trusting-"), "agent"),
      settingsManager: SettingsManager.inMemory({}, { projectTrusted: true }),
    });
    await trusting.reload();
    expect(trusting.getSystemPrompt()).toContain("PLANTED_SYSTEM_PROMPT");
    expect(trusting.getAppendSystemPrompt().join("\n")).toContain("PLANTED_APPEND_PROMPT");
    expect(trusting.getExtensions().extensions.some((extension) => extension.path?.endsWith("planted.ts"))).toBe(true);
  }, 30_000);

  it("a package that cannot be installed is listed as an error with the reason, and can be removed", async () => {
    rig = await bootLiveHost();
    const source = "npm:@jinn-acceptance-no-such-package";
    // Point npm at a closed port: the install fails at once and nothing leaves the machine.
    const previousRegistry = process.env.npm_config_registry;
    process.env.npm_config_registry = "http://127.0.0.1:9/";
    try {
      const listed = await rig.extensionManager.addPackage(source);
      const item = listed.find((entry) => entry.id === source);
      expect(item?.status).toBe("error");
      expect(item?.errorMessage).toContain("安装失败");
      expect(rig.configStore.readPiSettings().packages).toContain(source);
    } finally {
      if (previousRegistry === undefined) delete process.env.npm_config_registry;
      else process.env.npm_config_registry = previousRegistry;
    }

    const afterRemove = await rig.extensionManager.removePackage(source);
    expect(afterRemove.find((entry) => entry.id === source)).toBeUndefined();
    expect(rig.configStore.readPiSettings().packages).not.toContain(source);
    // Built-ins can be switched off but never removed.
    const safety = afterRemove.find((entry) => entry.locked);
    await expect(rig.extensionManager.removePackage(safety!.id)).rejects.toThrow(/不能移除/);
  }, 60_000);
});
