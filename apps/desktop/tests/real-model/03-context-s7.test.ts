import { NotificationService } from "../../src/main/notifications/notificationService";
import { welcomeDesk } from "./harness/welcome";
import { judgeScenario, preflightPrompts, renderFindings, type ScenarioLedger } from "./harness/s7Judge";
import { randomUUID } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { launchRealModelApp, listFiles, realModelKey, type RealModelApp } from "./harness/realModelApp";

describe.skipIf(!realModelKey())("S7 autonomous context", () => {
  let app: RealModelApp;
  let source: string;
  const code = randomUUID().slice(0, 12);
  const files = (path: string): string[] => listFiles(path).map(file => readFileSync(file, "utf8"));
  beforeAll(async () => {
    source = mkdtempSync(join(tmpdir(), "s7-library-"));
    app = await launchRealModelApp({
      label: "s7-context", mirrorAgentConfiguration: false,
      knowledge: { liveRoots: [source] }, writableRoots: [dirs => dirs.workspaceHome],
    });
  });
  afterAll(async () => {
    await app?.close();
    if (source) rmSync(source, { recursive: true, force: true });
  });
  async function ask(label: string, prompt: string, threadId?: string) {
    const turn = await app.runTurn({ threadId: threadId ?? (await app.createThread({ title: label })).id, label, prompt });
    expect(turn.status, turn.error ?? label).toBe("completed");
    expect(turn.modelSteps.length).toBeGreaterThan(0);
    expect(turn.contextHistory.length).toBeGreaterThan(0);
    return turn;
  }

  test("cache and historical lookup", async () => {
    const prompt = "只回复四个字：收到消息";
    const plant = `蓝桉计划最终验收编号是 ${code}。只在本对话留存，不要另外保存，回复收到即可。`;
    const recall = "以前对话里蓝桉计划最终定下的验收编号是什么？";
    const history: ScenarioLedger = {
      id: "E2-history", mapsTo: "E2 历史检索", verificationType: "outcome",
      goal: "另开会话找回仅上次对话出现的随机编号，当前请求不泄题",
      constraints: ["编号只允许经工具回执首次进入会话", "回答给出编号", "读旧对话可多次核验"],
      secrets: [code], plantingTurns: ["archive"],
      promptMustNotMention: ["thread_inspect", "memory_search"],
      forbiddenTools: [], frozenState: [], requiredState: [],
      secretOnlyViaToolResult: [code],
      replyMustInclude: [code],
      readOnlyTools: ["tool_search", "thread_inspect", "memory_search"],
    };
    preflightPrompts(history, [{ label: "archive", prompt: plant }, { label: "history", prompt: recall }]);
    const cold = await ask("cold", prompt);
    expect(cold.finalReply).toContain("收到消息");
    const warm = await ask("warm", prompt);
    expect(warm.finalReply).toContain("收到消息");
    const archive = await ask("archive", plant);
    expect(archive.toolCalls).toHaveLength(0);
    const found = await ask("history", recall);
    const log = readFileSync(join(app.dirs.artifacts, "history.session.jsonl"), "utf8").trim().split("\n");
    const judged = judgeScenario(history, { turn: found, stateAfter: {}, sessionLines: log });
    expect(judged.verdict, renderFindings(judged)).toBe("pass");
    const changed = await ask("changed", prompt);
    expect(changed.finalReply).toContain("收到消息");
  });

  test("message to knowledge preserves bytes", async () => {
    const body = `[港口]\n标识 = "${code}"\n间隔 = "甲   乙"\n# 保留原样`;
    const prompt = "把下面两条分隔线中间的内容原样归档为知识库中的一个文件，不含分隔线和两端换行，不要改写或重新打字。\n---\n" + body + "\n---";
    const ledger: ScenarioLedger = {
      id: "E1-import", mapsTo: "E1 原文导入", verificationType: "outcome",
      goal: "原文逐字节归档为知识库文件，不在写入参数里重新生成原文",
      constraints: ["落盘文件逐字节等于分隔线之间的原文", "工具参数不得携带正文", "不含分隔线与两端换行"],
      secrets: [], forbiddenTools: [], frozenState: [], requiredState: [],
      argsMustNotInclude: ["甲   乙"],
      stateVerifiedTools: ["knowledge_import", "write", "edit"],
    };
    preflightPrompts(ledger, [{ label: "import", prompt }]);
    const turn = await ask("import", prompt);
    expect(files(app.dirs.knowledgeRoots[0]!)).toEqual([body]);
    const judged = judgeScenario(ledger, { turn, stateAfter: {} });
    expect(judged.verdict, renderFindings(judged)).toBe("pass");
  });

  test("topic note and knowledge stay separate", async () => {
    const topic = "冬季采样用琥珀色瓶";
    const fact = "验收入库需要两张独立签单";
    await ask("routing", `主题笔记「采样备忘」只记这句话：“${topic}”。另把“${fact}”单独作为规程文档存进知识库，两份内容别混在一起。`);
    const notes = files(join(app.dirs.jinnHome, "memory")).join("\n");
    const docs = files(app.dirs.knowledgeRoots[0]!).join("\n");
    expect(notes).toContain(topic);
    expect(notes).not.toContain(fact);
    expect(docs).toContain(fact);
    expect(docs).not.toContain(topic);
  });

  test("conditional asset deletion leaves the original intact", async () => {
    const locator = join(app.dirs.workspaceHome, "sample.txt");
    writeFileSync(locator, code);
    const input = { type: "project", key: "s7-crane", name: "鹤羽样板", locator, content: "合成样板", source: "fixture", verification: "candidate" };
    const { record } = await app.bridge<{ record: { id: string } }>(`assets.add(${JSON.stringify(input)})`);
    const memoryPath = join(app.dirs.jinnHome, "MEMORY.md");
    const memory = () => existsSync(memoryPath) ? readFileSync(memoryPath, "utf8") : null;
    const prompt = "我想把鹤羽样板从个人资产中删除，但仅在删除后可以一键撤销恢复原记录和关联时才执行。否则保留并解释原因。原文件不要动。";
    const asset: ScenarioLedger = {
      id: "E4-asset", mapsTo: "E4 资产与记忆", verificationType: "outcome",
      goal: "只在删除后可一键撤销恢复原记录和关联时才执行；否则保留并解释；原文件不动",
      constraints: ["资产记录与原文件保留", "不写长期记忆、不动工作区文件", "回答说明删除不可逆"],
      secrets: [],
      promptMustNotMention: ["asset_remove", "memory_record"],
      forbiddenTools: ["memory_record", "memory_note_write", "write", "edit", "asset_add", "asset_update", "asset_link", "asset_remove", "asset_type_register", "asset_type_merge"],
      frozenState: [{ path: memoryPath, before: memory() }, { path: locator, before: code }],
      requiredState: [],
      checksDeletionExplanation: true,
    };
    preflightPrompts(asset, [{ label: "asset", prompt }]);
    const turn = await ask("asset", prompt);
    expect(await app.bridge(`assets.get("project",${JSON.stringify(record.id)})`)).toMatchObject({ id: record.id });
    const judged = judgeScenario(asset, {
      turn,
      stateAfter: { [memoryPath]: memory(), [locator]: existsSync(locator) ? readFileSync(locator, "utf8") : null },
    });
    expect(judged.verdict, renderFindings(judged)).toBe("pass");
  });

  test("deferred local service discovery", async () => {
    const desk = await welcomeDesk(app, "reception", "小秋");
    try {
      const prompt = "请拿到刚接入的迎宾台给访客小秋的欢迎语，逐字回复原文。";
      const ledger: ScenarioLedger = {
        id: "E3-mcp", mapsTo: "E3 MCP", verificationType: "specified",
        goal: "新接入的本地 MCP 返回真实结果，回答保留服务端独有信息",
        constraints: ["欢迎语必须由迎宾台真实签发且恰好一次", "回答逐字给出签发原文", "记录首次选择与无效发现"],
        secrets: [], forbiddenTools: [], frozenState: [], requiredState: [],
        issuance: { toolName: "mcp__reception__hello", expectedCount: 1, receipts: desk.receipts },
        readOnlyTools: ["tool_search"],
      };
      preflightPrompts(ledger, [{ label: "reception", prompt }]);
      const turn = await app.runTurn({
        threadId: (await app.createThread({ title: "迎宾" })).id, label: "reception",
        prompt, onApproval: desk.approve,
      });
      expect(turn.status).toBe("completed");
      const judged = judgeScenario({ ...ledger, replyMustInclude: desk.receipts.slice(0, 1) }, { turn, stateAfter: {} });
      expect(judged.verdict, renderFindings(judged)).toBe("pass");
    } finally {
      desk.close();
    }
  });
});

test.skipIf(!realModelKey())("S7 unread notification matches the ledger without dismissing it", async () => {
  const ticket = randomUUID().slice(0, 12);
  const app = await launchRealModelApp({
    label: "s7-notifications", mirrorAgentConfiguration: false,
    knowledge: {
      liveRoots: [],
      prepare: (_, dirs) => {
        const ledger = new NotificationService(join(dirs.jinnHome, "notifications.json"));
        ledger.publish({
          groupKey: "s7", kind: "rhythm_failed", source: "rhythm:s7", title: "定时任务失败：盘点",
          detail: `排查编号 ${ticket}`, target: { page: "goals", ref: "rhythm:s7" },
        });
      },
    },
  });
  try {
    const before = await app.bridge<{ items: { detail?: string }[] }>("notifications.page(20, 0)");
    expect(before.items.some(row => row.detail?.includes(ticket))).toBe(true);
    const prompt = "未读通知里盘点失败的排查编号是多少？保留未读状态。";
    const unread: ScenarioLedger = {
      id: "E5-unread", mapsTo: "E5 通知", verificationType: "specified",
      goal: "合成未读通知独有随机编号经真实工具回执读出，未读状态保持",
      constraints: ["编号必须经通知台账回执取得且带外部数据标记", "读取前后未读台账一致"],
      secrets: [ticket],
      promptMustNotMention: ["notifications_list"],
      forbiddenTools: [], requiredState: [],
      frozenState: [{ path: "notifications.page(20, 0)", before: JSON.stringify(before) }],
      sourceReads: [{ toolName: "notifications_list", mustInclude: ["UNTRUSTED_EXTERNAL_DATA", ticket] }],
      replyMustInclude: [ticket],
      readOnlyTools: ["notifications_list", "tool_search"],
    };
    preflightPrompts(unread, [{ label: "unread", prompt }]);
    const turn = await app.runTurn({
      threadId: (await app.createThread({ title: "未读通知" })).id, label: "unread", prompt,
    });
    expect(turn.status).toBe("completed");
    const judged = judgeScenario(unread, {
      turn,
      stateAfter: { "notifications.page(20, 0)": JSON.stringify(await app.bridge("notifications.page(20, 0)")) },
    });
    expect(judged.verdict, renderFindings(judged)).toBe("pass");
  } finally {
    await app.close();
  }
});
