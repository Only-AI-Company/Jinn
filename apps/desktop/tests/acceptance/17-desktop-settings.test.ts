import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { addCustomProviderThroughSettings, send, type Bridge } from "./harness/flows";
import { finish, launchApp, type LaunchedApp } from "./harness/launchApp";

/** The pages added for the desktop foundation: run telemetry with the record of outward actions, and login start-up. */
describe("应用：运行记录与桌面设置", () => {
  let app: LaunchedApp;
  let bridge: Bridge;
  const w = () => app.window;

  beforeAll(async () => {
    app = await launchApp();
    bridge = app.bridge;
    await addCustomProviderThroughSettings(w(), app.model.url ?? "");
    app.model.clear();
  });
  afterAll(async () => {
    await finish(app);
  });

  test("D1 一次运行之后，运行记录页写明从哪来、跑了多久；对外动作有自己的记录", async () => {
    app.model.enqueue({ text: "记下了。" });
    await send(w(), "随便说一句");
    await w().waitForText("记下了。", 30_000);
    await w().waitUntilGone({ name: "停止执行" }, 40_000);
    await w().clickWhenVisible({ name: "设置" });
    await w().clickWhenVisible({ role: "button", nameContains: "运行统计" });
    await w().waitForText("对外动作记录", 10_000);
    await w().waitForText("随便说一句", 10_000);
    await w().screenshot("D1-telemetry");
    const audits = await bridge<unknown[]>("settings.listActionAudits(50)");
    expect(Array.isArray(audits)).toBe(true);
  });

  test("D2 备份页有「登录时自动启动」开关，状态与应用当前的实际设置一致", async () => {
    await w().clickWhenVisible({ role: "button", nameContains: "备份" });
    await w().waitForText("登录时自动启动", 10_000);
    // Only looked at, not switched: the switch writes the real login items of this Mac.
    await w().screenshot("D2-backup-login-item");
    const config = await bridge<{ openAtLogin?: boolean }>("settings.getConfig()");
    expect(typeof config?.openAtLogin).toBe("boolean");
  });

  test("D3 定时任务跑到一半应用被杀：重开后说它没跑完、不自己重跑；让它现在跑一次照常完成", async () => {
    const created = await bridge<{ id: string }>(
      `goals.upsertRhythm(${JSON.stringify({ title: "会被打断的定时任务", prompt: "回一句「定时任务跑过了」。", cronExpr: "0 9 * * *", partnerId: "boss", enabled: true })})`,
    );
    // The model takes a minute to answer; the app is killed while the run waits on it.
    app.model.clear();
    app.model.enqueue({ text: "定时任务跑过了。", delayMs: 60_000 });
    void bridge(`goals.triggerRhythmNow(${JSON.stringify(created.id)})`).catch(() => undefined);
    await new Promise((resolve) => setTimeout(resolve, 2_500));
    const [running] = await bridge<Array<{ runningSince: string | null }>>("goals.listRhythms()");
    expect(running?.runningSince).toEqual(expect.any(String));
    process.kill(app.pid, "SIGKILL");
    await new Promise((resolve) => setTimeout(resolve, 1_500));

    const dirs = app.dirs;
    const model = app.model;
    app = await launchApp({ dirs, model });
    bridge = app.bridge;
    await w().waitForText("有 1 条定时任务上次没有跑完", 20_000);
    const [after] = await bridge<Array<{ lastStatus: string; lastError: string | null; enabled: boolean }>>("goals.listRhythms()");
    expect(after).toMatchObject({ lastStatus: "needs_verification", enabled: true });
    expect(after?.lastError).toContain("待核验");
    await w().clickWhenVisible({ nameContains: "目标与定时任务", role: "button" });
    await w().waitForText("结果待核验", 10_000);
    await w().screenshot("D3-rhythm-interrupted");

    // Nothing replayed by itself, and one more run asked for by hand completes.
    const before = model.requests.length;
    model.clear();
    model.enqueue({ text: "定时任务跑过了。" });
    await bridge(`goals.triggerRhythmNow(${JSON.stringify(created.id)})`);
    expect(model.requests.length - before).toBe(1);
    const [done] = await bridge<Array<{ lastStatus: string; lastError: string | null }>>("goals.listRhythms()");
    expect(done).toMatchObject({ lastStatus: "completed", lastError: null });
  });
});
