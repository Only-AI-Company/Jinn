import { mkdtempSync, rmSync } from "node:fs";
import type { ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AgentSessionEvent } from "@earendil-works/pi-coding-agent";
import type { Api, Model } from "@earendil-works/pi-ai";
import { afterEach, describe, expect, it } from "vitest";
import { recoveryContinuationText } from "../src/main/pi/inferenceRecovery";
import type { ChatStreamEvent } from "../src/shared/chatStream";
import type { ModelSelection } from "../src/shared/domain";
import type { RunTelemetryInput } from "../src/main/storage/telemetryInput";
import type { MessageAcceptance } from "../src/main/pi/turnInput";
import {
  createModelRecoveryPolicy,
  inferModelTier,
  ModelResolver,
  type CapabilityRuntime,
} from "../src/main/providers/modelPolicy";
import { validateUiConfigPatch } from "../src/main/safety/toolGrants";
import { DEFAULT_APP_CONFIG } from "../src/main/storage/configDefaults";
import { sseFinish, sseStart, sseText, sseToolCalls, toolResultTexts, userTexts } from "./helpers/fakeModel";
import { bootLiveHost, type LiveHostRig } from "./helpers/liveHost";

/**
 * 主脑智能分档（ModelPolicy/ModelResolver）、限流与断流后的安全续跑、Magpie 会话追踪头。
 * 全部跑在真实主进程栈上：临时 ~/.jinn、真实 Pi 会话树、真实 SQLite、本地假模型端点。
 */

let rig: LiveHostRig | null = null;
const tempDirs: string[] = [];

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

function tempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function outcomeOf(accepted: MessageAcceptance) {
  expect(accepted.kind).toBe("started");
  return accepted.kind === "started" ? accepted.outcome : Promise.reject(new Error("not started"));
}

const FALLBACK: ModelSelection = { provider: "live-local", modelId: "live-model-b" };
const CRITICAL: ModelSelection = { provider: "live-local", modelId: "live-model-critical" };

async function bootWithTiers(): Promise<LiveHostRig> {
  const host = await bootLiveHost();
  rig = host;
  await rig.providerManager.addModel("live-local", { id: "live-model-b", name: "备用模型" });
  await rig.providerManager.addModel("live-local", { id: "live-model-critical", name: "拍板模型" });
  rig.configStore.updateConfig({
    modelPolicy: {
      fast: { primary: FALLBACK },
      reasoning: { primary: rig.model, fallback: [FALLBACK] },
      critical: { primary: CRITICAL, allowQualityDowngrade: false },
      vision: { primary: rig.visionModel },
    },
  });
  return rig;
}

function responderFor(rigHost: LiveHostRig, script: (modelId: string, index: number, res: ServerResponse) => void): void {
  rigHost.onRespond(({ request, res, index }) => {
    script(String(request.model ?? ""), index, res);
  });
}

function rateLimited(res: ServerResponse): void {
  res.writeHead(429, { "Content-Type": "application/json" });
  res.end(JSON.stringify({ error: { message: "rate limit exceeded: too many requests", type: "rate_limit_error" } }));
}

function textReply(res: ServerResponse, text: string): void {
  sseStart(res);
  sseText(res, text);
  sseFinish(res, "stop");
}

const IMAGE_ATTACHMENT = { dataBase64: "AA==", mimeType: "image/png" } as const;

describe("四档模型策略（ModelResolver）", () => {
  it("按纯规则推断档位：图片 → vision；D3 后触发来源不再降档，默认 reasoning", () => {
    expect(inferModelTier({ hasImages: true })).toBe("vision");
    expect(inferModelTier({})).toBe("reasoning");
  });

  it("默认配置没有配置任何档位，validateUiConfigPatch 放行 modelPolicy 字段", () => {
    expect(DEFAULT_APP_CONFIG.modelPolicy).toEqual({});
    expect(() => validateUiConfigPatch({ modelPolicy: {} })).not.toThrow();
    expect(() => validateUiConfigPatch({ approvedToolGrants: [] })).toThrow(/受保护的配置字段/);
  });

  it("用户消息与 rhythm 同走 reasoning 档主模型（D3 取消触发源降档），带图消息强制匹配 vision 档", async () => {
    const host = await bootWithTiers();
    const resolver = new ModelResolver(host.configStore, host.providerManager);
    const thread = await host.sessionHost.createThread({ title: "分档" });

    const reasoning = await resolver.resolveTurnPlan({ thread });
    expect(reasoning.tier).toBe("reasoning");
    expect(reasoning.source).toBe("policy");
    expect(reasoning.primary).toEqual(host.model);

    const rhythmPlan = await resolver.resolveTurnPlan({ thread, triggerSource: "rhythm" });
    expect(rhythmPlan.tier).toBe("reasoning");
    expect(rhythmPlan.primary).toEqual(host.model);

    const vision = await resolver.resolveTurnPlan({ thread, images: [IMAGE_ATTACHMENT] });
    expect(vision.tier).toBe("vision");
    expect(vision.primary).toEqual(host.visionModel);
  });

    it("伙伴命名的快模型在自主触发上按其所属档位执行（S1 review R-3）", async () => {
    const host = await bootWithTiers();
    const resolver = new ModelResolver(host.configStore, host.providerManager);
    // Give the boss partner a fast-tier named model.
    host.configStore.upsertPartner({ id: "boss", name: "主 Agent", model: FALLBACK });
    const thread = await host.sessionHost.createThread({ title: "伙伴命名" });
    const plan = await resolver.resolveTurnPlan({ thread, triggerSource: "rhythm" });
    expect(plan.source).toBe("partner_override");
    expect(plan.tier).toBe("fast");
    expect(plan.primary).toEqual(FALLBACK);
  });

  it("显式模型优先，且归属其所在档位；带图的显式文本模型自动落到 vision 档候选链", async () => {
    const host = await bootWithTiers();
    const resolver = new ModelResolver(host.configStore, host.providerManager);
    const thread = await host.sessionHost.createThread({ title: "显式" });

    const explicit = await resolver.resolveTurnPlan({ thread, explicit: FALLBACK });
    expect(explicit.tier).toBe("fast");
    expect(explicit.source).toBe("explicit");
    expect(explicit.primary).toEqual(FALLBACK);

    // 显式选了 critical 档主模型：本轮按 critical 档执行（禁止降级，无备用链）。
    const critical = await resolver.resolveTurnPlan({ thread, explicit: CRITICAL });
    expect(critical.tier).toBe("critical");
    expect(critical.primary).toEqual(CRITICAL);
    expect(critical.fallbacks).toEqual([]);
    expect(critical.allowQualityDowngrade).toBe(false);

    const override = await resolver.resolveTurnPlan({ thread, explicit: host.model, images: [IMAGE_ATTACHMENT] });
    expect(override.tier).toBe("vision");
    expect(override.source).toBe("vision_override");
    expect(override.primary).toEqual(host.visionModel);
  });

  it("生图模型不能作为对话模型：候选预检拒绝，显式选择快速失败并保留输入", async () => {
    const { checkModelCandidate } = await import("../src/main/providers/modelPolicy");
    // pi-ai 的类型元数据（models.dev 的 type: "image"），构造为真实的 AnyModel 形状。
    const imageEntry = {
      type: "image" as const,
      id: "gemini-2.5-flash-image",
      name: "Gemini 2.5 Flash Image",
      api: "google-generative-ai" as const,
      provider: "google",
      baseUrl: "https://generativelanguage.googleapis.com",
      input: ["text" as const],
      output: ["image" as const],
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    };
    // 运行时声明返回对话模型、实际交出生图条目——「说谎的运行时」正是这条防线存在的失败类
    // （Jinn 目录往返丢 type 的形状）。这里必须如实造出那个说谎形状。
    const lyingRuntime: CapabilityRuntime = {
      getModel: () => imageEntry as unknown as Model<Api>,
      hasConfiguredAuth: () => true,
    };
    const rejection = checkModelCandidate(lyingRuntime, { provider: "google", modelId: imageEntry.id });
    expect(rejection).toMatchObject({ ok: false, reason: "image_model" });

    const resolver = new ModelResolver(
      {
        getConfig: () => ({ modelPolicy: {} }),
        getPartner: () => null,
      } as unknown as ConstructorParameters<typeof ModelResolver>[0],
      {
        ensureRuntime: async () => lyingRuntime,
        getVaultStatus: () => ({ status: "ready" }),
      } as unknown as ConstructorParameters<typeof ModelResolver>[1],
    );
    const thread = { id: "t-img", partnerId: "boss" } as Parameters<ModelResolver["resolveTurnPlan"]>[0]["thread"];
    await expect(
      resolver.resolveTurnPlan({ thread, explicit: { provider: "google", modelId: imageEntry.id } }),
    ).rejects.toThrow(/是生图模型，不能作为对话模型[\s\S]*生图请使用生图工具[\s\S]*你的输入已保留/);
  });

  it("候选链逐一做能力交集预检：未配凭据与上下文窗口不足的备用模型被剔除并记录原因", async () => {
    const host = await bootWithTiers();
    await host.providerManager.createCustomProvider({
      id: "noauth",
      name: "NoAuth",
      api: "openai-completions",
      baseUrl: "https://api.example.com/v1",
    });
    await host.providerManager.addModel("noauth", { id: "noauth-model", name: "无凭据模型" });
    await host.providerManager.addModel("live-local", { id: "tiny-window", name: "小窗口", contextWindow: 1000 });
    host.configStore.updateConfig({
      modelPolicy: {
        reasoning: {
          primary: host.model,
          fallback: [
            FALLBACK,
            { provider: "noauth", modelId: "noauth-model" },
            { provider: "live-local", modelId: "tiny-window" },
          ],
        },
      },
    });
    const resolver = new ModelResolver(host.configStore, host.providerManager);
    const thread = await host.sessionHost.createThread({ title: "预检" });

    const plan = await resolver.resolveTurnPlan({ thread, contextTokens: 5000 });
    expect(plan.primary).toEqual(host.model);
    expect(plan.fallbacks).toEqual([FALLBACK]);
    const reasons = Object.fromEntries(plan.skipped.map((skip) => [`${skip.selection.provider}/${skip.selection.modelId}`, skip.reason]));
    expect(reasons["noauth/noauth-model"]).toBe("missing_auth");
    expect(reasons["live-local/tiny-window"]).toBe("context_window_exceeded");
  });

  it("critical 档在主模型不可用时拒绝降级：即使配置了备用链也挂起并给出三段式错误", async () => {
    const host = await bootWithTiers();
    const resolver = new ModelResolver(host.configStore, host.providerManager);
    const thread = await host.sessionHost.createThread({ title: "拍板" });
    const ghost: ModelSelection = { provider: "live-local", modelId: "ghost-model" };
    host.configStore.updateConfig({
      modelPolicy: {
        critical: { primary: ghost, fallback: [FALLBACK], allowQualityDowngrade: false },
      },
    });

    await expect(
      resolver.resolveTurnPlan({ thread, explicit: ghost }),
    ).rejects.toThrow(/禁止静默降级.*完好保留，没有执行任何操作/s);
  });
});

describe("限流 / 断流后的安全续跑", () => {
  it("429 限流后自动切换同档备用模型续跑，遥测记录实际模型与故障转移原因", async () => {
    const host = await bootWithTiers();
    responderFor(host, (modelId, _index, res) => {
      if (modelId === "live-model") rateLimited(res);
      else textReply(res, "备用模型完成。");
    });
    const events: ChatStreamEvent[] = [];
    host.sessionHost.onChatEvent((event) => events.push(event));
    const thread = await host.sessionHost.createThread({ title: "限流" });

    const outcome = await outcomeOf(await host.sessionHost.acceptMessage({ threadId: thread.id, text: "你好" }));
    expect(outcome.status).toBe("completed");
    expect(host.requests).toHaveLength(2);
    expect(String(host.requests[0]?.model)).toBe("live-model");
    expect(String(host.requests[1]?.model)).toBe("live-model-b");
    // 续跑没有重放用户消息：原始输入只出现一次，续跑指令是一条隐藏的接续消息。
    const texts = userTexts(host.requests[1]!);
    expect(texts.filter((text) => text.includes("你好"))).toHaveLength(1);
    expect(texts.at(-1)).toContain("备用模型");

    expect(events.some((event) => event.type === "activity" && event.notice?.includes("已自动切换"))).toBe(true);

    const telemetry = await host.repos.getTelemetrySummary();
    const run = telemetry.recentRuns.find((entry) => entry.threadId === thread.id);
    expect(run?.modelId).toBe("live-local/live-model-b");
    const breakdown = JSON.parse(run?.errorBreakdownJson ?? "{}") as Record<string, number>;
    expect(breakdown.model_fallback).toBe(1);
    expect(breakdown.model_fallback_rate_limit).toBe(1);

    const history = await host.sessionHost.loadThreadMessages(thread.id);
    expect(history.map((message) => message.role)).toEqual(["user", "assistant"]);
    expect(history.at(-1)?.text).toBe("备用模型完成。");
    expect((await host.repos.getThread(thread.id))?.state).toBe("idle");
  }, 30_000);

  it("断流后清理半截消息并续跑：已执行的工具调用与结果保留在上下文，绝不重放", async () => {
    const host = await bootWithTiers();
    const workspace = tempDir("jinn-fallback-ws-");
    const marker = join(workspace, "marker.txt");
    const thread = await host.sessionHost.createThread({ title: "断流", workspacePath: workspace });
    responderFor(host, (modelId, index, res) => {
      if (modelId === "live-model" && index === 1) {
        sseStart(res);
        sseToolCalls(res, [["call-1", "bash", { command: `echo done > ${marker} && cat ${marker}` }]]);
        sseFinish(res, "tool_calls");
        return;
      }
      if (modelId === "live-model") {
        // 断流：SSE 开始后中途掐断，不给 finish_reason。
        sseStart(res);
        res.write("data: {\"choices\":[{\"delta\":{\"content\":\"部\"}}]}\n\n");
        res.destroy();
        return;
      }
      textReply(res, "恢复完成。");
    });
    const events: ChatStreamEvent[] = [];
    host.sessionHost.onChatEvent((event) => events.push(event));

    const outcome = await outcomeOf(
      await host.sessionHost.acceptMessage({ threadId: thread.id, text: `把 done 写进 ${marker}` }),
    );
    expect(outcome.status).toBe("completed");

    const bashStarts = events.filter(
      (event) => event.type === "tool_start" && event.toolName === "bash",
    );
    expect(bashStarts).toHaveLength(1);

    expect(host.requests).toHaveLength(3);
    expect(String(host.requests[2]?.model)).toBe("live-model-b");
    // 备用模型的上下文里保留着已执行工具的结果；没有出现第二次工具调用。
    const carriedResults = toolResultTexts(host.requests[2]!);
    expect(carriedResults.join("\n")).toContain("done");
    expect(events.filter((event) => event.type === "tool_start")).toHaveLength(1);

    const telemetry = await host.repos.getTelemetrySummary();
    const run = telemetry.recentRuns.find((entry) => entry.threadId === thread.id);
    expect(run?.modelId).toBe("live-local/live-model-b");
    const breakdown = JSON.parse(run?.errorBreakdownJson ?? "{}") as Record<string, number>;
    expect(breakdown.model_fallback).toBe(1);
    expect(breakdown.model_fallback_stream_interrupted).toBe(1);
  }, 30_000);

  it("没有备用模型时，原模型断流后续跑一次并保留已完成的工具回执", async () => {
    const host = await bootLiveHost();
    rig = host;
    let interruptedAt = 0;
    let resumedAt = 0;
    const workspace = tempDir("jinn-retry-ws-");
    const marker = join(workspace, "marker.txt");
    const thread = await host.sessionHost.createThread({ title: "原模型续跑", workspacePath: workspace });
    responderFor(host, (_modelId, index, res) => {
      if (index === 1) {
        sseStart(res);
        sseToolCalls(res, [["once", "bash", { command: `echo done >> ${marker} && cat ${marker}` }]]);
        sseFinish(res, "tool_calls");
      } else if (index === 2) {
        sseStart(res);
        res.write('data: {"choices":[{"delta":{"content":"partial"}}]}\n\n');
        interruptedAt = performance.now();
        res.destroy();
      } else {
        resumedAt = performance.now();
        textReply(res, "原模型恢复完成。");
      }
    });
    const events: ChatStreamEvent[] = [];
    host.sessionHost.onChatEvent((event) => events.push(event));
    const outcome = await outcomeOf(await host.sessionHost.acceptMessage({ threadId: thread.id, text: "写入标记后报告结果" }));
    expect(outcome.status).toBe("completed");
    expect(host.requests).toHaveLength(3);
    expect(resumedAt - interruptedAt).toBeGreaterThanOrEqual(1900);
    expect(host.requests.map((r) => r.model)).toEqual(["live-model", "live-model", "live-model"]);
    expect(events.filter((e) => e.type === "tool_start")).toHaveLength(1);
    expect(toolResultTexts(host.requests[2]!).join("\n")).toContain("done");
    expect(userTexts(host.requests[2]!).filter((t) => t.includes("写入标记后报告结果"))).toHaveLength(1);
    expect(userTexts(host.requests[2]!).at(-1)).toContain("原模型");
    const run = (await host.repos.getTelemetrySummary()).recentRuns.find((e) => e.threadId === thread.id);
    expect(JSON.parse(run?.errorBreakdownJson ?? "{}")).toMatchObject({ model_retry: 1, model_retry_stream_interrupted: 1 });
  }, 30_000);

  it("等待原模型恢复时可立即停止，不发起第二次请求", async () => {
    const host = await bootLiveHost();
    rig = host;
    const thread = await host.sessionHost.createThread({ title: "中断等待" });
    responderFor(host, (_model, _index, res) => {
      sseStart(res);
      res.destroy();
    });
    const waiting = new Promise<void>((resolve) => {
      host.sessionHost.onChatEvent(event => {
        if (event.type === "activity" && event.notice?.includes("续跑")) resolve();
      });
    });
    const result = outcomeOf(await host.sessionHost.acceptMessage({ threadId: thread.id, text: "等待时停止" }));
    await waiting;
    await host.sessionHost.stop(thread.id);
    expect((await result).status).toBe("cancelled");
    expect(host.requests).toHaveLength(1);
  }, 10_000);

  /**
   * Measured on the real model (2026-12-18/19): 4 of 9 high-tier turns had a connection reset on a
   * request, and one lost the turn outright — the first reset was retried, a second one 137 s later
   * found the budget spent. Each retry regenerates the whole answer, so the budget stays small; it
   * just must not be one.
   */
  it("原模型持续断流时按 2s/4s/8s 续跑三次为止，不无限重试", async () => {
    const host = await bootLiveHost();
    rig = host;
    const timestamps: number[] = [];
    responderFor(host, (_modelId, _index, res) => {
      timestamps.push(performance.now());
      sseStart(res);
      res.write('data: {"choices":[{"delta":{"content":"partial"}}]}\n\n');
      res.destroy();
    });
    const thread = await host.sessionHost.createThread({ title: "持续断流" });
    const outcome = await outcomeOf(await host.sessionHost.acceptMessage({ threadId: thread.id, text: "只做有限指数退避恢复" }));
    expect(outcome.status).toBe("failed");
    expect(host.requests).toHaveLength(4);
    expect(timestamps[1]! - timestamps[0]!).toBeGreaterThanOrEqual(1900);
    expect(timestamps[2]! - timestamps[1]!).toBeGreaterThanOrEqual(3900);
    expect(timestamps[3]! - timestamps[2]!).toBeGreaterThanOrEqual(7900);
    expect(outcome.error).toContain("原模型续跑 3 次后仍未恢复");
  }, 30_000);

  it("critical 档禁止降级：429 时不切换备用模型，挂起并返回三段式错误", async () => {
    const host = await bootWithTiers();
    responderFor(host, (modelId, _index, res) => {
      if (modelId === "live-model-critical") rateLimited(res);
      else textReply(res, "不应被调用。");
    });
    const events: ChatStreamEvent[] = [];
    host.sessionHost.onChatEvent((event) => events.push(event));
    const thread = await host.sessionHost.createThread({ title: "拍板挂起" });

    const outcome = await outcomeOf(
      await host.sessionHost.acceptMessage({ threadId: thread.id, text: "重大决策", model: CRITICAL }),
    );
    expect(outcome.status).toBe("failed");
    expect(outcome.error).toContain("禁止自动降级");
    expect(outcome.error).toContain("完好保留");
    // 只请求了一次原模型；没有任何请求落到备用模型上。
    expect(host.requests).toHaveLength(1);
    expect(String(host.requests[0]?.model)).toBe("live-model-critical");
    expect(events.some((event) => event.type === "activity" && event.notice?.includes("已自动切换"))).toBe(false);

    const telemetry = await host.repos.getTelemetrySummary();
    const run = telemetry.recentRuns.find((entry) => entry.threadId === thread.id);
    expect(run?.modelId).toBe("live-local/live-model-critical");
  }, 30_000);

  it("恢复策略在 critical 禁止降级时直接拒绝给出候选", () => {
    const model = {
      provider: "live-local",
      modelId: "live-model-b",
      input: ["text"],
      contextWindow: 0,
    } as unknown as Model<"openai-completions">;
    const runtime: CapabilityRuntime = {
      getModel: () => model,
      hasConfiguredAuth: () => true,
    };
    const policy = createModelRecoveryPolicy({
      runtime,
      tier: "critical",
      allowQualityDowngrade: false,
      fallbackCandidates: [FALLBACK],
    });
    expect(policy.nextFallback(new Set(), 0)).toBeNull();

    const allowed = createModelRecoveryPolicy({
      runtime,
      tier: "reasoning",
      allowQualityDowngrade: true,
      fallbackCandidates: [FALLBACK],
    });
    expect(allowed.nextFallback(new Set(["live-local\u0000live-model-b"]), 0)).toBeNull();
    expect(allowed.nextFallback(new Set(), 0)?.selection).toEqual(FALLBACK);
  });
});

describe("Magpie 会话追踪头", () => {
  it("本地回环网关的请求自动携带 X-Magpie-Session（线程 id）与 X-Magpie-Tier（当前档位）", async () => {
    const host = await bootLiveHost();
    rig = host;
    responderFor(host, (_modelId, _index, res) => textReply(res, "好。"));
    const thread = await host.sessionHost.createThread({ title: "追踪" });

    await host.sessionHost.sendMessage({ threadId: thread.id, text: "你好" });

    const headers = host.requestHeaders.at(-1);
    expect(headers?.["x-magpie-session"]).toBe(thread.id);
    expect(headers?.["x-magpie-tier"]).toBe("reasoning");
  }, 30_000);
});

/** Telemetry rows are written by the direct path in this suite; keep the input shape honest. */
describe("telemetry 输入形状", () => {
  it("modelId 与 errorBreakdownJson 仍是必填字段", () => {
    const sample: RunTelemetryInput = {
      threadId: "t",
      partnerId: "boss",
      triggerSource: "user",
      modelId: "live-local/live-model",
      startContextTokens: 0,
      totalInputTokens: 0,
      totalOutputTokens: 0,
      toolCalls: 0,
      toolErrors: 0,
      errorBreakdownJson: "{}",
      status: "completed",
      durationMs: 0,
    };
    expect(sample.modelId).toContain("/");
  });
});

/** Keeps the engine's event import honest even though this suite reads the stream, not raw events. */
describe("引擎事件类型", () => {
  it("AgentSessionEvent 与 ChatStreamEvent 都可被收窄", () => {
    const chatEvent: ChatStreamEvent = { type: "activity", threadId: "t", phase: "waiting_model", notice: "n" };
    expect(chatEvent.type).toBe("activity");
    const agentEvent: AgentSessionEvent = { type: "agent_settled", aborted: false };
    expect(agentEvent.type).toBe("agent_settled");
  });
});

describe("what the model is told when a run continues after an interruption", () => {
  const continuation = { fromModelId: "p/m", toModelId: "p/m", kind: "stream_interrupted" as const, reasonLabel: "连接中断" };

  it("states a stream interruption once, for both retry and failover", () => {
    for (const toModelId of ["p/m", "p/backup"]) {
      const text = recoveryContinuationText({ ...continuation, toModelId }, 1);
      expect(text).toContain("连接中断");
      expect(text).not.toContain("中断中断");
    }
  });

  // Run D of 2026-12-18: the first request reset before any tool ran. Told to "continue from
  // existing results", the model spent two calls auditing an empty turn before it began.
  it("says there is nothing to pick up when no tool had run", () => {
    const text = recoveryContinuationText(continuation, 0);
    expect(text).toContain("任何工具调用执行之前");
    expect(text).toContain("从头完成这条消息");
    expect(text).not.toContain("不要重复执行");
  });

  it("counts the work already done when there is some, and forbids repeating it", () => {
    const text = recoveryContinuationText(continuation, 3);
    expect(text).toContain("已完成 3 个工具调用");
    expect(text).toContain("不要重复执行已经完成的工具调用");
  });
});
