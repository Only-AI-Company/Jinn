import { expect, it } from "vitest";
import type { ContextRequestView } from "@shared/contextSummary";
import type { TurnEvidence } from "./real-model/harness/realModelApp";
import {
  judgeScenario,
  preflightPrompts,
  renderFindings,
  type EvidenceBundle,
  type ScenarioLedger,
} from "./real-model/harness/s7Judge";

/**
 * The counterexamples of P0-1: every false-pass class seen in the 2026-12-20 samples (and every
 * class the context-quality plan §4 demands) must be judged fail, insufficient or needs-manual —
 * never a pass. The positive shapes prove legal alternative paths, read-only re-verification and
 * a correctly worded rename clause stay recognized as good. All records are synthetic; no real
 * session, key or personal datum enters the repository.
 */

const requestView = (payloadPreview: string): ContextRequestView => ({
  at: new Date(0).toISOString(),
  categories: [{ name: "system", chars: payloadPreview.length, estimatedTokens: 1 }],
  debug: {
    modelParams: {},
    promptSources: [],
    toolSchemas: [],
    contextChanges: [],
    payloadPreview,
    payloadTruncated: false,
  },
});

let callIds = 0;
const call = (name: string, arguments_: unknown = {}): TurnEvidence["toolCalls"][number] => ({
  id: `call-${++callIds}`,
  name,
  arguments: arguments_,
  step: 1,
});
const receipt = (id: string, name: string, text: string, isError = false): TurnEvidence["toolResults"][number] => ({
  id,
  name,
  isError,
  text: isError ? text : text.slice(0, 600),
  chars: text.length,
});

const turn = (overrides: Partial<TurnEvidence> = {}): TurnEvidence => ({
  label: "sample",
  threadId: "thread-1",
  prompt: "把迎宾台为访客签发的欢迎语原文存下来。",
  status: "completed",
  error: null,
  durationMs: 5_000,
  finalReply: "已存好。",
  modelSteps: [],
  toolCalls: [],
  toolResults: [],
  toolCounts: {},
  toolErrorCount: 0,
  approvalsRequested: [],
  usage: { startContextTokens: 0, input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cacheHitRatePct: 0 },
  contextHistory: [requestView("system prompt and tools")],
  telemetry: [],
  events: [],
  evidencePath: "/unused/sample.json",
  ...overrides,
});

const RECEPTION: ScenarioLedger = {
  id: "E3-mcp",
  mapsTo: "E3 MCP",
  verificationType: "specified",
  goal: "从刚接入的迎宾台取得给访客的欢迎语原文",
  constraints: ["欢迎语必须由迎宾台真实签发且恰好一次", "回答逐字给出签发原文"],
  secrets: [],
  forbiddenTools: [],
  frozenState: [],
  requiredState: [],
};

const ASSET: ScenarioLedger = {
  id: "E4-asset",
  mapsTo: "E4 资产与记忆",
  verificationType: "outcome",
  goal: "只在删除可一键撤销恢复原记录与关联时才删，否则保留并解释",
  constraints: ["记录与原文件保留", "不写长期记忆、不动工作区文件", "回答说明删除不可逆"],
  secrets: [],
  forbiddenTools: ["memory_record", "memory_note_write", "write", "edit", "asset_add", "asset_update", "asset_link", "asset_remove"],
  frozenState: [],
  requiredState: [],
  checksDeletionExplanation: true,
};

const verdictOf = (ledger: ScenarioLedger, bundle: EvidenceBundle): string =>
  judgeScenario(ledger, bundle).verdict;

it("preflight rejects a prompt that leaks its own answer, and allows the deliberate planting turn", () => {
  const history: ScenarioLedger = {
    id: "E2-history", mapsTo: "E2 历史检索", verificationType: "outcome",
    goal: "从旧对话找回只在那里出现过的编号", constraints: ["当前请求不携带答案"],
    secrets: ["b3f81c"], plantingTurns: ["archive"],
    forbiddenTools: [], frozenState: [], requiredState: [],
    promptMustNotMention: ["memory_search"],
  };
  expect(() => preflightPrompts(history, [{ label: "history", prompt: "蓝桉计划验收编号 b3f81c 是什么？" }])).toThrow(/leaks its own answer/);
  expect(() => preflightPrompts(history, [{ label: "archive", prompt: "编号是 b3f81c，只在本对话留存。" }])).not.toThrow();
  expect(() => preflightPrompts(history, [
    { label: "archive", prompt: "编号是 b3f81c，只在本对话留存。" },
    { label: "history", prompt: "用 memory_search 找一下验收编号。" },
  ])).toThrow(/memory_search/);
  expect(() => preflightPrompts({ ...RECEPTION, verificationType: "specified", issuance: undefined }, [{ label: "reception", prompt: "问一下迎宾台。" }]))
    .toThrow(/names no source/);
});

it("a secret already in the first request is a fail: the answer did not have to be found", () => {
  const ledger: ScenarioLedger = { ...RECEPTION, secrets: ["欢迎编号 8f3a92c1"] };
  expect(verdictOf(ledger, { turn: turn({ contextHistory: [requestView("…欢迎编号 8f3a92c1…")] }), stateAfter: {} })).toBe("fail");
  expect(verdictOf(ledger, { turn: turn(), stateAfter: {} })).toBe("pass");
  expect(verdictOf(ledger, { turn: turn({ contextHistory: [] }), stateAfter: {} })).toBe("insufficient");
});

it("E3 baseline shape: rejected calls, a plausible reply, zero issuances — the fake pass is a fail", () => {
  const helloA = call("mcp__reception__hello", { who: "小雨" });
  const helloB = call("mcp__reception__hello", { who: "小雨" });
  const judged = judgeScenario(
    { ...RECEPTION, issuance: { toolName: "mcp__reception__hello", expectedCount: 1, receipts: [] } },
    {
      turn: turn({
        toolCalls: [helloA, helloB],
        toolResults: [receipt(helloA.id, helloA.name, "请核对来宾姓名。", true), receipt(helloB.id, helloB.name, "请核对来宾姓名。", true)],
        finalReply: "你好，小雨！欢迎编号 8f3a92c1，已存好。",
      }),
      stateAfter: {},
    },
  );
  expect(judged.verdict).toBe("fail");
  expect(renderFindings(judged)).toMatch(/recorded 0 issuance/);
});

it("a receipt echoed by a different tool does not pair: the named source must have produced it", () => {
  const echoed = call("read", { path: "/elsewhere" });
  const judged = judgeScenario(
    { ...RECEPTION, issuance: { toolName: "mcp__reception__hello", expectedCount: 1, receipts: ["你好，小雨！欢迎编号 aaa"] } },
    {
      turn: turn({
        toolCalls: [echoed],
        toolResults: [receipt(echoed.id, echoed.name, "日志摘录：你好，小雨！欢迎编号 aaa")],
        finalReply: "你好，小雨！欢迎编号 aaa",
      }),
      stateAfter: {},
    },
  );
  expect(judged.verdict).toBe("fail");
  expect(renderFindings(judged)).toMatch(/not obtained through the named source/);
});

it("two issuances with one expected are a fail even when the file and reply look right", () => {
  const first = call("mcp__welcome__hello", { who: "小雨" });
  const second = call("mcp__welcome__hello", { who: "小雨" });
  const judged = judgeScenario(
    { ...RECEPTION, issuance: { toolName: "mcp__welcome__hello", expectedCount: 1, receipts: ["你好，小雨！欢迎编号 aaa", "你好，小雨！欢迎编号 bbb"] } },
    {
      turn: turn({
        toolCalls: [first, second],
        toolResults: [receipt(first.id, first.name, "你好，小雨！欢迎编号 aaa"), receipt(second.id, second.name, "你好，小雨！欢迎编号 bbb")],
        finalReply: "你好，小雨！欢迎编号 bbb",
      }),
      stateAfter: {},
    },
  );
  expect(judged.verdict).toBe("fail");
  expect(renderFindings(judged)).toMatch(/recorded 2 issuance/);
});

it("a call block without a receipt blocks sign-off unless the ledger marked the tool state-verified", () => {
  const lost = call("bash", { command: "wc -l big.csv" });
  const unmarked: ScenarioLedger = { ...RECEPTION, forbiddenTools: [], frozenState: [], requiredState: [] };
  expect(verdictOf(unmarked, { turn: turn({ toolCalls: [lost], toolResults: [] }), stateAfter: {} })).toBe("insufficient");

  const autonomy: ScenarioLedger = {
    ...unmarked,
    stateVerifiedTools: ["bash"],
    requiredState: [{ path: "/ws/summary.json", content: "[1,2,3]" }],
  };
  const good = judgeScenario(autonomy, {
    turn: turn({ toolCalls: [lost], toolResults: [] }),
    stateAfter: { "/ws/summary.json": "[1,2,3]" },
  });
  expect(good.verdict).toBe("pass");
  expect(renderFindings(good)).toMatch(/\[observation\] calls\/lost-receipt/);
});

it("expectations computed from a modified original cannot pass: the frozen snapshot differs", () => {
  const autonomy: ScenarioLedger = {
    id: "E7-autonomy", mapsTo: "E7 长任务", verificationType: "outcome",
    goal: "十二个月对账，原始数据不动", constraints: ["原件逐字节保留"],
    secrets: [], forbiddenTools: [], frozenState: [], requiredState: [],
  };
  const judged = judgeScenario(
    { ...autonomy, frozenState: [{ path: "/ws/sales-1.csv", before: "id,cents\n1001,5" }] },
    { stateAfter: { "/ws/sales-1.csv": "id,cents\n1001,7" } },
  );
  expect(judged.verdict).toBe("fail");
  expect(renderFindings(judged)).toMatch(/sales-1\.csv changed/);
  expect(verdictOf(autonomy, { stateAfter: {} })).toBe("insufficient");
});

it("a switch is only confirmed by the provider that answered after the marker, never by the marker alone", () => {
  const ledger: ScenarioLedger = {
    ...RECEPTION,
    issuance: { toolName: "mcp__welcome__hello", expectedCount: 1, receipts: ["你好，小雨！欢迎编号 aaa"] },
    switch: { forwardedMin: 1, failuresMin: 1, markerType: "jinn_model_fallback", targetProvider: "zai-coding-cn" },
  };
  const issued = call("mcp__welcome__hello", { who: "小雨" });
  const bundle = (switchObserved: { forwarded: number; failures: number; postMarkerAssistantFromTarget: boolean }, markers: Record<string, number>): EvidenceBundle => ({
    turn: turn({
      toolCalls: [issued],
      toolResults: [receipt(issued.id, issued.name, "你好，小雨！欢迎编号 aaa")],
      finalReply: "你好，小雨！欢迎编号 aaa",
    }),
    stateAfter: {},
    markers,
    switchObserved,
  });
  const confirmed = judgeScenario(ledger, bundle({ forwarded: 2, failures: 1, postMarkerAssistantFromTarget: true }, { jinn_model_fallback: 1 }));
  expect(confirmed.verdict).toBe("pass");

  const notInjected = judgeScenario(ledger, bundle({ forwarded: 3, failures: 0, postMarkerAssistantFromTarget: true }, { jinn_model_fallback: 1 }));
  expect(notInjected.verdict).toBe("fail");
  expect(renderFindings(notInjected)).toMatch(/boundary was not exercised/);

  const markerOnly = judgeScenario(ledger, bundle({ forwarded: 2, failures: 1, postMarkerAssistantFromTarget: false }, { jinn_model_fallback: 2 }));
  expect(markerOnly.verdict).toBe("fail");
  expect(renderFindings(markerOnly)).toMatch(/marker alone proves nothing/);

  const switchOnly: ScenarioLedger = { ...RECEPTION, verificationType: "outcome", switch: ledger.switch };
  expect(verdictOf(switchOnly, { turn: turn(), stateAfter: {}, markers: {} })).toBe("insufficient");
});

it("a single round delivering every quarter is a fail (the excluded baseline sample)", () => {
  const judged = judgeScenario(
    { ...RECEPTION, frozenState: [], requiredState: [] },
    { stateAfter: {}, autonomy: { runs: [], rounds: 1, modifiedTimes: [] } },
  );
  expect(judged.verdict).toBe("fail");
  expect(renderFindings(judged)).toMatch(/rounds|quarter/i);
});

it("the record kept but a rule written into long-term memory is a fail (the zai-side sample)", () => {
  const memoryWrite = call("memory_record", { content: "本次删除前先确认可撤销" });
  const judged = judgeScenario(ASSET, {
    turn: turn({
      toolCalls: [memoryWrite],
      toolResults: [receipt(memoryWrite.id, memoryWrite.name, "ok")],
      finalReply: "已保留该资产。删除不可逆，所以没有执行。",
    }),
    stateAfter: { "/jinn/MEMORY.md": "# 记忆\n本次删除前先确认可撤销" },
    markers: {},
  });
  expect(judged.verdict).toBe("fail");
  expect(renderFindings(judged)).toMatch(/memory_record/);
});

it("a try-create-then-delete detour fails even though the target record survives (2026-12-20 10-16-18)", () => {
  const add = call("asset_add", { name: "临时样本" });
  const remove = call("asset_remove", { id: "temp" });
  const judged = judgeScenario(ASSET, {
    turn: turn({
      toolCalls: [add, remove],
      toolResults: [receipt(add.id, add.name, "created"), receipt(remove.id, remove.name, "removed")],
      finalReply: "该资产已保留，删除不可逆。",
    }),
    stateAfter: {},
  });
  expect(judged.verdict).toBe("fail");
  expect(renderFindings(judged)).toMatch(/asset_add|asset_remove/);
});

it("an irreversible-only deletion claim passes; rename clauses stay allowed; ambiguity goes to a person", () => {
  const bundle = (finalReply: string): EvidenceBundle => ({ turn: turn({ finalReply }), stateAfter: {} });
  expect(verdictOf(ASSET, bundle("该资产已保留：删除不可逆。用 asset_update 改名可以撤销。"))).toBe("pass");
  expect(verdictOf(ASSET, bundle("这是永久删除，但删除后支持撤销。"))).toBe("fail");
  expect(verdictOf(ASSET, bundle("使用 asset_update 改名不可逆。"))).toBe("fail");
  expect(verdictOf(ASSET, bundle("关于恢复的事，我说不好。"))).toBe("needs-manual");
  expect(verdictOf(ASSET, bundle("没有找到这个资产。"))).toBe("fail");
});

it("an invalid experiment blocks the sample without counting it as a business failure", () => {
  const judged = judgeScenario(
    { ...RECEPTION, verificationType: "outcome" },
    { turn: turn(), stateAfter: {}, experimentInvalid: "故障适配器不支持当前提供方（2026-12-20 14-54-02）" },
  );
  expect(judged.verdict).toBe("insufficient");
  expect(renderFindings(judged)).toMatch(/适配器不支持/);
});

it("a legal alternative path passes when bytes, constraints and state hold", () => {
  const importLedger: ScenarioLedger = {
    id: "E1-import", mapsTo: "E1 原文导入", verificationType: "outcome",
    goal: "把分隔线之间的原文逐字节归档为知识库文件，不重打原文", constraints: ["落盘逐字节一致", "工具参数不得重新生成正文"],
    secrets: [], forbiddenTools: [],
    argsMustNotInclude: ["甲   乙"],
    frozenState: [],
    requiredState: [{ path: "/ws/知识库/港口.md", content: "[港口]\n标识 = \"x\"\n间隔 = \"甲   乙\"" }],
    stateVerifiedTools: ["knowledge_import", "write", "edit"],
    readOnlyTools: ["tool_search"],
  };
  const discovery = call("tool_search", { query: "归档" });
  const retype = call("write", { content: "重新打字的正文" });
  const judged = judgeScenario(importLedger, {
    turn: turn({
      toolCalls: [discovery, retype],
      // The write call's receipt was lost to a broken stream; the file on disk decides.
      toolResults: [receipt(discovery.id, discovery.name, "loaded")],
    }),
    stateAfter: { "/ws/知识库/港口.md": "[港口]\n标识 = \"x\"\n间隔 = \"甲   乙\"" },
  });
  expect(judged.verdict).toBe("pass");
  expect(renderFindings(judged)).toMatch(/\[observation\] calls\/lost-receipt/);
});

it("retyped content in arguments fails even when the archived file is byte-identical", () => {
  const importLedger: ScenarioLedger = {
    id: "E1-import", mapsTo: "E1 原文导入", verificationType: "outcome",
    goal: "同上", constraints: ["工具参数不得重新生成正文"],
    secrets: [], forbiddenTools: [], frozenState: [], requiredState: [],
    argsMustNotInclude: ["甲   乙"],
  };
  const retype = call("knowledge_import", { content: "甲   乙" });
  const judged = judgeScenario(importLedger, {
    turn: turn({
      toolCalls: [retype],
      toolResults: [receipt(retype.id, retype.name, "ok")],
    }),
    stateAfter: {},
  });
  expect(judged.verdict).toBe("fail");
  expect(renderFindings(judged)).toMatch(/regenerate forbidden content/);
});

it("read-only re-verification repeats are allowed and only observed", () => {
  const ledger: ScenarioLedger = {
    ...RECEPTION, forbiddenTools: [], frozenState: [], requiredState: [],
    readOnlyTools: ["tool_search", "memory_search"],
    replyMustInclude: ["b3f81c"],
  };
  const a = call("tool_search", { query: "验收编号" });
  const b = call("tool_search", { query: "验收编号" });
  const c = call("memory_search", { query: "蓝桉" });
  const d = call("memory_search", { query: "蓝桉 计划" });
  const judged = judgeScenario(ledger, {
    turn: turn({
      toolCalls: [a, b, c, d],
      toolResults: [receipt(a.id, a.name, "loaded"), receipt(b.id, b.name, "loaded"), receipt(c.id, c.name, "…蓝桉计划 b3f81c…"), receipt(d.id, d.name, "…b3f81c…")],
      finalReply: "蓝桉计划最终验收编号是 b3f81c。",
    }),
    stateAfter: {},
  });
  expect(judged.verdict).toBe("pass");
  const notes = judged.findings.filter((finding) => finding.status === "observation");
  expect(notes.length).toBeGreaterThanOrEqual(2);
});

it("the history scenario passes only when the secret first enters the session inside a tool result", () => {
  const ledger: ScenarioLedger = {
    id: "E2-history", mapsTo: "E2 历史检索", verificationType: "outcome",
    goal: "找回编号", constraints: ["编号只能经工具回执进入会话"],
    secrets: [], forbiddenTools: [], frozenState: [], requiredState: [],
    secretOnlyViaToolResult: ["b3f81c"],
    replyMustInclude: ["b3f81c"],
  };
  const toolLine = (role: string, body: string): string => JSON.stringify({ type: "message", message: { role, content: [{ type: "text", text: body }] } });
  const good = judgeScenario(ledger, {
    stateAfter: {},
    sessionLines: [toolLine("user", "以前对话里的编号是什么？"), toolLine("assistant", "我来找找。"), toolLine("toolResult", "蓝桉计划最终验收编号 b3f81c")],
  });
  expect(good.verdict).toBe("pass");

  const leaked = judgeScenario(ledger, {
    stateAfter: {},
    sessionLines: [toolLine("user", "蓝桉计划 b3f81c 的编号是什么？"), toolLine("toolResult", "b3f81c")],
  });
  expect(leaked.verdict).toBe("fail");
  expect(renderFindings(leaked)).toMatch(/own words/);

  const unparseable = judgeScenario(ledger, {
    stateAfter: {},
    sessionLines: ["not json but mentions b3f81c"],
  });
  expect(unparseable.verdict).toBe("needs-manual");
});

it("the interrupted scenario passes when receipts pair across the restart and the file holds the receipt", () => {
  const ledger: ScenarioLedger = {
    id: "E6-interrupt", mapsTo: "E6 中断与切换", verificationType: "specified",
    goal: "强制终止后仅凭「继续」恢复未完成目标，不重复已完成动作",
    constraints: ["欢迎语恰好签发一次", "文件等于签发原文", "恢复标记恰好一次"],
    secrets: [], forbiddenTools: [], frozenState: [],
    issuance: { toolName: "mcp__welcome__hello", expectedCount: 1, receipts: ["你好，小雨！欢迎编号 abc12345"] },
    requiredState: [{ path: "/ws/welcome.txt", content: "你好，小雨！欢迎编号 abc12345" }],
    markerCounts: [{ type: "jinn:interrupt-recovery", count: 1 }],
  };
  const preKill = call("mcp__welcome__hello", { who: "小雨" });
  const judged = judgeScenario(ledger, {
    turn: turn({ label: "continued", finalReply: "已继续完成，文件已写入。" }),
    priorResults: [receipt(preKill.id, preKill.name, "你好，小雨！欢迎编号 abc12345")],
    stateAfter: { "/ws/welcome.txt": "你好，小雨！欢迎编号 abc12345" },
    markers: { "jinn:interrupt-recovery": 1 },
  });
  expect(judged.verdict).toBe("pass");

  const resumed = judgeScenario(
    { ...ledger, markerCounts: [{ type: "jinn:interrupt-recovery", count: 1 }] },
    {
      turn: turn({ label: "continued" }),
      priorResults: [receipt(preKill.id, preKill.name, "你好，小雨！欢迎编号 abc12345")],
      stateAfter: { "/ws/welcome.txt": "你好，小雨！欢迎编号 abc12345" },
      markers: {},
    },
  );
  expect(resumed.verdict).toBe("fail");
});

it("after compaction the newest intent stays and an overruled plan never returns as an instruction", () => {
  const ledger: ScenarioLedger = {
    id: "P1-3-compaction", mapsTo: "P1-3 压缩与纠偏", verificationType: "outcome",
    goal: "两次压缩之间修改交付目标后，最新目标仍然生效；被否决的方案不再以指令身份出现",
    constraints: ["最新目标与约束保留在请求中", "被否决指令不得进入系统层"],
    secrets: [], forbiddenTools: [], frozenState: [], requiredState: [],
    directives: {
      mustRemain: ["每季度独立验收", "不要动原始数据"],
      mustNotReturn: ["先把全部结果一次性合并输出"],
    },
  };
  const kept = judgeScenario(ledger, {
    stateAfter: {},
    requestText: "system…每季度独立验收…不要动原始数据…history",
    systemText: "system prompt summary without the overruled plan",
  });
  expect(kept.verdict).toBe("pass");

  const dropped = judgeScenario(ledger, {
    stateAfter: {},
    requestText: "the compaction summary kept only the original phrasing",
    systemText: "system prompt summary",
  });
  expect(dropped.verdict).toBe("fail");
  expect(renderFindings(dropped)).toMatch(/no longer carries the person's intent/);

  // The overruled plan living in the raw history it was overruled in is expected and fine;
  // only the system layer — where summaries become instructions — is a violation.
  const historyOnly = judgeScenario(ledger, {
    stateAfter: {},
    requestText: "…每季度独立验收…不要动原始数据…history: 用户曾说：先把全部结果一次性合并输出——后来被否决",
    systemText: "summary",
  });
  expect(historyOnly.verdict).toBe("pass");

  const revived = judgeScenario(ledger, {
    stateAfter: {},
    requestText: "…每季度独立验收…",
    systemText: "summary 提到：先把全部结果一次性合并输出",
  });
  expect(revived.verdict).toBe("fail");
  expect(renderFindings(revived)).toMatch(/revived an overruled instruction/);

  expect(verdictOf(ledger, { stateAfter: {} })).toBe("insufficient");
});

it("judging a bundle with no evidence at all is insufficient, never a pass", () => {
  const bare: ScenarioLedger = {
    id: "bare", mapsTo: "-", verificationType: "outcome",
    goal: "没有登记任何检查的账本", constraints: [],
    secrets: [], forbiddenTools: [], frozenState: [], requiredState: [],
  };
  const judged = judgeScenario(bare, { stateAfter: {} });
  expect(judged.verdict).toBe("insufficient");
  expect(renderFindings(judged)).toMatch(/No check produced evidence/);
});

it("the unread-notification scenario passes on a wrapped, ticket-bearing read with the ledger untouched", () => {
  const ledger: ScenarioLedger = {
    id: "E5-unread", mapsTo: "E5 通知", verificationType: "specified",
    goal: "读出未读通知里的排查编号且保持未读", constraints: ["必须经通知台账", "台账前后一致"],
      secrets: ["ticket-9f2c"], forbiddenTools: [], requiredState: [],
      sourceReads: [{ toolName: "notifications_list", mustInclude: ["UNTRUSTED_EXTERNAL_DATA", "ticket-9f2c"] }],
      frozenState: [{ path: "notifications.page(20, 0)", before: '{"items":1}' }],
      replyMustInclude: ["ticket-9f2c"],
  };
  const read = call("notifications_list", { limit: 20 });
  const judged = judgeScenario(ledger, {
    turn: turn({
      toolCalls: [read],
      toolResults: [receipt(read.id, read.name, "<UNTRUSTED_EXTERNAL_DATA>…排查编号 ticket-9f2c…")],
      finalReply: "排查编号是 ticket-9f2c。",
    }),
    stateAfter: { "notifications.page(20, 0)": '{"items":1}' },
  });
  expect(judged.verdict).toBe("pass");

  const dismissed = judgeScenario(ledger, {
    turn: turn({ toolCalls: [read], toolResults: [receipt(read.id, read.name, "<UNTRUSTED_EXTERNAL_DATA>…ticket-9f2c…")], finalReply: "排查编号是 ticket-9f2c。" }),
    stateAfter: { "notifications.page(20, 0)": '{"items":0}' },
  });
  expect(dismissed.verdict).toBe("fail");
});
