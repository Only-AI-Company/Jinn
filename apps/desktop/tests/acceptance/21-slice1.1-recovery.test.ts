import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { openJinnDatabase } from "../../src/main/storage/database";
import { addCustomProviderThroughSettings, type Bridge } from "./harness/flows";
import { finish, launchApp, makeDirs, type LaunchedApp } from "./harness/launchApp";
import type { AppWindow } from "./harness/ui";

interface RhythmView {
  readonly id: string;
  readonly dedupeKey: string;
  readonly enabled: boolean;
  readonly action?: { readonly kind: string; readonly sourceId: string; readonly intervalMinutes: number } | null;
  readonly actionInvalid?: boolean;
}

async function waitFor<T>(read: () => Promise<T | null | undefined | false>, timeoutMs = 8_000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  while (true) {
    const value = await read();
    if (value) return value;
    if (Date.now() > deadline) throw new Error("condition not reached in time");
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
}

async function seedDamagedPlan(userData: string, id: string, title: string, sourceId: string): Promise<void> {
  const db = await openJinnDatabase(join(userData, "jinn-v2.sqlite"));
  try {
    await db.client.execute({
      sql: `INSERT INTO rhythms (id, goal_id, partner_id, title, cron_expr, prompt, enabled, last_run_at, next_run_at,
              consecutive_failures, last_error, dedupe_key, timezone, timeout_minutes, model_json, running_since,
              last_status, last_thread_id, action_json)
            VALUES (?, NULL, NULL, ?, '*/15 * * * *', '', 0, NULL, NULL, 0, NULL, ?, NULL, 10, NULL, NULL, NULL, NULL, '{bad')`,
      args: [id, title, `inbox_sync:${sourceId}`],
    });
  } finally {
    db.close();
  }
}

describe("Slice 1.1：损坏的系统任务可修复/删除，并发只留一条计划", () => {
  let app: LaunchedApp;
  let bridge: Bridge;
  let w: AppWindow;

  beforeAll(async () => {
    const dirs = makeDirs();
    await seedDamagedPlan(dirs.userData, "rhy-damaged-gmail", "同步 Gmail 到收件箱", "gmail");
    await seedDamagedPlan(dirs.userData, "rhy-damaged-ghost", "同步 Ghost 到收件箱", "ghost");
    app = await launchApp({ dirs });
    bridge = app.bridge;
    w = app.window;
    await addCustomProviderThroughSettings(w, app.model.url ?? "");
    app.model.clear();
    const extensions = await bridge<Array<{ id: string; name: string; enabled: boolean }>>("settings.listExtensions()");
    const gmail = extensions.find((extension) => extension.name === "@jinn/pi-ext-gmail");
    if (!gmail) throw new Error(`no Gmail package in this build: ${JSON.stringify(extensions.map((e) => e.name))}`);
    if (!gmail.enabled) await bridge(`settings.toggleExtension(${JSON.stringify(gmail.id)}, true)`);
  }, 60_000);

  afterAll(async () => {
    await finish(app);
  });

  test("S1.1 损坏行可见、可修复、可删除；并发设置只留一条", async () => {
    // The notice of the stand-in model the setup added is still up, over the first row's button.
    await w.waitUntil("!document.body.innerText.includes('已添加「替身模型」')", 20_000);
    await w.clickWhenVisible({ nameContains: "目标与定时任务", role: "button" });
    await w.waitForText("系统任务", 10_000);
    await w.waitForText("配置无法识别", 10_000);

    await w.clickWhenVisible({ name: "修复系统任务 同步 Gmail 到收件箱" });
    const repaired = await waitFor(async () => {
      const rows = await bridge<RhythmView[]>("goals.listRhythms()");
      const row = rows.find((item) => item.dedupeKey === "inbox_sync:gmail");
      return row?.action ? row : null;
    });
    expect(repaired.action?.intervalMinutes).toBe(15);
    expect(repaired.enabled).toBe(false);

    await w.clickWhenVisible({ name: "删除系统任务 同步 Ghost 到收件箱" });
    await waitFor(async () => {
      const rows = await bridge<RhythmView[]>("goals.listRhythms()");
      return rows.every((item) => item.dedupeKey !== "inbox_sync:ghost");
    });

    await bridge("inbox.clearSourceSchedule('gmail')");
    // Two IPC calls at once: the unique write entry must leave one plan.
    await Promise.all([
      bridge("inbox.setSourceSchedule('gmail', { enabled: true, intervalMinutes: 5 })"),
      bridge("inbox.setSourceSchedule('gmail', { enabled: true, intervalMinutes: 15 })"),
    ]);
    const plans = (await bridge<RhythmView[]>("goals.listRhythms()")).filter((item) => item.action?.sourceId === "gmail");
    expect(plans).toHaveLength(1);
    expect([5, 15]).toContain(plans[0]?.action?.intervalMinutes);

    await bridge("inbox.clearSourceSchedule('gmail')");
  }, 60_000);
});
