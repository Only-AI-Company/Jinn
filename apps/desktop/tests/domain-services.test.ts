import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { DomainChanges } from "../src/main/domain/domainChanges";
import { GoalService } from "../src/main/domain/goalService";
import { InboxService } from "../src/main/domain/inboxService";
import { JinnRepositories } from "../src/main/storage/repositories";
import { openJinnDatabase } from "../src/main/storage/database";

/**
 * Goals, rhythms and the inbox are written one way, from the page and from the model's tools alike,
 * and every write is told to the pages.
 */

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

async function make() {
  const dir = mkdtempSync(join(tmpdir(), "jinn-domain-"));
  dirs.push(dir);
  const db = await openJinnDatabase(":memory:");
  const repos = new JinnRepositories(db.client);
  const heard: string[] = [];
  const changes = new DomainChanges();
  changes.onChanged((domain) => heard.push(domain));
  const goals = new GoalService(repos, changes);
  let triggered: string | null = null;
  const trigger = { triggerNow: async (id: string) => void (triggered = id) };
  return { db, repos, heard, changes, goals, trigger, inbox: new InboxService(repos, { listStatuses: async () => [], getStatus: async () => null, syncSource: async () => ({ sourceId: "", ingestedCount: 0, deduplicatedCount: 0, summary: "" }), connectSource: async () => ({ connected: true, accountSummary: null, message: "" }), disconnectSource: async () => ({ disconnected: false, message: "" }) }, { ensureResolved: async () => undefined, listExtensions: () => [] }, changes), triggered: () => triggered };
}

describe("GoalService", () => {
  it("a patch keeps what it leaves out, and each write names its domain", async () => {
    const rig = await make();
    const created = await rig.goals.upsertGoal({ title: "第四季增长", objective: "提升自然流量", successCriteria: "周 UV 过万" });
    expect(created.id).toMatch(/^goal-/);
    const patched = await rig.goals.upsertGoal({ id: created.id, status: "achieved" });
    expect(patched).toMatchObject({ title: "第四季增长", successCriteria: "周 UV 过万", status: "achieved" });
    expect(rig.heard).toEqual(["goals", "goals"]);
    rig.db.close();
  });

  it("deleting a goal tells of goals and of rhythms, which it lets loose; nothing deleted, nothing told", async () => {
    const rig = await make();
    const goal = await rig.goals.upsertGoal({ title: "目标" });
    const rhythm = await rig.goals.upsertRhythm({ title: "巡检", cronExpr: "0 9 * * *", goalId: goal.id });
    expect(rhythm.goalId).toBe(goal.id);
    expect(rhythm.nextRunAt).toBeTruthy();
    rig.heard.length = 0;

    expect(await rig.goals.deleteGoal(goal.id)).toBe(true);
    expect(rig.heard).toEqual(["goals", "rhythms"]);
    expect((await rig.goals.listRhythms()).find((item) => item.id === rhythm.id)?.goalId).toBeNull();
    rig.heard.length = 0;
    expect(await rig.goals.deleteGoal("no-such-goal")).toBe(false);
    expect(rig.heard).toEqual([]);
    rig.db.close();
  });

  it("a schedule made for a goal stores no words of its own when none were written; the run is asked for the goal's next step", async () => {
    const rig = await make();
    const goal = await rig.goals.upsertGoal({ title: "第四季增长", objective: "", successCriteria: "" });
    const byGoal = await rig.goals.upsertRhythm({ title: "推进", cronExpr: "0 9 * * *", goalId: goal.id });
    // Until 2026-12-26 words asking for a "routine check" were written into the row in place of the person's.
    expect(byGoal.prompt).toBe("");
    const byTarget = await rig.goals.upsertRhythm({ title: "推进", cronExpr: "0 9 * * *", targetRef: `goal:${goal.id}`, goalId: goal.id });
    expect(byTarget.prompt).toBe("");
    const written = await rig.goals.upsertRhythm({ title: "推进", cronExpr: "0 9 * * *", goalId: goal.id, prompt: "只整理本周进展。" });
    expect(written.prompt).toBe("只整理本周进展。");
    // A schedule bound to nothing in particular still keeps the standing ask.
    const loose = await rig.goals.upsertRhythm({ title: "巡检", cronExpr: "0 9 * * *" });
    expect(loose.prompt).toContain("巡检当前目标与收件箱进展");
    rig.db.close();
  });

  it("a rhythm the model makes is its own dedupe key; what the page sends never carries run state along", async () => {
    const rig = await make();
    const made = await rig.goals.upsertRhythm({ title: "巡检", cronExpr: "0 9 * * *", prompt: "回一句" });
    expect(made.dedupeKey).toBe(made.id);
    const patched = await rig.goals.upsertRhythm({ id: made.id, title: "巡检（改）" });
    expect(patched.dedupeKey).toBe(made.id);
    // The page sends the edited fields only; the next run is worked out, not taken as "none".
    const fromPage = await rig.goals.upsertRhythm({ title: "页面的", cronExpr: "0 9 * * *", enabled: true });
    expect(fromPage.nextRunAt).toBeTruthy();
    const runFinished = await rig.goals.upsertRhythm({ id: fromPage.id, title: "页面的（改）" });
    expect(runFinished.lastRunAt).toBe(fromPage.lastRunAt);
    rig.db.close();
  });

  it("a save from the page keeps when the last run finished: the scheduler owns that, as it owns the other receipts", async () => {
    const rig = await make();
    const finished = "2026-12-26T09:03:00.000Z";
    // Until 2026-12-26 such a save rewrote the whole row and cleared it.
    const made = await rig.goals.upsertRhythm({ title: "巡检", cronExpr: "0 9 * * *" });
    await rig.repos.updateRhythmRunState(made.id, { lastRunAt: "2026-12-26T09:00:00.000Z", lastCompletedAt: finished, lastStatus: "completed" });
    await rig.goals.upsertRhythm({ id: made.id, title: "巡检（改）" });
    expect(await rig.repos.getRhythm(made.id)).toMatchObject({ title: "巡检（改）", lastCompletedAt: finished });

    const sync = await rig.goals.upsertActionRhythm({ sourceId: "src-a", sourceName: "Mail", intervalMinutes: 5, enabled: true });
    await rig.repos.updateRhythmRunState(sync.id, { lastCompletedAt: finished });
    await rig.goals.upsertActionRhythm({ sourceId: "src-a", sourceName: "Mail", intervalMinutes: 15, enabled: true });
    expect((await rig.repos.getRhythm(sync.id))?.lastCompletedAt).toBe(finished);
    rig.db.close();
  });

  it("a rhythm that is turned off has no next run; turned on again it starts from now and forgets its failures", async () => {
    const rig = await make();
    const rhythm = await rig.goals.upsertRhythm({ title: "巡检", cronExpr: "0 9 * * *" });
    const off = await rig.goals.toggleRhythm(rhythm.id, false);
    expect(off).toMatchObject({ enabled: false, nextRunAt: null });
    const on = await rig.goals.toggleRhythm(rhythm.id, true);
    expect(on.enabled).toBe(true);
    expect(on.nextRunAt).toBeTruthy();
    expect(on.consecutiveFailures).toBe(0);
    await expect(rig.goals.toggleRhythm("no-such-rhythm", true)).rejects.toThrow(/未找到定时任务/);
    await expect(rig.goals.upsertRhythm({ cronExpr: "not a cron" })).rejects.toThrow(/无效的 Cron/);
    expect(await rig.goals.triggerRhythmNow(rhythm.id, rig.trigger)).toBeUndefined();
    expect(rig.triggered()).toBe(rhythm.id);
    rig.db.close();
  });

  it("a failed listener keeps the others hearing of the change", async () => {
    const rig = await make();
    let told = 0;
    const warn = console.warn;
    console.warn = () => undefined;
    try {
      const changes = new DomainChanges();
      changes.onChanged(() => {
        throw new Error("broken");
      });
      changes.onChanged(() => (told += 1));
      changes.notify("inbox");
    } finally {
      console.warn = warn;
    }
    expect(told).toBe(1);
    rig.db.close();
  });
});

describe("InboxService", () => {
  it("capturing, filing and deleting each tell of the inbox; an item seen again is not told twice", async () => {
    const rig = await make();
    const item = await rig.inbox.capture({ title: "一封邮件", parts: [{ kind: "text", text: "正文" }] });
    expect(rig.heard).toEqual(["inbox"]);
    await rig.inbox.updateStatus(item.id, "processed");
    expect(await rig.inbox.deleteItem(item.id)).toBe(true);
    expect(rig.heard).toEqual(["inbox", "inbox", "inbox"]);
    rig.heard.length = 0;
    expect(await rig.inbox.deleteItem(item.id)).toBe(false);
    expect(rig.heard).toEqual([]);
    expect(await rig.inbox.list("unread")).toEqual([]);
    rig.db.close();
  });
});
