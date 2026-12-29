import { describe, expect, it, vi } from "vitest";
import { FAILURES_BEFORE_PAUSE, triggerByHand, type HandTriggerRecord } from "@jinn/host-sdk";
import { rhythmTriggerOutcome } from "../../../packages/pi-ext-memory/src/rhythmTrigger";

/**
 * The boss asks for a run of a scheduled task by hand (`rhythm_manage`, action `trigger`) and is
 * told how it ended. What it is told is what it reports to the person.
 */

const EARLIER_RUN = "2026-12-13T01:00:00.000Z";
const THIS_RUN = "2026-12-13T02:00:00.000Z";

const record = (patch: Partial<HandTriggerRecord> = {}): HandTriggerRecord => ({
  id: "rhy-1",
  title: "每日巡检",
  enabled: true,
  lastRunAt: EARLIER_RUN,
  lastError: null,
  lastStatus: "completed",
  lastThreadId: "thr-1",
  consecutiveFailures: 0,
  runningSince: null,
  ...patch,
});

const endedWith = (patch: Partial<HandTriggerRecord>): HandTriggerRecord => record({ lastRunAt: THIS_RUN, ...patch });

/**
 * A host as the scheduler is: a run that ends other than well is written down and then its error
 * refuses the request; a request that cannot start writes nothing and refuses.
 */
function host(step: { readonly after?: HandTriggerRecord; readonly refuseWith?: Error }): Parameters<typeof triggerByHand>[1] {
  let current = record({ lastStatus: "failed", lastError: "上一次的原因" });
  return {
    list: async () => [current],
    triggerNow: async () => {
      if (step.after) current = step.after;
      if (step.refuseWith) throw step.refuseWith;
    },
  };
}

describe("What the boss is told after asking for a run by hand", () => {
  it("says how the run ended; until 2026-12-13 it said completed whatever happened", async () => {
    // Steps that wait for the person were handed back: not done, and not the boss's to decide.
    const waiting = rhythmTriggerOutcome(await triggerByHand("rhy-1", host({ after: endedWith({ lastStatus: "needs_user" }) })));
    expect(waiting).toBe(
      "定时任务「每日巡检」这次有步骤在等用户决定，没有执行；用户还没有表态。要做这一步先问用户，不要当成已经完成。结果在它所属的对话里。",
    );
    // It is written for the model, so "you" is never the person.
    expect(waiting).not.toContain("等你");

    expect(rhythmTriggerOutcome(await triggerByHand("rhy-1", host({ after: endedWith({ lastStatus: "completed" }) })))).toBe(
      "定时任务「每日巡检」已完成一次执行，结果在它所属的对话里。",
    );
    // Done, with something worth a look.
    const noted = "已完成，但中途有工具报错（请检查运行记录）。";
    expect(rhythmTriggerOutcome(await triggerByHand("rhy-1", host({ after: endedWith({ lastStatus: "completed", lastError: noted }) })))).toBe(
      `定时任务「每日巡检」跑完了，但中途有情况：${noted}结果在它所属的对话里。`,
    );
  });

  it("tells a run that failed from a request that could not start, though the request refuses for both", async () => {
    // Until 2026-12-13 the words for a failed run were never reached: both came back as one bare error.
    const failed = await triggerByHand(
      "rhy-1",
      host({ after: endedWith({ lastStatus: "failed", lastError: "模型服务调用失败：boom" }), refuseWith: new Error("定时任务执行失败：模型服务调用失败：boom") }),
    );
    expect(failed).toEqual({ kind: "ended", title: "每日巡检", status: "failed", error: "模型服务调用失败：boom", schedule: "continues", conversationId: "thr-1" });
    expect(rhythmTriggerOutcome(failed)).toBe("定时任务「每日巡检」这次没有跑成：模型服务调用失败：boom。结果在它所属的对话里。");

    // After one failure too many the task is switched off, and that is said too.
    const tripped = await triggerByHand(
      "rhy-1",
      host({ after: endedWith({ lastStatus: "timeout", lastError: "超过 20 分钟", enabled: false, consecutiveFailures: FAILURES_BEFORE_PAUSE }), refuseWith: new Error("定时任务执行超过 20 分钟上限，已自动中止。") }),
    );
    expect(tripped).toMatchObject({ kind: "ended", schedule: "paused-after-failures" });
    expect(rhythmTriggerOutcome(tripped)).toBe(
      "定时任务「每日巡检」这次没有跑成：超过 20 分钟。结果在它所属的对话里。已连续失败多次，这条定时任务已自动停用；要不要重新打开由用户决定。",
    );
    // The reason comes from the scheduler and ends with its own full stop: it is not given a second.
    expect(rhythmTriggerOutcome({ kind: "ended", title: "每日巡检", status: "failed", error: "定时任务执行失败：模型服务返回错误。", schedule: "continues", conversationId: "thr-1" })).toBe(
      "定时任务「每日巡检」这次没有跑成：定时任务执行失败：模型服务返回错误。结果在它所属的对话里。",
    );
  });

  it("does not say a rhythm that was already off was switched off by this run", async () => {
    // Until 2026-12-13 "off" was read one way: a rhythm the person had paused before asking, and
    // whose run then failed once, was said to have been switched off for failing many times.
    const paused = await triggerByHand(
      "rhy-1",
      host({ after: endedWith({ lastStatus: "failed", lastError: "模型服务调用失败：boom", enabled: false, consecutiveFailures: 1 }), refuseWith: new Error("定时任务执行失败：模型服务调用失败：boom") }),
    );
    expect(paused).toMatchObject({ kind: "ended", schedule: "paused" });
    expect(rhythmTriggerOutcome(paused)).toBe(
      "定时任务「每日巡检」这次没有跑成：模型服务调用失败：boom。结果在它所属的对话里。它是暂停的，不会自动运行；要不要重新打开由用户决定。",
    );
    expect(rhythmTriggerOutcome(paused)).not.toContain("自动停用");
    // A run that stopped, on a rhythm switched off long before, did not switch it off.
    const stopped = await triggerByHand("rhy-1", host({ after: endedWith({ lastStatus: "cancelled", lastError: "定时任务执行已被手动停止。", enabled: false, consecutiveFailures: FAILURES_BEFORE_PAUSE }) }));
    expect(stopped).toMatchObject({ kind: "ended", schedule: "paused" });
    expect(rhythmTriggerOutcome(stopped)).not.toContain("自动停用");
  });

  it("does not say a rhythm that was switched off before, and failed again now, was switched off by this run", async () => {
    // Off before the run was asked for — by the person, with failures counted from before — and this
    // run failed too. Until 2026-12-14 only the switch and the count were read, and it was said to
    // have been switched off for failing many times, by a run that switched nothing.
    let current = record({ enabled: false, lastStatus: "failed", lastError: "上一次的原因", consecutiveFailures: FAILURES_BEFORE_PAUSE });
    const outcome = await triggerByHand("rhy-1", {
      list: async () => [current],
      triggerNow: async () => {
        current = endedWith({ enabled: false, lastStatus: "failed", lastError: "模型服务调用失败：boom", consecutiveFailures: FAILURES_BEFORE_PAUSE + 1 });
      },
    });
    expect(outcome).toMatchObject({ kind: "ended", status: "failed", schedule: "paused" });
    expect(rhythmTriggerOutcome(outcome)).not.toContain("自动停用");
  });

  it("does not promise another run on its own while the host is running no schedules at all", async () => {
    // On, but every schedule is switched off in the settings: nothing runs again until they are
    // switched back on. Until 2026-12-14 the receipt promised the next run.
    let current = record({ lastStatus: "failed", lastError: "上一次的原因" });
    let next = endedWith({ lastStatus: "failed", lastError: "模型服务调用失败：boom" });
    const rhythms = {
      list: async () => [current],
      triggerNow: async () => {
        current = next;
      },
      scheduled: async () => false,
    };
    const failed = await triggerByHand("rhy-1", rhythms);
    expect(failed).toMatchObject({ kind: "ended", status: "failed", schedule: "paused" });
    expect(rhythmTriggerOutcome(failed)).toContain("它是暂停的，不会自动运行");
    expect(rhythmTriggerOutcome(failed)).not.toContain("按计划");
    current = record();
    next = endedWith({ lastStatus: "completed" });
    expect(await triggerByHand("rhy-1", rhythms)).toMatchObject({ kind: "ended", status: "completed", schedule: "paused" });
    // A host that says nothing about it is one that runs schedules.
    expect(await triggerByHand("rhy-1", host({ after: endedWith({ lastStatus: "completed" }) }))).toMatchObject({ kind: "ended", schedule: "continues" });
  });

  it("does not point to a conversation for a run that never opened one", async () => {
    // Until 2026-12-13 every run ended with "the result is in its conversation", also a run that failed before one existed.
    const outcome = await triggerByHand(
      "rhy-1",
      host({ after: endedWith({ lastStatus: "failed", lastError: "会话没有建立起来", lastThreadId: null }), refuseWith: new Error("定时任务执行失败：会话没有建立起来") }),
    );
    expect(outcome).toMatchObject({ kind: "ended", conversationId: null });
    expect(rhythmTriggerOutcome(outcome)).toBe("定时任务「每日巡检」这次没有跑成：会话没有建立起来。");
  });

  it("never reads a run whose outcome was not written as done", async () => {
    // Until 2026-12-13 the status in the row was read as this run's: the one of the run before it
    // ("completed"), or — for a rhythm that never ran — none, which was read as completed as well.
    const unwritten = (before: HandTriggerRecord, refuseWith: Error): Parameters<typeof triggerByHand>[1] =>
      host({ after: { ...before, lastRunAt: THIS_RUN, runningSince: THIS_RUN }, refuseWith });
    const afterAnother = await triggerByHand(
      "rhy-1",
      unwritten(record(), new Error("定时任务执行失败：模型服务调用失败：boom")),
    );
    expect(afterAnother).toEqual({ kind: "unrecorded", title: "每日巡检", said: "定时任务执行失败：模型服务调用失败：boom", conversationId: "thr-1" });
    expect(rhythmTriggerOutcome(afterAnother)).toBe(
      "定时任务「每日巡检」这次没有读到结局，不要当成已经完成。定时任务执行失败：模型服务调用失败：boom。先核对它实际做到哪一步，再向用户如实说明。",
    );

    const firstEver = await triggerByHand(
      "rhy-1",
      unwritten(record({ lastRunAt: null, lastStatus: null, lastThreadId: null }), new Error("定时任务执行超过 20 分钟上限，已自动中止。")),
    );
    expect(firstEver).toMatchObject({ kind: "unrecorded", conversationId: null });
    expect(rhythmTriggerOutcome(firstEver)).not.toContain("已完成");
  });

  it("does not read as done a run that left no status in its record", async () => {
    const outcome = await triggerByHand("rhy-1", host({ after: endedWith({ lastStatus: null, lastError: null }) }));
    expect(outcome).toEqual({ kind: "ended", title: "每日巡检", status: "needs_verification", error: "没有读到这次运行的结局。", schedule: "continues", conversationId: "thr-1" });
    expect(rhythmTriggerOutcome(outcome)).toContain("需要核对");
  });

  it("says a request that could not start as that, and does not read the run before it as this one", async () => {
    const refused = await triggerByHand("rhy-1", host({ refuseWith: new Error("定时任务「每日巡检」正在运行中，请稍候。") }));
    // The host's refusal names the rhythm; the outcome does already.
    expect(refused).toEqual({ kind: "refused", title: "每日巡检", reason: "它正在运行中，请稍候。" });
    expect(rhythmTriggerOutcome(refused)).toBe("定时任务「每日巡检」这次没有启动：它正在运行中，请稍候。");

    // The request settled and left no record of a run: not read, never "done", and not the last failure either.
    const silent = await triggerByHand("rhy-1", { list: async () => [record({ lastStatus: "failed", lastError: "上一次的原因" })], triggerNow: async () => undefined });
    expect(silent).toEqual({ kind: "refused", title: "每日巡检", reason: "没有读到这次运行的记录。" });
    expect(rhythmTriggerOutcome(silent)).not.toContain("上一次的原因");

    // A rhythm that was never there is refused; the refusal says so.
    const missing = await triggerByHand("rhy-1", { list: async () => [], triggerNow: async () => { throw new Error("未找到定时任务 rhy-1"); } });
    expect(missing).toEqual({ kind: "refused", title: "rhy-1", reason: "未找到定时任务 rhy-1" });

    // A reason of its own, in the words of whoever asks.
    const described = await triggerByHand("rhy-1", host({ refuseWith: new Error("busy") }), { describeRefusal: () => "应用正忙" });
    expect(described).toEqual({ kind: "refused", title: "每日巡检", reason: "应用正忙" });
  });

  it("asks for nothing when the record cannot be read first", async () => {
    const triggerNow = vi.fn(async () => undefined);
    await expect(triggerByHand("rhy-1", { list: async () => { throw new Error("界面没有连上应用"); }, triggerNow })).rejects.toThrow("界面没有连上应用");
    expect(triggerNow).not.toHaveBeenCalled();
  });

  it("says a run whose record cannot be read afterwards as one whose end is not known", async () => {
    // The record can be read once and not again. Whether a run was asked for is what decides.
    const unreadable = (triggerNow: () => Promise<void>): Parameters<typeof triggerByHand>[1] => {
      let reads = 0;
      return {
        list: async () => {
          reads += 1;
          if (reads > 1) throw new Error("界面没有连上应用");
          return [record()];
        },
        triggerNow,
      };
    };
    expect(await triggerByHand("rhy-1", unreadable(async () => undefined))).toEqual({ kind: "unrecorded", title: "每日巡检", said: null, conversationId: null });
    // The request refused and said why. Whether that was before anything ran — the record that
    // tells them apart cannot be read — so it is not said that nothing ran; the refusal is passed on as it was.
    const refused = await triggerByHand("rhy-1", unreadable(async () => { throw new Error("busy"); }), { describeRefusal: () => "应用正忙" });
    expect(refused).toEqual({ kind: "unrecorded", title: "每日巡检", said: "应用正忙", conversationId: null });
  });

  it("names every other way a run can end, without the person's words", () => {
    const ended = (patch: Partial<Extract<Parameters<typeof rhythmTriggerOutcome>[0], { kind: "ended" }>>): Parameters<typeof rhythmTriggerOutcome>[0] => ({
      kind: "ended",
      title: "每日巡检",
      status: "completed",
      error: null,
      schedule: "continues",
      conversationId: "thr-1",
      ...patch,
    });
    expect(rhythmTriggerOutcome(ended({ status: "cancelled", error: "定时任务执行已被手动停止。" }))).toBe("定时任务「每日巡检」这次被手动停止了。结果在它所属的对话里。");
    expect(rhythmTriggerOutcome(ended({ status: "skipped", error: "动作配置无法识别；没有执行。" }))).toBe("定时任务「每日巡检」这次被跳过了，没有运行：动作配置无法识别；没有执行。");
    expect(rhythmTriggerOutcome(ended({ status: "needs_verification", error: null }))).toBe(
      "定时任务「每日巡检」这次的结果需要核对，不要当成已经完成：原因没有记录。结果在它所属的对话里。",
    );
    expect(rhythmTriggerOutcome(ended({ status: "timeout", error: null }))).toContain("没有跑成：原因没有记录");
  });
});
