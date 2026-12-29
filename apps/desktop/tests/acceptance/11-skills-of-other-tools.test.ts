import { returnToCurrentConversation } from "./harness/flows";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { addCustomProviderThroughSettings, bindWorkspace, send, wireText, type Bridge } from "./harness/flows";
import { finish, launchApp, makeDirs, type AppDirs, type LaunchedApp } from "./harness/launchApp";

/** What the app told the model about itself in a request: the system prompt. */
function promptOf(request: Record<string, unknown>): string {
  const system = (request.messages as Array<{ role: string; content: unknown }>).find((message) => message.role === "system");
  return wireText(system?.content);
}

describe("应用：本机其他工具装的技能", () => {
  let app: LaunchedApp;
  let dirs: AppDirs;
  let bridge: Bridge;
  /** What this profile calls its main agent; the skills switch names it. */
  let agentName = "Jinn";
  const w = () => app.window;
  const ask = async (text: string): Promise<string> => {
    app.model.enqueue({ text: "好。" });
    await send(w(), text);
    await w().waitForText("好。", 30_000);
    await w().waitUntilGone({ name: "停止执行" }, 40_000);
    return promptOf(app.model.requests[app.model.requests.length - 1]!);
  };

  beforeAll(async () => {
    dirs = makeDirs();
    // A skill another assistant on this machine installed, in the place such skills are kept.
    const skillDir = join(dirs.home, ".agents", "skills", "orca-fake");
    mkdirSync(skillDir, { recursive: true });
    writeFileSync(join(skillDir, "SKILL.md"), "---\nname: orca-fake\ndescription: A skill another assistant installed.\n---\nbody\n");
    app = await launchApp({ dirs });
    bridge = app.bridge;
    agentName =
      (await bridge<Array<{ name: string; role: string }>>("partners.list()")).find((partner) => partner.role === "boss")
        ?.name ?? "Jinn";
    await addCustomProviderThroughSettings(w(), app.model.url ?? "");
    await bindWorkspace(w(), bridge, dirs.workspace);
    app.model.clear();
  }, 120_000);
  afterAll(async () => {
    await finish(app);
  });

  test("默认不提供给主 Agent；本人打开开关才给，关掉就收回", async () => {
    // It is on this machine, and the boss was not given it.
    expect(await ask("你好")).not.toContain("orca-fake");

    await w().clickWhenVisible({ name: "设置" });
    await w().clickWhenVisible({ role: "button", name: "技能" });
    await w().waitForText("本机其他工具装的技能（1 个）", 10_000);
    expect(await w().exists({ name: "orca-fake" })).toBe(false);
    await w().screenshot("skills-of-other-tools-off");

    // The person's own decision, made where the skills are listed.
    await w().clickWhenVisible({ role: "switch", name: `把其他工具的技能也提供给 ${agentName}` });
    await w().waitForText("orca-fake", 10_000);
    await w().waitForText("其他工具的", 10_000);
    await w().waitForText(`已把其他工具的技能提供给 ${agentName}`, 10_000);
    await w().screenshot("skills-of-other-tools-on");

    // It holds from the next message.
    await w().clickWhenVisible({ name: "返回", role: "button" });
    await returnToCurrentConversation(w());
    expect(await ask("现在呢")).toContain("orca-fake");

    // Off again: gone from the list, and from what the boss is offered.
    await w().clickWhenVisible({ name: "设置" });
    await w().clickWhenVisible({ role: "button", name: "技能" });
    await w().clickWhenVisible({ role: "switch", name: `把其他工具的技能也提供给 ${agentName}` });
    await w().waitUntilGone({ name: "orca-fake" }, 10_000);
    await w().clickWhenVisible({ name: "返回", role: "button" });
    await returnToCurrentConversation(w());
    expect(await ask("再问一次")).not.toContain("orca-fake");
  }, 120_000);
});
