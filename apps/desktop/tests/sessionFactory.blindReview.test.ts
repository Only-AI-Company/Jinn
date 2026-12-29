import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { resolveSessionIsolation } from "../src/main/pi/sessionFactory";
import { isInteractiveTurn } from "../src/main/pi/interactiveTurn";
import { readProjectContext } from "../src/main/pi/projectContext";
import { retireSession } from "../src/main/pi/sessionRetire";
import { bootLiveHost, type LiveHostRig } from "./helpers/liveHost";
import { fixtureGit } from "./helpers/gitEnv";

/**
 * S1 两层诚实隔离：`isolationMode: "blind_review"` 六项硬隔离（spec §3.4）——
 * ① 临时独立 JSONL（piSessionAdapter 落）；② workerReadGrants = []；③ allowMcp = false；
 * ④ readOnlyWorkspace = true；⑤ 不加载全局第三方 Skill；⑥ 不注入 git log / 历史线程上下文
 * 与浏览器身份资源。隔离是宿主强制，调用方传什么都压不住。
 */

const tempDirs: string[] = [];
afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});
function tempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

it("keeps fixture git operations independent of inherited GIT_DIR", () => {
  const root = tempDir("jinn-fixture-git-");
  const previous = process.env.GIT_DIR;
  process.env.GIT_DIR = join(root, "other.git");
  try {
    fixtureGit(root, ["init", "-q"]);
    expect(existsSync(join(root, ".git"))).toBe(true);
    expect(existsSync(join(root, "other.git"))).toBe(false);
  } finally {
    if (previous === undefined) delete process.env.GIT_DIR;
    else process.env.GIT_DIR = previous;
  }
});

describe("resolveSessionIsolation（纯函数：隔离判定只此一处）", () => {
  it("blind_review 压过一切调用方输入：MCP 关、只读开、grants 全关、全局技能关", () => {
    const resolved = resolveSessionIsolation({
      role: "worker",
      interactive: false,
      isolationMode: "blind_review",
      allowMcp: true,
      readOnlyWorkspace: false,
      workerReadGrantsSetting: ["knowledge", "assets"],
      piSettings: { includeGlobalSkills: true },
    });
    expect(resolved.blindReview).toBe(true);
    expect(resolved.allowMcp).toBe(false);
    expect(resolved.readOnlyWorkspace).toBe(true);
    expect(resolved.workerReadGrants).toEqual([]);
    expect(resolved.includeGlobalSkills).toBe(false);
  });

  it("非盲审会话保持既有语义：worker 白名单、全局技能按设置", () => {
    const worker = resolveSessionIsolation({
      role: "worker",
      interactive: false,
      allowMcp: true,
      readOnlyWorkspace: false,
      workerReadGrantsSetting: undefined,
      piSettings: { includeGlobalSkills: true },
    });
    expect(worker.blindReview).toBe(false);
    expect(worker.allowMcp).toBe(true);
    expect(worker.readOnlyWorkspace).toBe(false);
    // 缺省全开（既有 D2 语义）。
    expect(worker.workerReadGrants?.length).toBeGreaterThan(0);
    expect(worker.includeGlobalSkills).toBe(true);

    const boss = resolveSessionIsolation({ role: "boss", interactive: true, allowMcp: false, readOnlyWorkspace: false, workerReadGrantsSetting: undefined, piSettings: {} });
    expect(boss.workerReadGrants).toBeNull();
    expect(boss.allowMcp).toBe(false);
  });
});

describe("isolationMode: blind_review 的真实会话", () => {
  it("只读 + 无 MCP + grants 全关 + 记忆上下文不可读", async () => {
    let rig: LiveHostRig | null = await bootLiveHost();
    try {
      const current = rig;
      const workspace = tempDir("jinn-s1-blind-ws-");
      mkdirSync(workspace, { recursive: true });
      current.configStore.upsertPartner(
        { id: "blind-reviewer", name: "盲审员", role: "worker", runtime: "pi-session", description: "盲审隔离测试用只读伙伴", readOnlyWorkspace: true, enabled: true, model: current.model },
        "# 盲审员",
      );
      const session = await current.sessionHost.sessionFactory.create({
        role: "worker",
        partnerId: "blind-reviewer",
        threadId: "thr-blind",
        cwd: workspace,
        workspaces: [workspace],
        model: current.model,
        sessionManager: SessionManager.create(workspace, current.paths.sessionsDir),
        // 调用方故意传反：隔离必须压过它。
        allowMcp: true,
        readOnlyWorkspace: false,
        isolationMode: "blind_review",
      });
      const toolNames = session.state.tools.map((tool) => tool.name);
      // ④ 只读：没有 write/edit。
      expect(toolNames).not.toContain("write");
      expect(toolNames).not.toContain("edit");
      // ③ MCP 关：没有任何 mcp__/资源工具。
      expect(toolNames.some((name) => name.startsWith("mcp__"))).toBe(false);
      // ② grants 全关 + 记忆上下文不可读。
      expect(current.sessionHost.sessionCanUseOwnerTool(session.sessionId, "memory_read")).toBe(false);
      expect(current.sessionHost.sessionCanUseOwnerTool(session.sessionId, "memory_search")).toBe(false);
      expect(current.sessionHost.sessionCanReadPromptContext(session.sessionId)).toBe(false);
      await retireSession(session);
    } finally {
      if (rig) {
        await rig.close();
        rig = null;
      }
    }
  });

  it("blind_review 不注入 git 状态（含 git log），普通会话注入", async () => {
    const root = tempDir("jinn-s1-blind-git-");
    const repo = join(root, "repo");
    mkdirSync(repo, { recursive: true });
    writeFileSync(join(repo, "README.md"), "# 仓库\n");
    fixtureGit(repo, ["init", "-q"]);
    fixtureGit(repo, ["add", "."]);
    fixtureGit(repo, ["-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "-c", "commit.gpgsign=false", "commit", "-q", "-m", "init"]);
    const home = tempDir("jinn-s1-blind-home-");
    const paths = { homeDir: home, workspacesFile: join(home, "workspaces.json") };
    const base = {
      threadId: "thr-git",
      role: "worker" as const,
      interactive: false,
      scratch: false,
      cwd: repo,
      workspaces: [repo],
      paths,
    };
    const normal = await readProjectContext({ ...base, isolationMode: undefined });
    expect(normal?.git.available).toBe(true);
    // ⑥ 盲审：git 状态（含 log）不进入上下文。
    const blind = await readProjectContext({ ...base, isolationMode: "blind_review" });
    expect(blind?.git.available ?? false).toBe(false);
  });
});

it("forces blind review and arbitration out of interactive permissions", () => {
  const isolation = resolveSessionIsolation({
    role: "boss", interactive: true, isolationMode: "blind_review",
    allowMcp: true, readOnlyWorkspace: false, piSettings: { includeGlobalSkills: true },
  });
  expect(isolation.interactive).toBe(false);
  expect(isolation.allowMcp).toBe(false);
  expect(isolation.readOnlyWorkspace).toBe(true);
  expect(isolation.workerReadGrants).toEqual([]);
  expect(isInteractiveTurn({ systemKind: "workflow_arbitration" }, "user")).toBe(false);
});
