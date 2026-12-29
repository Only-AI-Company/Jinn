import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ServerResponse } from "node:http";
import { afterEach, describe, expect, it } from "vitest";
import { sseFinish, sseStart, sseText, sseToolCalls, systemText, toolNamesOf, toolResultTexts } from "./helpers/fakeModel";
import { bootLiveHost, type LiveHostRig } from "./helpers/liveHost";

/**
 * The model's world, read from the request the engine really sends: the system prompt, the skills, the tools.
 *
 * Each part has one owner. The prompt as a whole is the host's — the persona first — and a package adds a
 * section of its own. A skill is offered because it is Jinn's or because the person said so, never because
 * Pi happened to find it in another tool's directory. The shell is bash because the tool is named bash.
 */

const tempDirs: string[] = [];
function tempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function answerWithTools(calls: readonly (readonly [id: string, name: string, args: Record<string, unknown>])[]): void {
  let asked = 0;
  rig!.onRespond(({ res }) => {
    asked += 1;
    sseStart(res);
    if (asked === 1) sseToolCalls(res, calls);
    else sseText(res, "好。");
    sseFinish(res, asked === 1 ? "tool_calls" : "stop");
  });
}

let rig: LiveHostRig | null = null;
let realHome: string | undefined;

afterEach(async () => {
  if (rig) {
    await rig.close();
    rig = null;
  }
  if (realHome !== undefined) process.env.HOME = realHome;
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

/** Boots the real stack under a home that holds one skill of another tool, so the rule is seen working. */
async function bootWithForeignSkill(): Promise<{ rig: LiveHostRig; workspace: string }> {
  const fakeHome = tempDir("jinn-model-world-home-");
  mkdirSync(join(fakeHome, ".agents", "skills", "orca-fake"), { recursive: true });
  writeFileSync(
    join(fakeHome, ".agents", "skills", "orca-fake", "SKILL.md"),
    "---\nname: orca-fake\ndescription: A skill that belongs to another tool on this machine.\n---\nbody\n",
  );
  realHome = process.env.HOME;
  process.env.HOME = fakeHome;
  rig = await bootLiveHost();
  return { rig, workspace: tempDir("jinn-model-world-ws-") };
}

describe("The model's world, from the request the engine really sends", () => {
  it("is the host's prompt with the persona first; Pi's coding-assistant prompt, its docs and its Windows shell are not in it", async () => {
    const { workspace } = await bootWithForeignSkill();
    const host = rig!;
    answerWithTools([]);
    const thread = await host.sessionHost.createThread({ title: "第一眼", workspacePath: workspace });
    await host.sessionHost.sendMessage({ threadId: thread.id, text: "你好", model: host.model });

    const prompt = systemText(host.requests[0]!);
    expect(prompt.startsWith("# Jinn 的工作准则")).toBe(true);
    for (const foreign of ["coding assistant running inside pi", "PowerShell", "node_modules", "Read only when the user asks"]) {
      expect(prompt).not.toContain(foreign);
    }
    // Sections, in the order the engine places them: what the host wrote, then what Pi adds around it.
    const order = ["<skills>", "<cwd>"].map((tag) => prompt.indexOf(tag));
    expect(order.every((index) => index > 0)).toBe(true);
    expect([...order].sort((a, b) => a - b)).toEqual(order);
    // The host's own sections come after Pi's: the working directory, then how work is organised.
    expect(prompt).toContain("<cwd>\n" + workspace + "\n</cwd>");
    expect(prompt.trimEnd().endsWith("</method>")).toBe(true);
    expect(prompt).toContain("<method>\n## 信息归属与工作方法");
    for (const skill of ["jinn-safety", "jinn-browser", "jinn-terminal", "jinn-partners", "jinn-inbox", "jinn-memory"]) {
      expect(prompt).toContain(`<name>${skill}</name>`);
    }
    for (const section of ["## 引用", "## 快捷选项", "三条红线"]) expect(prompt).toContain(section);
    // A memory file nobody has written in yet is the template it was created with: nothing to remember.
    expect(prompt).not.toContain("<memory>");
    expect(prompt).not.toContain("在对话里告诉老板");
    expect(prompt).toContain("本对话已绑定本地工作目录：`" + workspace + "`");

    const offered = toolNamesOf(host.requests[0]!);
    for (const name of ["read", "bash", "edit", "write"]) expect(offered).toContain(name);
    expect(offered).not.toContain("powershell");
  });

  it("offers a skill of another tool only when the person said so", async () => {
    const { rig: host, workspace } = await bootWithForeignSkill();
    const ask = async (): Promise<string> => {
      const thread = await host.sessionHost.createThread({ title: "技能", workspacePath: workspace });
      await host.sessionHost.sendMessage({ threadId: thread.id, text: "你好", model: host.model });
      return systemText(host.requests.at(-1)!);
    };
    host.onRespond(({ res }) => {
      sseStart(res);
      sseText(res, "好。");
      sseFinish(res, "stop");
    });

    expect(host.extensionManager.globalSkills()).toEqual({ enabled: false, available: 1 });
    expect(await ask()).not.toContain("orca-fake");
    expect(host.extensionManager.listSkills().map((skill) => skill.origin)).not.toContain("global");

    expect(await host.extensionManager.setGlobalSkills(true)).toEqual({ enabled: true, available: 1 });
    expect(await ask()).toContain("orca-fake");
    expect(host.extensionManager.listSkills().find((skill) => skill.name === "orca-fake")?.origin).toBe("global");

    await host.extensionManager.setGlobalSkills(false);
    expect(await ask()).not.toContain("orca-fake");
  });

  it("keeps a package's context in a section of its own, after what the host wrote", async () => {
    const { workspace } = await bootWithForeignSkill();
    const host = rig!;
    host.onRespond(({ res }) => {
      sseStart(res);
      sseText(res, "好。");
      sseFinish(res, "stop");
    });
    writeFileSync(host.configStore.getPaths().mainMemoryFile, "# 规则\n- 永远结论先行");
    const thread = await host.sessionHost.createThread({ title: "记忆", workspacePath: workspace });
    await host.sessionHost.sendMessage({ threadId: thread.id, text: "你好", model: host.model });
    const memory = /<memory>\n([\s\S]*?)\n<\/memory>/u.exec(systemText(host.requests[0]!))?.[1] ?? "";
    expect(memory).toBe("## 用户长期记忆 (~/.jinn/MEMORY.md)\n# 规则\n- 永远结论先行");
  });

  it("runs commands in bash, as the tool is named, with the person's own environment", async () => {
    const { workspace } = await bootWithForeignSkill();
    const host = rig!;
    // A glob that matches nothing is passed on by bash and is an error in zsh; this failed for the person.
    answerWithTools([["c1", "bash", { command: 'echo "shell=$0 bash=${BASH_VERSION:-none} zsh=${ZSH_VERSION:-none}"; grep --include=*.ts -r nothing .; echo "grep-exit=$?"; pwd' }]]);
    const thread = await host.sessionHost.createThread({ title: "跑命令", workspacePath: workspace });
    await host.sessionHost.sendMessage({ threadId: thread.id, text: "跑一下", model: host.model });

    const output = toolResultTexts(host.requests[1]!).join("\n");
    expect(output).toContain("shell=/bin/bash");
    expect(output).toMatch(/bash=\d/);
    expect(output).toContain("zsh=none");
    expect(output).not.toContain("no matches found");
    expect(output).toContain("grep-exit=1");
    expect(output).toContain(workspace);
  });
});
