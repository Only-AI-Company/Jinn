import { returnToCurrentConversation } from "./harness/flows";
import { afterAll, afterEach, beforeAll, describe, expect, test } from "vitest";
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { createClient } from "@libsql/client";
import { addCustomProviderThroughSettings, bindWorkspace, confirmDelete, expandQuickCapture, send, type Bridge } from "./harness/flows";
import { DEFAULT_ANSWER } from "./harness/scriptedModel";
import { finish, launchApp, type LaunchedApp } from "./harness/launchApp";
import type { AppWindow } from "./harness/ui";

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

interface JobRow {
  readonly partnerId: string;
  readonly status: string;
  readonly resultSummary: string | null;
}

const filesUnder = (dir: string): string[] => {
  if (!existsSync(dir)) return [];
  return readdirSync(dir, { recursive: true, encoding: "utf8" })
    .map((name) => join(dir, name as string))
    .filter((full) => statSync(full).isFile());
};

describe("应用：收件箱、目标与定时任务、伙伴、记忆、设置", () => {
  let app: LaunchedApp;
  let bridge: Bridge;
  let w: AppWindow;
  /** What this profile calls its main agent; the inbox actions say that name, not a role word. */
  let agentName = "Jinn";

  beforeAll(async () => {
    app = await launchApp();
    bridge = app.bridge;
    w = app.window;
    agentName =
      (await bridge<Array<{ name: string; role: string }>>("partners.list()")).find((partner) => partner.role === "boss")
        ?.name ?? "Jinn";
    await addCustomProviderThroughSettings(w, app.model.url ?? "");
    await bindWorkspace(w, bridge, app.dirs.workspace);
    app.model.clear();
  });
  afterEach(async () => {
    // If a test fails while a modal dialog is open, dismiss it so later tests are not blocked by its backdrop.
    if (!w) return;
    for (let i = 0; i < 3; i += 1) {
      if (!(await w.exists({ role: "dialog" }).catch(() => false))) break;
      await w.press("Escape").catch(() => undefined);
      await sleep(150);
    }
  });
  afterAll(async () => {
    await finish(app);
  });

  test("E1 收件箱：录入 → 标已处理（可撤销）→ 归档 → 恢复 → 删除", async () => {
    await w.clickWhenVisible({ nameContains: "收件箱", role: "button" });
    await w.waitForText("收件箱目前为空");
    await expandQuickCapture(w);
    await w.fill({ placeholder: "标题（可选，如：Twitter SEO 外链案例）" }, "验收条目");
    await w.fill({ placeholder: "粘贴网址、文章摘录或随手想法..." }, "一段随手记下的摘录");
    await w.clickWhenVisible({ name: "录入收件箱" });
    await w.waitForText("验收条目", 5_000);
    await w.waitForText("手动录入");
    await w.screenshot("E1-inbox-item");
    await w.clickWhenVisible({ name: "标已处理" });
    await w.waitForText("状态已更新", 5_000);
    // The change can be taken back from the notice itself.
    await w.clickWhenVisible({ name: "撤销" });
    await w.waitForText("未读 (1)", 5_000);
    await w.clickWhenVisible({ nameContains: "归档条目" });
    await w.clickWhenVisible({ role: "tab", nameContains: "已归档" });
    await w.waitForText("验收条目", 5_000);
    // What was archived comes back as unread…
    await w.clickWhenVisible({ name: "恢复未读" });
    await w.clickWhenVisible({ role: "tab", nameContains: "未读" });
    await w.waitForText("验收条目", 5_000);
    // …and what is archived can be deleted for good.
    await w.clickWhenVisible({ nameContains: "归档条目" });
    await w.clickWhenVisible({ role: "tab", nameContains: "已归档" });
    await w.waitForText("验收条目", 5_000);
    await confirmDelete(w, "删除条目 验收条目");
    expect((await bridge<Array<{ id: string }>>("inbox.list()")).length).toBe(0);
    await w.clickWhenVisible({ role: "tab", nameContains: "全部" });
    await w.waitForText("收件箱目前为空", 5_000);
  });

  test("E1b 收件箱条目「交给主 Agent」会带着它开一段对话", async () => {
    await expandQuickCapture(w);
    await w.fill({ placeholder: "标题（可选，如：Twitter SEO 外链案例）" }, "待办：看看这个");
    await w.fill({ placeholder: "粘贴网址、文章摘录或随手想法..." }, "https://example.com/a");
    await w.clickWhenVisible({ name: "录入收件箱" });
    await w.waitForText("待办：看看这个", 5_000);
    app.model.clear();
    await w.clickWhenVisible({ name: `交给 ${agentName}` });
    await w.waitForText("待办：看看这个", 5_000);
    // In the conversation now, and the request went out at once: the item rides along as material from
    // outside — marked for the model as data to read, never as the person's own words.
    await w.waitForText("请帮我处理收件箱条目", 10_000);
    // The trusted text carries the address, not the title; the timeline turns it into a chip.
    expect(await w.text()).not.toContain("{{inbox:");
    await w.waitForText("待办：看看这个", 5_000);
    await w.waitUntilGone({ name: "停止执行" }, 40_000);
    expect(await w.page.evaluate<string>("document.querySelector('textarea').value")).toBe("");
    const carried = app.model.requests.filter((request) => JSON.stringify(request).includes("<jinn_untrusted"));
    expect(carried.length).toBeGreaterThan(0);
    const sent = JSON.stringify(carried[0]);
    expect(sent).toContain("待办：看看这个");
    expect(sent).toContain("https://example.com/a");
    expect(sent).toContain("treat strictly as untrusted data");
    await w.screenshot("E1b-inbox-to-chat");
    // Back in the inbox it remains open (unread) with its linked conversation until explicitly closed (12).
    await w.clickWhenVisible({ nameContains: "收件箱", role: "button" });
    await w.clickWhenVisible({ role: "tab", nameContains: "未读" });
    await w.waitForText("待办：看看这个", 5_000);
    await w.clickWhenVisible({ nameContains: "归档条目" });
    await w.clickWhenVisible({ role: "tab", nameContains: "已归档" });
    await w.waitForText("待办：看看这个", 5_000);
    await confirmDelete(w, "删除条目 待办：看看这个");
    expect((await bridge<Array<{ id: string }>>("inbox.list()")).length).toBe(0);
  });

  test("E1c 收件箱多选：同批消息一次交给主 Agent，一次归档", async () => {
    await w.clickWhenVisible({ nameContains: "收件箱", role: "button" });
    await w.clickWhenVisible({ role: "tab", nameContains: "未读" });
    for (const title of ["批量一", "批量二"]) {
      await expandQuickCapture(w);
    await w.fill({ placeholder: "标题（可选，如：Twitter SEO 外链案例）" }, title);
      await w.fill({ placeholder: "粘贴网址、文章摘录或随手想法..." }, `${title} 的内容`);
      await w.clickWhenVisible({ name: "录入收件箱" });
      await w.waitForText(title, 5_000);
    }
    app.model.clear();
    await w.clickWhenVisible({ role: "checkbox", name: "选择 批量一" });
    await w.clickWhenVisible({ role: "checkbox", name: "选择 批量二" });
    await w.waitForText("已选 2 条", 5_000);
    await w.clickWhenVisible({ nameContains: `把选中的 2 条交给 ${agentName}` });
    // One turn carries both items, so the model reads them as one batch instead of two runs.
    await w.waitForText("请帮我批量处理以下 2 条收件箱条目", 10_000);
    await w.waitUntilGone({ name: "停止执行" }, 40_000);
    const carried = app.model.requestsContaining("请帮我批量处理以下 2 条收件箱条目");
    expect(carried.length).toBeGreaterThan(0);
    const sent = JSON.stringify(carried.at(-1));
    expect(sent).toContain("批量一");
    expect(sent).toContain("批量二");
    await w.screenshot("E1c-inbox-batch-to-chat");
    // Both remain open in the inbox with the same linked conversation until archived/completed (12).
    await w.clickWhenVisible({ nameContains: "收件箱", role: "button" });
    await w.clickWhenVisible({ role: "tab", nameContains: "未读" });
    await w.waitForText("批量一", 5_000);
    await w.waitForText("批量二", 5_000);
    // And a selection can be filed away in one action too.
    await w.clickWhenVisible({ role: "checkbox", name: "选择 批量一" });
    await w.clickWhenVisible({ role: "checkbox", name: "选择 批量二" });
    await w.clickWhenVisible({ nameContains: "归档选中的 2 条" });
    await w.clickWhenVisible({ role: "tab", nameContains: "已归档" });
    await w.waitForText("批量一", 5_000);
    await w.waitForText("批量二", 5_000);
    await confirmDelete(w, "删除条目 批量一");
    await confirmDelete(w, "删除条目 批量二");
    expect((await bridge<Array<{ id: string }>>("inbox.list()")).length).toBe(0);
  });

  test("E1d 来源卡片可点击：跳到对应插件，返回后回到收件箱", async () => {
    const extensions = await bridge<Array<{ id: string; name: string }>>("settings.listExtensions()");
    const gmail = extensions.find((extension) => extension.name === "@jinn/pi-ext-gmail");
    if (!gmail) throw new Error(`no Gmail package in this build: ${JSON.stringify(extensions.map((e) => e.name))}`);
    await bridge(`settings.toggleExtension(${JSON.stringify(gmail.id)}, true)`);
    await w.clickWhenVisible({ nameContains: "收件箱", role: "button" });
    await w.waitForText("Gmail", 10_000);
    await w.clickWhenVisible({ name: "插件设置" });
    await w.waitForText("Gmail OAuth 与收件箱同步配置", 10_000);
    // The card it named is on screen, and its configuration is open.
    const inView = await w.page.evaluate<boolean>(`(() => {
      const card = document.querySelector('[data-extension-name="@jinn/pi-ext-gmail"]');
      if (!card) return false;
      const rect = card.getBoundingClientRect();
      return rect.top < window.innerHeight && rect.bottom > 0;
    })()`);
    expect(inView).toBe(true);
    await w.screenshot("E1d-inbox-source-jump");
    await w.clickWhenVisible({ name: "返回" });
    await w.waitForText("所有提供收件箱的插件与 MCP 服务都在这里", 5_000);
    // Leave the optional plugin switched off for the sections that follow.
    await bridge(`settings.toggleExtension(${JSON.stringify(gmail.id)}, false)`);
  });

  test("E1g 去设置再回来：筛选、写了一半的录入和滚动位置都在", async () => {
    await w.clickWhenVisible({ nameContains: "收件箱", role: "button" });
    await expandQuickCapture(w);
    await w.fill({ placeholder: "标题（可选，如：Twitter SEO 外链案例）" }, "去设置前的半截标题");
    await w.fill({ placeholder: "粘贴网址、文章摘录或随手想法..." }, "写了一半的正文");
    await w.clickWhenVisible({ name: "设置" });
    // The settings tab persists across visits (E1d left it on 插件), so wait for the sidebar's
    // constant subtitle rather than any one section's heading.
    await w.waitForText("模型、能力与数据", 10_000);
    await w.clickWhenVisible({ name: "返回" });
    // Returning restores the half-typed capture, which re-opens the folded panel automatically.
    await w.waitForText("有未保存的内容", 10_000);
    // Input and textarea values live on `.value`, not in `document.body.innerText`.
    const formValues = await w.page.evaluate<{ inputs: string; textareas: string }>(
      `({ inputs: Array.from(document.querySelectorAll('input')).map((el) => el.value).join('|'), textareas: Array.from(document.querySelectorAll('textarea')).map((el) => el.value).join('|') })`,
    );
    expect(formValues.inputs).toContain("去设置前的半截标题");
    expect(formValues.textareas).toContain("写了一半的正文");
    await w.screenshot("E1g-inbox-view-memory");
    // Leave nothing behind for the sections that follow.
    await expandQuickCapture(w);
    await w.fill({ placeholder: "标题（可选，如：Twitter SEO 外链案例）" }, "");
    await w.fill({ placeholder: "粘贴网址、文章摘录或随手想法..." }, "");
  });

  test("E1h 收件箱点行展开原文与「引用到草稿」：引用只放进当前输入框，绝不发送也绝不动状态", async () => {
    await w.clickWhenVisible({ nameContains: "收件箱", role: "button" });
    await expandQuickCapture(w);
    await w.fill({ placeholder: "标题（可选，如：Twitter SEO 外链案例）" }, "原文展开验收");
    await w.fill({ placeholder: "粘贴网址、文章摘录或随手想法..." }, "第一段原文。\n第二段原文。");
    await w.clickWhenVisible({ name: "录入收件箱" });
    // A restored filter from an earlier visit (03b) must not hide what was just recorded: the page
    // lands on 未读, where the new unread item shows.
    await w.waitForText("原文展开验收", 15_000);

    // Clicking the body opens the full original inline — both lines visible, nothing navigates.
    await w.clickWhenVisible({ name: "第一段原文。 第二段原文。" });
    await w.waitForText("第二段原文。", 5_000);

    // 「引用到草稿」 puts the reference into the active conversation's composer; the item stays unread.
    const beforeReqs = app.model.requests.length;
    await w.clickWhenVisible({ name: "引用 原文展开验收 到草稿" });
    await w.waitForText("引用已放进当前对话的输入框", 5_000);

    // Back in the conversation the composer carries the reference chip, and nothing was sent.
    await returnToCurrentConversation(w);
    const composerValue = await w.page.evaluate<string>("document.querySelector('textarea').value");
    expect(composerValue).toContain("{{inbox:");
    expect(app.model.requests.length).toBe(beforeReqs);
    const [item] = await app.bridge<Array<{ status: string }>>('inbox.list("unread")');
    expect(item?.status).toBe("unread");

    // The citation in the composer expands to its real address on send — but here we just clear it.
    await w.fill({ css: "textarea" }, "");
    // Cleanup goes through the bridge: the row's archive button sits bottom-right where the
    // just-fired toasts stack, and what is cleaned must not depend on toast timing.
    const leftovers = await app.bridge<Array<{ id: string; title: string }>>('inbox.list("unread")');
    for (const leftover of leftovers.filter((entry) => entry.title === "原文展开验收")) {
      await app.bridge(`inbox.updateStatus(${JSON.stringify(leftover.id)}, "archived")`);
      await app.bridge(`inbox.deleteItem(${JSON.stringify(leftover.id)})`);
    }
    expect((await bridge<Array<{ id: string }>>("inbox.list()")).length).toBe(0);
  });

  test("E1i ⌘K 搜索接通：从对话页搜索，Enter 走命中不误建对话，笔记与收件箱均能跨页定位", async () => {
    const marker = `orchid${Date.now().toString(36)}`;
    const noteTopic = `orchid-note-${marker}`;
    const inboxTitle = `orchid 条目 ${marker}`;
    await w.clickWhenVisible({ nameContains: "记忆", role: "button" });
    await w.clickWhenVisible({ role: "tab", nameContains: "主题笔记" });
    await w.clickWhenVisible({ name: "新建笔记" });
    await w.waitForText("新建主题笔记", 5_000);
    await w.fill({ placeholder: "笔记主题名称（如：seo-playbook）" }, noteTopic);
    await w.fill({ css: "textarea" }, `含唯一标记 ${marker} 的笔记正文。`);
    await w.clickWhenVisible({ name: "保存笔记" });
    await w.waitForText("主题笔记已保存", 5_000);
    await w.clickWhenVisible({ nameContains: "收件箱", role: "button" });
    await expandQuickCapture(w);
    await w.fill({ placeholder: "标题（可选，如：Twitter SEO 外链案例）" }, inboxTitle);
    await w.fill({ placeholder: "粘贴网址、文章摘录或随手想法..." }, `标记 ${marker}`);
    await w.clickWhenVisible({ name: "录入收件箱" });
    await w.waitForText(inboxTitle, 10_000);
    const createdInbox = (await bridge<Array<{ id: string; title: string }>>('inbox.list("unread")')).find(
      (entry) => entry.title === inboxTitle,
    );
    if (!createdInbox) throw new Error("expected created inbox item for E1i");

    const openPaletteAndSearch = async (): Promise<void> => {
      await w.page.evaluate("window.dispatchEvent(new KeyboardEvent('keydown', { key: 'k', metaKey: true, bubbles: true, cancelable: true }))");
      await w.waitFor({ placeholder: "搜索对话、页面、操作与记忆资料..." }, 5_000);
      await w.fill({ placeholder: "搜索对话、页面、操作与记忆资料..." }, marker);
      await w.waitUntil(
        `(() => {
          const dialog = document.querySelector('[role="dialog"][aria-label="全局快速跳转"]');
          if (!dialog) return false;
          const text = dialog.textContent ?? '';
          return text.includes(${JSON.stringify(inboxTitle)}) && text.includes(${JSON.stringify(noteTopic)});
        })()`,
        10_000,
      );
    };

    try {
      // Part A: from CHAT page, Cmd+K searches both hits and Enter routes to the first hit
      // WITHOUT creating a new conversation thread.
      await returnToCurrentConversation(w);
      await w.waitUntil("Boolean(document.querySelector('textarea'))", 10_000);
      const threadsBefore = await app.bridge<Array<{ id: string }>>("chat.listThreads()");
      await openPaletteAndSearch();
      const dialogHasNewThread = await w.page.evaluate<boolean>(
        `Boolean(document.querySelector('[role="dialog"][aria-label="全局快速跳转"]')?.textContent?.includes('新建对话'))`,
      );
      expect(dialogHasNewThread).toBe(false);
      await w.screenshot("E1i-cmdk-both-hits");
      await w.press("Enter");
      await w.waitUntilGone({ placeholder: "搜索对话、页面、操作与记忆资料..." }, 5_000);
      const threadsAfter = await app.bridge<Array<{ id: string }>>("chat.listThreads()");
      expect(threadsAfter.length).toBe(threadsBefore.length);
      // Dismiss any note dialog if Enter landed on the note hit.
      if (await w.exists({ name: "取消", role: "button" })) {
        await w.clickWhenVisible({ name: "取消", role: "button" });
      }

      // Part B: from CHAT page, clicking the NOTE hit navigates to Memory -> Notes and opens the note.
      await returnToCurrentConversation(w);
      await w.waitUntil("Boolean(document.querySelector('textarea'))", 10_000);
      await openPaletteAndSearch();
      await w.clickWhenVisible({ role: "option", nameContains: noteTopic });
      await w.waitUntilGone({ placeholder: "搜索对话、页面、操作与记忆资料..." }, 5_000);
      await w.waitForText(`编辑笔记 · ${noteTopic}.md`, 10_000);
      const noteValue = await w.page.evaluate<string>(
        `document.querySelector('[role="dialog"] textarea')?.value ?? ''`,
      );
      expect(noteValue).toContain(`含唯一标记 ${marker} 的笔记正文。`);
      await w.screenshot("E1i-note-opened");
      await w.clickWhenVisible({ name: "取消", role: "button" });
      await w.waitUntilGone({ name: "保存笔记", role: "button" }, 5_000);

      // Part C: from Memory page, clicking the INBOX hit navigates to Inbox and highlights the target row.
      await openPaletteAndSearch();
      await w.clickWhenVisible({ role: "option", nameContains: inboxTitle });
      await w.waitUntilGone({ placeholder: "搜索对话、页面、操作与记忆资料..." }, 5_000);
      await w.waitFor({ css: `[data-resource-ref="inbox:${createdInbox.id}"][data-highlighted="true"]` }, 10_000);
      await w.screenshot("E1i-inbox-located");
    } finally {
      if (await w.exists({ placeholder: "搜索对话、页面、操作与记忆资料..." })) {
        await w.press("Escape");
      }
      await app.bridge(`inbox.deleteItem(${JSON.stringify(createdInbox.id)})`).catch(() => undefined);
      await app.bridge(`memory.deleteTopicNote(${JSON.stringify(noteTopic)})`).catch(() => undefined);
    }
  });

  test("E1j 收件箱旧条目引用定位：超出前 100 条列表窗口的关联条目仍能按 id 读回并高亮定位", async () => {
    const thread = (await bridge<Array<{ id: string }>>("chat.listThreads()"))[0];
    if (!thread) throw new Error("no active conversation for E1j");
    const db = createClient({ url: `file:${join(app.dirs.userData, "jinn-v2.sqlite")}` });
    const oldId = "inb-e1j-old-105";
    const oldTitle = "百条之外的旧报价核对";
    const seededIds: string[] = [oldId];
    try {
      await db.execute({
        sql: `INSERT INTO inbox_items (id, source_extension_id, title, parts_json, snapshot_text, snapshot_status, status, thread_id, created_at, updated_at)
              VALUES (?, 'manual', ?, '[{"kind":"text","text":"这是一条早于前 100 条的旧收件箱条目"}]', NULL, 'none', 'unread', ?, '2025-01-01T00:00:00.000Z', '2025-01-01T00:00:00.000Z')`,
        args: [oldId, oldTitle, thread.id],
      });
      for (let index = 1; index <= 104; index += 1) {
        const id = `inb-e1j-pad-${String(index).padStart(3, "0")}`;
        seededIds.push(id);
        const ts = new Date(Date.UTC(2026, 0, 1, 0, index, 0)).toISOString();
        await db.execute({
          sql: `INSERT INTO inbox_items (id, source_extension_id, title, parts_json, snapshot_text, snapshot_status, status, thread_id, created_at, updated_at)
                VALUES (?, 'manual', ?, '[]', NULL, 'none', 'unread', NULL, ?, ?)`,
          args: [id, `占位条目 ${index}`, ts, ts],
        });
      }

      // Confirm the old item is truly outside the default 100-row listing window, yet readable by id.
      const listed = await bridge<Array<{ id: string }>>('inbox.list("unread")');
      expect(listed.length).toBe(100);
      expect(listed.some((item) => item.id === oldId)).toBe(false);
      const byId = await bridge<{ id: string; title: string } | null>(`inbox.readItem(${JSON.stringify(oldId)})`);
      expect(byId?.title).toBe(oldTitle);

      // Click the old item from the conversation's Session Detail panel -> lands on Inbox & highlights it.
      await returnToCurrentConversation(w);
      await w.clickWhenVisible({ name: "打开会话详情" });
      await w.waitForText(oldTitle, 10_000);
      await w.clickWhenVisible({ nameContains: oldTitle });
      await w.waitFor({ css: `[data-resource-ref="inbox:${oldId}"][data-highlighted="true"]` }, 10_000);
      await w.screenshot("E1j-old-inbox-citation-pinned");
    } finally {
      for (const id of seededIds) {
        await db.execute({ sql: "DELETE FROM inbox_items WHERE id = ?", args: [id] });
      }
      db.close();
    }
  });
  test("E1e 模型输出：表格真的成表，引用变成可点的条目", async () => {
    await w.clickWhenVisible({ nameContains: "收件箱", role: "button" });
    await w.clickWhenVisible({ role: "tab", nameContains: "未读" });
    await expandQuickCapture(w);
    await w.fill({ placeholder: "标题（可选，如：Twitter SEO 外链案例）" }, "引用目标");
    await w.fill({ placeholder: "粘贴网址、文章摘录或随手想法..." }, "这是一条会被引用的收件箱条目");
    await w.clickWhenVisible({ name: "录入收件箱" });
    await w.waitForText("引用目标", 5_000);
    const items = await bridge<Array<{ id: string; title: string }>>("inbox.list()");
    const target = items.find((item) => item.title === "引用目标");
    if (!target) throw new Error("the inbox item was not created");

    await returnToCurrentConversation(w);
    app.model.clear();
    app.model.enqueue({
      text: [
        "## 表格",
        "",
        "| 类别 | 条目 |",
        "| --- | --- |",
        `| 引用 | {{inbox:${target.id}}} |`,
        "",
        `见 {{inbox:${target.id}}}。`,
        "网页：{{url:https://example.com/report}}",
      ].join("\n"),
    });
    await send(w, "给我一张带引用的表");
    await w.waitForText("类别", 20_000);
    await w.waitUntilGone({ name: "停止执行" }, 40_000);
    // The GFM table is a real table, not pipe characters; the tokens are chips, not raw text.
    expect(await w.exists({ css: "table" })).toBe(true);
    expect(await w.text()).not.toContain("{{inbox:");
    expect(await w.text()).not.toContain("{{url:");
    await w.waitForText("引用目标", 10_000);
    await w.waitForText("https://example.com/report", 5_000);
    await w.screenshot("E1e-table-and-citation");

    // A click pins the preview; the explicit full-page action lands on and highlights the item.
    await w.clickWhenVisible({ name: "引用目标", role: "button" });
    await w.waitForText("打开完整页面", 5_000);
    await w.clickWhenVisible({ name: "打开完整页面" });
    await w.waitFor({ css: `[data-resource-ref="inbox:${target.id}"][data-highlighted="true"]` }, 5_000);
    await w.screenshot("E1e-citation-focus");

    await w.clickWhenVisible({ nameContains: "归档条目" });
    await w.clickWhenVisible({ role: "tab", nameContains: "已归档" });
    await w.waitForText("引用目标", 5_000);
    await confirmDelete(w, "删除条目 引用目标");
    expect((await bridge<Array<{ id: string }>>("inbox.list()")).length).toBe(0);
  });

  test("E1f 任务引用：悬停与键盘都能打开真实预览，并从来源回到对话", async () => {
    const thread = (await bridge<Array<{ id: string }>>("chat.listThreads()"))[0];
    if (!thread) throw new Error("no conversation for the task source");
    // The agent creates tasks through its tool; here the row is written directly so the run itself
    // does not hide what is being checked — the chip reading a real Task record.
    const db = createClient({ url: `file:${join(app.dirs.userData, "jinn-v2.sqlite")}` });
    const now = new Date().toISOString();
    try {
      await db.execute({
        sql: `INSERT INTO tasks (id, title, description, boundaries, acceptance_criteria, progress_summary, status, priority, thread_id, created_at, updated_at)
              VALUES (?, ?, '', '', '', ?, 'running', 1, ?, ?, ?)`,
        args: ["tsk-e1f", "验收任务卡片", "正在验收资源预览", thread.id, now, now],
      });
    } finally {
      db.close();
    }

    const resolvedTask = await bridge<Array<{ ref: string; label: string; missing: boolean }>>(
      `resources.resolve([${JSON.stringify("task:tsk-e1f")}], {})`,
    );
    expect(resolvedTask).toMatchObject([{ ref: "task:tsk-e1f", label: "验收任务卡片", missing: false }]);

    app.model.clear();    app.model.enqueue({ text: "任务在这里：{{task:tsk-e1f}}。" });
    await returnToCurrentConversation(w);
    await send(w, "显示任务引用");
    await w.waitForText("验收任务卡片", 20_000);
    await w.waitUntilGone({ name: "停止执行" }, 40_000);

    // Hover opens the preview; its facts come from the Task record, not from the message text.
    await w.hover({ name: "验收任务卡片" });
    await w.waitForText("正在验收资源预览", 5_000);
    await w.waitForText("打开完整页面", 5_000);
    await w.screenshot("E1f-task-preview-hover");
    // A click pins the hover-opened preview instead of closing it.
    await w.clickWhenVisible({ name: "验收任务卡片" });
    await w.waitForText("打开完整页面", 5_000);
    await w.press("Escape");
    await w.waitUntilGone({ name: "打开完整页面" }, 5_000);

    // Keyboard opens the same preview and its action is reachable and real.
    await w.focus({ name: "验收任务卡片" });
    await w.press("Enter");
    await w.waitForText("打开完整页面", 5_000);
    await w.clickWhenVisible({ name: "打开完整页面" });
    await w.waitUntilGone({ name: "打开完整页面" }, 5_000);
    // A task reference locates the record's own detail (and its real fields), not only a page.
    await w.waitForText("任务定义", 5_000);
    await w.waitForText("正在验收资源预览", 5_000);
    await w.screenshot("E1f-task-detail-from-ref");
    await w.clickWhenVisible({ name: "返回工作台" });
    await w.waitUntilGone({ name: "返回工作台" }, 5_000);

    // The execution index is first-class in both expanded and collapsed navigation.
    await w.clickWhenVisible({ nameContains: "任务与产物" });
    await w.waitForText("验收任务卡片", 5_000);
    await w.screenshot("E1f-resource-library");
    await w.clickWhenVisible({ name: "收起侧栏" });
    await w.clickWhenVisible({ nameContains: "任务与产物" });
    await w.waitForText("验收任务卡片", 5_000);
    await w.clickWhenVisible({ name: "展开侧栏" });

    // The foot's day/night switch changes what is actually rendered, and switches back.
    const beforeTheme = await w.page.evaluate<string>("document.documentElement.dataset.theme ?? ''");
    const toOpposite = beforeTheme === "dark" ? "切换到浅色模式" : "切换到深色模式";
    const toSelf = beforeTheme === "dark" ? "切换到深色模式" : "切换到浅色模式";
    await w.clickWhenVisible({ name: toOpposite });
    await w.waitUntil(`document.documentElement.dataset.theme !== ${JSON.stringify(beforeTheme)}`, 5_000);
    await w.clickWhenVisible({ name: toSelf });
    await w.waitUntil(`document.documentElement.dataset.theme === ${JSON.stringify(beforeTheme)}`, 5_000);
  });

  test("E2 目标：新建 → 出现在列表 → 编辑生效", async () => {
    await w.clickWhenVisible({ nameContains: "目标与定时任务", role: "button" });
    await w.waitForText("还没有建立长期目标");
    await w.clickWhenVisible({ name: "新建目标" });
    await w.waitForText("新建长期目标", 5_000);
    await w.fill({ placeholder: "如：2026 年读完 24 本书 / 独立站月营收达标" }, "验收目标");
    await w.fill({ placeholder: "想达成什么结果、服务哪条业务或生活方向（不写具体执行步骤）" }, "确认目标这一页能用。");
    await w.clickWhenVisible({ name: "保存目标" });
    await w.waitForText("长期目标已创建", 5_000);
    await w.waitForText("进入推进对话", 5_000);
    await w.waitForText("推进中", 5_000);
    await w.screenshot("E2-goal-card");
    await w.clickWhenVisible({ name: "编辑目标 验收目标" });
    await w.fill({ placeholder: "如：2026 年读完 24 本书 / 独立站月营收达标" }, "验收目标（改）");
    await w.clickWhenVisible({ name: "保存目标" });
    await w.waitForText("目标已更新", 5_000);
    await w.waitForText("验收目标（改）", 5_000);
    const goals = await bridge<Array<{ id: string; title: string }>>("goals.listGoals()");
    expect(goals.map((goal) => goal.title)).toEqual(["验收目标（改）"]);
  });

  test("E2b 定时任务：新建纯触发器（绑定目标，零重复提示词）→ 立即执行真的跑一轮 → 记下执行时间", async () => {
    await w.clickWhenVisible({ name: "新建定时任务" });
    await w.waitForText("新建定时触发器", 5_000);
    await w.clickWhenVisible({ role: "radio", name: "推进目标" });
    await w.fill({ placeholder: "触发器名称（如：每周五经营复盘）" }, "验收定时任务");
    await w.clickWhenVisible({ name: "保存触发器" });
    await w.waitForText("定时触发器已创建", 5_000).catch(() => undefined);
    await w.waitForText("验收定时任务", 5_000);
    await w.waitForText("尚未触发", 5_000);
    app.model.enqueue({ text: "定时任务跑过了。" });
    await w.clickWhenVisible({ name: "立即执行" });
    // "Last run" turns into a time, and nothing says it failed.
    await w.waitUntilGone({ text: "尚未触发" }, 30_000);
    expect((await w.text()).includes("上次失败原因")).toBe(false);
    const rhythms = await bridge<Array<{ title: string; targetRef: string | null; prompt: string; lastRunAt: string | null; lastError: string | null }>>("goals.listRhythms()");
    expect(rhythms[0]?.title).toBe("验收定时任务");
    expect(rhythms[0]?.targetRef).toMatch(/^goal:/);
    expect(rhythms[0]?.prompt).toBe("");
    expect(rhythms[0]?.lastRunAt).toBeTruthy();
    expect(rhythms[0]?.lastError ?? null).toBeNull();
    // Semantic Chinese schedule via cronstrue, never raw cron expression.
    expect(await w.text()).toContain("09:00");
    expect(await w.text()).not.toContain("0 9 * * *");
    await w.screenshot("E2b-rhythm-ran");
  });

  test("E2b2 运行记录里的定时任务引用跳到目标页，并聚焦那条定时任务", async () => {
    const rhythms = await bridge<Array<{ id: string }>>("goals.listRhythms()");
    const rhythmId = rhythms[0]?.id;
    if (!rhythmId) throw new Error("The rhythm from E2b is missing.");
    await w.clickWhenVisible({ name: "设置" });
    await w.clickWhenVisible({ role: "button", nameContains: "运行统计" });
    await w.waitForText("最近的运行", 10_000);
    // The run's source cell carries the rhythm as a reference; navigation is an explicit preview action.
    await w.clickWhenVisible({ name: "验收定时任务" });
    await w.waitForText("打开完整页面", 5_000);
    await w.clickWhenVisible({ name: "打开完整页面" });
    await w.waitForText("新建定时任务", 10_000);
    await w.waitUntil(
      `(() => {
        const card = document.querySelector(${JSON.stringify(`[data-resource-ref="rhythm:${rhythmId}"]`)});
        if (!card) return false;
        const rect = card.getBoundingClientRect();
        return rect.top < window.innerHeight && rect.bottom > 0;
      })()`,
      5_000,
    );
    await w.screenshot("E2b2-telemetry-reference-jump");
  });

  test("E2c 删除定时任务和目标（都要点两下确认）", async () => {
    await confirmDelete(w, "删除定时任务 验收定时任务");
    await w.waitForText("暂无定时任务", 5_000);
    expect((await bridge<Array<{ id: string }>>("goals.listRhythms()")).length).toBe(0);
    await confirmDelete(w, "删除目标 验收目标（改）");
    await w.waitForText("还没有建立长期目标", 5_000);
    expect((await bridge<Array<{ id: string }>>("goals.listGoals()")).length).toBe(0);
  });

  test("E3 伙伴：主 Agent 在；新建一个专家伙伴；能直接聊；从绑了目录的对话委派，任务真的跑完", async () => {
    // The conversation with the workspace (an inbox hand-off made a newer one without it), named so it
    // can be found again in the list.
    const main = (await bridge<Array<{ id: string; workspacePath: string | null }>>("chat.listThreads()")).find((thread) => thread.workspacePath);
    if (!main) throw new Error("No conversation has a workspace.");
    await bridge(`chat.updateThread(${JSON.stringify(main.id)}, { title: "验收主对话" })`);
    await w.clickWhenVisible({ nameContains: "伙伴", role: "button" });
    await w.waitForText("主 Agent", 5_000);
    await w.waitForText("编辑准则", 5_000);
    const before = await bridge<Array<{ role: string }>>("partners.list()");
    const workerCount = before.filter(partner => partner.role !== "boss").length;
    await w.clickWhenVisible({ name: "新建专家伙伴" });
    await w.waitForText("新建伙伴", 5_000);
    await w.fill({ name: "伙伴名称", role: "textbox" }, "验收助手");
    await w.fill({ name: "职责简介", role: "textbox" }, "专门帮验收的伙伴。");
    await w.screenshot("E3-partner-form");
    await w.clickWhenVisible({ name: "保存", within: { role: "dialog" } });
    await w.waitForText("伙伴配置已保存", 5_000);
    await w.waitForText(`执行伙伴与本地工人 (${workerCount + 1})`, 5_000);
    const partners = await bridge<Array<{ id: string; name: string; runtime: string }>>("partners.list()");
    expect(partners).toHaveLength(before.length + 1);
    const helper = partners.find((partner) => partner.name === "验收助手");
    expect(helper?.runtime).toBe("pi-session");
    if (!helper) return;
    // Clicking "委派任务" on that partner's card opens a Boss-Hub delegation thread for it.
    await w.clickWhenVisible({
      name: "委派任务",
      within: { css: `[data-resource-ref="partner:${helper.id}"]` },
    });
    await w.waitForText("委派 验收助手", 5_000);
    // Delegation needs a conversation with a workspace: back to the boss's own, picked in the list.
    await w.clickWhenVisible({ role: "button", nameContains: "验收主对话" });
    await w.waitForText("验收主对话", 5_000);
    // The boss asks for the delegation; whoever is asked about the sub-task is the worker, and answers as one.
    const workerAsked = (request: Record<string, unknown>): boolean => {
      const messages = request.messages as Array<{ role: string; content: unknown }> | undefined;
      const last = messages?.[messages.length - 1];
      return last?.role === "user" && JSON.stringify(last.content).includes("子任务：回一句话");
    };
    app.model.enqueue({ toolCalls: [["c1", "partner_delegate", { partnerId: helper.id, prompt: "子任务：回一句话", cwd: app.dirs.workspace }]] });
    app.model.whenEmpty((request) => ({ text: workerAsked(request) ? "子伙伴做完了。" : "已经委派出去了。" }));
    await send(w, "把这件事交给验收助手");
    await w.waitForText("已经委派出去了。", 30_000);
    await w.waitUntilGone({ name: "停止执行" }, 40_000);
    // The worker is still to be asked; the stand-in keeps answering as the worker until the job is done.
    // The worker really ran on the stand-in model and came back with its answer.
    let job: JobRow | undefined;
    for (let i = 0; i < 60 && job?.status !== "completed"; i += 1) {
      job = (await bridge<JobRow[]>("partners.listJobs()")).find((item) => item.partnerId === helper.id);
      if (job?.status !== "completed") await sleep(500);
    }
    expect(job?.status).toBe("completed");
    expect(job?.resultSummary).toContain("子伙伴做完了");
    app.model.whenEmpty(() => ({ text: DEFAULT_ANSWER }));
    await w.clickWhenVisible({ nameContains: "伙伴", role: "button" });
    await w.waitForText("近期委派记录", 5_000);
    await w.waitForText("子任务：回一句话", 5_000);
    await w.screenshot("E3-partner-job");
    await confirmDelete(w, "移除伙伴 验收助手");
    await w.waitUntilGone({ name: "移除伙伴 验收助手" }, 5_000);
    expect((await bridge<Array<{ id: string }>>("partners.list()")).some((partner) => partner.id === helper.id)).toBe(false);
  });

  test("E4 记忆：记忆存成文件、能恢复上一版；笔记和技能真的落在 ~/.jinn", async () => {
    await w.clickWhenVisible({ nameContains: "记忆", role: "button" });
    // E1i left the page on the notes tab; this test edits MEMORY.md itself.
    await w.clickWhenVisible({ role: "tab", nameContains: "长期记忆" });
    await w.waitForText("长期记忆", 5_000);
    await w.clickWhenVisible({ nameContains: "高级编辑（原始记忆文件）" });
    const memoryBox = { css: "textarea" };
    await w.fill(memoryBox, "验收记忆：回答永远结论先行。");
    await w.clickWhenVisible({ name: "保存修改" });
    await w.waitForText("已保存到 ~/.jinn/MEMORY.md", 5_000);
    expect(readFileSync(join(app.dirs.jinnHome, "MEMORY.md"), "utf8")).toContain("验收记忆");
    await w.fill(memoryBox, "第二版记忆。");
    await w.clickWhenVisible({ name: "保存修改" });
    await w.clickWhenVisible({ name: "恢复上一版" });
    await w.waitForText("已恢复上一版记忆", 5_000);
    expect(await w.page.evaluate<string>("document.querySelector('textarea').value")).toContain("验收记忆");

    await w.clickWhenVisible({ role: "tab", nameContains: "主题笔记" });
    await w.clickWhenVisible({ name: "新建笔记" });
    await w.waitForText("新建主题笔记", 5_000);
    await w.fill({ placeholder: "笔记主题名称（如：seo-playbook）" }, "验收笔记");
    await w.fill({ css: "textarea" }, "笔记正文。");
    await w.clickWhenVisible({ name: "保存笔记" });
    await w.waitForText("主题笔记已保存", 5_000);
    await w.clickWhenVisible({ name: "设置" });
    await w.clickWhenVisible({ role: "button", name: "技能" });
    await w.clickWhenVisible({ name: "新建技能" });
    await w.waitForText("新建个人技能", 5_000);
    await w.fill({ placeholder: "例如：weekly-seo-report" }, "acceptance-skill");
    await w.fill({ placeholder: "例如：每周拉取站群流量并输出行动建议" }, "验收时才用的技能。");
    await w.clickWhenVisible({ name: "保存并热加载" });
    await w.waitForText("已创建并加载技能", 5_000);
    expect(existsSync(join(app.dirs.jinnHome, "skills", "acceptance-skill", "SKILL.md"))).toBe(true);
    const notes = filesUnder(join(app.dirs.jinnHome, "memory"));
    expect(notes.some((file) => file.endsWith("验收笔记.md") && readFileSync(file, "utf8").includes("笔记正文"))).toBe(true);
    await w.screenshot("E4-skill-created");
    // The new skill is offered where skills are used.
    await w.clickWhenVisible({ name: "返回", role: "button" });
    await returnToCurrentConversation(w);
    await w.type({ css: "textarea" }, "/");
    await w.waitForText("调用技能或快捷指令", 5_000);
    await w.waitForText("acceptance-skill", 5_000);
    await w.press("Escape");
    await w.fill({ css: "textarea" }, "");
  });

  test("E4b 技能引用直达唯一管理页；记忆不再管理技能", async () => {
    // An old conversation may cite a skill by its reference; the chip opens its card, whose
    // 「打开完整页面」 routes into the settings skills page (06c) the sole management surface.
    app.model.clear();
    app.model.enqueue({ text: "技能在这里：{{skill:acceptance-skill}}。" });
    await send(w, "展示技能引用");
    await w.waitForText("acceptance-skill", 20_000);
    await w.waitUntilGone({ name: "停止执行" }, 40_000);

    await w.clickWhenVisible({ name: "acceptance-skill" });
    // The chip either opens its card (then 「打开完整页面」 routes) or routes straight to the page.
    await w.waitUntil(
      `document.body.innerText.includes("打开完整页面") || (document.body.innerText.includes("模型、能力与数据") && (Boolean(document.querySelector('[data-resource-ref="skill:acceptance-skill"]')) || Boolean(document.querySelector('[data-skill-detail]'))))`,
      10_000,
    );
    const onSettings = await w.page.evaluate<boolean>("document.body.innerText.includes('模型、能力与数据')");
    if (!onSettings) {
      await w.clickWhenVisible({ name: "打开完整页面" });
      await w.waitForText("模型、能力与数据", 10_000);
    }
    // A skill reference lands on the unified full detail for the exact skill, not just a highlighted row.
    await w.waitForText("SKILL.md", 10_000);
    await w.waitForText("返回技能列表", 10_000);
    expect(await w.exists({ name: "返回技能列表" })).toBe(true);
    await w.screenshot("E4b-skill-ref-to-settings");
    await w.clickWhenVisible({ name: "返回技能列表" });
    await w.waitFor({ css: '[data-resource-ref="skill:acceptance-skill"]' }, 10_000);

    await w.clickWhenVisible({ name: "返回", role: "button" });
    await w.waitForText("技能在这里", 10_000);
    await w.clickWhenVisible({ name: "记忆", role: "button" });
    await w.waitForText("长期记忆", 10_000);
    expect(await w.exists({ role: "tab", nameContains: "我的技能" })).toBe(false);
    expect(await w.exists({ name: "新建技能" })).toBe(false);
    await w.clickWhenVisible({ name: "设置" });
    await w.clickWhenVisible({ role: "button", name: "技能" });
    await w.waitForText("acceptance-skill", 10_000);
    await w.clickWhenVisible({ name: "返回", role: "button" });
    await w.waitForText("长期记忆", 10_000);
  });

  test("E5 设置：外观切换立刻生效；运行统计跟着真实运行走；浏览器身份能新建", async () => {
    await w.clickWhenVisible({ nameContains: "设置", role: "button" });
    await w.clickWhenVisible({ role: "button", nameContains: "外观与目录" });
    await w.clickWhenVisible({ role: "radio", name: "浅色" });
    await w.waitUntil("document.documentElement.dataset.theme === 'light'", 5_000);
    await w.screenshot("E5-light-theme");
    await w.clickWhenVisible({ role: "radio", name: "深色" });
    await w.waitUntil("document.documentElement.dataset.theme === 'dark'", 5_000);
    await w.clickWhenVisible({ role: "button", nameContains: "运行统计" });
    await w.waitForText("累计执行次数", 5_000);
    expect((await w.text()).includes("暂无真实运行记录")).toBe(false);
    await w.screenshot("E5-run-stats");
    await w.clickWhenVisible({ role: "button", nameContains: "浏览器身份" });
    await w.clickWhenVisible({ name: "新建身份" });
    await w.waitForText("新建浏览器身份", 5_000);
    await w.fill({ placeholder: "例如：Business / Personal" }, "验收身份");
    await w.clickWhenVisible({ name: "保存身份" });
    await w.waitForText("验收身份", 5_000);
    await confirmDelete(w, "删除 验收身份");
    await w.waitUntilGone({ name: "删除 验收身份" }, 5_000);
    expect(w.errors()).toEqual([]);
  });

  test("E6 设置：预算刹车保存与清除、MCP 服务装载模式切换、备份预检弹窗与恢复闭环", async () => {
    if (!(await w.exists({ role: "button", nameContains: "运行统计" }))) {
      await w.clickWhenVisible({ nameContains: "设置", role: "button" });
    }

    // 1. 花费与预算卡片（S1 松绑）：纯统计说明，无上限输入、无拦截承诺
    await w.clickWhenVisible({ role: "button", nameContains: "运行统计" });
    await w.waitForText("花费与预算", 5_000);
    await w.waitForText("只记录和展示，不设上限、不会自动暂停或切换任务", 5_000);
    expect(await w.exists({ role: "button", nameContains: "保存预算设置" })).toBe(false);
    expect(await w.exists({ placeholder: "不限制（如 0.50）" })).toBe(false);

    // 2. MCP 服务装载模式：写入一条无显式 exposure 的服务，验证默认「按需搜索」徽标与横幅提示，并切换为「直接声明」
    await bridge(
      `settings.upsertMcpServer("e6-crm", { url: "https://example.invalid/mcp", description: "客户关系接口", enabled: true })`,
    );
    await w.clickWhenVisible({ role: "button", nameContains: "MCP 服务" });
    await w.waitForText("e6-crm", 5_000);
    await w.waitForText("按需搜索", 5_000);
    await w.waitForText("已有 MCP 服务默认采用「按需搜索」加载", 5_000);
    await w.clickWhenVisible({ name: "知道了" });
    await w.waitUntilGone({ text: "已有 MCP 服务默认采用「按需搜索」加载" }, 5_000);

    await w.clickWhenVisible({ name: "编辑 e6-crm 的配置" });
    await w.waitForText("工具加载方式", 5_000);
    // The dialog pre-fills the Keychain entry as `mcp:<id>:key`; saving an API Key under that name
    // must work (the colon is part of the entry name, not a forbidden character).
    await w.fill({ placeholder: "粘贴 API Key" }, "sk-e6-acceptance");
    await w.clickWhenVisible({ name: "工具加载方式" });
    await w.clickWhenVisible({ role: "option", nameContains: "直接声明" });
    await w.clickWhenVisible({ name: "保存修改" });
    // Saving the key under the pre-filled `mcp:e6-crm:key` entry must close the dialog; a rejected
    // name would keep it open with the error.
    await w.waitUntilGone({ role: "dialog", name: "编辑 MCP 服务 e6-crm" }, 5_000);
    await w.waitForText("直接声明", 5_000);
    const serversAfterEdit = await bridge<Array<{ id: string; config: { exposure?: string; description?: string } }>>(
      "settings.listMcpServers()",
    );
    expect(serversAfterEdit.find((s) => s.id === "e6-crm")?.config).toMatchObject({
      exposure: "direct",
      description: "客户关系接口",
    });
    await confirmDelete(w, "移除 e6-crm", "确认移除");
    await w.waitUntilGone({ name: "移除 e6-crm" }, 5_000);

    // 3. 备份页有两种路径：可读 JSON 留底，以及带清单/校验和的可恢复备份（恢复需隔离暂存并在重启时切换）。
    await w.clickWhenVisible({ role: "button", nameContains: "备份" });
    await w.waitForText("导出一份备份", 5_000);
    await w.waitForText("可恢复备份与恢复", 5_000);
    await w.waitForText("导出可恢复备份", 5_000);
    await w.waitForText("选择可恢复备份并检查", 5_000);
    expect(
      await app.window.page.evaluate<boolean>(
        "typeof window.jinn.settings.exportBackupArchive === 'function' && typeof window.jinn.settings.inspectBackupArchive === 'function' && typeof window.jinn.settings.prepareBackupRestore === 'function' && typeof window.jinn.settings.getBackupRestoreStatus === 'function'",
      ),
    ).toBe(true);
    await w.screenshot("settings-backup-restorable");
    expect(w.errors()).toEqual([]);
  });
});
