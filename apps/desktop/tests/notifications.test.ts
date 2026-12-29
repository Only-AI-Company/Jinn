import { mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { InboxSourceStatus, InboxSourceSyncStatus } from "../src/shared/hostBridge";
import type { InboxSyncSettled } from "../src/main/domain/inboxService";
import { NotificationService } from "../src/main/notifications/notificationService";
import { toolLabelFrom, wireNotificationProducers } from "../src/main/notifications/notificationWiring";
import { expectNoSyntheticSecret, SYNTHETIC_TEXT } from "./helpers/redactionSamples";

const dirs: string[] = [];

function service(): { readonly service: NotificationService; readonly file: string } {
  const dir = mkdtempSync(join(tmpdir(), "jinn-notifications-"));
  dirs.push(dir);
  const file = join(dir, "notifications.json");
  return { service: new NotificationService(file), file };
}

afterEach(() => {
  while (dirs.length > 0) rmSync(dirs.pop()!, { recursive: true, force: true });
});

describe("notification ledger", () => {
  it("stores a reference, merges the same group, and persists a dismissal", () => {
    const { service: ledger, file } = service();
    const first = ledger.publish({
      groupKey: "source_batch:gmail",
      kind: "source_batch",
      source: "extension:gmail",
      title: "Gmail 新增邮件",
      count: 1,
      target: { page: "inbox", ref: "extension:gmail" },
    });
    expect(first).toMatchObject({ count: 1, status: "unread" });
    const second = ledger.publish({
      groupKey: "source_batch:gmail",
      kind: "source_batch",
      source: "extension:gmail",
      title: "Gmail 新增邮件",
      count: 2,
      target: { page: "inbox", ref: "extension:gmail" },
    });
    expect(second?.count).toBe(3);
    expect(ledger.page().items).toHaveLength(1);
    expect(ledger.page().items[0]).toMatchObject({
      source: "extension:gmail",
      target: { page: "inbox", ref: "extension:gmail" },
    });
    expect(statSync(file).mode & 0o777).toBe(0o600);

    ledger.dismiss(first!.id);
    expect(ledger.page().items).toHaveLength(0);
    expect(new NotificationService(file).page().items).toHaveLength(0);
  });

  it("resolves an event by its group key", () => {
    const { service: ledger } = service();
    ledger.publish({
      groupKey: "approval:a1",
      kind: "approval",
      source: "approval:a1",
      title: "发送邮件",
      target: { page: "chat", ref: "approval:a1" },
    });
    expect(ledger.page().items).toHaveLength(1);
    ledger.resolve("approval:a1");
    expect(ledger.page().items).toHaveLength(0);
  });

  it("sees a wake mark across every status (V2.1 §3.3.3 冲突 8): unread, dismissed, resolved, and across a restart", () => {
    const { service: ledger, file } = service();
    const ref = "task:t-1";
    // Unread: the mark exists the moment the row lands.
    const row = ledger.publish({
      groupKey: "stage_unlock:p1:stg-a:v2:r1",
      kind: "task_due",
      source: ref,
      title: "阶段已就绪",
      target: { page: "goals", ref },
    });
    expect(ledger.hasGroupKey("stage_unlock:p1:stg-a:v2:r1")).toBe(true);
    expect(ledger.hasGroupKey("stage_unlock:p1:stg-a:v9:r1")).toBe(false);
    // Dismissed by the person: the mark must SURVIVE (a re-read row must not re-wake).
    ledger.dismiss(row!.id);
    expect(ledger.page().items).toHaveLength(0);
    expect(ledger.hasGroupKey("stage_unlock:p1:stg-a:v2:r1")).toBe(true);
    // Resolved (settled elsewhere): the mark still survives, and it survives a restart because
    // the query reads the file, not memory.
    ledger.resolve("stage_unlock:p1:stg-a:v2:r1");
    const reopened = new NotificationService(file);
    expect(reopened.hasGroupKey("stage_unlock:p1:stg-a:v2:r1")).toBe(true);
    expect(reopened.hasGroupKey("stage_unlock:p1:stg-a:v2:r2")).toBe(false);
  });

  it("does not re-announce a dismissed task deadline until the dueAt changes", () => {
    const { service: ledger } = service();
    const task = { id: "task-1", title: "提交报告", dueAt: "2026-12-22T10:00:00.000Z" };
    const first = ledger.taskDue(task);
    expect(first).toMatchObject({
      kind: "task_due",
      groupKey: `task_due:${task.id}:${task.dueAt}`,
      source: "task:task-1",
    });
    expect(ledger.taskDue(task)).toBeNull();
    ledger.dismiss(first!.id);
    expect(ledger.taskDue(task)).toBeNull();
    expect(ledger.page().items).toHaveLength(0);

    const moved = ledger.taskDue({ ...task, dueAt: "2026-12-23T10:00:00.000Z" });
    expect(moved).toMatchObject({ kind: "task_due", status: "unread" });
    expect(ledger.page().items).toHaveLength(1);
  });

  it("a rhythm failure becomes a row; a later run through to its end removes it and says what the run said", () => {
    const { service: ledger } = service();
    ledger.rhythmSettled({ id: "r1", title: "每日巡检" }, { status: "failed", error: "授权过期" });
    const row = ledger.page().items[0];
    expect(row).toMatchObject({
      kind: "rhythm_failed",
      source: "rhythm:r1",
      detail: "授权过期",
      target: { page: "goals", ref: "rhythm:r1" },
    });
    ledger.rhythmSettled(
      { id: "r1", title: "每日巡检" },
      { status: "completed", threadId: "thr-1", summary: "三个客户里回了一个，剩下两个周三再跟。" },
    );
    const items = ledger.page().items;
    expect(items.some((item) => item.kind === "rhythm_failed")).toBe(false);
    // Finished is news too — until 2026-12-26 a person was told only when a rhythm failed.
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({
      kind: "result_ready",
      title: "「每日巡检」跑完了",
      detail: "三个客户里回了一个，剩下两个周三再跟。",
      target: { page: "chat", ref: "thread:thr-1" },
    });
  });

  it("a run that finished without a closing word still says where to look", () => {
    const { service: ledger } = service();
    ledger.rhythmSettled({ id: "r1", title: "每日巡检" }, { status: "completed" });
    expect(ledger.page().items[0]).toMatchObject({
      kind: "result_ready",
      detail: "结果在它的对话里。",
      target: { page: "chat", ref: "rhythm:r1" },
    });
  });

  it("a skipped occurrence is no outcome: neither a failure nor news", () => {
    const { service: ledger } = service();
    // Until 2026-12-26 this was written up as "定时任务失败".
    ledger.rhythmSettled({ id: "r1", title: "每日巡检" }, { status: "skipped", error: "关联目标已结束；本次触发已跳过。" });
    expect(ledger.page().items).toHaveLength(0);
  });

  it("a rhythm that switched itself off says so, in the place of its failure row", () => {
    const { service: ledger } = service();
    ledger.rhythmSettled({ id: "r1", title: "每日巡检" }, { status: "failed", error: "授权过期" });
    ledger.rhythmPaused({ id: "r1", title: "每日巡检" }, "授权过期");
    const items = ledger.page().items;
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({ kind: "rhythm_failed", title: "定时任务已暂停：每日巡检" });
    expect(items[0]?.detail).toContain("不会再自己跑");
  });

  it("a rhythm that reached its end with a parked step clears an earlier failure's row and adds none", () => {
    const { service: ledger } = service();
    ledger.rhythmSettled({ id: "r1", title: "每日巡检" }, { status: "failed", error: "授权过期" });
    ledger.rhythmSettled({ id: "r1", title: "每日巡检" }, { status: "needs_user" });
    expect(ledger.page().items.some((row) => row.kind === "rhythm_failed")).toBe(false);
  });

  it("a step parked for the person is one row leading to its conversation, however many steps it has", () => {
    const dir = mkdtempSync(join(tmpdir(), "jinn-notifications-"));
    dirs.push(dir);
    type Parked = { threadId: string; toolName: string; actionSummary: string; payloadJson: string };
    let parked: ((step: Parked) => void) | null = null;
    const said: { title: string; body: string }[] = [];
    const ledger = wireNotificationProducers({
      filePath: join(dir, "notifications.json"),
      approvalService: {
        onApprovalRequested: () => undefined,
        onApprovalFinished: () => undefined,
        onActionAudit: () => undefined,
        onApprovalDeferred: (fn: (step: Parked) => void) => {
          parked = fn;
          return () => undefined;
        },
      } as never,
      partnerManager: { onJobFinished: () => undefined } as never,
      notify: (notice) => said.push(notice),
      // As the app names a tool: by the name the extension gave it (`gmail_send` says "发送邮件"), otherwise by the app's own words for it.
      toolLabel: toolLabelFrom(() => [{ name: "gmail_send", label: "发送邮件" } as never]),
    });
    // What the step is said as a card says it. Until 2026-12-14 the row and the notification were
    // the tool as its call spelled it, and its arguments as JSON: `bash: {"command":"git push origin main"}`.
    parked!({ threadId: "thr-rhy-1", toolName: "bash", actionSummary: 'bash: {"command":"git push origin main"}', payloadJson: JSON.stringify({ command: "git push origin main" }) });
    parked!({ threadId: "thr-rhy-1", toolName: "read", actionSummary: 'read: {"path":"/Users/demo/notes/plan.md"}', payloadJson: JSON.stringify({ path: "/Users/demo/notes/plan.md" }) });
    parked!({ threadId: "thr-rhy-1", toolName: "mcp__browser__browser_click", actionSummary: 'mcp__browser__browser_click [发送]:   {"element":"Send","ref":"e12","intent":"send"}\n', payloadJson: JSON.stringify({ element: "Send", target: "e12", intent: "send", actionKind: "发送", targetLabel: "mail.example.com · 点击「Send」" }) });
    const rows = ledger.page().items;
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      kind: "needs_user",
      groupKey: "needs_user:thr-rhy-1",
      title: "有步骤在等你决定",
      // The step last parked, in one line: what it is and what it lands on.
      detail: "浏览器：将发送 · mail.example.com · 点击「Send」",
      count: 3,
      source: "thread:thr-rhy-1",
      target: { page: "chat", ref: "thread:thr-rhy-1" },
    });
    // Said out of the app once per row — the step that opened it — not once per step that joined it
    // (until 2026-12-13 every step was). Once the person has dealt with the row, the next step is news again.
    expect(said).toEqual([{ title: "有步骤在等你决定", body: "运行命令：git push origin main；要它做，到这个对话里回复一句" }]);
    ledger.resolve("needs_user:thr-rhy-1");
    parked!({ threadId: "thr-rhy-1", toolName: "read", actionSummary: 'read: {"path":"/Users/demo/notes/plan.md"}', payloadJson: JSON.stringify({ path: "/Users/demo/notes/plan.md" }) });
    expect(said).toHaveLength(2);
    expect(said[1]?.body).toBe("读取文件：/Users/demo/notes/plan.md；要它做，到这个对话里回复一句");
    // A tool that gave itself a name is called by it.
    parked!({ threadId: "thr-rhy-2", toolName: "gmail_send", actionSummary: 'gmail_send [发送邮件]: {"to":"g@h.i"}', payloadJson: JSON.stringify({ to: "g@h.i", subject: "周报", body: "本周进展" }) });
    expect(said[2]?.body).toBe("发送邮件：收件人：g@h.i；要它做，到这个对话里回复一句");
  });

  it("a card waiting for the person, and an outward action whose end is not known, are named as a card names the step", () => {
    const dir = mkdtempSync(join(tmpdir(), "jinn-notifications-"));
    dirs.push(dir);
    type Asked = { id: string; threadId: string; toolName: string; actionSummary: string; payloadJson: string };
    let asked: ((approval: Asked) => void) | null = null;
    let audited: ((audit: { id: string; threadId: string; toolName: string; targetSummary: string; status: string }) => void) | null = null;
    const ledger = wireNotificationProducers({
      filePath: join(dir, "notifications.json"),
      approvalService: {
        onApprovalRequested: (fn: (approval: Asked) => void) => {
          asked = fn;
          return () => undefined;
        },
        onApprovalFinished: () => undefined,
        onApprovalDeferred: () => undefined,
        onActionAudit: (fn: (audit: { id: string; threadId: string; toolName: string; targetSummary: string; status: string }) => void) => {
          audited = fn;
          return () => undefined;
        },
      } as never,
      partnerManager: { onJobFinished: () => undefined } as never,
    });
    // Until 2026-12-14 the row was titled with the tool and its arguments as JSON, and the tool was the detail.
    asked!({ id: "ap-1", threadId: "thr-1", toolName: "bash", actionSummary: 'bash: {"command":"git push origin main"}', payloadJson: JSON.stringify({ command: "git push origin main" }) });
    audited!({ id: "aa-1", threadId: "thr-1", toolName: "bash", targetSummary: 'bash: {"command":"git push origin main"}', status: "unknown" });
    expect(ledger.page().items).toEqual([
      expect.objectContaining({ kind: "action_unknown", title: "外发结果待核验：运行命令" }),
      expect.objectContaining({ kind: "approval", title: "运行命令：git push origin main", detail: "运行命令" }),
    ]);
  });

  it("keeps a secret out of the file, whatever a producer's summary carried", () => {
    const { service: ledger, file } = service();
    const row = ledger.publish({
      groupKey: "approval:ap-1",
      kind: "approval",
      source: "approval:ap-1",
      title: "password=hunter2www 更新令牌",
      detail: "curl -H 'Authorization: Bearer abcdef123456' https://api.example.com/v1/me",
      target: { page: "chat", ref: "approval:ap-1" },
    });
    expect(row?.title).toMatch(/^password=\[REDACTED:VALUE_[a-z2-7]{8}\] 更新令牌$/);
    expect(row?.detail).not.toContain("hunter2www");
    expect(row?.detail).toMatch(/\[REDACTED:HEADER_[a-z2-7]{8}\]/);
    const stored = readFileSync(file, "utf8");
    expect(stored).not.toContain("abcdef123456");
    expect(stored).not.toContain("hunter2www");
  });

  it("keeps out the same synthetic secrets as every other way out, and keeps an ordinary line", () => {
    const { service: ledger, file } = service();
    const row = ledger.publish({
      groupKey: "approval:ap-2",
      kind: "approval",
      source: "approval:ap-2",
      title: "登录信息需要你确认",
      detail: SYNTHETIC_TEXT,
      target: { page: "chat", ref: "approval:ap-2" },
    });
    expect(row?.detail).toContain("token: expired");
    const stored = readFileSync(file, "utf8");
    expectNoSyntheticSecret(stored, "the notification file");
    expect(stored).toContain("token: expired");
  });

  it("a parked step is ranked with what waits for the person, and is not dropped to make room", () => {
    const { service: ledger } = service();
    ledger.publish({
      groupKey: "needs_user:thr-1",
      kind: "needs_user",
      source: "thread:thr-1",
      title: "有步骤在等你决定",
      target: { page: "chat", ref: "thread:thr-1" },
    });
    ledger.publish({
      groupKey: "source_batch:gmail",
      kind: "source_batch",
      source: "extension:gmail",
      title: "Gmail 新增邮件",
      target: { page: "inbox", ref: "extension:gmail" },
    });
    expect(ledger.page().items.map((row) => row.kind)).toEqual(["needs_user", "source_batch"]);
    for (let i = 0; i < 105; i += 1) {
      ledger.publish({
        groupKey: `source_batch:mail:${i}`,
        kind: "source_batch",
        source: "extension:gmail",
        title: "Gmail 新增邮件",
        target: { page: "inbox", ref: "extension:gmail" },
      });
    }
    expect(ledger.page(1000, 0).items.some((row) => row.kind === "needs_user")).toBe(true);
  });

  it("bounds unread rows but never drops a blocking one to make room", () => {
    const { service: ledger } = service();
    ledger.publish({
      groupKey: "approval:a1",
      kind: "approval",
      source: "approval:a1",
      title: "需要你拍板",
      target: { page: "chat", ref: "approval:a1" },
    });
    for (let i = 0; i < 105; i += 1) {
      ledger.publish({
        groupKey: `source_batch:gmail:${i}`,
        kind: "source_batch",
        source: "extension:gmail",
        title: "Gmail 新增邮件",
        target: { page: "inbox", ref: "extension:gmail" },
      });
    }
    const page = ledger.page(1000, 0);
    expect(page.total).toBeLessThanOrEqual(100);
    expect(page.items.some((row) => row.kind === "approval")).toBe(true);
    expect(page.items.length).toBeLessThanOrEqual(100);
  });

  it("refuses a malformed reference instead of showing a broken row", () => {
    const { service: ledger } = service();
    expect(
      ledger.publish({
        groupKey: "approval:a1",
        kind: "approval",
        source: "not-a-ref",
        title: "x",
        target: { page: "chat" },
      }),
    ).toBeNull();
    expect(ledger.page().items).toHaveLength(0);
  });

  it("turns a settled sync into a batch row, a failure row, and a recovery resolve", () => {
    const dir = mkdtempSync(join(tmpdir(), "jinn-notifications-"));
    dirs.push(dir);
    let listener: ((event: InboxSyncSettled) => void) | null = null;
    const inboxService = {
      onSyncSettled: (fn: (event: InboxSyncSettled) => void) => {
        listener = fn;
        return () => undefined;
      },
    };
    const ledger = wireNotificationProducers({
      filePath: join(dir, "notifications.json"),
      approvalService: {
        onApprovalRequested: () => undefined,
        onApprovalFinished: () => undefined,
        onActionAudit: () => undefined,
        onApprovalDeferred: () => undefined,
      } as never,
      partnerManager: { onJobFinished: () => undefined } as never,
      inboxService: inboxService as never,
    });
    const source: InboxSourceStatus = {
      id: "gmail",
      name: "Gmail",
      description: "",
      extensionId: "pkg-gmail",
      sourceExtensionId: "ext:gmail",
      connected: true,
      accountSummary: null,
      lastSyncAt: null,
      errorMessage: null,
      connectFields: [],
      available: true,
      extensionRef: "extension:pkg-gmail",
    };
    const status: InboxSourceSyncStatus = {
      lastAttemptAt: "2026-12-04T01:00:00.000Z",
      lastSuccessAt: null,
      lastResult: "ok",
      ingested: 3,
      deduplicated: 1,
      error: null,
      consecutiveFailures: 0,
    };
    listener!({ source, result: { sourceId: "gmail", ingestedCount: 3, deduplicatedCount: 1, summary: "" }, error: null, skipped: false, status });
    expect(ledger.page().items[0]).toMatchObject({ kind: "source_batch", count: 3, source: "extension:pkg-gmail" });

    listener!({ source, result: null, error: "network down", skipped: false, status: { ...status, lastResult: "failed", error: "network down" } });
    expect(ledger.page().items.find((row) => row.kind === "source_failed")?.detail).toContain("network down");
    ledger.sourcePaused("gmail", "network down");
    expect(ledger.page().items.find((row) => row.kind === "source_failed")?.title).toContain("已暂停");

    listener!({ source, result: { sourceId: "gmail", ingestedCount: 0, deduplicatedCount: 0, summary: "" }, error: null, skipped: false, status });
    expect(ledger.page().items.some((row) => row.kind === "source_failed")).toBe(false);
  });

  it("clears every unread row at once and puts them back, in place, on undo", () => {
    const { service: ledger, file } = service();
    ledger.publish({
      groupKey: "approval:a1",
      kind: "approval",
      source: "approval:a1",
      title: "需要你拍板",
      target: { page: "chat", ref: "approval:a1" },
    });
    ledger.publish({
      groupKey: "source_batch:gmail",
      kind: "source_batch",
      source: "extension:gmail",
      title: "Gmail 新增邮件",
      target: { page: "inbox", ref: "extension:gmail" },
    });
    const before = ledger.page().items.map((item) => item.id);
    expect(before).toHaveLength(2);

    const ids = ledger.dismissAll();
    expect([...ids].sort()).toEqual([...before].sort());
    expect(ledger.page().items).toHaveLength(0);
    // The sweep is a file write, not only an in-memory hide.
    expect(new NotificationService(file).page().items).toHaveLength(0);

    ledger.restore(ids);
    expect(ledger.page().items.map((item) => item.id)).toEqual(before);
    expect(new NotificationService(file).page().items.map((item) => item.id)).toEqual(before);
  });

  it("a sweep reports only unread rows; restore revives exactly the ids it is given", () => {
    const { service: ledger } = service();
    const first = ledger.publish({
      groupKey: "approval:a1",
      kind: "approval",
      source: "approval:a1",
      title: "需要你拍板",
      target: { page: "chat", ref: "approval:a1" },
    })!;
    const second = ledger.publish({
      groupKey: "source_batch:gmail",
      kind: "source_batch",
      source: "extension:gmail",
      title: "Gmail 新增邮件",
      target: { page: "inbox", ref: "extension:gmail" },
    })!;
    ledger.dismiss(first.id);

    expect(ledger.dismissAll()).toEqual([second.id]);
    expect(ledger.page().items).toHaveLength(0);
    // An already-dismissed id and an id that was never here are both no-ops; the unread row the
    // sweep did not name stays dismissed.
    ledger.restore([first.id, "ntf-999999"]);
    expect(ledger.page().items.map((item) => item.id)).toEqual([first.id]);
    ledger.restore([first.id]);
    expect(ledger.page().items.map((item) => item.id)).toEqual([first.id]);
    expect(ledger.page().items.some((item) => item.id === second.id)).toBe(false);
  });

  it("restores a sweep in the same order, even when one row was merged later", async () => {
    const { service: ledger } = service();
    const older = ledger.publish({
      groupKey: "source_batch:a",
      kind: "source_batch",
      source: "extension:gmail",
      title: "Gmail 新增邮件",
      target: { page: "inbox", ref: "extension:gmail" },
    })!;
    await new Promise((resolve) => setTimeout(resolve, 5));
    const newer = ledger.publish({
      groupKey: "source_batch:b",
      kind: "source_batch",
      source: "extension:gmail",
      title: "Gmail 新增邮件",
      target: { page: "inbox", ref: "extension:gmail" },
    })!;
    await new Promise((resolve) => setTimeout(resolve, 5));
    // The older row merges an event and becomes the most recently updated one, so it sits first.
    ledger.publish({
      groupKey: "source_batch:a",
      kind: "source_batch",
      source: "extension:gmail",
      title: "Gmail 新增邮件",
      target: { page: "inbox", ref: "extension:gmail" },
    });

    const before = ledger.page().items.map((item) => item.id);
    expect(before).toEqual([older.id, newer.id]);
    ledger.restore(ledger.dismissAll());
    expect(ledger.page().items.map((item) => item.id)).toEqual(before);
  });

  it("does not revive a row whose event settled while it was dismissed", () => {
    const { service: ledger } = service();
    ledger.publish({
      groupKey: "approval:a1",
      kind: "approval",
      source: "approval:a1",
      title: "需要你拍板",
      target: { page: "chat", ref: "approval:a1" },
    });
    const ids = ledger.dismissAll();
    ledger.resolve("approval:a1");
    ledger.restore(ids);
    expect(ledger.page().items).toHaveLength(0);
  });

  it("does not put an old row back when its group already has a newer unread row", () => {
    const { service: ledger } = service();
    const old = ledger.publish({
      groupKey: "source_batch:gmail",
      kind: "source_batch",
      source: "extension:gmail",
      title: "Gmail 有新内容",
      target: { page: "inbox", ref: "extension:gmail" },
    })!;
    const ids = ledger.dismissAll();
    const newer = ledger.publish({
      groupKey: "source_batch:gmail",
      kind: "source_batch",
      source: "extension:gmail",
      title: "Gmail 有新内容",
      target: { page: "inbox", ref: "extension:gmail" },
    })!;

    ledger.restore(ids);
    const items = ledger.page().items;
    expect(items).toHaveLength(1);
    expect(items[0]?.id).toBe(newer.id);
    expect(items.some((item) => item.id === old.id)).toBe(false);
  });
});
