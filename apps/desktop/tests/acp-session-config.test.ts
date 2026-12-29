import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { SessionConfigOption } from "@agentclientprotocol/sdk";
import {
  describeAcpAuthMethodUnavailable,
  findModeOption,
  findModelOption,
  formatAcpProbeFailure,
  formatAcpRunFailure,
  matchConfigChoice,
  probeAcpAgent,
  runAcpPrompt,
  summarizeConfigOption,
  sessionConfigOptions,
} from "../src/main/partners/acpClient";
import { PartnerRuntimeRegistry, type PartnerRuntimeContext } from "../src/main/partners/runtimeRegistry";
import { acpRunEnd } from "../src/main/partners/workerRunEnd";
import { sandboxedChildEnv } from "../src/main/safety/processSandbox";
import { isMacOsSandboxAvailable } from "../src/main/safety/seatbeltSandbox";
import { mergePartner } from "../src/main/storage/partnerConfig";

/**
 * P2：ACP 会话配置选项（模型发现与选择）、标准续接与 systemPrompt persona 的
 * 纯函数规则，以及一台 mock ACP 代理走完整 initialize→new→set_config_option→
 * prompt→close 链的协议集成。协议形状来自 @agentclientprotocol/sdk 2.12.1 的
 * 生成类型，不是猜的。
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

const MODEL_OPTION: SessionConfigOption = {
  id: "model",
  name: "Model",
  category: "model",
  type: "select",
  currentValue: "model-a",
  options: [
    { value: "model-a", name: "Model A", description: "first" },
    { value: "model-b", name: "Model B", description: null },
  ],
};

describe("会话配置选项的读取与匹配（纯函数）", () => {
  it("多个 Agent 登录方式必须提示选择，不按列表顺序猜测", () => {
    const message = describeAcpAuthMethodUnavailable([
      { id: "oauth", name: "Browser OAuth", description: "Sign in with a browser" },
      { id: "device", name: "Device code", description: "Use a one-time device code" },
    ]);
    expect(message).toContain("多个 ACP Agent 认证方式");
    expect(message).toContain("Browser OAuth [oauth] (agent) — Sign in with a browser");
    expect(message).toContain("Device code [device] (agent) — Use a one-time device code");
  });

  it("terminal 认证方式明确说明交互终端桥未启用", () => {
    const message = describeAcpAuthMethodUnavailable([
      { type: "terminal", id: "terminal-login", name: "Terminal login", args: ["login"] },
    ]);
    expect(message).toContain("terminal 交互式认证方式");
    expect(message).toContain("Terminal login [terminal-login] (terminal)");
  });

  it("findModelOption：category=model 优先，无名目时回退到名字含 model 的 select，否则没有", () => {
    const modeOption: SessionConfigOption = { id: "mode", name: "Mode", category: "mode", type: "select", currentValue: "code", options: [{ value: "code", name: "Code" }] };
    const namedOption: SessionConfigOption = { id: "llm", name: "Language model", type: "select", currentValue: "x", options: [{ value: "x", name: "X" }] };
    const boolOption: SessionConfigOption = { id: "toggle", name: "model switch", category: "model", type: "boolean", currentValue: true };
    expect(findModelOption([modeOption, MODEL_OPTION])?.id).toBe("model");
    expect(findModelOption([modeOption, namedOption])?.id).toBe("llm");
    // category=model 的布尔项不是模型选择；名字含 model 的布尔项同样不是。
    expect(findModelOption([modeOption, boolOption, namedOption])?.id).toBe("llm");
    expect(findModelOption([modeOption])).toBeNull();
    // model_config 类目是配置项不是模型项；复数与 model_config 都不抢。
    const modelConfig: SessionConfigOption = { id: "mcfg", name: "Model config", category: "model_config", type: "select", currentValue: "x", options: [{ value: "x", name: "X" }] };
    expect(findModelOption([modelConfig, MODEL_OPTION])?.id).toBe("model");
    expect(findModelOption([modelConfig])).toBeNull();
    // 模式的查找不吃 Model 的近形，也不放过复数名。
    const modes: SessionConfigOption = { id: "modes", name: "Modes", category: null, type: "select", currentValue: "a", options: [{ value: "a", name: "A" }] };
    expect(findModeOption([MODEL_OPTION, modes])?.id).toBe("modes");
    // "Model" is not a mode, whatever its letters say.
    expect(findModeOption([MODEL_OPTION])).toBeNull();
    expect(findModeOption([modeOption])?.id).toBe("mode");
  });

  it("matchConfigChoice：精确 value、精确 name（大小写不敏感）、唯一包含命中；多重包含拒绝", () => {
    expect(matchConfigChoice(MODEL_OPTION, "model-b")).toEqual({ kind: "matched", value: "model-b" });
    expect(matchConfigChoice(MODEL_OPTION, "model a")).toEqual({ kind: "matched", value: "model-a" });
    expect(matchConfigChoice(MODEL_OPTION, "a")).toEqual({ kind: "matched", value: "model-a" });
    // "model" 同时包含于两个候选：不猜，报歧义。
    expect(matchConfigChoice(MODEL_OPTION, "model")).toEqual({
      kind: "ambiguous",
      candidates: ["Model A（model-a）", "Model B（model-b）"],
    });
    expect(matchConfigChoice(MODEL_OPTION, "opus")).toEqual({
      kind: "none",
      candidates: ["Model A（model-a）", "Model B（model-b）"],
    });
  });

  it("summarizeConfigOption：分组候选拍平、当前值解析成名字、布尔项无候选", () => {
    const grouped: SessionConfigOption = {
      id: "model",
      name: "Model",
      category: "model",
      type: "select",
      currentValue: "b2",
      options: [
        { group: "g1", name: "Fast", options: [{ value: "a1", name: "A1" }] },
        { group: "g2", name: "Strong", options: [{ value: "b2", name: "B2" }] },
      ],
    };
    expect(summarizeConfigOption(grouped)).toMatchObject({
      current: "Strong · B2",
      choices: [
        { value: "a1", name: "Fast · A1", current: false },
        { value: "b2", name: "Strong · B2", current: true },
      ],
    });
    const toggle: SessionConfigOption = { id: "web", name: "Web search", type: "boolean", currentValue: false };
    expect(summarizeConfigOption(toggle)).toMatchObject({ type: "boolean", current: null, choices: [] });
  });
});

describe("acpRunEnd 回执折叠宿主说明", () => {
  it("模型与续接说明前置，之后才是代理自己的话", () => {
    const { summary } = acpRunEnd(
      { stopReason: "end_turn", exitCode: 0, text: "完成了。", stderr: "", hostNotes: ["配置的模型「x」不在代理提供的模型清单（A）中，按代理当前模型「A」运行。"] },
      false,
      0,
    );
    expect(summary.startsWith("配置的模型")).toBe(true);
    expect(summary).toContain("完成了。");
    expect(summary).not.toContain("需要用户决定");
  });
});

/** 一台会说 ACP 的 mock 代理：按场景声明能力，回显它收到的会话要素。 */
function writeMockAgent(dir: string): string {
  const script = join(dir, "mock-acp-agent.cjs");
  writeFileSync(
    script,
    `const readline = require("node:readline");
const scenarioArg = process.argv.find((arg) => arg.startsWith("--scenario="));
const scenario = scenarioArg ? scenarioArg.split("=")[1] : "basic";
const traceArg = process.argv.find((arg) => arg.startsWith("--trace="));
const traceFile = traceArg ? traceArg.slice("--trace=".length) : null;
const state = {
  current: "model-a",
  mode: "default",
  sessionId: "sess-mock-1",
  systemPrompt: null,
  loaded: false,
  continuedBy: "new",
  authenticated: false,
};
function send(msg) { process.stdout.write(JSON.stringify(msg) + "\\n"); }
function modelOptions() {
  return [{ value: "model-a", name: "Model A" }, { value: "model-b", name: "Model B" }];
}
function configOptions() {
  const options = [{ id: "model", name: "Model", category: "model", type: "select", currentValue: state.current, options: modelOptions() }];
  if (scenario !== "legacy") {
    options.push({ id: "mode", name: "Mode", category: "mode", type: "select", currentValue: state.mode, options: [{ value: "default", name: "Default" }, { value: "yolo", name: "YOLO" }] });
  }
  return options;
}
function legacyModes() {
  return { currentModeId: state.mode, availableModes: [{ id: "default", name: "Default" }, { id: "bypass", name: "Bypass permissions" }] };
}
const rl = readline.createInterface({ input: process.stdin, terminal: false });
rl.on("line", (line) => {
  let msg;
  try { msg = JSON.parse(line); } catch { return; }
  if (!msg || msg.id === undefined || typeof msg.method !== "string") return;
  if (traceFile) require("node:fs").appendFileSync(traceFile, msg.method + "\\n");
  const reply = (result) => send({ jsonrpc: "2.0", id: msg.id, result });
  switch (msg.method) {
    case "initialize":
      if (process.argv.includes("--denied-keychain")) process.stderr.write("private fork/exec /usr/bin/security: operation not permitted\\n");
      reply({
        protocolVersion: 1,
        agentCapabilities: {
          loadSession: scenario === "load" || scenario === "loadfail" || scenario === "bothfail",
          // The noprompt agent never declared the systemPrompt capability: whatever the client
          // sends must arrive through the prompt text instead.
          sessionCapabilities: {
            ...(scenario === "noclose" ? {} : { close: {} }),
            ...(scenario === "loadfail" || scenario === "bothfail" ? { resume: {} } : {}),
            ...(scenario === "noprompt" ? {} : { systemPrompt: {} }),
          },
        },
        agentInfo: { name: "mock-acp", version: "0.1.0" },
        authMethods: scenario === "authmultiple"
          ? [{ id: "oauth-login", name: "Browser OAuth", description: "Sign in with a browser" }, { id: "device-code", name: "Device code", description: "Use a one-time device code" }]
          : scenario === "authnew" || scenario === "authprompt" ? [{ id: "oauth-login", name: "OAuth login" }] : [],
      });
      break;
    case "authenticate":
      state.authenticated = true;
      reply({});
      break;
    case "session/new": {
      if ((scenario === "authnew" || scenario === "authmultiple") && !state.authenticated) {
        send({ jsonrpc: "2.0", id: msg.id, error: { code: -32000, message: "Authentication required" } });
        break;
      }
      state.systemPrompt = msg.params && msg.params.systemPrompt && msg.params.systemPrompt.content
        ? msg.params.systemPrompt.content.map((block) => block.text).join("")
        : null;
      state.continuedBy = "new";
      reply({ sessionId: state.sessionId, modes: scenario === "legacy" ? legacyModes() : [], configOptions: configOptions() });
      break;
    }
    case "session/load":
      if (scenario === "loadfail" || scenario === "bothfail") {
        send({ jsonrpc: "2.0", id: msg.id, error: { code: -32000, message: "stored session could not be restored" } });
        break;
      }
      state.loaded = true;
      state.continuedBy = "loaded";
      // The loaded session keeps the id the client asked to load; updates route by it.
      if (msg.params && typeof msg.params.sessionId === "string") state.sessionId = msg.params.sessionId;
      if (msg.params && msg.params.systemPrompt && msg.params.systemPrompt.content) {
        state.systemPrompt = msg.params.systemPrompt.content.map((block) => block.text).join("");
      }
      reply({ modes: scenario === "legacy" ? legacyModes() : [], configOptions: configOptions() });
      break;
    case "session/resume":
      if (scenario === "bothfail") {
        send({ jsonrpc: "2.0", id: msg.id, error: { code: -32000, message: "resume refused" } });
        break;
      }
      state.continuedBy = "resumed";
      // The resumed session keeps the id the client asked to resume; updates route by it.
      if (msg.params && typeof msg.params.sessionId === "string") state.sessionId = msg.params.sessionId;
      if (msg.params && msg.params.systemPrompt && msg.params.systemPrompt.content) {
        state.systemPrompt = msg.params.systemPrompt.content.map((block) => block.text).join("");
      }
      reply({ modes: scenario === "legacy" ? legacyModes() : [], configOptions: configOptions() });
      break;
    case "session/set_config_option":
      if (msg.params.configId === "model") state.current = String(msg.params.value);
      if (msg.params.configId === "mode") state.mode = String(msg.params.value);
      reply({ configOptions: configOptions() });
      break;
    case "session/set_mode":
      state.mode = String(msg.params.modeId);
      reply({});
      break;
    case "session/prompt": {
      if (scenario === "authprompt" && !state.authenticated) {
        send({ jsonrpc: "2.0", id: msg.id, error: { code: -32000, message: "Authentication required" } });
        break;
      }
      const blocks = Array.isArray(msg.params && msg.params.prompt) ? msg.params.prompt : [];
      const promptText = blocks.map((block) => (block && block.type === "text" ? block.text : "")).join("");
      const echo = "ran=" + state.current + ";mode=" + state.mode + ";persona=" + (state.systemPrompt ?? "none") + ";prompt=" + promptText + ";session=" + state.continuedBy;
      if (scenario === "image") {
        send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: state.sessionId, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "图如下。" } } } });
        send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: state.sessionId, update: { sessionUpdate: "agent_message_chunk", content: { type: "image", data: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==", mimeType: "image/png" } } } });
        send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: state.sessionId, update: { sessionUpdate: "agent_message_chunk", content: { type: "image", data: "R0lGODlhAQABAIAAAP///wAAACH5BAEAAAAALAAAAAABAAEAAAICRAEAOw==", mimeType: "image/gif" } } } });
      }
      send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: state.sessionId, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: echo } } } });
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

describe("mock ACP 代理：标准链路集成", () => {
  const sandboxed = isMacOsSandboxAvailable();

  /** The overrides a test names; everything else is the mock agent's standard launch. */
  type AcpPromptOverrides = {
    readonly prompt?: string;
    readonly persona?: string | null;
    readonly model?: string | null;
    readonly mode?: string | null;
    readonly resumeSessionId?: string | null;
    readonly args?: readonly string[];
    readonly onSessionId?: (sessionId: string) => void | Promise<void>;
    readonly onTextDelta?: (delta: string) => void;
  };

  function agentInput(script: string, cwd: string, extra: AcpPromptOverrides = {}): Parameters<typeof runAcpPrompt>[0] {
    return {
      command: process.execPath,
      args: extra.args ?? [script],
      cwd,
      authorizedRoots: [cwd],
      clientVersion: "2.0.0-test",
      timeoutMs: 30_000,
      prompt: extra.prompt ?? "",
      persona: extra.persona ?? null,
      model: extra.model ?? null,
      mode: extra.mode ?? null,
      resumeSessionId: extra.resumeSessionId ?? null,
      ...(extra.onSessionId ? { onSessionId: extra.onSessionId } : {}),
      ...(extra.onTextDelta ? { onTextDelta: extra.onTextDelta } : {}),
    };
  }

  it("外部 Session 持久化完成前不得发送第一条 prompt", { timeout: 30_000 }, async () => {
    if (!sandboxed) return;
    const dir = tempDir("jinn-acp-session-persist-");
    const script = writeMockAgent(dir);
    let releasePersistence!: () => void;
    let markCallbackEntered!: () => void;
    const persistenceGate = new Promise<void>((resolve) => { releasePersistence = resolve; });
    const callbackEntered = new Promise<void>((resolve) => { markCallbackEntered = resolve; });
    let persisted = false;
    let promptBeforePersistence = false;
    const pending = runAcpPrompt(agentInput(script, dir, {
      prompt: "PERSIST-TASK",
      onSessionId: async () => {
        markCallbackEntered();
        await persistenceGate;
        persisted = true;
      },
      onTextDelta: () => {
        if (!persisted) promptBeforePersistence = true;
      },
    }));
    await callbackEntered;
    await new Promise((resolve) => setTimeout(resolve, 50));
    releasePersistence();
    await pending;
    expect(promptBeforePersistence).toBe(false);
  });

  it("仅在 Agent 声明 sessionCapabilities.close 时调用 session/close", { timeout: 30_000 }, async () => {
    if (!sandboxed) return;
    for (const scenario of ["basic", "noclose"] as const) {
      const dir = tempDir(`jinn-acp-close-${scenario}-`);
      const script = writeMockAgent(dir);
      const traceFile = join(dir, "protocol-trace.txt");
      await runAcpPrompt(agentInput(script, dir, {
        prompt: "CLOSE-CAPABILITY",
        args: [script, `--scenario=${scenario}`, `--trace=${traceFile}`],
      }));
      const trace = readFileSync(traceFile, "utf8");
      expect(trace.includes("session/close")).toBe(scenario === "basic");
    }
  });

  it("模型经 set_config_option 生效、persona 走 systemPrompt 字段、回执给出实际生效模型", { timeout: 30_000 }, async () => {
    const dir = tempDir("jinn-acp-mock-");
    const script = writeMockAgent(dir);
    const outcome: Awaited<ReturnType<typeof runAcpPrompt>> = await runAcpPrompt(
      agentInput(script, dir, { prompt: "TASK-1", persona: "做好设计", model: "model-b" }),
    );
    expect(outcome.exitCode).toBe(0);
    expect(outcome.stopReason).toBe("end_turn");
    expect(outcome.continuation).toBe("new");
    expect(outcome.modelNote).toBeNull();
    expect(outcome.effectiveModel).toBe("Model B");
    expect(outcome.agent).toMatchObject({ name: "mock-acp", loadSession: false, systemPrompt: true });
    // The mock echoes what the session actually carried.
    expect(outcome.text).toContain("ran=model-b");
    expect(outcome.text).toContain("persona=做好设计");
    expect(outcome.text).toContain("prompt=TASK-1");
  });
  it("agent_message_chunk 的 image 内容块随回执返回，文本块不受影响", { timeout: 30_000 }, async () => {
    if (!sandboxed) return;
    const dir = tempDir("jinn-acp-image-");
    const script = writeMockAgent(dir);
    const outcome: Awaited<ReturnType<typeof runAcpPrompt>> = await runAcpPrompt(
      agentInput(script, dir, { prompt: "PIC-TASK", args: [script, "--scenario=image"] }),
    );
    expect(outcome.exitCode).toBe(0);
    expect(outcome.text).toContain("ran=");
    expect(outcome.images).toHaveLength(2);
    expect(outcome.images[0]).toMatchObject({ mimeType: "image/png" });
    expect(outcome.images[0]?.dataBase64.startsWith("iVBORw0KGgo")).toBe(true);
    expect(outcome.images[1]).toMatchObject({ mimeType: "image/gif" });
  });
  it("多个 ACP Agent 认证选项不猜测，诊断中保留可读名称和说明", { timeout: 30_000 }, async () => {
    if (!sandboxed) return;
    const dir = tempDir("jinn-acp-authmultiple-");
    const script = writeMockAgent(dir);
    const traceFile = join(dir, "protocol-trace.txt");
    await expect(runAcpPrompt(agentInput(script, dir, {
      prompt: "AUTH-MULTIPLE",
      args: [script, "--scenario=authmultiple", `--trace=${traceFile}`],
    }))).rejects.toThrow(/auth_method_unavailable.*Browser OAuth.*Sign in with a browser.*Device code.*one-time device code/s);
    const trace = readFileSync(traceFile, "utf8");
    expect(trace.includes("authenticate")).toBe(false);
  });

  it.skipIf(!sandboxed)("认证受钥匙串隔离阻止时不发问题、不选择认证方式、不回传诊断原文", async () => {
    const dir = tempDir("jinn-acp-denied-");
    const script = writeMockAgent(dir);
    const trace = join(tempDir("jinn-acp-trace-"), "trace");
    await expect(runAcpPrompt({ ...agentInput(script, dir, {
      prompt: "private prompt",
      args: [script, "--scenario=authmultiple", "--denied-keychain", `--trace=${trace}`],
    }), readOnlyWorkspace: true })).rejects.toMatchObject({
      name: "AcpKeychainDeniedError", message: expect.not.stringContaining("private"),
    });
    expect(readFileSync(trace, "utf8")).not.toMatch(/authenticate|session\/prompt/);
  });

  it("按 ACP 公布的 OAuth 方法处理 session/new 与 prompt 的认证要求", { timeout: 30_000 }, async () => {
    if (!sandboxed) return;
    for (const scenario of ["authnew", "authprompt"] as const) {
      const dir = tempDir(`jinn-acp-${scenario}-`);
      const script = writeMockAgent(dir);
      if (scenario === "authnew") {
        const probe = await probeAcpAgent({
          command: process.execPath,
          args: [script, `--scenario=${scenario}`],
          cwd: dir,
          clientVersion: "2.0.0-test",
        });
        expect(probe.agent?.name).toBe("mock-acp");
      }
      const outcome = await runAcpPrompt(
        agentInput(script, dir, { prompt: "AUTH-TASK", args: [script, `--scenario=${scenario}`] }),
      );
      expect(outcome.stopReason).toBe("end_turn");
      expect(outcome.text).toContain("prompt=AUTH-TASK");
    }
  });

  it("配置的模型不在清单中：拒绝执行", { timeout: 30_000 }, async () => {
    if (!sandboxed) return;
    const dir = tempDir("jinn-acp-miss-");
    const script = writeMockAgent(dir);
    await expect(runAcpPrompt(agentInput(script, dir, { prompt: "TASK-2", model: "opus-x" }))).rejects.toThrow("session_config_invalid");
  });

  it("多候选包含匹配不猜：回执说明歧义且不改模型", { timeout: 30_000 }, async () => {
    if (!sandboxed) return;
    const dir = tempDir("jinn-acp-amb-");
    const script = writeMockAgent(dir);
    await expect(runAcpPrompt(agentInput(script, dir, { prompt: "TASK-3", model: "model" }))).rejects.toThrow("session_config_invalid");
  });

  it("上一轮会话按能力续接：loadSession=true 走 session/load；否则新会话并如实说明", { timeout: 60_000 }, async () => {
    if (!sandboxed) return;
    const loadDir = tempDir("jinn-acp-load-");
    const loadScript = writeMockAgent(loadDir);
    const loaded = await runAcpPrompt(
      agentInput(loadScript, loadDir, { prompt: "接着做", resumeSessionId: "sess-prev", model: "model-a", args: [loadScript, "--scenario=load"] }),
    );
    expect(loaded.continuation).toBe("loaded");
    expect(loaded.modelNote).toBeNull();
    expect(loaded.text).toContain("session=loaded");

    const basicDir = tempDir("jinn-acp-noload-");
    const basicScript = writeMockAgent(basicDir);
    const unsupported = await runAcpPrompt(
      agentInput(basicScript, basicDir, { prompt: "接着做", resumeSessionId: "sess-prev" }),
    );
    expect(unsupported.continuation).toBe("unsupported");
    // The receipt says the partner does not remember the previous round.
    expect(unsupported.modelNote).toContain("代理不支持会话续接");
    expect(unsupported.text).toContain("session=new");
  });

  it("代理不声明 systemPrompt：persona 以文本前置到达，绝不被静默丢弃", { timeout: 30_000 }, async () => {
    if (!sandboxed) return;
    const dir = tempDir("jinn-acp-noprompt-");
    const script = writeMockAgent(dir);
    const outcome = await runAcpPrompt(
      agentInput(script, dir, { prompt: "TASK-7", persona: "做好审查", model: "model-a", args: [script, "--scenario=noprompt"] }),
    );
    expect(outcome.agent?.systemPrompt).toBe(false);
    expect(outcome.modelNote).toBeNull();
    // The mock echoes the prompt it received verbatim: the persona must be inside it.
    expect(outcome.text).toContain("[伙伴职责]");
    expect(outcome.text).toContain("做好审查");
    expect(outcome.text).toContain("[委派任务]");
    expect(outcome.text).toContain("TASK-7");
    expect(outcome.text).toContain("persona=none");
  });

  it("load 失败改试已声明的 resume（成功则续接）；两者都失败回退新会话并标 load_failed", { timeout: 60_000 }, async () => {
    if (!sandboxed) return;
    const retryDir = tempDir("jinn-acp-loadretry-");
    const retryScript = writeMockAgent(retryDir);
    const retried = await runAcpPrompt(
      agentInput(retryScript, retryDir, { prompt: "接着做", resumeSessionId: "sess-prev", args: [retryScript, "--scenario=loadfail"] }),
    );
    expect(retried.continuation).toBe("resumed");
    expect(retried.modelNote).toBeNull();
    expect(retried.text).toContain("session=resumed");

    const bothDir = tempDir("jinn-acp-bothfail-");
    const bothScript = writeMockAgent(bothDir);
    const failed = await runAcpPrompt(
      agentInput(bothScript, bothDir, { prompt: "接着做", resumeSessionId: "sess-prev", args: [bothScript, "--scenario=bothfail"] }),
    );
    expect(failed.continuation).toBe("load_failed");
    expect(failed.modelNote).toContain("上次会话未能续接");
    expect(failed.text).toContain("session=new");
  });

  it("探测：initialize + session/new 即得代理能力与模型清单，不留会话", { timeout: 30_000 }, async () => {
    if (!sandboxed) return;
    const dir = tempDir("jinn-acp-probe-");
    const script = writeMockAgent(dir);
    const probe = await probeAcpAgent({
      command: process.execPath,
      args: [script],
      cwd: dir,
      clientVersion: "2.0.0-test",
    });
    expect(probe.agent).toMatchObject({ name: "mock-acp", version: "0.1.0", systemPrompt: true });
    const models = probe.options.find((option) => option.category === "model");
    expect(models?.current).toBe("Model A");
    expect(models?.choices.map((choice) => choice.value)).toEqual(["model-a", "model-b"]);
    const modes = probe.options.find((option) => option.category === "mode");
    expect(modes?.current).toBe("Default");
    expect(modes?.choices.map((choice) => choice.value)).toEqual(["default", "yolo"]);
  });

  it("会话模式经 set_config_option 生效；不在清单中不猜并说明", { timeout: 30_000 }, async () => {
    if (!sandboxed) return;
    const dir = tempDir("jinn-acp-mode-");
    const script = writeMockAgent(dir);
    const on = await runAcpPrompt(agentInput(script, dir, { prompt: "TASK-4", mode: "yolo" }));
    expect(on.modelNote).toBeNull();
    expect(on.effectiveMode).toBe("YOLO");
    expect(on.text).toContain("mode=yolo");

    await expect(runAcpPrompt(agentInput(script, dir, { prompt: "TASK-5", mode: "plan" }))).rejects.toThrow("session_config_invalid");
  });

  it("老式代理（modes + set_mode）：模式经 session/set_mode 生效，探测可见 legacy 模式清单", { timeout: 30_000 }, async () => {
    if (!sandboxed) return;
    const dir = tempDir("jinn-acp-legacy-");
    const script = writeMockAgent(dir);
    const outcome = await runAcpPrompt(agentInput(script, dir, { prompt: "TASK-6", mode: "bypass", args: [script, "--scenario=legacy"] }));
    expect(outcome.effectiveMode).toBe("Bypass permissions");
    expect(outcome.modelNote).toBeNull();
    expect(outcome.text).toContain("mode=bypass");

    const probe = await probeAcpAgent({ command: process.execPath, args: [script, "--scenario=legacy"], cwd: dir, clientVersion: "2.0.0-test" });
    expect(probe.modes?.map((mode) => mode.id)).toEqual(["default", "bypass"]);
    expect(probe.modes?.find((mode) => mode.current)?.id).toBe("default");
  });

  it("握手期子进程提前退出时保留真实退出码与 stderr，不再被裸 ACP connection closed 掩盖", { timeout: 15_000 }, async () => {
    if (!sandboxed) return;
    const dir = tempDir("jinn-acp-early-exit-");
    const crashScript = join(dir, "crash-acp.cjs");
    writeFileSync(crashScript, 'process.stderr.write("FATAL_ACP_BOOT_REASON\\n"); process.exit(42);\n');
    await expect(
      probeAcpAgent({ command: process.execPath, args: [crashScript], cwd: dir, clientVersion: "2.0.0-test" }),
    ).rejects.toThrow(/FATAL_ACP_BOOT_REASON/);
  });
});

 describe("legacy ACP model discovery", () => {
  const legacy = { configOptions: [], models: { currentModelId: "b", availableModels: [{ modelId: "a", name: "A" }, { modelId: "b", name: "B" }] } };
  it("normalizes advertised legacy choices", () => {
    const model = findModelOption(sessionConfigOptions(legacy));
    expect(model).toBeDefined();
    expect(summarizeConfigOption(model!).choices.map(c => [c.value, c.current])).toEqual([["a", false], ["b", true]]);
  });
  it("prefers modern model options", () => {
    expect(sessionConfigOptions({...legacy, configOptions: [MODEL_OPTION]})).toEqual([MODEL_OPTION]);
  });
  it("does not invent model choices", () => {
    expect(sessionConfigOptions({})).toEqual([]);
  });
});

describe("ACP 沙箱 TLS 证书与运行失败透出", () => {
  it("sandboxedChildEnv：macOS 未显式设置 SSL_CERT_FILE 时注入系统根证书，已有配置保持原样", () => {
    const custom = sandboxedChildEnv({ PATH: "/usr/bin", SSL_CERT_FILE: "/custom/ca.pem" });
    expect(custom.SSL_CERT_FILE).toBe("/custom/ca.pem");
    const fallback = sandboxedChildEnv({ PATH: "/usr/bin" });
    if (process.platform === "darwin") {
      expect(fallback.SSL_CERT_FILE).toBe("/etc/ssl/cert.pem");
    }
  });

  it("formatAcpProbeFailure：认证方式不可用时保留独立错误码和终端登录指引", () => {
    const text = formatAcpProbeFailure("mock-acp", new Error("[auth_method_unavailable] 多个 Agent 认证选项"));
    expect(text).toContain("[auth_method_unavailable]");
    expect(text).toContain("按诊断中列出的方式完成该 Agent 自身认证");
  });

  it("formatAcpRunFailure：保留 JSON-RPC data.message、失败前输出与 stderr，不再只剩裸 Internal error", () => {
    const err = Object.assign(new Error("Internal error"), {
      code: -32603,
      data: { message: "Codex turn failed.", details: "workspace routing discovery failed" },
    });
    const text = formatAcpRunFailure(
      err,
      "[SYSTEM_ERROR] Prompt failed",
      "Codex can't reach chatgpt.com (workspace routing discovery failed)",
    );
    expect(text).toContain("Internal error");
    expect(text).toContain("Codex turn failed.");
    expect(text).toContain("workspace routing discovery failed");
    expect(text).toContain("Codex can't reach chatgpt.com");
    expect(text).toContain("[SYSTEM_ERROR] Prompt failed");
  });

  it("mergePartner：非布尔值 readOnlyWorkspace 拒绝修改", () => {
    const created = mergePartner(null, {
      id: "agy-worker",
      name: "Antigravity",
      role: "worker",
      runtime: "acp",
      description: "test",
    });
    expect(created.readOnlyWorkspace).toBe(false);
    expect(() => mergePartner(created, { id: "agy-worker", readOnlyWorkspace: "yes" as unknown as boolean })).toThrow(
      "只读工作区开关必须是布尔值",
    );
  });
});

describe("ACP 列表轻量健康检查与按需深度连接探测分离", () => {
  it("checkPartnerHealth 零进程零会话检查：不拉起外部命令，深度探测后自动展示缓存结果", { timeout: 30_000 }, async () => {
    const dir = tempDir("jinn-acp-health-lightweight-");
    const sentinel = join(dir, "spawned.flag");
    const mockAgent = writeMockAgent(dir);
    // Wrapper records every actual process spawn into `sentinel` before running the mock ACP agent.
    const spyScript = join(dir, "spy-acp.cjs");
    writeFileSync(
      spyScript,
      `const fs = require("node:fs");\nfs.appendFileSync(${JSON.stringify(sentinel)}, "1\\n");\nrequire(${JSON.stringify(mockAgent)});\n`,
    );

    const registry = new PartnerRuntimeRegistry();
    const adapter = registry.get("acp")!;
    const ctx = {
      paths: { homeDir: dir },
      appVersion: "2.0.0-test",
    } as unknown as PartnerRuntimeContext;

    const missing = await adapter.checkPartnerHealth(
      mergePartner(null, { id: "acp-empty", name: "空命令", role: "worker", runtime: "acp", description: "test" }),
      ctx,
    );
    expect(missing.ok).toBe(false);
    expect(missing.detail).toContain("ACP 伙伴未配置启动命令");

    const notFound = await adapter.checkPartnerHealth(
      mergePartner(null, { id: "acp-bad", name: "不存在", role: "worker", runtime: "acp", acpCommand: "definitely-nonexistent-acp-bin-xyz", description: "test" }),
      ctx,
    );
    expect(notFound.ok).toBe(false);
    expect(notFound.detail).toContain("未在本机找到 ACP 命令");

    const configured = mergePartner(null, {
      id: "acp-spy",
      name: "Spy ACP",
      role: "worker",
      runtime: "acp",
      acpCommand: process.execPath,
      acpArgs: [spyScript],
      description: "test",
    });

    // 1. Lightweight health check must NOT spawn the external process or open an ACP session.
    const light = await adapter.checkPartnerHealth(configured, ctx);
    expect(light.ok).toBe(true);
    expect(light.detail).toContain("未主动连接");
    expect(existsSync(sentinel)).toBe(false);

    // 2. Explicit probeSessionConfig spawns once, opens/closes session, and caches the result.
    const probe = await adapter.probeSessionConfig!(configured, ctx, false);
    expect(probe.agent?.name).toBe("mock-acp");
    expect(existsSync(sentinel)).toBe(true);

    // 3. Subsequent lightweight health check reads the cache without spawning again.
    rmSync(sentinel, { force: true });
    const cachedHealth = await adapter.checkPartnerHealth(configured, ctx);
    expect(cachedHealth.ok).toBe(true);
    expect(cachedHealth.detail).toContain("ACP 连接已验证（mock-acp，缓存中）");
    expect(existsSync(sentinel)).toBe(false);
  });
});
