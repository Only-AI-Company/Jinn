import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { finish, launchApp, type LaunchedApp } from "./harness/launchApp";
import type { Bridge } from "./harness/flows";
import type { AppWindow } from "./harness/ui";

describe("Electron：伙伴编辑器自动填充与头像清空", () => {
  let app: LaunchedApp;
  let bridge: Bridge;
  let window: AppWindow;

  beforeAll(async () => {
    app = await launchApp();
    bridge = app.bridge;
    window = app.window;
    await window.clickWhenVisible({ nameContains: "伙伴", role: "button" });
    await window.waitForText("主 Agent", 5_000);
  });

  afterAll(async () => {
    if (app) await finish(app);
  });

  test("预设分别填充未编辑的名称和职责；用户编辑内容优先，头像可以清空", async () => {
    let removed = false;
    try {
      await window.clickWhenVisible({ name: "新建专家伙伴" });
      await window.waitForText("新建伙伴", 5_000);
      await window.fill({ name: "伙伴名称", role: "textbox" }, "Owner 自定名称");
      await window.clickWhenVisible({ nameContains: "更多未安装", role: "button" });
      await window.clickWhenVisible({ name: "填入 Claude Code（ACP） 的启动方式", role: "button" });
      const fieldsAfterPreset = await window.page.evaluate<{ name: string; description: string }>(
        `(() => { const name = document.querySelector('[aria-label="伙伴名称"]'); const description = document.querySelector('[aria-label="职责简介"]'); return { name: name && 'value' in name ? name.value : '', description: description && 'value' in description ? description.value : '' }; })()`,
      );
      expect(fieldsAfterPreset.name).toBe("Owner 自定名称");
      expect(fieldsAfterPreset.description).toContain("Claude Code");

      await window.fill({ name: "职责简介", role: "textbox" }, "Owner 自定职责");
      await window.clickWhenVisible({ name: "填入 Codex（ACP） 的启动方式", role: "button" });
      const fieldsAfterSecondPreset = await window.page.evaluate<{ name: string; description: string }>(
        `(() => { const name = document.querySelector('[aria-label="伙伴名称"]'); const description = document.querySelector('[aria-label="职责简介"]'); return { name: name && 'value' in name ? name.value : '', description: description && 'value' in description ? description.value : '' }; })()`,
      );
      expect(fieldsAfterSecondPreset).toEqual({ name: "Owner 自定名称", description: "Owner 自定职责" });

      await window.clickWhenVisible({ text: "权限与工作范围" });
      await window.fill({ name: "伙伴能力标签", role: "textbox" }, "design,");
      await window.typeIntoFocused("review");
      const capabilityText = await window.page.evaluate<string>(
        `document.querySelector('[aria-label="伙伴能力标签"]')?.value ?? ""`,
      );
      expect(capabilityText).toBe("design,review");

      await window.clickWhenVisible({ name: "填入 Claude Code（CLI） 的启动方式", role: "button" });
      await window.fill({ name: "CLI 专属模型 ID", role: "textbox" }, "claude-model-check");

      await window.clickWhenVisible({ name: "更换伙伴头像", role: "button" });
      await window.clickWhenVisible({ css: '[role="dialog"] button[aria-pressed]:first-child' });
      await window.clickWhenVisible({ name: "更换伙伴头像", role: "button" });
      await window.clickWhenVisible({ name: "清除头像", role: "button" });
      await window.clickWhenVisible({ name: "保存", within: { role: "dialog" } });
      await window.waitForText("伙伴配置已保存", 5_000);
      const config = await bridge<Array<{ id: string; name: string; description: string; avatar?: string | null; model?: { provider: string; modelId: string } | null; capabilities?: readonly string[] }>>("partners.list()");
      const partner = config.find((entry) => entry.name === "Owner 自定名称");
      expect(partner?.description).toBe("Owner 自定职责");
      expect(partner?.avatar ?? null).toBeNull();
      expect(partner?.model).toEqual({ provider: "cli", modelId: "claude-model-check" });
      expect(partner?.capabilities).toEqual(["design", "review"]);
      if (partner) {
        await bridge(`partners.remove(${JSON.stringify(partner.id)})`);
        removed = true;
      }
    } finally {
      if (await window.exists({ role: "dialog" })) await window.press("Escape").catch(() => undefined);
      if (!removed) {
        const dangling = (await bridge<Array<{ id: string; name: string }>>("partners.list()")).find((entry) => entry.name === "Owner 自定名称");
        if (dangling) await bridge(`partners.remove(${JSON.stringify(dangling.id)})`);
      }
    }
  });
});
