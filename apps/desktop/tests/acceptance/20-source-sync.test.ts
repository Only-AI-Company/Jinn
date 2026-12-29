import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { addCustomProviderThroughSettings, type Bridge } from "./harness/flows";
import { finish, launchApp, type LaunchedApp } from "./harness/launchApp";
import type { AppWindow } from "./harness/ui";

interface SourceView {
  readonly id: string;
  readonly name: string;
  readonly available: boolean;
  readonly connected: boolean;
  readonly extensionRef?: string;
  readonly schedule?: {
    readonly rhythmId: string;
    readonly intervalMinutes: number;
    readonly nextRunAt: string | null;
    readonly enabled: boolean;
  };
}

interface RhythmView {
  readonly id: string;
  readonly partnerId: string | null;
  readonly prompt: string;
  readonly cronExpr: string;
  readonly enabled: boolean;
  readonly nextRunAt: string | null;
  readonly lastStatus?: string | null;
  readonly consecutiveFailures: number;
  readonly action?: { readonly kind: string; readonly sourceId: string; readonly intervalMinutes: number } | null;
}

describe("来源自动同步：来源卡片是唯一编辑处，宿主动作直接执行", () => {
  let app: LaunchedApp;
  let bridge: Bridge;
  let w: AppWindow;

  beforeAll(async () => {
    app = await launchApp();
    bridge = app.bridge;
    w = app.window;
    await addCustomProviderThroughSettings(w, app.model.url ?? "");
    app.model.clear();
  });
  afterAll(async () => {
    await finish(app);
  });

  test("S1 开启 → 系统任务出现 → 未连接时跳过不熔断 → 关闭保留间隔 → 删除", async () => {
    // Gmail ships as an optional package; the source card exists once it is on.
    const extensions = await bridge<Array<{ id: string; name: string; enabled: boolean }>>("settings.listExtensions()");
    const gmailExt = extensions.find((extension) => extension.name === "@jinn/pi-ext-gmail");
    if (!gmailExt) throw new Error(`no Gmail package in this build: ${JSON.stringify(extensions.map((e) => e.name))}`);
    if (!gmailExt.enabled) await bridge(`settings.toggleExtension(${JSON.stringify(gmailExt.id)}, true)`);

    const sources = await bridge<SourceView[]>("inbox.listSources()");
    const gmail = sources.find((source) => source.id === "gmail");
    if (!gmail) throw new Error(`no Gmail source in this build: ${JSON.stringify(sources.map((source) => source.id))}`);

    const on = await bridge<SourceView["schedule"]>(
      "inbox.setSourceSchedule('gmail', { enabled: true, intervalMinutes: 5 })",
    );
    expect(on).toMatchObject({ intervalMinutes: 5, enabled: true });
    expect(on?.nextRunAt).toBeTruthy();

    const rhythms = await bridge<RhythmView[]>("goals.listRhythms()");
    const task = rhythms.find((rhythm) => rhythm.action?.kind === "inbox_sync" && rhythm.action.sourceId === "gmail");
    expect(task).toBeTruthy();
    expect(task?.partnerId).toBeNull();
    expect(task?.prompt).toBe("");
    expect(task?.action?.intervalMinutes).toBe(5);

    // The model's own entry cannot edit a system task.
    await expect(bridge(`goals.upsertRhythm({ id: '${task!.id}', title: '改名' })`)).rejects.toThrow(/来源卡片/);

    // No account connected: this occurrence is skipped, never a failure of the plan.
    await expect(bridge(`goals.triggerRhythmNow('${task!.id}')`)).rejects.toThrow(/账号未连接/);
    const afterTrigger = (await bridge<RhythmView[]>("goals.listRhythms()")).find((rhythm) => rhythm.id === task!.id);
    expect(afterTrigger?.lastStatus).toBe("skipped");
    expect(afterTrigger?.consecutiveFailures).toBe(0);
    expect(afterTrigger?.enabled).toBe(true);

    // Switching off keeps the interval and the row; only deletion removes it.
    const off = await bridge<SourceView["schedule"]>(
      "inbox.setSourceSchedule('gmail', { enabled: false, intervalMinutes: 30 })",
    );
    expect(off).toMatchObject({ enabled: false, intervalMinutes: 30 });
    expect(off?.nextRunAt).toBeNull();
    const stillThere = (await bridge<RhythmView[]>("goals.listRhythms()")).find((rhythm) => rhythm.id === task!.id);
    expect(stillThere?.enabled).toBe(false);
    expect(stillThere?.cronExpr).toBe("*/30 * * * *");

    // The card and the goals page show what the host now does.
    await w.clickWhenVisible({ nameContains: "收件箱", role: "button" });
    await w.waitForText("自动同步", 10_000);
    await w.clickWhenVisible({ nameContains: "目标与定时任务", role: "button" });
    await w.waitForText("系统任务", 10_000);
    await w.waitForText("同步 Gmail 到收件箱", 10_000);
    await w.screenshot("S1-source-schedule");

    expect(await bridge<boolean>("inbox.clearSourceSchedule('gmail')")).toBe(true);
    const gone = (await bridge<RhythmView[]>("goals.listRhythms()")).some((rhythm) => rhythm.id === task!.id);
    expect(gone).toBe(false);
  }, 60_000);
});
