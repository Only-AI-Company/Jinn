import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { addCustomProviderThroughSettings, currentThread, send } from "./harness/flows";
import { finish, launchApp, type LaunchedApp } from "./harness/launchApp";

/**
 * Closes the P1-2 review gap: a personal skill that did not exist when the app started must reach
 * a model session — not merely exist in the settings list. The skill is saved the way「新建技能 →
 * 保存」saves it, a fresh conversation opens a fresh session (skills are discovered per session,
 * sessionFactory skillDirs), and the assertion reads the actual wire request: the skill's name and
 * description must be offered to the model there.
 */

describe("P1-2 待补：新建个人技能到达模型会话", () => {
  let app: LaunchedApp;

  beforeAll(async () => {
    app = await launchApp({ env: { JINN_DEBUG_CONTEXT_INSPECTOR: "1" } });
    await addCustomProviderThroughSettings(app.window, app.model.url ?? "");
    app.model.clear();
    await app.bridge(
      "memory.saveSkill('audit-greeting-skill', '---\\nname: audit-greeting-skill\\ndescription: 分层审计新建技能：验证它能到达模型会话。\\n---\\n\\n只在本审计里使用。\\n')",
    );
  }, 120_000);

  afterAll(async () => {
    await finish(app);
  });

  test("新会话的实际请求向模型提供了这个技能", async () => {
    await app.window.clickWhenVisible({ css: '[data-sidebar-new-thread="true"]' });
    const threadId = (await currentThread(app.bridge)).id;
    app.model.enqueue({ text: "好的。" });
    await send(app.window, "审计：你现在有哪些技能？");
    await app.window.waitForText("好的。", 30_000);
    await app.window.waitUntilGone({ name: "停止执行" }, 40_000);

    // The thread's own view: after the assembly, the skill is part of what this session offers.
    const summary = await app.bridge<{ outline?: { skills?: readonly { readonly name: string; readonly description: string }[] } | null }>(
      `chat.getContextSummary(${JSON.stringify(threadId)})`,
    );
    expect(
      summary?.outline?.skills?.some((skill) => skill.name === "audit-greeting-skill"),
      "the thread's own skill view does not carry the new skill",
    ).toBe(true);

    // And the model actually saw it: the wire request offers the skill by name and description.
    const request = app.model.requests[app.model.requests.length - 1]!;
    const body = JSON.stringify(request);
    expect(body).toContain("audit-greeting-skill");
    expect(body).toContain("验证它能到达模型会话");
  });
});
