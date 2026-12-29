import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { ManagedExtensionInfo } from "@shared/domain";
import { finish, launchApp, makeDirs, type AppDirs, type LaunchedApp } from "./harness/launchApp";
import type { AppWindow, Locator } from "./harness/ui";

/** What the skill listing says of one skill; only these fields matter here. */
interface ListedSkill {
  readonly name: string;
  readonly origin: "jinn" | "global";
}

/** What the page showed while the skills page was opened, as `WATCH` records it. */
interface SkillsPageWatch {
  /** The「正在读取」line was on screen: the page said it was reading, not that something was wrong. */
  readonly sawReading: boolean;
  /** How many times an error about skills was on screen. A reading in progress is never one. */
  readonly alerts: number;
}

/**
 * Started before the skills page is opened, it looks at the page after every change — so a line that
 * is replaced a moment later (a banner flashed between two renders) is still seen.
 */
const WATCH = `(() => {
  const watch = { sawReading: false, alerts: 0 };
  window.__skillsPageWatch = watch;
  const sample = () => {
    if ((document.body?.innerText ?? "").includes("正在读取技能列表")) watch.sawReading = true;
    for (const alert of document.querySelectorAll('[role="alert"]')) {
      if ((alert.textContent ?? "").includes("技能")) watch.alerts += 1;
    }
  };
  new MutationObserver(sample).observe(document.body, { childList: true, subtree: true, characterData: true });
})()`;

const SKILL_ROWS = '[data-resource-ref^="skill:"]';
const FILTER_BUTTONS = '[role="group"][aria-label="按来源筛选"] button';
const skillRow = (name: string): string => `[data-resource-ref="skill:${name}"]`;

/** The skills on screen, by name, in the order they are listed. */
const listedSkills = (w: AppWindow): Promise<string[]> =>
  w.page.evaluate<string[]>(
    `Array.from(document.querySelectorAll('${SKILL_ROWS}')).map((row) => row.getAttribute('data-resource-ref').slice('skill:'.length))`,
  );

/** What each filter button calls itself, with how many skills it holds: `扩展提供（7 个）`. */
const filterLabels = (w: AppWindow): Promise<string[]> =>
  w.page.evaluate<string[]>(`Array.from(document.querySelectorAll('${FILTER_BUTTONS}')).map((button) => button.getAttribute('aria-label'))`);

/** The filters pressed right now. */
const pressedFilters = (w: AppWindow): Promise<string[]> =>
  w.page.evaluate<string[]>(
    `Array.from(document.querySelectorAll('${FILTER_BUTTONS}')).filter((button) => button.getAttribute('aria-pressed') === 'true').map((button) => button.getAttribute('aria-label'))`,
  );

describe("应用：设置里的技能页（读取不闪错误、按来源筛选、所属扩展直达）", () => {
  let app: LaunchedApp;
  let w: AppWindow;
  let extensions: readonly ManagedExtensionInfo[];
  /** Skill names by where they come from, as the app's own two listings say. */
  let shipped: string[];
  let personal: string[];

  beforeAll(async () => {
    const dirs: AppDirs = makeDirs();
    // A skill another assistant on this machine installed, in the place such skills are kept.
    const otherToolSkill = join(dirs.home, ".agents", "skills", "orca-fake");
    mkdirSync(otherToolSkill, { recursive: true });
    writeFileSync(join(otherToolSkill, "SKILL.md"), "---\nname: orca-fake\ndescription: A skill another assistant installed.\n---\nbody\n");
    app = await launchApp({ dirs });
    w = app.window;
    // A skill of the person's own, saved the way「新建技能 → 保存并热加载」saves it.
    await app.bridge(
      "memory.saveSkill('acceptance-skill', '---\\nname: acceptance-skill\\ndescription: 验收时才用的技能。\\n---\\n\\n只在验收里用。\\n')",
    );
    const skills = await app.bridge<ListedSkill[]>("memory.listSkills()");
    extensions = await app.bridge<ManagedExtensionInfo[]>("settings.listExtensions()");
    const shippedBy = new Set(extensions.flatMap((extension) => extension.skills));
    shipped = skills.filter((skill) => shippedBy.has(skill.name)).map((skill) => skill.name);
    personal = skills.filter((skill) => skill.origin === "jinn" && !shippedBy.has(skill.name)).map((skill) => skill.name);
  }, 120_000);

  afterAll(async () => {
    await finish(app);
  });

  test("E4c-1 首次进入技能页：读取期间显示读取提示，不闪错误横幅；列表与真实清单一致", async () => {
    // The expectations are only worth something when there is something of each kind.
    expect(personal).toEqual(["acceptance-skill"]);
    expect(shipped.length).toBeGreaterThan(0);
    await w.page.evaluate(WATCH);

    await w.clickWhenVisible({ name: "设置" });
    await w.waitForText("模型、能力与数据", 10_000);
    await w.clickWhenVisible({ role: "button", name: "技能" });
    await w.waitFor({ css: SKILL_ROWS }, 10_000);
    // The banner of the old page came before the rows and went with them: only the watch sees it.
    const watch = await w.page.evaluate<SkillsPageWatch>("window.__skillsPageWatch");
    expect(watch).toEqual({ sawReading: true, alerts: 0 });
    await w.waitForText("技能来源", 5_000);
    expect(await w.count({ role: "alert" })).toBe(0);
    expect([...(await listedSkills(w))].sort()).toEqual([...personal, ...shipped].sort());
    await w.screenshot("skills-settings-first-entry");
  });

  test("E4c-2 按来源筛选：扩展提供与个人创建各归各位、数量对得上；搜索按名称或简介收窄", async () => {
    const everything = `全部（${personal.length + shipped.length} 个）`;
    const shippedOnly = `扩展提供（${shipped.length} 个）`;
    const personalOnly = `个人创建（${personal.length} 个）`;
    const search = { placeholder: "搜索技能名称或简介…" };

    // Skills of other tools are switched off, so there is no filter for them yet.
    expect(await filterLabels(w)).toEqual([everything, shippedOnly, personalOnly]);

    await w.clickWhenVisible({ name: shippedOnly });
    expect([...(await listedSkills(w))].sort()).toEqual([...shipped].sort());
    expect(await w.exists({ css: skillRow("acceptance-skill") })).toBe(false);
    expect(await w.textOf({ css: skillRow(shipped[0] ?? "") })).toContain("随扩展提供");
    await w.screenshot("skills-settings-filter-shipped");

    await w.clickWhenVisible({ name: personalOnly });
    expect(await listedSkills(w)).toEqual(["acceptance-skill"]);
    expect(await pressedFilters(w)).toEqual([personalOnly]);
    // The row says where the skill comes from, and that it is the person's to change.
    expect(await w.textOf({ css: skillRow("acceptance-skill") })).toContain("个人创建");
    expect(await w.textOf({ css: skillRow("acceptance-skill") })).toContain("可编辑");
    await w.screenshot("skills-settings-filter-personal");

    // Search narrows by what the row shows: the name or the description, either letter case, spaces aside.
    for (const word of ["验收时才用", "ACCEPTANCE", "  acceptance  "]) {
      await w.fill(search, word);
      expect(await listedSkills(w), word).toEqual(["acceptance-skill"]);
    }
    // A shipped skill is not under「个人创建」, however it is searched for.
    await w.fill(search, shipped[0] ?? "");
    expect(await listedSkills(w)).toEqual([]);
    await w.waitForText("没有匹配", 5_000);
    await w.fill(search, "");
    expect(await listedSkills(w)).toEqual(["acceptance-skill"]);

    await w.clickWhenVisible({ name: everything });
    expect([...(await listedSkills(w))].sort()).toEqual([...personal, ...shipped].sort());
    expect(await pressedFilters(w)).toEqual([everything]);
  });

  test("E4c-3 扩展提供的技能只读，并可直达所属扩展；个人技能可编辑，键盘也走得到", async () => {
    const skillName = shipped[0] ?? "";
    const owner = extensions.find((extension) => extension.skills.includes(skillName));
    expect(owner).toBeDefined();
    const dialog = { role: "dialog" };

    await w.clickWhenVisible({ css: skillRow(skillName) });
    await w.waitForText("只读预览", 10_000);
    expect(await w.count({ within: dialog, name: "保存并热加载" })).toBe(0);
    await w.screenshot("skills-settings-shipped-skill-readonly");

    await w.clickWhenVisible({ name: "查看所属扩展" });
    // The dialog is gone by the time the extension's card is there.
    const card = `[data-resource-ref="extension:${owner?.id ?? ""}"]`;
    await w.waitFor({ css: card }, 10_000);
    expect(await w.count(dialog)).toBe(0);
    expect(await w.textOf({ css: card })).toContain(skillName);
    // …and the card is brought into view, where the person looks for it.
    await w.waitUntil(
      `(() => { const el = document.querySelector(${JSON.stringify(card)}); if (!el) return false; const box = el.getBoundingClientRect(); return box.top >= 0 && box.bottom <= window.innerHeight; })()`,
      5_000,
    );
    await w.screenshot("skills-settings-to-owner-extension");

    // Back on the skills page nothing flashed an error either.
    await w.clickWhenVisible({ role: "button", name: "技能" });
    await w.waitFor({ css: SKILL_ROWS }, 10_000);
    expect((await w.page.evaluate<SkillsPageWatch>("window.__skillsPageWatch")).alerts).toBe(0);
    // The person's own skill is the editable one, and the keyboard gets there: focus the row, Enter.
    await w.focus({ css: skillRow("acceptance-skill") });
    await w.press("Enter");
    await w.waitForText("个人技能（可编辑）", 10_000);
    expect(await w.count({ name: "查看所属扩展" })).toBe(0);
    // The full-stage detail opens with rendered content; editing is its own mode.
    await w.waitForText("SKILL.md", 10_000);
    expect(await w.count({ name: "编辑技能" })).toBe(1);
    expect(await w.count({ within: dialog, name: "保存并热加载" })).toBe(0);
    await w.screenshot("skills-settings-personal-skill-detail");
    // Escape leaves the detail and restores the list with focus on the row it came from.
    await w.press("Escape");
    await w.waitFor({ css: skillRow("acceptance-skill") }, 5_000);
    expect(await w.exists({ name: "返回技能列表" })).toBe(false);
    await w.focus({ css: skillRow("acceptance-skill") });
    await w.press("Enter");
    await w.waitForText("个人技能（可编辑）", 10_000);
    await w.clickWhenVisible({ name: "编辑技能" });
    await w.waitFor({ role: "button", name: "保存并热加载" }, 5_000);
    await w.screenshot("skills-settings-personal-skill-editable");
    await w.clickWhenVisible({ name: "取消编辑" });
    await w.clickWhenVisible({ name: "返回技能列表" });
    await w.waitFor({ css: SKILL_ROWS }, 5_000);
    expect(w.errors()).toEqual([]);
  });

  test("E4c-4 技能来源：其他工具的技能开关在列表下方、行为不变；关掉后「其他工具」筛选自己回到全部", async () => {
    const boss = (await app.bridge<Array<{ name: string; role: string }>>("partners.list()")).find((partner) => partner.role === "boss");
    const offerOthers = { role: "switch", name: `把其他工具的技能也提供给 ${boss?.name ?? "Jinn"}` };
    // Under the list, not above it: the last row ends higher than the switch begins.
    const lastRow = await w.box({ css: SKILL_ROWS, nth: -1 });
    const toggle = await w.box(offerOthers);
    expect(lastRow !== null && toggle !== null && toggle.y > lastRow.y).toBe(true);
    await w.waitForText("本机其他工具装的技能（1 个）", 5_000);

    await w.clickWhenVisible(offerOthers);
    await w.waitFor({ css: skillRow("orca-fake") }, 10_000);
    await w.clickWhenVisible({ name: "其他工具（1 个）" });
    expect(await listedSkills(w)).toEqual(["orca-fake"]);
    expect(await w.textOf({ css: skillRow("orca-fake") })).toContain("其他工具的");
    await w.screenshot("skills-settings-other-tools-on");

    await w.clickWhenVisible(offerOthers);
    await w.waitUntilGone({ css: skillRow("orca-fake") }, 10_000);
    // The filter it had chosen is gone with those skills: everything is listed, not nothing.
    expect(await filterLabels(w)).toEqual([`全部（${personal.length + shipped.length} 个）`, `扩展提供（${shipped.length} 个）`, `个人创建（${personal.length} 个）`]);
    expect(await pressedFilters(w)).toEqual([`全部（${personal.length + shipped.length} 个）`]);
    expect([...(await listedSkills(w))].sort()).toEqual([...personal, ...shipped].sort());
    expect(w.errors()).toEqual([]);
  });

  test("E4c-5 窗口最窄时与浅色主题下：搜索、新建和每一行都完整可读", async () => {
    // The notices of the switch just flipped have gone, so the pictures show the page and nothing over it.
    await w.waitUntilGone({ nameContains: "已停止把其他工具的技能提供给" }, 15_000);
    // The smallest window the app allows (main process: minWidth 960, minHeight 640).
    await w.page.send("Emulation.setDeviceMetricsOverride", { width: 960, height: 640, deviceScaleFactor: 0, mobile: false });
    const whole = async (locator: Locator): Promise<boolean> => {
      const box = await w.box(locator);
      return box !== null && box.x >= 0 && box.x + box.width <= 960;
    };
    expect(await whole({ name: "新建技能" }), "新建技能").toBe(true);
    expect(await whole({ name: "搜索技能" }), "搜索技能").toBe(true);
    expect(await whole({ css: skillRow("acceptance-skill") }), "个人技能那一行").toBe(true);
    await w.screenshot("skills-settings-narrow-960");
    await w.page.send("Emulation.clearDeviceMetricsOverride", {});

    await w.clickWhenVisible({ role: "button", name: "外观与目录" });
    await w.clickWhenVisible({ role: "radio", name: "浅色" });
    await w.waitUntil("document.documentElement.dataset.theme === 'light'", 5_000);
    await w.clickWhenVisible({ role: "button", name: "技能" });
    await w.waitFor({ css: SKILL_ROWS }, 10_000);
    await w.screenshot("skills-settings-light");
  });
});
