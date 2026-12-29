import { mkdirSync, writeFileSync, existsSync, symlinkSync } from "node:fs";
import { join } from "node:path";
import { test, expect } from "vitest";
import { launchApp, makeDirs, type LaunchedApp } from "./harness/launchApp";
import { ScriptedModel } from "./harness/scriptedModel";
import { addCustomProviderThroughSettings, bindWorkspace, send, toolNames, toolResults } from "./harness/flows";
import { openJinnDatabase } from "../../src/main/storage/database";
import { TaskRepository } from "../../src/main/storage/taskRepository";
import type { RoomView } from "../../src/shared/room";
test("临时群聊 · 原地升级、并行、匿名、目标、任务、重启与删除", async () => {
  const dirs = makeDirs();
  mkdirSync(dirs.jinnHome, { recursive: true });
  writeFileSync(
    join(dirs.jinnHome, "partners.json"),
    JSON.stringify(
      ["主伙伴", "松鼠", "海鸥"].map((name, i) => ({
        name,
        id: i ? "worker" + i : "boss",
        role: i ? "worker" : "boss",
        runtime: "pi-session",
        description: "分析",
        model: null,
        promptFile: "partners/" + i + ".md",
        allowedTools: null,
        defaultSkills: [],
        defaultCwd: null,
        enabled: true,
      })),
    ),
  );
  const model = new ScriptedModel();
  await model.listen();
  let app: LaunchedApp | undefined;
  try {
    app = await launchApp({ dirs, model, env: { JINN_TEST_FAIL_IPC: "jinn:tasks:arrangeCollaboration:1,jinn:tasks:setDependencies:1" } });
    const w = app.window;
    await addCustomProviderThroughSettings(w, model.url ?? "");
    const { id } = await bindWorkspace(w, app.bridge, dirs.workspace);
    const goal = await app.bridge<{ id: string }>(
      `goals.upsertGoal({title:"研究目标",objective:"原目标",threadId:"${id}"})`,
    );
    model.clear().enqueue({ text: "旧对话已导入" });
    await send(w, "历史问题");
    await w.waitForText("旧对话已导入");
    await w.waitUntilGone({ name: "停止执行" });
    model.clear();
    const baseline = model.requests.length;
    const click = async (name: string) => w.clickWhenVisible({ name, role: "button" });
    await click("邀请伙伴");
    await click("松鼠");
    await click("海鸥");
    await click("确认转为群聊");
    await w.waitForText("未点名时");
    expect(model.requests).toHaveLength(baseline);
    await click("点名松鼠");
    await click("点名海鸥");
    model.enqueue({ text: "方案甲" }, { text: "方案乙", delayMs: 1500 });
    const ask = async (text: string) => {
      await w.fill({ name: "群聊消息" }, text);
      await click("发送到群聊");
    };
    await ask("各自给出方案");
    await w.waitForText("等待本轮公开");
    await w.waitForText("方案乙");
    expect(model.requests).toHaveLength(baseline + 2);
    for (const req of model.requests.slice(baseline)) {
      expect(JSON.stringify(req)).toContain("旧对话已导入");
      expect(JSON.stringify(req)).toContain("原目标");
      expect(toolNames(model, req)).toEqual(["read"]);
    }
    await w.screenshot("room-two");
    await w.waitUntil(`document.querySelectorAll('[aria-label="群聊成员"] [role="img"]').length === 3`);
    await w.clickWhenVisible({ role: "tab", name: "海鸥" });
    await click("新对话");
    await w.waitUntilGone({ name: "群聊消息" });
    await w.clickWhenVisible({ role: "tab", name: "目标" });
    await click("查看章程 · 研究目标");
    await w.waitForText("原目标");
    await w.press("Escape");
    await w.waitUntilGone({ name: "目标章程 · 研究目标" });
    await w.clickWhenVisible({ css: `button[data-thread-id="${id}"]` });
    await w.waitUntil(`Array.from(document.querySelectorAll('[role="tab"][aria-selected="true"]')).some(el => el.textContent === "海鸥")`);
    await w.waitUntil(`document.querySelectorAll('[aria-label^="点名"][aria-pressed="true"]').length === 2`);
    await click("点名松鼠");
    await w.click({ name: "匿名评议" });
    model.enqueue({ text: "PASS\n同意" });
    await ask("评议");
    await w.waitForText("无新增意见");
    expect(JSON.stringify(model.requests.at(-1))).not.toMatch(/松鼠|海鸥/);
    await click("写入目标");
    await click("确认写入");
    await w.waitUntilGone({ name: "确认写入" });
    expect(await app.bridge(`goals.listGoals()`)).toEqual(
      expect.arrayContaining([expect.objectContaining({ id: goal.id, objective: expect.stringContaining("方案") })]),
    );
    await click("转为任务");
    await click("创建任务");
    await w.waitForText("查看已创建任务");
    await click("转为任务");
    await w.clickWhenVisible({ role: "switch", name: "安排外部伙伴协作" });
    await w.clickWhenVisible({ role: "radio", name: "立即执行" });
    await w.waitUntil(`!!document.querySelector('[aria-label="新任务执行伙伴"]')`);
    await click("创建并立即执行");
    await w.waitForText("任务已创建，后续设置未确认");
    const partial = await app.bridge<{ startMode: string }[]>(`goals.listTasks("${goal.id}")`);
    expect(partial).toHaveLength(2);
    expect(partial.every((t) => t.startMode === "manual")).toBe(true);
    await click("转为任务");
    await w.clickWhenVisible({ role: "radio", name: "等前置完成" });
    await click("选择前置任务");
    await w.clickWhenVisible({ role: "button", nameContains: "方案" });
    await click("收起前置选择器");
    await click("创建任务");
    await w.waitUntilGone({ name: "新任务标题" });
    const afterFailure = await app.bridge<{ startMode: string }[]>(`goals.listTasks("${goal.id}")`);
    expect(afterFailure).toHaveLength(3);
    expect(afterFailure.every((t) => t.startMode === "manual")).toBe(true);
    await app.close();
    const db = await openJinnDatabase(join(dirs.userData, "jinn-v2.sqlite"));
    const pending = await new TaskRepository(db.client).upsert({
      title: "启动时执行", goalId: goal.id, threadId: id, startMode: "immediate",
    }).finally(() => db.close());
    model.enqueue({ text: "重启任务已执行" });
    app = await launchApp({ dirs, model });
    await expect.poll(async () => {
      const records = await app!.bridge<{ id: string; threadId: string | null; triggerState: string }[]>(`goals.listTasks("${goal.id}")`);
      const record = records.find(t => t.id === pending.id);
      return !!record?.threadId && record.threadId !== id && record.triggerState === "triggered";
    }, { timeout: 20000 }).toBe(true);
    await app.window.waitForText("无新增意见");
    const view = await app.bridge<RoomView>(`room("${id}",{action:"load"})`);
    expect(view.events.filter((e) => e.type === "publish")).toHaveLength(2);
    expect(model.requests).toHaveLength(baseline + 4);
    const tasks = await app.bridge<{ id: string; executionCwd: string }[]>(`goals.listTasks("${goal.id}")`);
    expect(tasks).toHaveLength(4);
    const manual = tasks.find(t => t.id !== pending.id)!;
    expect(manual.executionCwd).toBe(dirs.workspace);
    model.enqueue({ text: "执行任务完成" });
    const started = await app.bridge<{ threadId: string }>(`goals.startTaskNow("${manual.id}")`);
    expect(started.threadId).toBeTruthy();
    expect(started.threadId).not.toBe(id);
    await app.bridge(`chat.deleteThread("${id}")`);
    expect(existsSync(join(dirs.jinnHome, "sessions", id + ".room.jsonl"))).toBe(false);
  } finally {
    await app?.close();
    await model.close();
  }
});

test("点名静默、停止与重试、窄屏、归档、重启删除恢复", async () => {
  const dirs = makeDirs();
  mkdirSync(dirs.jinnHome, { recursive: true });
  writeFileSync(
    join(dirs.jinnHome, "partners.json"),
    JSON.stringify(
      ["主伙伴", "青鸟", "木棉", "白桦", "月桂"].map((name, i) => ({
        name,
        id: i ? "p" + i : "boss",
        role: i ? "worker" : "boss",
        runtime: "pi-session",
        description: "分析",
        model: null,
        promptFile: "partners/" + i + ".md",
        allowedTools: null,
        defaultSkills: [],
        defaultCwd: null,
        enabled: true,
      })),
    ),
  );
  const model = new ScriptedModel();
  await model.listen();
  let app: LaunchedApp | undefined;
  try {
    app = await launchApp({ dirs, model });
    const w = app.window;
    await addCustomProviderThroughSettings(w, model.url ?? "");
    const { id } = await bindWorkspace(w, app.bridge, dirs.workspace);
    const call = (input: unknown) => app!.bridge<RoomView>(`room("${id}",${JSON.stringify(input)})`);
    const sendTo = (targets: string[]) => call({ action: "send", text: "请各自讨论", targets, anonymous: false });
    await call({ action: "upgrade", ids: ["boss", "p1", "p2", "p3", "p4"], defaultId: "p1" });
    await w.page.evaluate("window.location.reload()");
    await w.waitForText("未点名时");
    await w.page.send("Runtime.evaluate", {
      expression:
        "document.documentElement.classList.remove('dark');document.documentElement.classList.add('light');document.documentElement.dataset.theme='light'",
    });
    await w.page.send("Emulation.setDeviceMetricsOverride", {
      width: 960,
      height: 640,
      deviceScaleFactor: 0,
      mobile: false,
    });
    await w.clickWhenVisible({ name: "邀请伙伴" });
    await w.waitForText("管理群聊成员");
    await w.press("Escape");
    await w.waitUntilGone({ name: "保存成员" });
    await expect(app.bridge(`chat.sendMessage({threadId:"${id}",text:"误发"})`)).rejects.toThrow();
    const baseline = model.requests.length;
    model.clear().enqueue({ text: "未完成", delayMs: 8000 });
    await w.fill({ name: "群聊消息" }, "@木棉 只请你发言");
    await w.press("Enter");
    await w.waitForText("正在回答");
    await expect(sendTo(["p2"])).rejects.toThrow();
    await w.clickWhenVisible({ name: "停止", role: "button" });
    await w.waitForText("重试");
    model.clear().enqueue({ text: "成功重试" });
    await w.clickWhenVisible({ name: "重试", role: "button" });
    await w.waitForText("成功重试");
    const view = await call({ action: "load" });
    expect(view.events.filter((e) => e.type === "ask").map((e) => e.targets)).toEqual([["p2"], ["p2"]]);
    expect(model.requests.length - baseline).toBeLessThanOrEqual(2);
    const secret = join(dirs.jinnHome, "private.txt");
    writeFileSync(secret, "private-room-marker");
    const link = join(dirs.workspace, "linked.txt");
    symlinkSync(secret, link);
    model.clear().enqueue(
      {
        toolCalls: [
          ["denied", "read", { path: link }],
          ["allowed", "read", { path: join(dirs.workspace, "notes.txt") }],
        ],
      },
      { text: "验证读取完成" },
    );
    await sendTo(["boss"]);
    await w.waitForText("验证读取完成");
    expect(toolResults(model)).not.toContain("private-room-marker");
    expect(toolResults(model)).toContain("first line");
    model.clear().enqueue({ text: "PASS", finish: "length" });
    await sendTo(["p1"]);
    await w.waitForText("未完成");
    expect((await call({ action: "load" })).events.findLast((e) => e.type === "result")).toMatchObject({
      status: "failed",
    });
    model.clear().whenEmpty(() => ({ text: "尚未结束", delayMs: 5000 }));
    const batch = (await sendTo(["boss", "p1", "p2", "p3"])).events.findLast((e) => e.type === "ask")!;
    await w.waitForText("排队中");
    await w.waitUntil("document.body.innerText.includes('正在回答')");
    await w.screenshot("room-narrow");
    expect(
      await w.page.evaluate<number>("document.documentElement.scrollWidth-document.documentElement.clientWidth"),
    ).toBeLessThanOrEqual(1);
    await call({ action: "stop", batch: batch.batch, partner: "p3" });
    await app.bridge(`chat.updateThread("${id}",{archived:true})`);
    await expect(sendTo(["p4"])).rejects.toThrow();
    await app.bridge(`chat.updateThread("${id}",{archived:false})`);
    const restored = await call({ action: "load" });
    expect(
      restored.events.filter((e) => e.type === "result" && e.batch === batch.batch && e.status === "cancelled"),
    ).toHaveLength(4);
    expect(restored.events.filter((e) => e.type === "start" && e.batch === batch.batch).length).toBeLessThanOrEqual(3);
    const revoked = (await sendTo(["p1"])).events.findLast((e) => e.type === "ask")!;
    await app.bridge(`approvals.setConversationPermission("${id}", "default")`);
    expect(
      (await call({ action: "load" })).events.findLast((e) => e.type === "result" && e.batch === revoked.batch),
    ).toMatchObject({ status: "cancelled" });
    await app.close();
    const file = join(dirs.jinnHome, "sessions", id + ".room.jsonl");
    expect(existsSync(file)).toBe(true);
    writeFileSync(file + ".delete", "pending");
    const count = model.requests.length;
    app = await launchApp({ dirs, model });
    expect(existsSync(file)).toBe(false);
    expect(existsSync(file + ".delete")).toBe(false);
    expect((await app.bridge<{ id: string }[]>("chat.listThreads()")).some((t) => t.id === id)).toBe(false);
    expect(model.requests).toHaveLength(count);
  } finally {
    await app?.close();
    await model.close();
  }
});

test("外部命令未启动时正常释放目录，已移除的默认成员可清理", async () => {
  const dirs = makeDirs();
  mkdirSync(dirs.jinnHome, { recursive: true });
  const boss = {
    id: "boss",
    name: "主伙伴",
    role: "boss",
    runtime: "pi-session",
    enabled: true,
    description: "",
    model: null,
    promptFile: "partners/boss.md",
    allowedTools: null,
    defaultSkills: [],
    defaultCwd: null,
  };
  const external = {
    ...boss,
    id: "removed",
    name: "原伙伴",
    role: "worker",
    runtime: "acp",
    acpCommand: join(dirs.workspace, "missing-binary"),
  };
  const path = join(dirs.jinnHome, "partners.json");
  writeFileSync(path, JSON.stringify([boss, external]));
  const model = new ScriptedModel();
  await model.listen();
  let app: LaunchedApp | undefined;
  try {
    app = await launchApp({ dirs, model });
    await addCustomProviderThroughSettings(app.window, model.url ?? "");
    const { id } = await bindWorkspace(app.window, app.bridge, dirs.workspace);
    const call = (input: unknown) => app!.bridge<RoomView>(`room("${id}",${JSON.stringify(input)})`);
    await call({ action: "upgrade", ids: ["boss", "removed"], defaultId: "removed" });
    await call({ action: "send", targets: [], text: "一条问题", anonymous: false });
    await expect
      .poll(async () => (await call({ action: "load" })).events.find((e) => e.type === "result"))
      .toMatchObject({ status: "failed", cleanup: true });
    expect(await app.bridge("goals.listResourceLeases()")).toEqual([]);
    await app.close();
    writeFileSync(path, JSON.stringify([boss]));
    app = await launchApp({ dirs, model });
    const w = app.window;
    await w.clickWhenVisible({ name: "邀请伙伴" });
    await w.clickWhenVisible({ nameContains: "原伙伴 · 已移除", role: "button" });
    await w.clickWhenVisible({ name: "保存成员" });
    await w.waitUntilGone({ name: "保存成员" });
    expect((await call({ action: "load" })).events.findLast((e) => e.type === "members")).toMatchObject({
      ids: ["boss"],
      defaultId: "boss",
    });
    expect(model.requests).toHaveLength(0);
  } finally {
    await app?.close();
    await model.close();
  }
});
