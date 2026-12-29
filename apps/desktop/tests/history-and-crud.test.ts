import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createClient } from "@libsql/client";
import { afterEach, describe, expect, it } from "vitest";
import { loadChatHistoryFromSessionFile } from "../src/main/pi/sessionHistory";
import { authorizedWorkspaces } from "../src/main/pi/threadPaths";
import { ConfigStore } from "../src/main/storage/configStore";
import { openJinnDatabase } from "../src/main/storage/database";
import { resolveJinnPaths } from "../src/main/storage/paths";
import { JinnRepositories } from "../src/main/storage/repositories";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

describe("Multi-Step History Coalescing & Full Module Reverse-Flow CRUD", () => {
  it("coalesces multi-round Pi JSONL tool calls + final reply into ONE coherent assistant message per turn", () => {
    const dir = makeTempDir("jinn-history-coalesce-");
    const sessionFile = join(dir, "session.jsonl");
    const ts = "2026-12-04T03:00:00.000Z";

    const entries: Record<string, unknown>[] = [
      { type: "session", version: 3, id: "sess-1", timestamp: ts, cwd: dir },
      {
        type: "message",
        id: "u1",
        parentId: null,
        timestamp: ts,
        message: {
          role: "user",
          content: [
            { type: "text", text: "帮我在浏览器里筛选合适岗位并准备打招呼语" },
            { type: "image", data: "aGVsbG8=", mimeType: "image/png" },
          ],
        },
      },
      {
        type: "message",
        id: "a1",
        parentId: "u1",
        timestamp: ts,
        message: {
          role: "assistant",
          content: [
            { type: "toolCall", id: "tc-1", name: "browser_open", arguments: { profileId: "default", url: "https://example.com" } },
            { type: "toolCall", id: "tc-2", name: "browser_inspect", arguments: { profileId: "default" } },
          ],
        },
      },
      {
        type: "message",
        id: "r1",
        parentId: "a1",
        timestamp: ts,
        message: { role: "toolResult", toolCallId: "tc-1", isError: false, content: [{ type: "text", text: "opened" }] },
      },
      {
        type: "message",
        id: "r2",
        parentId: "r1",
        timestamp: ts,
        message: { role: "toolResult", toolCallId: "tc-2", isError: false, content: [{ type: "text", text: "snapshot ok" }] },
      },
      {
        type: "message",
        id: "a2",
        parentId: "r2",
        timestamp: ts,
        message: {
          role: "assistant",
          content: [
            { type: "thinking", thinking: "checking next listing" },
            { type: "toolCall", id: "tc-3", name: "bash", arguments: { command: "ls" } },
          ],
        },
      },
      {
        type: "message",
        id: "r3",
        parentId: "a2",
        timestamp: ts,
        message: { role: "toolResult", toolCallId: "tc-3", isError: true, content: [{ type: "text", text: "not bound" }] },
      },
      {
        type: "message",
        id: "a3",
        parentId: "r3",
        timestamp: ts,
        message: {
          role: "assistant",
          content: [{ type: "text", text: "已筛选出 3 个高匹配岗位，并为你准备好打招呼语。" }],
        },
      },
      {
        type: "message",
        id: "u2",
        parentId: "a3",
        timestamp: ts,
        message: { role: "user", content: [{ type: "text", text: "再简短一点" }] },
      },
      {
        type: "message",
        id: "a4",
        parentId: "u2",
        timestamp: ts,
        message: {
          role: "assistant",
          content: [{ type: "text", text: "好的，精简版打招呼语如下。" }],
        },
      },
    ];

    writeFileSync(sessionFile, `${entries.map((e) => JSON.stringify(e)).join("\n")}\n`, "utf8");

    const history = loadChatHistoryFromSessionFile(sessionFile, "老板");
    // Strictly 2 user turns + 2 coalesced assistant replies = 4 messages total (NOT 6 fragmented bubbles!)
    expect(history).toHaveLength(4);
    expect(history[0]?.role).toBe("user");
    expect(history[0]?.resources).toHaveLength(1);
    expect(history[0]?.resources?.[0]?.kind).toBe("image");
    expect(history[0]?.resources?.[0]?.mimeType).toBe("image/png");
    expect(history[0]?.resources?.[0]?.dataUrl).toMatch(/^data:image\/png;base64,/);
    expect(history[1]?.role).toBe("assistant");
    expect(history[1]?.authorName).toBe("老板");
    expect(history[1]?.text).toBe("已筛选出 3 个高匹配岗位，并为你准备好打招呼语。");
    expect(history[1]?.steps).toHaveLength(3);
    expect(history[1]?.steps?.map((s) => s.toolName)).toEqual(["browser_open", "browser_inspect", "bash"]);
    expect(history[1]?.steps?.[0]?.status).toBe("done");
    expect(history[1]?.steps?.[2]?.status).toBe("error");
    expect(history[1]?.steps?.[2]?.outputPreview).toContain("not bound");
    // A reloaded failure names its reason in the digest, exactly like a live one.
    expect(history[1]?.steps?.[2]?.summary).toMatch(/^bash 失败：.*not bound/);
    expect(history[2]?.role).toBe("user");
    expect(history[3]?.text).toBe("好的，精简版打招呼语如下。");
  });

  it("supports clean delete reverse-flows for goals (unlinking rhythms), rhythms, and inbox items", async () => {
    const dir = makeTempDir("jinn-crud-db-");
    const db = await openJinnDatabase(join(dir, "jinn-v2.sqlite"));
    const repos = new JinnRepositories(db.client);

    try {
      await repos.upsertGoal({
        id: "goal-1",
        title: "SEO 增长",
        objective: "提升自然流量",
        successCriteria: "月点击 10k",
        boundaries: "外发需审批",
        stage: "启动中",
        status: "active",
        workspacePath: null,
        threadId: "",
        assets: [],
      });
      await repos.upsertRhythm({
        id: "rhy-1",
        goalId: "goal-1",
        partnerId: "boss",
        title: "每日巡检",
        cronExpr: "0 9 * * *",
        prompt: "检查流量变化",
        enabled: true,
        lastRunAt: null,
        nextRunAt: null,
        consecutiveFailures: 0,
        lastError: null,
        dedupeKey: "rhy-1",
      });

      expect(await repos.deleteGoal("goal-1")).toBe(true);
      expect(await repos.listGoals()).toHaveLength(0);
      // Linked rhythm survives cleanly with goalId unlinked
      const remainingRhythm = await repos.getRhythm("rhy-1");
      expect(remainingRhythm?.goalId).toBeNull();

      expect(await repos.deleteRhythm("rhy-1")).toBe(true);
      expect(await repos.listRhythms()).toHaveLength(0);

      const ingested = await repos.ingestInboxItem({
        sourceExtensionId: "manual",
        externalId: null,
        title: "临时测试条目",
        parts: [{ kind: "text", text: "body" }],
      });
      expect(await repos.deleteInboxItem(ingested.item.id)).toBe(true);
      expect(await repos.listInbox()).toHaveLength(0);
    } finally {
      db.close();
    }
  });

  it("manages topic notes and sandboxes skill edit/delete strictly inside ~/.jinn/skills/", () => {
    const homeDir = makeTempDir("jinn-mem-home-");
    const userDataDir = makeTempDir("jinn-mem-ud-");
    const externalDir = makeTempDir("jinn-ext-skill-");
    const paths = resolveJinnPaths({ homeDir, userDataDir });
    const store = new ConfigStore(paths);
    store.ensureInitialized();

    // Topic notes CRUD
    store.writeTopicNote("seo-notes", "# SEO Notes\nFocus on intent.");
    const notes = store.listTopicNotes();
    expect(notes).toHaveLength(1);
    expect(notes[0]?.topic).toBe("seo-notes");
    expect(store.readTopicNote("seo-notes")).toContain("Focus on intent.");
    expect(store.deleteTopicNote("seo-notes")).toBe(true);
    expect(store.listTopicNotes()).toHaveLength(0);

    // User skill edit & delete allowed
    const savedSkillPath = store.saveSkill("my-workflow", "# Step 1");
    const readOwn = store.readSkillFile(savedSkillPath);
    expect(readOwn.editable).toBe(true);
    store.updateSkillFile(savedSkillPath, "# Step 1\n# Step 2");
    expect(store.readSkillFile(savedSkillPath).content).toContain("# Step 2");
    expect(store.deleteSkillFile(savedSkillPath)).toBe(true);

    // External / built-in skill is read-only and cannot be mutated or deleted
    const externalSkill = join(externalDir, "SKILL.md");
    writeFileSync(externalSkill, "---\nname: external\ndescription: readonly\n---\nBody\n", "utf8");
    // C05: an arbitrary `.../SKILL.md` path is not trusted; a caller must pass the discovered roots
    // it validated against, and even then the file stays read-only outside ~/.jinn/skills/.
    expect(() => store.readSkillFile(externalSkill)).toThrow();
    const readExt = store.readSkillFile(externalSkill, { allowedRoots: [externalDir] });
    expect(readExt.editable).toBe(false);
    expect(() => store.updateSkillFile(externalSkill, "hacked")).toThrow();
    expect(() => store.deleteSkillFile(externalSkill)).toThrow();
  });
});

describe("A conversation's directories", () => {
  const base = {
    partnerId: "boss",
    goalId: null,
    piSessionPath: "/tmp/s.jsonl",
    state: "idle" as const,
    pinned: false,
    updatedAt: "2026-12-10T00:00:00.000Z",
  };

  it("keeps every bound directory, makes the first the working one, and lets a single path replace the list", async () => {
    const db = await openJinnDatabase(":memory:");
    try {
      const repos = new JinnRepositories(db.client);
      await repos.upsertThread({ ...base, id: "thr-two", title: "两个目录", workspacePath: "/a", workspacePaths: ["/a", "/b"] });
      const two = await repos.getThread("thr-two");
      expect(two?.workspacePaths).toEqual(["/a", "/b"]);
      expect(two?.workspacePath).toBe("/a");

      // Adding a directory keeps the ones already bound, and the primary stays first.
      const grown = await repos.updateThread("thr-two", { workspacePaths: ["/a", "/b", "/c"] });
      expect(grown.workspacePaths).toEqual(["/a", "/b", "/c"]);
      expect(grown.workspacePath).toBe("/a");

      // Naming one directory replaces the list, as the old single-directory gesture did.
      const single = await repos.updateThread("thr-two", { workspacePath: "/z" });
      expect(single.workspacePaths).toEqual(["/z"]);
      expect(single.workspacePath).toBe("/z");
    } finally {
      db.close();
    }
  });

  it("reads a row written before the list existed as one directory", async () => {
    const db = await openJinnDatabase(":memory:");
    try {
      const repos = new JinnRepositories(db.client);
      await db.client.execute({
        sql: `INSERT INTO threads (id, title, partner_id, goal_id, workspace_path, pi_session_path, state, pinned, updated_at)
              VALUES ('thr-old', '旧对话', 'boss', NULL, '/old', '/tmp/old.jsonl', 'idle', 0, '2026-12-01T00:00:00.000Z')`,
      });
      const old = await repos.getThread("thr-old");
      expect(old?.workspacePath).toBe("/old");
      expect(old?.workspacePaths).toEqual(["/old"]);
    } finally {
      db.close();
    }
  });

  it("authorizes every bound directory that is still there, plus the goal's", async () => {
    const dirA = makeTempDir("jinn-ws-a-");
    const dirB = makeTempDir("jinn-ws-b-");
    const dirC = makeTempDir("jinn-ws-c-");
    const db = await openJinnDatabase(":memory:");
    try {
      const repos = new JinnRepositories(db.client);
      await repos.upsertGoal({
        id: "goal-1",
        title: "目标",
        objective: "",
        successCriteria: "",
        boundaries: "",
        stage: "",
        status: "active",
        workspacePath: dirC,
        threadId: "thr-many",
        assets: [],
      });
      await repos.upsertThread({ ...base, id: "thr-many", title: "多目录", goalId: "goal-1", workspacePath: dirA, workspacePaths: [dirA, dirB] });
      const thread = await repos.getThread("thr-many");
      expect(await authorizedWorkspaces(repos, thread!)).toEqual([dirA, dirB, dirC]);

      // A directory that is no longer there cannot be written to, so it is not authorized either.
      await repos.updateThread("thr-many", { workspacePaths: [dirA, join(dirA, "gone")] });
      expect(await authorizedWorkspaces(repos, (await repos.getThread("thr-many"))!)).toEqual([dirA, dirC]);
    } finally {
      db.close();
    }
  });

  it("adds the directory list to a database made before it, keeping the old single path", async () => {
    const dir = makeTempDir("jinn-thread-migration-");
    const file = join(dir, "jinn-v2.sqlite");
    const old = createClient({ url: `file:${file}` });
    await old.executeMultiple(`
      CREATE TABLE threads (
        id TEXT PRIMARY KEY,
        title TEXT NOT NULL,
        partner_id TEXT NOT NULL,
        goal_id TEXT,
        workspace_path TEXT,
        pi_session_path TEXT NOT NULL,
        state TEXT NOT NULL DEFAULT 'idle',
        pinned INTEGER NOT NULL DEFAULT 0,
        updated_at TEXT NOT NULL
      );
      INSERT INTO threads (id, title, partner_id, goal_id, workspace_path, pi_session_path, state, pinned, updated_at)
        VALUES ('thr-old', '旧对话', 'boss', NULL, '/old', '/tmp/old.jsonl', 'idle', 0, '2026-12-01T00:00:00.000Z');
      -- The rhythm-lane cleanup, applied by hand (no migration exists for it).
      ALTER TABLE threads ADD COLUMN rhythm_id TEXT;
      CREATE INDEX IF NOT EXISTS idx_threads_rhythm_id ON threads(rhythm_id) WHERE rhythm_id IS NOT NULL;
    `);
    old.close();
    const db = await openJinnDatabase(file);
    try {
      const thread = await new JinnRepositories(db.client).getThread("thr-old");
      expect(thread?.workspacePath).toBe("/old");
      expect(thread?.workspacePaths).toEqual(["/old"]);
    } finally {
      db.close();
    }
  });
});
