import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { runAcpPrompt } from "../src/main/partners/acpClient";
import { isMacOsSandboxAvailable } from "../src/main/safety/seatbeltSandbox";

/**
 * S1 ACP 降级：resume 会话 load 失败落入全新 `session/new` 时，改发宿主准备好的
 * `freshFallbackPrompt`（全量上下文），绝不让增量片段落进一个不记得前情的全新会话。
 * 协议形状来自 @agentclientprotocol/sdk 2.12.1 的生成类型（与 acp-session-config 的 mock 同款）。
 */

const tempDirs: string[] = [];
afterEach(() => {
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

/**
 * 一台声明 `loadSession` 且未声明 `resume` 的 mock 代理：session/load 必失败（无第二条路），
 * 客户端落入 `session/new`，回执 `continuation === "load_failed"`。session/prompt 的全文追加进
 * trace 文件，测试据此断言发出去的是哪一份文本。
 */
function writeMockAgent(dir: string, load = false): string {
  const script = join(dir, "mock-loadfail-agent.mjs");
  writeFileSync(
    script,
    `import readline from "node:readline";
import { appendFileSync } from "node:fs";
const traceFile = process.argv[2] ?? null;
function send(msg) { process.stdout.write(JSON.stringify(msg) + "\\n"); }
const state = { sessionId: "acp-sess-fresh-42", continuedBy: "new" };
const rl = readline.createInterface({ input: process.stdin, terminal: false });
rl.on("line", (line) => {
  let msg;
  try { msg = JSON.parse(line); } catch { return; }
  if (!msg || msg.id === undefined || typeof msg.method !== "string") return;
  if (traceFile) appendFileSync(traceFile, msg.method + "\\n");
  const reply = (result) => send({ jsonrpc: "2.0", id: msg.id, result });
  switch (msg.method) {
    case "initialize":
      reply({
        protocolVersion: 1,
        // 只声明 load，不声明 resume：load 失败后客户端没有第二条路，只能落全新会话。
        agentCapabilities: { loadSession: true, sessionCapabilities: { close: {} } },
        agentInfo: { name: "mock-loadfail-acp", version: "0.1.0" },
        authMethods: [],
      });
      break;
    case "session/load":
      if (${load}) {
        state.sessionId = msg.params.sessionId;
        reply({ configOptions: [] });
        break;
      }
      send({ jsonrpc: "2.0", id: msg.id, error: { code: -32000, message: "stored session could not be restored" } });
      break;
    case "session/new":
      state.continuedBy = "new";
      reply({ sessionId: state.sessionId, configOptions: [] });
      break;
    case "session/prompt": {
      const blocks = Array.isArray(msg.params && msg.params.prompt) ? msg.params.prompt : [];
      const promptText = blocks.map((block) => (block && block.type === "text" ? block.text : "")).join("");
      if (traceFile) appendFileSync(traceFile, "PROMPT:" + promptText + "\\n");
      send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: state.sessionId, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "echo:" + promptText } } } });
      reply({ stopReason: "end_turn" });
      break;
    }
    case "session/close":
      reply({});
      setTimeout(() => process.exit(0), 20).unref();
      break;
    default:
      reply({});
  }
});
`,
  );
  return script;
}

function agentInput(
  script: string,
  cwd: string,
  extra: { readonly prompt?: string; readonly freshFallbackPrompt?: string; readonly trace?: string },
): Parameters<typeof runAcpPrompt>[0] {
  return {
    command: process.execPath,
    args: extra.trace ? [script, extra.trace] : [script],
    cwd,
    authorizedRoots: [cwd],
    clientVersion: "2.0.0-s1",
    timeoutMs: 30_000,
    prompt: extra.prompt ?? "",
    persona: null,
    model: null,
    mode: null,
    resumeSessionId: "sess-from-previous-round",
    ...(extra.freshFallbackPrompt !== undefined ? { freshFallbackPrompt: extra.freshFallbackPrompt } : {}),
  };
}

describe("ACP load 失败 → freshFallbackPrompt 全量降级", () => {
  it("续接失败落入全新会话时改发全量上下文，而非增量片段", { timeout: 30_000 }, async () => {
    if (!isMacOsSandboxAvailable()) return;
    const dir = tempDir("jinn-s1-acp-fallback-");
    const script = writeMockAgent(dir);
    const trace = join(dir, "prompt-trace.txt");
    const outcome = await runAcpPrompt(
      agentInput(script, dir, {
        prompt: "INCREMENTAL: 只写增量步骤",
        freshFallbackPrompt: "FULL-CONTEXT: 完整任务目标 + 交接 + 驳回意见",
        trace,
      }),
    );
    // 回执诚实记录降级。
    expect(outcome.continuation).toBe("load_failed");
    expect(outcome.sessionId).toBe("acp-sess-fresh-42");
    expect(existsSync(trace)).toBe(true);
    const sent = readFileSync(trace, "utf8");
    // 全量上下文发了；增量片段绝不出现在全新会话的第一条 prompt 里。
    expect(sent).toContain("FULL-CONTEXT: 完整任务目标 + 交接 + 驳回意见");
    expect(sent).not.toContain("INCREMENTAL: 只写增量步骤");
  });

  it("未提供 freshFallbackPrompt 时保持原行为（原 prompt 原样发出）", { timeout: 30_000 }, async () => {
    if (!isMacOsSandboxAvailable()) return;
    const dir = tempDir("jinn-s1-acp-plain-");
    const script = writeMockAgent(dir);
    const trace = join(dir, "prompt-trace.txt");
    const outcome = await runAcpPrompt(agentInput(script, dir, { prompt: "PLAIN-TASK", trace }));
    expect(outcome.continuation).toBe("load_failed");
    const sent = readFileSync(trace, "utf8");
    expect(sent).toContain("PLAIN-TASK");
  });
});

it.skipIf(!isMacOsSandboxAvailable())("sends only the incremental prompt on successful ACP load", async () => {
  const dir = tempDir("jinn-acp-loaded-");
  const trace = join(dir, "trace");
  const result = await runAcpPrompt(agentInput(writeMockAgent(dir, true), dir, {
    prompt: "INCREMENTAL", freshFallbackPrompt: "FULL-CONTEXT", trace,
  }));
  expect(result.continuation).toBe("loaded");
  expect(readFileSync(trace, "utf8")).toContain("PROMPT:INCREMENTAL");
});

it.skipIf(!isMacOsSandboxAvailable()).each([true, false])("群聊 ACP 续接 %s，最终清理和实际输入回执一致", async load => {
  const { PartnerRuntimeRegistry, roomPartner } = await import("../src/main/partners/runtimeRegistry");
  const { resolveJinnPaths } = await import("../src/main/storage/paths");
  const dir = tempDir("jinn-room-acp-");
  const partner = roomPartner({
    id: "mock", name: "测试", role: "worker", runtime: "acp", model: null, enabled: true,
    acpCommand: process.execPath, acpArgs: [writeMockAgent(dir, load)], acpMode: "yolo",
    description: "", defaultCwd: null, promptFile: "", allowedTools: null, defaultSkills: [],
  }, true);
  const adapter = new PartnerRuntimeRegistry().get("acp")!;
  const cleanup: boolean[] = [];
  const ctx = { appVersion: "2.0.0", paths: resolveJinnPaths({ homeDir: dir }) } as import("../src/main/partners/runtimeRegistry").PartnerRuntimeContext;
  const out = await adapter.chatTurn!({
    partner, prompt: "incremental", persona: "", cwd: dir, authorizedRoots: [dir],
    externalSessionId: "abc", registerCancel: () => undefined, isCancelled: () => false,
    room: { freshPrompt: "full", cleanup: value => cleanup.push(value) },
  }, ctx);
  expect(out.receipt).toMatchObject({ continuation: load ? "loaded" : "load_failed", cleanupConfirmed: true, outputComplete: true });
  expect(out.text).toBe(load ? "echo:incremental" : "echo:full");
  expect(cleanup).toEqual([true]);
});
