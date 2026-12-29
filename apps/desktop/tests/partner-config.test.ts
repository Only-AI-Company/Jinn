import { testScopeResolver } from "./helpers/testScope";
import { existsSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { ExtensionAPI, ToolDefinition } from "@earendil-works/pi-coding-agent";
import partnersExtension from "../../../packages/pi-ext-partners/src/index";
import { setJinnHostBridge, type JinnHostBridge } from "../src/shared/hostBridge";
import type { PartnerConfig } from "../src/shared/domain";
import { ConfigStore } from "../src/main/storage/configStore";
import { drainStartupWarnings } from "../src/main/storage/atomicJsonStore";
import { resolveJinnPaths } from "../src/main/storage/paths";
import { mergePartner } from "../src/main/storage/partnerConfig";

/**
 * `partner_manage` is the model's way of changing the team. What it may write is decided here: an id
 * that is safe as a file name, changes that keep everything they do not name, and a prompt that can
 * only be written where the partners live.
 */

const tempDirs: string[] = [];

afterEach(() => {
  setJinnHostBridge(null);
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

function tempHome(): { home: string; store: ConfigStore } {
  const home = mkdtempSync(join(tmpdir(), "jinn-partners-"));
  tempDirs.push(home);
  const paths = resolveJinnPaths({ homeDir: home, userDataDir: join(home, "data") });
  const store = new ConfigStore(paths);
  store.ensureInitialized();
  return { home, store };
}

const NEW = {
  id: "researcher",
  name: "研究员",
  role: "worker" as const,
  runtime: "pi-session" as const,
  description: "查资料",
};

function seedConfigured(store: ConfigStore): PartnerConfig {
  const created = store.upsertPartner(
    {
      ...NEW,
      model: { provider: "prov", modelId: "m1" },
      allowedTools: ["read"],
      defaultSkills: ["research"],
      defaultCwd: "/tmp/work",
    },
    "# 原提示词",
  );
  return created;
}

describe("Writing a partner", () => {
  it("creating fills in what was not said, and puts the prompt beside the list", () => {
    const { home, store } = tempHome();
    const saved = store.upsertPartner(NEW, "# 准则");
    expect(saved).toMatchObject({
      ...NEW,
      model: null,
      allowedTools: null,
      defaultSkills: [],
      defaultCwd: null,
      promptFile: "partners/researcher.md",
      enabled: true,
    });
    expect(readFileSync(join(home, "partners", "researcher.md"), "utf8")).toBe("# 准则");
  });

  it("creating without what it takes to recognize the partner changes nothing", () => {
    const { home, store } = tempHome();
    const partnersBefore = readFileSync(join(home, "partners.json"), "utf8");
    expect(() => store.upsertPartner({ ...NEW, description: undefined })).toThrow(/新建伙伴必须写明/);
    expect(() => store.upsertPartner({ ...NEW, role: "boss" })).toThrow(/只能有一个主 Agent/);
    expect(readFileSync(join(home, "partners.json"), "utf8")).toBe(partnersBefore);
  });

  it("refuses an id that is not a safe file name, before anything is written", () => {
    const { home, store } = tempHome();
    writeFileSync(join(home, "config.json"), '{"untouched":true}');
    const unsafe = ["../../config", "../config", "..", "a/b", "a.b", "A", "a b", "-abc", "研究员", "x".repeat(50)];
    for (const id of unsafe) {
      expect(() => store.upsertPartner({ ...NEW, id }, "# x"), id).toThrow(/不合规/);
    }
    expect(store.listPartners().map((partner) => partner.id)).toEqual(["boss", "claude-dev"]);
    expect(readFileSync(join(home, "config.json"), "utf8")).toBe('{"untouched":true}');
    for (const id of ["a", "specialist_01", "x".repeat(49)]) {
      expect(store.upsertPartner({ ...NEW, id }).id).toBe(id);
    }
  });

  it("changing keeps every field the change did not name, including the prompt", () => {
    const { store } = tempHome();
    seedConfigured(store);
    const changed = store.upsertPartner({ id: NEW.id, description: "改成做访谈" }, undefined);
    expect(changed).toMatchObject({
      name: NEW.name,
      description: "改成做访谈",
      model: { provider: "prov", modelId: "m1" },
      allowedTools: ["read"],
      defaultSkills: ["research"],
      defaultCwd: "/tmp/work",
      enabled: true,
    });
    expect(store.readPartnerPrompt(changed)).toBe("# 原提示词");
  });

  it("a field set to null is cleared; the prompt file is never taken from the caller", () => {
    const { home, store } = tempHome();
    // `~/.jinn/config.json` is the app's own configuration: where a redirect through `promptFile` would land.
    const appConfigBefore = readFileSync(join(home, "config.json"), "utf8");
    seedConfigured(store);
    const cleared = store.upsertPartner({ id: NEW.id, model: null, defaultCwd: null, promptFile: "config.json" }, "# 新提示词");
    expect(cleared).toMatchObject({ model: null, defaultCwd: null, promptFile: "partners/researcher.md" });
    expect(readFileSync(join(home, "config.json"), "utf8")).toBe(appConfigBefore);
    expect(store.readPartnerPrompt(cleared)).toBe("# 新提示词");
  });

  it("the boss keeps its role and stays on", () => {
    const { store } = tempHome();
    expect(() => store.upsertPartner({ id: "boss", role: "worker" })).toThrow(/不能改/);
    expect(() => store.upsertPartner({ id: "boss", enabled: false })).toThrow(/主 Agent 不能停用/);
    expect(store.upsertPartner({ id: "boss", description: "改一句说明" }).description).toBe("改一句说明");
  });

  it("no partner changes role after it is created: not a worker into a second boss, not by the tool either", () => {
    const { store } = tempHome();
    store.upsertPartner({ id: "writer", name: "写手", role: "worker", runtime: "pi-session", description: "写" });
    expect(() => store.upsertPartner({ id: "writer", role: "boss" })).toThrow(/不能改/);
    expect(() => mergePartner(store.getPartner("writer"), { id: "writer", role: "boss" })).toThrow(/角色在创建时/);
    expect(store.getPartner("writer")?.role).toBe("worker");
    expect(store.listPartners().filter((partner) => partner.role === "boss")).toHaveLength(1);
  });

  it("a partners file that parses but is not a list is reported and comes back as the boss alone", () => {
    const home = mkdtempSync(join(tmpdir(), "jinn-partners-shape-"));
    tempDirs.push(home);
    const paths = resolveJinnPaths({ homeDir: home, userDataDir: join(home, "data") });
    const store = new ConfigStore(paths);
    writeFileSync(paths.partnersFile, "{}");
    drainStartupWarnings();

    const partners = store.listPartners();
    expect(partners.map((partner) => partner.id)).toEqual(["boss"]);
    expect(drainStartupWarnings().map((warning) => warning.path)).toContain(paths.partnersFile);
    // The original bytes are still there to look at: nothing has written over them.
    expect(readFileSync(paths.partnersFile, "utf8")).toBe("{}");
  });
});

describe("The ACP session mode at the write gate", () => {
  it("a mode is trimmed, an empty one is cleared, and a non-string or control-bearing one is refused", () => {
    const { store } = tempHome();
    const saved = store.upsertPartner({ ...NEW, acpMode: "  yolo  " }, "# 准则");
    expect(saved.acpMode).toBe("yolo");
    const cleared = store.upsertPartner({ id: NEW.id, acpMode: "" });
    expect(cleared.acpMode).toBeNull();
    const nulled = store.upsertPartner({ id: NEW.id, acpMode: null });
    expect(nulled.acpMode).toBeNull();
    expect(() => store.upsertPartner({ id: NEW.id, acpMode: 42 as unknown as string })).toThrow(/会话模式/);
    expect(() => store.upsertPartner({ id: NEW.id, acpMode: "yolo\nreset" })).toThrow(/会话模式/);
    expect(store.getPartner(NEW.id)?.acpMode).toBeNull();
  });
});

describe("Validating configuration at every write gate", () => {
  it("accepts a null avatar and valid worker grants, while refusing malformed model data", () => {
    const { store } = tempHome();
    const saved = store.upsertPartner({ ...NEW, avatar: null, workerReadGrants: ["knowledge", "assets"] });
    expect(saved).toMatchObject({ avatar: null, workerReadGrants: ["knowledge", "assets"] });
    expect(() => store.upsertPartner({ id: NEW.id, model: { provider: "p" } as unknown as PartnerConfig["model"] })).toThrow();
    expect(store.getPartner(NEW.id)?.model).toBeNull();
    expect(store.upsertPartner({ id: NEW.id, description: "第一行\n第二行" }).description).toBe("第一行\n第二行");
  });

  it("does not block an unrelated update because an old field is malformed", () => {
    const { home, store } = tempHome();
    const original = store.getPartner("claude-dev")!;
    writeFileSync(join(home, "partners.json"), JSON.stringify([{ ...original, model: { provider: "old-invalid" } }, ...store.listPartners().filter((partner) => partner.id !== original.id)]));
    expect(store.upsertPartner({ id: original.id, description: "更新职责" }).description).toBe("更新职责");
  });

  it("recovers an interrupted config and persona write under the partners lock", () => {
    const { home, store } = tempHome();
    seedConfigured(store);
    const previousPartners = readFileSync(join(home, "partners.json"), "utf8");
    writeFileSync(join(home, "partners", "researcher.md"), "interrupted persona");
    writeFileSync(join(home, "partners.json"), "[]");
    writeFileSync(`${join(home, "partners.json")}.upsert-recovery.json`, JSON.stringify({
      previousPartners,
      promptFile: "partners/researcher.md",
      promptExisted: true,
      previousPrompt: "# 原提示词",
    }));
    store.ensureInitialized();
    expect(store.getPartner(NEW.id)?.description).toBe(NEW.description);
    expect(store.readPartnerPrompt(store.getPartner(NEW.id)!)).toBe("# 原提示词");
  });

  it("refuses unsafe sign-in paths and malformed command arguments before writing", () => {
    const { home, store } = tempHome();
    seedConfigured(store);
    const before = readFileSync(join(home, "partners.json"), "utf8");
    for (const path of ["/", "/tmp/token", "../.jinn/config.json", ".jinn", "nested/../.codex/auth.json", "C:\\Users\\secret"]) {
      expect(() => store.upsertPartner({ id: NEW.id, acpSignInPaths: [path] }), path).toThrow(/相对路径/);
    }
    expect(() => store.upsertPartner({ id: NEW.id, acpArgs: ["ok", 42] as unknown as readonly string[] })).toThrow(/字符串数组/);
    expect(readFileSync(join(home, "partners.json"), "utf8")).toBe(before);
  });

  it("validates allowMcp and clears prior login grants when a sparse runtime or command patch changes source", () => {
    const { store } = tempHome();
    store.upsertPartner({
      ...NEW,
      runtime: "acp",
      acpCommand: "agent-one",
      acpSignInPaths: [".agent-one/auth.json"],
      cliPresetId: "old-preset",
      allowMcp: true,
    });
    expect(() => store.upsertPartner({ id: NEW.id, allowMcp: "false" as unknown as boolean })).toThrow(/MCP 工具授权/);
    const changed = store.upsertPartner({ id: NEW.id, runtime: "custom-runtime" });
    expect(changed).toMatchObject({ acpSignInPaths: [], cliPresetId: null, allowMcp: true });
    const commandChanged = store.upsertPartner({ id: NEW.id, acpCommand: "agent-two" });
    expect(commandChanged).toMatchObject({ acpSignInPaths: [], cliPresetId: null });
  });
});

describe("Where a partner's prompt may be", () => {
  /** A partner already in the list with a prompt file stored under that name. */
  function storeWithLegacyPrompt(home: string, promptFile: string): ConfigStore {
    const store = new ConfigStore(resolveJinnPaths({ homeDir: home, userDataDir: join(home, "data") }));
    store.ensureInitialized();
    const partners = [...store.listPartners(), { ...NEW, id: "legacy", promptFile, model: null, allowedTools: null, defaultSkills: [], defaultCwd: null, enabled: true }];
    writeFileSync(join(home, "partners.json"), JSON.stringify(partners));
    return store;
  }

  it("reads a legacy bare filename from the canonical partners folder, not from home", () => {
    const { home } = tempHome();
    writeFileSync(join(home, "boss.md"), "must not read home root");
    writeFileSync(join(home, "partners", "legacy.md"), "# saved persona");
    const store = storeWithLegacyPrompt(home, "legacy.md");
    expect(store.readPartnerPrompt(store.getPartner("legacy")!)).toBe("# saved persona");
    store.upsertPartner({ id: "legacy" }, "# corrected persona");
    expect(readFileSync(join(home, "partners", "legacy.md"), "utf8")).toBe("# corrected persona");
    expect(readFileSync(join(home, "boss.md"), "utf8")).toBe("must not read home root");
  });

  it("only under ~/.jinn/partners: not up a directory", () => {
    const { home, store } = tempHome();
    writeFileSync(join(home, "config.json"), '{"untouched":true}');
    const legacy = storeWithLegacyPrompt(home, "partners/../config.json");
    expect(() => legacy.upsertPartner({ id: "legacy" }, "# x")).toThrow(/必须放在/);
    expect(readFileSync(join(home, "config.json"), "utf8")).toBe('{"untouched":true}');
  });

  it("only under ~/.jinn/partners: not out through a link, on writing or reading", () => {
    const { home, store } = tempHome();
    const outside = mkdtempSync(join(tmpdir(), "jinn-partners-outside-"));
    tempDirs.push(outside);
    writeFileSync(join(outside, "secret.md"), "outside");
    symlinkSync(outside, join(home, "partners", "linked-dir"), "dir");
    symlinkSync(join(outside, "secret.md"), join(home, "partners", "linked-file.md"), "file");

    const viaDir = storeWithLegacyPrompt(home, "partners/linked-dir/secret.md");
    expect(() => viaDir.upsertPartner({ id: "legacy" }, "# x")).toThrow(/必须放在/);
    expect(() => viaDir.readPartnerPrompt(viaDir.getPartner("legacy")!)).toThrow(/必须放在/);

    const viaFile = storeWithLegacyPrompt(home, "partners/linked-file.md");
    expect(() => viaFile.upsertPartner({ id: "legacy" }, "# x")).toThrow(/必须放在/);
    expect(() => viaFile.readPartnerPrompt(viaFile.getPartner("legacy")!)).toThrow(/必须放在/);
    expect(readFileSync(join(outside, "secret.md"), "utf8")).toBe("outside");
  });

  it("the partners directory itself may be a link to wherever the person keeps it", () => {
    const home = mkdtempSync(join(tmpdir(), "jinn-partners-home-"));
    tempDirs.push(home);
    const kept = mkdtempSync(join(tmpdir(), "jinn-partners-kept-"));
    tempDirs.push(kept);
    symlinkSync(kept, join(home, "partners"), "dir");
    const store = new ConfigStore(resolveJinnPaths({ homeDir: home, userDataDir: join(home, "data") }));
    store.ensureInitialized();
    const saved = store.upsertPartner(NEW, "# 准则");
    expect(existsSync(join(kept, "researcher.md"))).toBe(true);
    expect(store.readPartnerPrompt(saved)).toBe("# 准则");
  });
});

describe("partner_manage: the tool", () => {
  type Tool = ToolDefinition;
  const CALL_CONTEXT = { sessionManager: { getSessionId: () => "sess-test" } } as unknown as Parameters<Tool["execute"]>[4];

  function loadTool(store: ConfigStore): Tool {
    setJinnHostBridge({
      protocolVersion: 1,
      resolveThreadId: (id: string) => id,
      safety: { registerRiskClassifier: () => undefined },
      partners: {
        list: async () => store.listPartners(),
        upsertPartner: async (upsert: Parameters<ConfigStore["upsertPartner"]>[0], promptMarkdown?: string) =>
          store.upsertPartner(upsert, promptMarkdown),
      },
    } as unknown as JinnHostBridge, testScopeResolver);
    const tools = new Map<string, Tool>();
    partnersExtension({ on: () => undefined, registerTool: (tool: Tool) => void tools.set(tool.name, tool) } as unknown as ExtensionAPI);
    return tools.get("partner_manage")!;
  }

  const run = (tool: Tool, params: Record<string, unknown>): Promise<string> =>
    tool.execute("call-1", params, new AbortController().signal, undefined, CALL_CONTEXT).then((result) =>
      result.content
        .filter((part): part is { type: "text"; text: string } => part.type === "text")
        .map((part) => part.text)
        .join("\n"),
    );

  it("names only what it was asked to change, so the person's configuration survives", async () => {
    const { store } = tempHome();
    seedConfigured(store);
    const tool = loadTool(store);

    const changed = JSON.parse(await run(tool, { id: NEW.id, description: "改成做访谈" })) as PartnerConfig;
    expect(changed).toMatchObject({
      description: "改成做访谈",
      name: NEW.name,
      model: { provider: "prov", modelId: "m1" },
      allowedTools: ["read"],
      defaultCwd: "/tmp/work",
      enabled: true,
    });
    expect(store.readPartnerPrompt(changed)).toBe("# 原提示词");

    const cleared = JSON.parse(await run(tool, { id: NEW.id, provider: null, modelId: null })) as PartnerConfig;
    expect(cleared.model).toBeNull();

    // Existing partner prompt update includes the prompt submission notice; creating new partners via tool is refused.
    const promptUpdatedText = await run(tool, { id: NEW.id, description: "深挖需求", promptMarkdown: "# 更新后准则" });
    expect(promptUpdatedText).toContain("人设改动已提交");
    const promptUpdated = JSON.parse(promptUpdatedText.slice(0, promptUpdatedText.indexOf("\n人设改动"))) as PartnerConfig;
    expect(promptUpdated).toMatchObject({ id: NEW.id, promptFile: `partners/${NEW.id}.md`, enabled: true, model: null });
    expect(store.readPartnerPrompt(promptUpdated)).toBe("# 更新后准则");
    await expect(run(tool, { id: "writer", name: "写手", role: "worker", description: "写稿" })).rejects.toThrow(/伙伴页面/);
  });

  it("is refused for an id that would leave the partners directory, or half a model", async () => {
    const { store } = tempHome();
    const tool = loadTool(store);
    await expect(run(tool, { id: "../../config", name: "x", role: "worker", runtime: "pi-session", description: "x" })).rejects.toThrow(/不合规/);
    await expect(run(tool, { id: "boss", provider: "prov" })).rejects.toThrow(/同时给出/);
    expect(store.listPartners().map((partner) => partner.id)).toEqual(["boss", "claude-dev"]);
  });
});
