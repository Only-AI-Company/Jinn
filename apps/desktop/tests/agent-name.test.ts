import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { mainAgentName, withAgentName } from "@shared/agentName";
import type { PartnerConfig } from "@shared/domain";
import { buildBossSystemPrompt, buildWorkerSystemPrompt } from "../src/main/pi/bossPrompt";
import {
  DEFAULT_BOSS_PROMPT,
  LEGACY_DEFAULT_BOSS_PROMPT,
  LEGACY_TOKENIZED_DEFAULT_BOSS_PROMPT,
} from "../src/main/storage/configDefaults";
import { ConfigStore } from "../src/main/storage/configStore";
import { resolveJinnPaths } from "../src/main/storage/paths";

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

/** A name a person could have chosen; the test never assumes any particular one. */
const CHOSEN = "Nova";

function configStore(): ConfigStore {
  const home = mkdtempSync(join(tmpdir(), "jinn-agent-name-"));
  dirs.push(home);
  const store = new ConfigStore(resolveJinnPaths({ homeDir: home, userDataDir: join(home, "data") }));
  store.ensureInitialized();
  return store;
}

const partner = (name: string, role: PartnerConfig["role"]): PartnerConfig => ({
  id: role === "boss" ? "boss" : "worker",
  name,
  role,
  runtime: "pi-session",
  description: "",
  model: null,
  promptFile: "partners/boss.md",
  allowedTools: null,
  defaultSkills: [],
  defaultCwd: null,
  enabled: true,
});

describe("the main agent's name is the person's choice, not a role word", () => {
  it("fills {{agent}} with the configured name and falls back to the role only when there is none", () => {
    expect(mainAgentName([partner(CHOSEN, "boss"), partner("Worker", "worker")])).toBe(CHOSEN);
    expect(mainAgentName([partner("Worker", "worker")])).toBe("主 Agent");
    expect(withAgentName("交给 {{agent}} 处理；{{agent}} 会接着做。", CHOSEN)).toBe(
      `交给 ${CHOSEN} 处理；${CHOSEN} 会接着做。`,
    );
  });

  it("resolves {{agent}} in the boss's own prompt with the boss's name", () => {
    const store = configStore();
    store.upsertPartner({ id: "boss", name: CHOSEN }, "# {{agent}} 的工作准则\n\n你是 {{agent}}。");
    const prompt = buildBossSystemPrompt(store, "boss", null);
    expect(prompt).toContain(`# ${CHOSEN} 的工作准则`);
    expect(prompt).toContain(`你是 ${CHOSEN}。`);
    expect(prompt).not.toContain("{{agent}}");
  });

  it("gives a worker the main agent's name, not the worker's own or a role word", () => {
    const store = configStore();
    store.upsertPartner({ id: "boss", name: CHOSEN });
    const prompt = buildWorkerSystemPrompt(store, "claude-dev", tmpdir());
    expect(prompt).toContain(`专注完成 ${CHOSEN} 委派的代码修改`);
    expect(prompt).not.toContain("{{agent}}");
    expect(prompt).not.toContain("老板");
  });

  it("keeps the main persona independent of dynamically created workers, including an id of jinn", () => {
    const store = configStore();
    const { partnersDir } = store.getPaths();
    expect(store.getPartner("boss")?.promptFile).toBe("partners/jinn.md");
    expect(existsSync(join(partnersDir, "boss.md"))).toBe(false);
    const file = join(partnersDir, "jinn.md");
    const initial = readFileSync(file, "utf8");
    const worker = store.upsertPartner({ id: "jinn", role: "worker", runtime: "pi-session", name: "Reviewer", description: "Review" }, "# Review");
    expect(store.readPartnerPrompt(worker)).toBe("# Review");
    expect(readFileSync(file, "utf8")).toBe(initial);
    store.deletePartner(worker.id);
    expect(readFileSync(file, "utf8")).toBe(initial);
  });

  it("honors a legacy main prompt and leaves the existing worker's jinn.md untouched", () => {
    const store = configStore();
    const { partnersDir, partnersFile } = store.getPaths();
    const legacy = store.listPartners().map(row => row.id === "boss" ? { ...row, promptFile: "partners/boss.md" } : row);
    writeFileSync(partnersFile, JSON.stringify([...legacy, { ...partner("Reviewer", "worker"), id: "jinn", promptFile: "partners/jinn.md" }]));
    writeFileSync(join(partnersDir, "boss.md"), "# Personal rules");
    writeFileSync(join(partnersDir, "jinn.md"), "# Worker rules");
    store.ensureInitialized();
    expect(buildBossSystemPrompt(store, "boss", null)).toContain("# Personal rules");
    expect(store.readPartnerPrompt(store.getPartner("jinn")!)).toBe("# Worker rules");
  });

  it("moves untouched old default prompts (pre-token and older tokenized) to the current wording, and leaves an edited one alone", () => {
    const store = configStore();
    const file = join(store.getPaths().partnersDir, "jinn.md");
    writeFileSync(file, LEGACY_DEFAULT_BOSS_PROMPT);
    store.ensureInitialized();
    expect(readFileSync(file, "utf8")).toBe(DEFAULT_BOSS_PROMPT);

    writeFileSync(file, LEGACY_TOKENIZED_DEFAULT_BOSS_PROMPT);
    store.ensureInitialized();
    expect(readFileSync(file, "utf8")).toBe(DEFAULT_BOSS_PROMPT);

    writeFileSync(file, "# 我自己的准则\n\n说话简短。\n");
    store.ensureInitialized();
    expect(readFileSync(file, "utf8")).toBe("# 我自己的准则\n\n说话简短。\n");
  });
});
