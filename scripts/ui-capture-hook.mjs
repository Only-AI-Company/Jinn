import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

/**
 * Dev-only automated Electron multi-page visual capture helper.
 * Loaded dynamically only when `JINN_UI_CAPTURE_DIR` is explicitly set in the environment.
 */
export async function runUiCaptureHook({
  app,
  mainWindow,
  captureDir,
  ensureInitialThread,
}) {
  mkdirSync(captureDir, { recursive: true });
  await ensureInitialThread();

  const consoleErrors = [];
  mainWindow.webContents.on("console-message", (ev) => {
    if (ev.level === "error") consoleErrors.push(ev.message);
  });

  mainWindow.webContents.once("did-finish-load", () => {
    void (async () => {
      const wait = (ms) => new Promise((r) => setTimeout(r, ms));
      const clickText = async (label) => {
        await mainWindow.webContents.executeJavaScript(`(() => {
          const buttons = Array.from(document.querySelectorAll('button'));
          const hit = buttons.find((b) => b.textContent && b.textContent.trim().startsWith(${JSON.stringify(label)}));
          if (hit) {
            hit.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, button: 0 }));
            hit.click();
          }
        })()`);
      };
      const clickAria = async (label) => {
        await mainWindow.webContents.executeJavaScript(`(() => {
          const el = document.querySelector('[aria-label=${JSON.stringify(label)}]');
          if (el) el.click();
        })()`);
      };
      const snap = async (name) => {
        await wait(400);
        const img = await mainWindow.webContents.capturePage();
        writeFileSync(join(captureDir, `${name}.png`), img.toPNG());
      };

      try {
        await wait(900);
        await snap("01-chat-initial");
        await clickAria("打开工作台");
        await wait(300);
        await clickAria("新建工作台标签");
        await snap("02-workbench-newtab-menu");
        await clickText("终端");
        await wait(1100);
        await clickAria("收起侧栏");
        await snap("03-sidebar-collapsed-terminal");
        await clickAria("展开侧栏");
        await clickAria("收起工作台");
        await wait(250);
        await clickText("记忆与技能");
        await wait(250);
        await clickText("我的技能");
        await wait(250);
        await clickText("新建技能");
        await snap("04-memory-create-skill");
        await clickText("设置");
        await wait(250);
        await clickText("插件");
        await wait(400);
        await snap("05-settings-plugins-mcp");
        if (process.env.JINN_HOME_DIR) {
          await clickAria("启停 @jinn/pi-ext-gmail");
          await wait(800);
          await snap("06-settings-gmail-enabled");
        }
        await clickText("收件箱");
        await wait(450);
        await snap("07-inbox-with-gmail-source");
        console.log(JSON.stringify({ ok: consoleErrors.length === 0, captureDir, consoleErrors }));
        app.exit(consoleErrors.length === 0 ? 0 : 1);
      } catch (err) {
        console.error("JINN_UI_CAPTURE_FAILED:", err);
        app.exit(1);
      }
    })();
  });
}
