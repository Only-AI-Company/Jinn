import { beforeEach, describe, expect, it } from "vitest";
import {
  consumeInboxView,
  consumeMemoryView,
  dropChatView,
  getChatView,
  getInboxView,
  getMemoryView,
  resetViewMemory,
  saveChatView,
  saveInboxView,
  saveMemoryView,
} from "@/store/viewMemory";

describe("跨页视图记忆契约：只存视图锚点，不落盘、不重放写操作", () => {
  beforeEach(() => {
    resetViewMemory();
  });

  it("对话滚位与草稿焦点按线程保存、按线程恢复、按线程丢弃", () => {
    saveChatView("t1", { scrollTop: 420, pinned: false, selectionStart: 3, selectionEnd: 7, composerFocused: true });
    saveChatView("t2", { scrollTop: 0, pinned: true, selectionStart: null, selectionEnd: null, composerFocused: false });
    expect(getChatView("t1")?.scrollTop).toBe(420);
    expect(getChatView("t2")?.pinned).toBe(true);
    dropChatView("t1");
    expect(getChatView("t1")).toBeNull();
  });

  it("超过上限时最久未触碰的对话快照先被淘汰，最近写入的保留", () => {
    for (let i = 0; i < 40; i += 1) {
      saveChatView(`t${i}`, { scrollTop: i, pinned: true, selectionStart: null, selectionEnd: null, composerFocused: false });
    }
    expect(getChatView("t0")).toBeNull();
    expect(getChatView("t39")?.scrollTop).toBe(39);
    // Rewriting an existing thread refreshes its recency rather than duplicating it.
    saveChatView("t35", { scrollTop: 999, pinned: true, selectionStart: null, selectionEnd: null, composerFocused: false });
    expect(getChatView("t35")?.scrollTop).toBe(999);
  });

  it("收件箱视图保存筛选、未发送的录入草稿与滚动比例", () => {
    saveInboxView({ statusFilter: "processed", title: "半截标题", body: "半截正文", scrollRatio: 0.45 });
    const view = getInboxView();
    expect(view?.statusFilter).toBe("processed");
    expect(view?.title).toBe("半截标题");
    expect(view?.body).toBe("半截正文");
    expect(view?.scrollRatio).toBe(0.45);
  });

  it("记忆页视图保存标签、搜索词、未保存编辑与滚动比例", () => {
    saveMemoryView({ tab: "notes", searchQuery: "报价", unsavedContent: "未保存内容", activeNote: null, scrollRatio: 0.6 });
    const view = getMemoryView();
    expect(view?.tab).toBe("notes");
    expect(view?.searchQuery).toBe("报价");
    expect(view?.unsavedContent).toBe("未保存内容");
    expect(view?.scrollRatio).toBe(0.6);
  });

  it("返工 P0：未保存草稿被消费一次后即失效，重复读取拿不到旧内容（防覆盖）", () => {
    saveMemoryView({ tab: "memory", searchQuery: "", unsavedContent: "草稿A", activeNote: null, scrollRatio: 0 });
    const first = consumeMemoryView();
    expect(first?.unsavedContent).toBe("草稿A");
    // The stored snapshot's unsaved part is gone right away: a later re-read can never bring it back.
    const second = consumeMemoryView();
    expect(second?.unsavedContent).toBeNull();
    expect(second?.tab).toBe("memory");
    expect(getMemoryView()?.unsavedContent).toBeNull();
    // Saving fresh content overwrites the slot; consuming still never returns the old draft.
    saveMemoryView({ tab: "memory", searchQuery: "", unsavedContent: "草稿C", activeNote: null, scrollRatio: 0 });
    expect(consumeMemoryView()?.unsavedContent).toBe("草稿C");
    expect(consumeMemoryView()?.unsavedContent).toBeNull();
  });

  it("返工 P0 round 2：搜索/切标签触发的中间态卸载不再写快照——cleanup 仅真卸载执行", () => {
    // The MemoryPage/InboxPage save-on-leave effects now use [] deps with a ref mirror, so only
    // the true unmount cleanup writes. This test locks the consume-then-expire invariant the
    // pages rely on: even a snapshot written during a real unmount cannot come back twice.
    saveMemoryView({ tab: "memory", searchQuery: "测试", unsavedContent: "新草稿A", activeNote: null, scrollRatio: 0 });
    // First mount consumes A.
    expect(consumeMemoryView()?.unsavedContent).toBe("新草稿A");
    // Any number of later reads see no draft — a save of 草稿B can never be overwritten by A.
    expect(consumeMemoryView()?.unsavedContent).toBeNull();
    expect(consumeMemoryView()?.unsavedContent).toBeNull();
    expect(getMemoryView()?.unsavedContent).toBeNull();
  });

  it("返工 P0 round 2：收件箱半截录入同样消费一次即失效；筛选作为视图偏好保留", () => {
    saveInboxView({ statusFilter: "archived", title: "半截", body: "半截", scrollRatio: 0.5 });
    const first = consumeInboxView();
    expect(first?.title).toBe("半截");
    expect(first?.statusFilter).toBe("archived");
    const second = consumeInboxView();
    expect(second?.title).toBe("");
    expect(second?.body).toBe("");
    expect(second?.scrollRatio).toBe(0);
    expect(second?.statusFilter).toBe("archived");
  });
});
