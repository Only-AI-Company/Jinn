import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import type { ManagedExtensionInfo } from "@shared/domain";
import { SkillsSettingsSection } from "@/pages/settings/SkillsSettingsSection";
import type { SkillsManager } from "@/pages/settings/skills/useSkillsManager";
import {
  SKILL_KIND_BADGES,
  classifySkillKind,
  countSkillRows,
  filterSkillRows,
  findSkillOwnerExtension,
  listSkillRows,
  resolveSkillFilter,
  type SkillRow,
  type SkillSourceFilter,
} from "@/pages/settings/skills/skillSources";
import type { SkillEntry } from "@/pages/settings/skills/types";

/**
 * Sources, names and paths below are as the real app reported them for a fresh profile (2026-12-15):
 * a personal skill is `local`, a package's skill carries the package directory as its source, and a
 * skill of another tool is `auto`. The package listing keys a package by its directory and lists the
 * skills under it by name — the folder may be called something else.
 */
const PACKAGES = "/repo/packages";
const HOME = "/tmp/jinn-acceptance/home";

function shippedPackage(shortName: string, skills: readonly string[]): ManagedExtensionInfo {
  const directory = `${PACKAGES}/${shortName}`;
  return {
    id: directory,
    name: `@jinn/${shortName}`,
    sourceKind: "jinn-builtin",
    enabled: true,
    configured: true,
    locked: false,
    version: null,
    tools: [],
    skills,
    status: "ready",
    errorMessage: null,
    installedPath: directory,
  };
}

function skill(name: string, source: string, origin: SkillEntry["origin"], path: string, description = `${name} 的简介`): SkillEntry {
  return { name, source, path, description, origin };
}

const browser = shippedPackage("pi-ext-browser", ["jinn-browser"]);
const memory = shippedPackage("pi-ext-memory", ["jinn-light-app-builder", "jinn-memory"]);
const listing: readonly ManagedExtensionInfo[] = [browser, memory];
const noListing: readonly ManagedExtensionInfo[] = [];

const personal = skill("acceptance-skill", "local", "jinn", `${HOME}/.jinn/skills/acceptance-skill/SKILL.md`, "验收时才用的技能。");
const external = skill("ponytail", "external:https://github.com/DietrichGebert/ponytail/tree/main/skills/ponytail", "jinn", `${HOME}/.jinn/skills/ponytail/SKILL.md`, "外部安装的技能。");

const browserSkill = skill("jinn-browser", `${PACKAGES}/pi-ext-browser`, "jinn", `${PACKAGES}/pi-ext-browser/skills/browser/SKILL.md`);
const memorySkill = skill("jinn-memory", `${PACKAGES}/pi-ext-memory`, "jinn", `${PACKAGES}/pi-ext-memory/skills/memory/SKILL.md`);
const otherTool = skill("orca-fake", "auto", "global", `${HOME}/.agents/skills/orca-fake/SKILL.md`, "A skill another assistant installed.");

const names = (rows: readonly SkillRow[]): string[] => rows.map((row) => row.skill.name);

/**
 * The settings page is rendered to markup in each state the skills manager can be in. A reading
 * that fails, or one that finds no skill at all, cannot be staged in the real app — its bridge is
 * frozen and its packages always ship skills — so the page's own four states are pinned here.
 */
const reading = vi.hoisted(() => ({ now: null as Partial<SkillsManager> | null }));

vi.mock("@/pages/settings/skills/useSkillsManager", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/pages/settings/skills/useSkillsManager")>();
  const idle: SkillsManager = {
    skills: [],
    diagnostics: [],
    globalSkills: { enabled: false, available: 0 },
    globalSkillsBusy: false,
    loading: false,
    loaded: false,
    error: null,
    adoptSkills: () => undefined,
    adoptDiagnostics: () => undefined,
    adoptGlobalSkills: () => undefined,
    refresh: async () => undefined,
    setGlobalSkillsEnabled: async () => undefined,
  };
  return { ...actual, useSkillsManager: (): SkillsManager => ({ ...idle, ...(reading.now ?? {}) }) };
});

/** The skills page as markup, with the manager in the given state. */
const page = (state: Partial<SkillsManager>): string => {
  reading.now = state;
  return renderToStaticMarkup(createElement(SkillsSettingsSection, { extensions: listing }));
};

/** What the page says, as text. */
const textOf = (markup: string): string => markup.replace(/<!-- -->/g, "").replace(/<[^>]+>/g, " ");

const alertsIn = (markup: string): number => (markup.match(/role="alert"/g) ?? []).length;

describe("技能来源分类：扩展提供 / 个人创建 / 其他工具", () => {
  it("个人技能是 Jinn 自己目录下的那一个，来源写作 local", () => {
    expect(classifySkillKind(personal, listing)).toBe("personal");
    expect(classifySkillKind(personal, noListing)).toBe("personal");
  });
  it("从 GitHub 安装的独立技能归类为外部安装，不会被误认为个人创建或扩展提供", () => {
    expect(classifySkillKind(external, listing)).toBe("external");
    expect(listSkillRows([external], noListing)[0]?.source.label).toContain("github.com/DietrichGebert/ponytail");
  });

  it("随包来的技能是扩展提供的；包列表在不在都认得出", () => {
    expect(classifySkillKind(browserSkill, listing)).toBe("extension");
    // Without the listing, the package directory the skill carries says where it came from.
    expect(classifySkillKind(browserSkill, noListing)).toBe("extension");
  });

  it("目录名不带 pi-ext- 的社区包，只要来源不是本地目录，也算扩展提供", () => {
    expect(classifySkillKind(skill("site-check", "/Users/someone/my-kit", "jinn", "/Users/someone/my-kit/skills/site-check/SKILL.md"), noListing)).toBe(
      "extension",
    );
    expect(classifySkillKind(skill("site-check", "npm:@scope/my-kit", "jinn", "/cache/my-kit/skills/site-check/SKILL.md"), noListing)).toBe("extension");
  });

  it("别的工具装的技能只看 origin，不看来源", () => {
    expect(classifySkillKind(otherTool, listing)).toBe("global");
    expect(classifySkillKind(otherTool, noListing)).toBe("global");
  });
});

describe("技能属于哪个扩展", () => {
  it("按扩展自己列出的技能名找到它：技能的文件夹叫 browser，技能名却是 jinn-browser", () => {
    expect(findSkillOwnerExtension(browserSkill, listing)).toBe(browser);
    expect(findSkillOwnerExtension(memorySkill, listing)).toBe(memory);
  });

  it("个人技能和其他工具的技能不属于任何扩展", () => {
    expect(findSkillOwnerExtension(personal, listing)).toBeNull();
    // Even a package that lists the same name: the skill on screen is the other tool's, not the package's.
    expect(findSkillOwnerExtension(otherTool, [shippedPackage("pi-ext-x", ["orca-fake"])])).toBeNull();
  });

  it("扩展列表还没列到这个技能时，按技能自己写着的扩展地址找到它", () => {
    const behind = shippedPackage("pi-ext-browser", []);
    expect(findSkillOwnerExtension(browserSkill, [behind])).toBe(behind);
  });

  it("列表里没有这个扩展，就是 null", () => {
    expect(findSkillOwnerExtension(browserSkill, [memory])).toBeNull();
    expect(findSkillOwnerExtension(browserSkill, noListing)).toBeNull();
  });

  it("两个扩展都列了同名技能时，按技能真实路径归属，不按列表顺序或名字", () => {
    const first = shippedPackage("pi-ext-a", ["jinn-browser"]);
    expect(findSkillOwnerExtension(browserSkill, [first, browser])).toBe(browser);
    // The package that merely lists the name is never selected for a personal skill.
    const personalSameName = { ...personal, name: "jinn-browser" };
    expect(findSkillOwnerExtension(personalSameName, [first, browser])).toBeNull();
  });

  it("宿主按真实路径给出的 ownerExtensionId/ownerName 优先于扩展列表快照", () => {
    const hostBound = { ...browserSkill, ownerExtensionId: browser.id, ownerName: "内置浏览器" };
    expect(findSkillOwnerExtension(hostBound, [])).toBeNull();
    expect(listSkillRows([hostBound], [])[0]?.source.ownerRef).toEqual({ id: browser.id, name: "内置浏览器" });
    expect(classifySkillKind(hostBound, [])).toBe("extension");
  });
});

describe("列表的每一行说清技能从哪来", () => {
  it("来源名：有扩展用扩展显示名；没有扩展列表，剥离系统前缀后的短名；个人和其他工具各有说法", () => {
    const withListing = listSkillRows([personal, browserSkill, otherTool], listing);
    expect(withListing.map((row) => row.source.label)).toEqual(["个人创建", "Browser", "其他工具的"]);
    expect(listSkillRows([browserSkill], noListing).map((row) => row.source.label)).toEqual(["Browser"]);
  });

  it("行里带着分类和所属扩展，顺序与清单一致", () => {
    const rows = listSkillRows([otherTool, personal, memorySkill], listing);
    expect(rows.map((row) => row.source.kind)).toEqual(["global", "personal", "extension"]);
    expect(rows[2]?.source.owner).toBe(memory);
    expect(rows.map((row) => row.skill)).toEqual([otherTool, personal, memorySkill]);
  });

  it("三种来源各有一个徽标说法", () => {
    expect(SKILL_KIND_BADGES).toEqual({ personal: "可编辑", external: "外部安装", extension: "随扩展提供", global: "其他工具的" });
  });
});

describe("按来源筛选与搜索", () => {
  const rows = listSkillRows([personal, browserSkill, memorySkill, otherTool], listing);

  it("数量按来源数，全部是总数", () => {
    expect(countSkillRows(rows)).toEqual({ all: 4, extension: 2, personal: 1, external: 0, global: 1 });
    expect(countSkillRows([])).toEqual({ all: 0, extension: 0, personal: 0, external: 0, global: 0 });
  });

  it.each([
    ["all", ["acceptance-skill", "jinn-browser", "jinn-memory", "orca-fake"]],
    ["extension", ["jinn-browser", "jinn-memory"]],
    ["personal", ["acceptance-skill"]],
    ["global", ["orca-fake"]],
  ] as const)("来源「%s」只留这一类", (filter: SkillSourceFilter, expected: readonly string[]) => {
    expect(names(filterSkillRows(rows, filter, ""))).toEqual(expected);
  });

  it("搜索看的是名称和简介：不分大小写，首尾空白不算", () => {
    expect(names(filterSkillRows(rows, "all", "ACCEPTANCE"))).toEqual(["acceptance-skill"]);
    expect(names(filterSkillRows(rows, "all", "  验收时才用  "))).toEqual(["acceptance-skill"]);
    expect(names(filterSkillRows(rows, "all", "another assistant"))).toEqual(["orca-fake"]);
    expect(names(filterSkillRows(rows, "all", "jinn"))).toEqual(["jinn-browser", "jinn-memory"]);
  });

  it("只出现在路径或来源里的词搜不到", () => {
    expect(filterSkillRows(rows, "all", "jinn-acceptance")).toEqual([]);
    expect(filterSkillRows(rows, "all", "repo/packages")).toEqual([]);
  });

  it("来源和搜索一起收窄", () => {
    expect(names(filterSkillRows(rows, "personal", "验收"))).toEqual(["acceptance-skill"]);
    expect(filterSkillRows(rows, "personal", "jinn")).toEqual([]);
    expect(names(filterSkillRows(rows, "extension", "jinn"))).toEqual(["jinn-browser", "jinn-memory"]);
  });

  it("筛选不改清单本身", () => {
    const before = rows.length;
    filterSkillRows(rows, "personal", "");
    expect(rows).toHaveLength(before);
    expect(countSkillRows(rows).all).toBe(before);
  });
});

describe("选中的筛选没了技能时", () => {
  const none = { all: 0, extension: 0, personal: 0, external: 0, global: 0 };

  it("「其他工具」只在还有这类技能时提供：它们被关掉后，筛选回到全部", () => {
    expect(resolveSkillFilter("global", { ...none, global: 1 })).toBe("global");
    expect(resolveSkillFilter("global", { ...none, personal: 3 })).toBe("all");
  });

  it("其余筛选始终提供，为空也保留选中", () => {
    expect(resolveSkillFilter("extension", none)).toBe("extension");
    expect(resolveSkillFilter("personal", none)).toBe("personal");
    expect(resolveSkillFilter("all", none)).toBe("all");
  });
});

describe("设置里的技能页：读取中 / 读取失败 / 一个都没有 / 有技能", () => {
  it("读取中：只说正在读取——没有错误横幅，也不把还没读到的列表说成空的", () => {
    const markup = page({ loading: true, loaded: false });
    expect(textOf(markup)).toContain("正在读取技能列表…");
    expect(alertsIn(markup)).toBe(0);
    expect(markup).not.toContain("暂无已加载技能");
    expect(markup).not.toContain('data-resource-ref="skill:');
  });

  it("第一次就读取失败：说清发生了什么、怎么办、什么没丢，并给出重试；不说列表是空的", () => {
    const markup = page({ loading: false, loaded: false, error: "Error invoking remote method" });
    const text = textOf(markup);
    expect(alertsIn(markup)).toBe(1);
    expect(text).toContain("没能读取技能列表。");
    expect(text).toContain("点击「重试」重新读取。");
    expect(text).toContain("技能文件都在原位，没有改动。");
    expect(text).toContain("重试");
    expect(text).not.toContain("暂无已加载技能");
    // Why it failed is the app's own wording, not the page's: an internal message stays off the screen.
    expect(text).not.toContain("Error invoking remote method");
  });

  it("点了重试、重试还在路上：显示正在读取，而不是继续摆着那条错误", () => {
    const markup = page({ loading: true, loaded: false, error: "…" });
    expect(textOf(markup)).toContain("正在读取技能列表…");
    expect(alertsIn(markup)).toBe(0);
  });

  it("读到过技能、之后一次读取失败：横幅说明下面是上一次读到的，技能原样留在列表里", () => {
    const markup = page({ loading: false, loaded: true, error: "…", skills: [personal, browserSkill] });
    const text = textOf(markup);
    expect(alertsIn(markup)).toBe(1);
    expect(text).toContain("刚才没能重新读取技能列表，下面显示的是上一次读到的技能。");
    expect(markup).toContain('data-resource-ref="skill:acceptance-skill"');
    expect(markup).toContain('data-resource-ref="skill:jinn-browser"');
    expect(text).not.toContain("正在读取技能列表");
  });

  it("读取成功、一个技能都没有：这是正常结果——空态和下一步，没有错误横幅", () => {
    const markup = page({ loading: false, loaded: true });
    const text = textOf(markup);
    expect(alertsIn(markup)).toBe(0);
    expect(text).toContain("暂无已加载技能");
    expect(text).toContain("新建技能");
    expect(markup).not.toContain('data-resource-ref="skill:');
  });

  it("同名技能被这一个挡住时，提示留在那一行里，并说清怎么办", () => {
    const markup = page({ loaded: true, skills: [{ ...personal, hides: ["/elsewhere/acceptance-skill/SKILL.md"] }] });
    const text = textOf(markup);
    const row = markup.indexOf('data-resource-ref="skill:acceptance-skill"');
    const notice = markup.indexOf("个同名技能不会生效");
    expect(notice).toBeGreaterThan(row);
    expect(notice).toBeLessThan(markup.indexOf("</button>", row));
    expect(text).toContain("把不用的那个改名或删掉即可");
    expect(text).toContain("/elsewhere/acceptance-skill/SKILL.md");
  });

  it("读取成功：筛选带着数量，每一行标明来源，其他工具的开关排在列表之后", () => {
    const markup = page({
      loading: false,
      loaded: true,
      skills: [personal, browserSkill, otherTool],
      globalSkills: { enabled: false, available: 1 },
    });
    const text = textOf(markup);
    expect(alertsIn(markup)).toBe(0);
    for (const label of ["全部（3 个）", "扩展提供（1 个）", "个人创建（1 个）", "其他工具（1 个）"]) {
      expect(markup).toContain(`aria-label="${label}"`);
    }
    expect(text).toContain("个人创建");
    expect(text).toContain("Browser");
    expect(text).toContain("其他工具的");
    // Under the rows, not above them.
    expect(markup.indexOf('data-resource-ref="skill:orca-fake"')).toBeLessThan(markup.indexOf("把其他工具的技能也提供给"));
  });
});
