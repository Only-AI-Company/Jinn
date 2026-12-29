import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createClient } from "@libsql/client";
import { afterEach, describe, expect, it } from "vitest";
import { collectCrossSourceRecords } from "../src/main/memory/crossSourceRecords";
import { MemorySearchIndex } from "../src/main/memory/memorySearchIndex";
import { CANONICAL_TABLE_NAMES, openJinnDatabase } from "../src/main/storage/database";
import { resolveJinnPaths } from "../src/main/storage/paths";

/**
 * The search index is derived: it belongs to no table the app backs up, it follows the files, and
 * deleting it loses only the index. Chinese is made searchable with adjacent-character pairs.
 */

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function make(collectSkills?: ConstructorParameters<typeof MemorySearchIndex>[0]["collectSkills"]) {
  const root = mkdtempSync(join(tmpdir(), "jinn-memory-search-"));
  dirs.push(root);
  const paths = resolveJinnPaths({ homeDir: join(root, "home"), userDataDir: join(root, "data") });
  mkdirSync(paths.homeDir, { recursive: true });
  mkdirSync(paths.memoryDir, { recursive: true });
  mkdirSync(paths.skillsDir, { recursive: true });
  const databaseFile = join(paths.userDataDir, "memory-index.sqlite");
  const index = new MemorySearchIndex({
    databaseFile,
    mainMemoryFile: paths.mainMemoryFile,
    memoryDir: paths.memoryDir,
    skillsDir: paths.skillsDir,
    collectSkills,
  });
  return { paths, databaseFile, index };
}

function seed(rig: ReturnType<typeof make>): void {
  writeFileSync(rig.paths.mainMemoryFile, "# 我的记忆\n\n我正在找工作和优化简历。\n");
  writeFileSync(join(rig.paths.memoryDir, "job-search.md"), "# 求职\n\n每周复盘投递进度，保持 Resume 精简。\n");
  mkdirSync(join(rig.paths.skillsDir, "weekly-review"), { recursive: true });
  writeFileSync(
    join(rig.paths.skillsDir, "weekly-review", "SKILL.md"),
    "---\nname: weekly-review\n---\n\n用一份清单做每周复盘。\n",
  );
}

describe("Memory and skills search index", () => {
  it("finds Chinese by bigrams and English by word, across memory, notes and skills", async () => {
    const rig = make();
    try {
      seed(rig);
      const summary = await rig.index.syncNow();
      expect(summary).toEqual({ indexed: 3, skipped: 0, removed: 0 });

      const resume = await rig.index.search("简历");
      expect(resume.map((hit) => hit.path)).toContain(rig.paths.mainMemoryFile);
      const mainHit = resume.find((hit) => hit.path === rig.paths.mainMemoryFile);
      expect(mainHit?.snippet).toContain("简历");
      expect(mainHit?.ref).toBeUndefined();

      // A word longer than one pair is searched as its adjacent pairs, so the whole word still matches.
      const job = await rig.index.search("找工作");
      expect(job[0]?.snippet).toContain("找工作");

      const english = await rig.index.search("resume");
      expect(english.map((hit) => hit.title)).toContain("job-search");
      expect(english.find((hit) => hit.title === "job-search")?.ref).toBe("note:job-search");

      const skill = await rig.index.search("每周复盘");
      expect(skill.map((hit) => hit.kind)).toContain("skill");
      expect(skill.find((hit) => hit.kind === "skill")?.ref).toBe("skill:weekly-review");

      const knowledge = await rig.index.search("每周复盘", 1, "knowledge");
      expect(knowledge).toHaveLength(1);
      expect(knowledge[0]?.kind).toBe("note");
      expect(await rig.index.search("weekly-review", 8, "knowledge")).toEqual([]);
      // Multi-term query with an extra unmatched word falls back from AND to OR instead of returning empty.
      const relaxed = await rig.index.search("每周复盘 量子计算");
      expect(relaxed.length).toBeGreaterThan(0);
      expect(relaxed[0]?.snippet).toContain("每周复盘");
    } finally {
      rig.index.close();
    }
  });

  it("indexes the native skill offering, including package skills, and removes disabled or shadowed skills on reload", async () => {
    const offered: { name: string; path: string; offeredToModel: boolean }[] = [];
    const rig = make(() => offered);
    try {
      seed(rig);
      const packageDir = join(rig.paths.homeDir, "packages", "builtin", "skills", "review");
      mkdirSync(packageDir, { recursive: true });
      const packageSkill = join(packageDir, "SKILL.md");
      writeFileSync(packageSkill, "# Review\n\nquartzreview");
      const local = join(rig.paths.skillsDir, "weekly-review", "SKILL.md");
      writeFileSync(local, "# Weekly review\n\nlocalzircon");
      offered.push({ name: "review", path: packageSkill, offeredToModel: true });
      offered.push({ name: "weekly-review", path: local, offeredToModel: false });
      await rig.index.syncNow();
      expect(await rig.index.search("quartzreview")).toEqual([
        expect.objectContaining({ path: packageSkill, kind: "skill", ref: "skill:review" }),
      ]);
      expect(await rig.index.search("localzircon")).toEqual([]);
      expect(await rig.index.search("quartzreview", 8, "knowledge")).toEqual([]);
      offered[0]!.offeredToModel = false;
      offered[1]!.offeredToModel = true;
      await rig.index.syncNow();
      expect(await rig.index.search("quartzreview")).toEqual([]);
      expect(await rig.index.search("localzircon")).toEqual([
        expect.objectContaining({ path: local, ref: "skill:weekly-review" }),
      ]);
    } finally {
      rig.index.close();
    }
  });

  it("a hidden file in the notes folder is not a note; the system archive is searched under its own name", async () => {
    const rig = make();
    try {
      seed(rig);
      writeFileSync(join(rig.paths.memoryDir, ".draft.md"), "# 草稿\n\n一段不该被当成笔记的隐藏文件。\n");
      writeFileSync(join(rig.paths.memoryDir, ".archive.md"), "# 记忆归档\n\n## 规则\n\n- 一条很久以前的旧偏好。\n");
      await rig.index.syncNow();
      const archived = await rig.index.search("旧偏好");
      expect(archived).toHaveLength(1);
      expect(archived[0]).toMatchObject({
        kind: "note",
        title: "记忆归档",
        ref: `file:${join(rig.paths.memoryDir, ".archive.md")}`,
      });
      expect(await rig.index.search("隐藏文件")).toEqual([]);
    } finally {
      rig.index.close();
    }
  });

  it("searches an earlier version's archive kept whole: what the person wrote in it is nowhere else", async () => {
    const rig = make();
    try {
      writeFileSync(
        join(rig.paths.memoryDir, ".archive.before-upgrade.md"),
        "# 记忆归档\n\n- 一条很久以前的旧归档\n\n我手写补上的备注：客户张工只在周二有空。\n",
      );
      await rig.index.syncNow();
      // Until 2026-12-14 that file was not searched from the upgrade on.
      const hits = await rig.index.search("张工");
      expect(hits).toHaveLength(1);
      expect(hits[0]).toMatchObject({ kind: "note", title: "记忆归档（升级前的原件1）" });
    } finally {
      rig.index.close();
    }
  });

  it("re-reads only files whose mtime or size changed", async () => {
    const rig = make();
    try {
      seed(rig);
      await rig.index.syncNow();
      expect(await rig.index.syncNow()).toEqual({ indexed: 0, skipped: 3, removed: 0 });

      writeFileSync(join(rig.paths.memoryDir, "job-search.md"), "# 求职\n\n改成每两周复盘一次。\n");
      expect(await rig.index.syncNow()).toEqual({ indexed: 1, skipped: 2, removed: 0 });
    } finally {
      rig.index.close();
    }
  });

  it("rolls back a failed index refresh and retries without losing the previous search entry", async () => {
    const rig = make();
    const db = createClient({ url: `file:${rig.databaseFile}` });
    try {
      seed(rig);
      await rig.index.syncNow();
      const note = join(rig.paths.memoryDir, "job-search.md");
      await db.execute("CREATE TRIGGER reject_refresh BEFORE INSERT ON indexed_files BEGIN SELECT RAISE(ABORT, 'refresh rejected'); END");
      await db.execute("CREATE TRIGGER reject_update BEFORE UPDATE ON indexed_files BEGIN SELECT RAISE(ABORT, 'refresh rejected'); END");
      writeFileSync(note, "# 求职\n\n新的更新关键词：neptune.\n");
      await expect(rig.index.syncNow()).rejects.toThrow("refresh rejected");
      expect((await rig.index.search("resume")).map((hit) => hit.path)).toContain(note);
      expect(await rig.index.search("neptune")).toEqual([]);
      await db.execute("DROP TRIGGER reject_refresh");
      await db.execute("DROP TRIGGER reject_update");
      await rig.index.syncNow();
      expect(await rig.index.search("resume")).toEqual([]);
      expect((await rig.index.search("neptune"))[0]?.path).toBe(note);
    } finally {
      db.close();
      rig.index.close();
    }
  });

  it("drops a file that was deleted from both the index and its matches", async () => {
    const rig = make();
    try {
      const note = join(rig.paths.memoryDir, "temp-note.md");
      writeFileSync(note, "# 临时\n\n这里的临时占位内容应被清理。\n");
      await rig.index.syncNow();
      expect((await rig.index.search("临时占位")).length).toBeGreaterThan(0);

      rmSync(note);
      const after = await rig.index.syncNow();
      expect(after.removed).toBe(1);
      expect(await rig.index.search("临时占位")).toHaveLength(0);
    } finally {
      rig.index.close();
    }
  });

  it("writes to its own database, never the business one", async () => {
    const rig = make();
    let business: Awaited<ReturnType<typeof openJinnDatabase>> | null = null;
    try {
      seed(rig);
      await rig.index.syncNow();

      expect(rig.databaseFile).not.toBe(rig.paths.databaseFile);
      expect(rig.databaseFile.startsWith(rig.paths.userDataDir)).toBe(true);
      expect(CANONICAL_TABLE_NAMES as readonly string[]).not.toContain("memory_fts");
      expect(CANONICAL_TABLE_NAMES as readonly string[]).not.toContain("indexed_files");

      business = await openJinnDatabase(rig.paths.databaseFile);
      const businessTables = await business.listTables();
      expect(businessTables).toEqual([...CANONICAL_TABLE_NAMES].sort());
      expect(businessTables).not.toContain("memory_fts");
      expect(businessTables).not.toContain("indexed_files");

      const indexDb = createClient({ url: `file:${rig.databaseFile}` });
      try {
        const rows = await indexDb.execute(
          "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'",
        );
        const names = rows.rows.map((row) => String(row.name));
        expect(names).toContain("indexed_files");
        expect(names).toContain("memory_fts");
        expect(names).not.toContain("threads");
      } finally {
        indexDb.close();
      }
    } finally {
      business?.close();
      rig.index.close();
    }
  });

  it("indexes cross-source Inbox items, Artifacts, and active Threads as navigable ResourceRefs", async () => {
    const root = mkdtempSync(join(tmpdir(), "jinn-cross-search-"));
    dirs.push(root);
    const paths = resolveJinnPaths({ homeDir: join(root, "home"), userDataDir: join(root, "data") });
    mkdirSync(paths.homeDir, { recursive: true });
    mkdirSync(paths.memoryDir, { recursive: true });
    mkdirSync(paths.skillsDir, { recursive: true });
    const business = await openJinnDatabase(paths.databaseFile);
    const index = new MemorySearchIndex({
      databaseFile: join(paths.userDataDir, "memory-index.sqlite"),
      mainMemoryFile: paths.mainMemoryFile,
      memoryDir: paths.memoryDir,
      skillsDir: paths.skillsDir,
      collectRecords: () => collectCrossSourceRecords(business.client, paths.appsDir),
    });
    try {
      const now = "2026-12-11T04:00:00.000Z";
      await business.client.execute({
        sql: `INSERT INTO threads (id, title, partner_id, pi_session_path, state, pinned, updated_at)
              VALUES ('thr-biz', '修改轻应用：DemoLedger 经营台', 'boss', '/tmp/s.jsonl', 'idle', 0, ?)`,
        args: [now],
      });
      await business.client.execute({
        sql: `INSERT INTO inbox_items (id, source_extension_id, title, parts_json, snapshot_text, snapshot_status, status, created_at, updated_at)
              VALUES ('inb-sample', '@jinn/pi-ext-gmail', '[Gmail · 业务] 示例公司 订单调整通知', '[]', '发件人：purchasing@example.org\n请确认订单编号', 'ok', 'unread', ?, ?)`,
        args: [now, now],
      });
      await business.client.execute({
        sql: `INSERT INTO artifacts (id, thread_id, kind, title, location, producer, status, summary, created_at)
              VALUES ('art-quote', 'thr-biz', 'report', 'Q4 定制诊断报价单.pdf', '/workspace/quote.pdf', 'boss', 'verified', '面向制造企业的自动化诊断方案', ?)`,
        args: [now],
      });

      const first = await index.syncNow();
      expect(first.indexed).toBe(3);

      const inboxHits = await index.search("订单调整");
      expect(inboxHits[0]).toMatchObject({ kind: "inbox", path: "inbox:inb-sample", ref: "inbox:inb-sample" });

      const artifactHits = await index.search("自动化诊断方案");
      expect(artifactHits[0]).toMatchObject({ kind: "artifact", path: "artifact:art-quote", ref: "artifact:art-quote" });

      const threadHits = await index.search("DemoLedger");
      expect(threadHits[0]).toMatchObject({ kind: "thread", path: "thread:thr-biz", ref: "thread:thr-biz" });

      // Second sync skips all unchanged cross-source records.
      expect(await index.syncNow()).toEqual({ indexed: 0, skipped: 3, removed: 0 });

      // Thread rename removes old title, and archive/delete removes the thread from search (24).
      await business.client.execute({
        sql: "UPDATE threads SET title = ?, updated_at = ? WHERE id = 'thr-biz'",
        args: ["重构后的新标题：客户报价引擎", "2026-12-12T05:00:00.000Z"],
      });
      await index.syncNow();
      expect(await index.search("DemoLedger")).toEqual([]);
      expect((await index.search("客户报价引擎"))[0]?.path).toBe("thread:thr-biz");

      await business.client.execute({
        sql: "UPDATE threads SET state = 'archived', updated_at = ? WHERE id = 'thr-biz'",
        args: ["2026-12-12T06:00:00.000Z"],
      });
      await index.syncNow();
      expect((await index.search("客户报价引擎")).some((hit) => hit.path === "thread:thr-biz")).toBe(false);

      // Light apps in `appsDir` are indexed as `app:<id>` (while broken manifests are skipped).
      const validAppDir = join(paths.appsDir, "demo-ledger");
      const brokenAppDir = join(paths.appsDir, "broken-app");
      mkdirSync(validAppDir, { recursive: true });
      mkdirSync(brokenAppDir, { recursive: true });
      writeFileSync(
        join(validAppDir, "app.json"),
        JSON.stringify({
          schemaVersion: 1,
          id: "demo-ledger",
          name: "客户营收看板",
          description: "跟踪报价转化与回款节奏的静态轻应用",
          kind: "static",
          entry: "index.html",
        }),
        "utf8",
      );
      writeFileSync(join(brokenAppDir, "app.json"), "{ invalid json", "utf8");

      const withApp = await index.syncNow();
      expect(withApp.indexed).toBe(1);
      const appHits = await index.search("营收看板");
      expect(appHits[0]).toMatchObject({ kind: "app", path: "app:demo-ledger", ref: "app:demo-ledger", title: "客户营收看板" });
      expect(await index.search("broken-app")).toEqual([]);

      // Unchanged light app is skipped; updating `app.json` re-indexes it.
      expect(await index.syncNow()).toEqual({ indexed: 0, skipped: 3, removed: 0 });
      writeFileSync(
        join(validAppDir, "app.json"),
        JSON.stringify({
          schemaVersion: 1,
          id: "demo-ledger",
          name: "客户营收看板 Pro",
          description: "新增合同续费漏斗分析",
          kind: "static",
          entry: "index.html",
        }),
        "utf8",
      );
      expect((await index.syncNow()).indexed).toBe(1);
      expect((await index.search("续费漏斗"))[0]).toMatchObject({ path: "app:demo-ledger", title: "客户营收看板 Pro" });

      // Deleting an indexed light app directory removes its stale hit from search.
      rmSync(validAppDir, { recursive: true, force: true });
      const afterRemove = await index.syncNow();
      expect(afterRemove.removed).toBe(1);
      expect(await index.search("续费漏斗")).toEqual([]);
    } finally {
      index.close();
      business.close();
    }
  });

  it("backfills canonical refs when upgrading an existing index database without a ref column", async () => {
    const rig = make();
    rig.index.close();
    seed(rig);
    const notePath = join(rig.paths.memoryDir, "job-search.md");
    const legacy = createClient({ url: `file:${rig.databaseFile}` });
    try {
      await legacy.execute(
        `CREATE TABLE indexed_files (
           id INTEGER PRIMARY KEY AUTOINCREMENT,
           path TEXT NOT NULL UNIQUE,
           mtime_ms INTEGER NOT NULL,
           size_bytes INTEGER NOT NULL,
           kind TEXT NOT NULL,
           title TEXT NOT NULL,
           updated_at TEXT NOT NULL
         )`,
      );
      await legacy.execute("CREATE VIRTUAL TABLE memory_fts USING fts5(body UNINDEXED, tokens, tokenize='unicode61')");
      const { statSync } = await import("node:fs");
      const stat = statSync(notePath);
      await legacy.execute({
        sql: "INSERT INTO indexed_files (id, path, mtime_ms, size_bytes, kind, title, updated_at) VALUES (1, ?, ?, ?, 'note', 'job-search', ?)",
        args: [notePath, Math.floor(stat.mtimeMs), stat.size, "2026-12-10T00:00:00.000Z"],
      });
      await legacy.execute({
        sql: "INSERT INTO memory_fts (rowid, body, tokens) VALUES (1, 'job-search Resume', 'job-search Resume')",
      });
    } finally {
      legacy.close();
    }

    const upgraded = new MemorySearchIndex({
      databaseFile: rig.databaseFile,
      mainMemoryFile: rig.paths.mainMemoryFile,
      memoryDir: rig.paths.memoryDir,
      skillsDir: rig.paths.skillsDir,
    });
    try {
      const summary = await upgraded.syncNow();
      // Even though job-search.md's mtime & size were unchanged, its missing ref must be backfilled.
      expect(summary.indexed).toBe(3);
      const hits = await upgraded.search("resume");
      expect(hits.find((hit) => hit.title === "job-search")?.ref).toBe("note:job-search");
    } finally {
      upgraded.close();
    }
  });
  it("indexes goal working state and applies goal access filtering", async () => {
    const root = mkdtempSync(join(tmpdir(), "jinn-goal-working-state-"));
    dirs.push(root);
    const paths = resolveJinnPaths({ homeDir: join(root, "home"), userDataDir: join(root, "data") });
    mkdirSync(paths.homeDir, { recursive: true });
    const business = await openJinnDatabase(paths.databaseFile);
    const index = new MemorySearchIndex({
      databaseFile: join(paths.userDataDir, "memory-index.sqlite"),
      mainMemoryFile: paths.mainMemoryFile,
      memoryDir: paths.memoryDir,
      skillsDir: paths.skillsDir,
      collectRecords: () => collectCrossSourceRecords(business.client),
    });
    try {
      await business.client.execute({
        sql: `INSERT INTO goals (id, title, objective, success_criteria, status, thread_id, working_state_json, updated_at)
              VALUES (?, ?, ?, ?, 'active', ?, ?, ?)`,
        args: ["goal-memory", "持续增长", "扩大自然流量", "访客增长", "thread-memory", JSON.stringify({
          lanes: [
            { id: "lane-a", title: "视频语料", status: "active", hypothesis: "短视频有需求", nextCommit: "发布验证片" },
            { title: "等待作者反馈", status: "waiting_owner" },
            { title: "延后投放", status: "deferred" },
            { title: "无效方向", status: "falsified", falsifiedReason: "样本转化率不足" },
          ],
          blockers: [{ summary: "缺少剪辑资源", ownerAction: "联系制作方", severity: "high" }],
          lastRunOutcome: { verdict: "partial", summary: "验证片已收集初步数据" },
        }), "2026-12-12T00:00:00.000Z"],
      });
      await index.syncNow();
      expect((await index.search("样本转化率不足"))[0]).toMatchObject({ kind: "goal", ref: "goal:goal-memory" });
      expect((await index.search("联系制作方"))[0]?.ref).toBe("goal:goal-memory");
      expect(await index.search("样本转化率不足", 8, "all", {
        notes: true, knowledge: true, inbox: true, artifacts: true, apps: true, threads: true,
        goals: false, tasks: true, skillPaths: [],
      })).not.toEqual(expect.arrayContaining([expect.objectContaining({ ref: "goal:goal-memory" })]));
    } finally {
      index.close();
      business.close();
    }
  });

  it("indexes rotated transcript segments with active sessions and applies thread access filtering", async () => {
    const root = mkdtempSync(join(tmpdir(), "jinn-rotated-thread-"));
    dirs.push(root);
    const paths = resolveJinnPaths({ homeDir: join(root, "home"), userDataDir: join(root, "data") });
    mkdirSync(paths.homeDir, { recursive: true });
    const active = join(root, "active.jsonl");
    const archived = join(root, "archived.jsonl");
    writeFileSync(active, `${JSON.stringify({ type: "message", message: { role: "user", content: "当前会话正在整理资料" } })}\n`);
    writeFileSync(archived, `${JSON.stringify({ type: "message", message: { role: "assistant", content: "历史决策：曜石计划采用分批归档流程" } })}\n`);
    const business = await openJinnDatabase(paths.databaseFile);
    const index = new MemorySearchIndex({
      databaseFile: join(paths.userDataDir, "memory-index.sqlite"),
      mainMemoryFile: paths.mainMemoryFile,
      memoryDir: paths.memoryDir,
      skillsDir: paths.skillsDir,
      collectRecords: () => collectCrossSourceRecords(business.client),
    });
    try {
      await business.client.execute({
        sql: `INSERT INTO threads (id, title, partner_id, pi_session_path, state, pinned, updated_at)
              VALUES (?, ?, ?, ?, 'idle', 0, ?)`,
        args: ["thread-rotated", "历史对话", "main", active, "2026-12-12T00:00:00.000Z"],
      });
      await business.client.execute({
        sql: "INSERT INTO thread_session_segments (id, thread_id, session_path, generation, archived_at) VALUES (?, ?, ?, 1, ?)",
        args: ["segment-rotated", "thread-rotated", archived, "2026-12-11T00:00:00.000Z"],
      });
      await index.syncNow();
      expect((await index.search("曜石计划"))[0]).toMatchObject({ kind: "thread", ref: "thread:thread-rotated" });
      expect(await index.search("曜石计划", 8, "all", {
        notes: true, knowledge: true, inbox: true, artifacts: true, apps: true, threads: false,
        goals: true, tasks: true, skillPaths: [],
      })).toEqual([]);
    } finally {
      index.close();
      business.close();
    }
  });

  it("indexes action history and partner results, redacts secrets, and refreshes on new activity", async () => {
    const root = mkdtempSync(join(tmpdir(), "jinn-thread-activity-"));
    dirs.push(root);
    const paths = resolveJinnPaths({ homeDir: join(root, "home"), userDataDir: join(root, "data") });
    mkdirSync(paths.homeDir, { recursive: true });
    const business = await openJinnDatabase(paths.databaseFile);
    const index = new MemorySearchIndex({
      databaseFile: join(paths.userDataDir, "memory-index.sqlite"),
      mainMemoryFile: paths.mainMemoryFile,
      memoryDir: paths.memoryDir,
      skillsDir: paths.skillsDir,
      collectRecords: () => collectCrossSourceRecords(business.client),
    });
    try {
      await business.client.execute({
        sql: `INSERT INTO threads (id, title, partner_id, pi_session_path, state, pinned, updated_at)
              VALUES ('thread-actions', '动作记录', 'main', '', 'idle', 0, '2026-12-12T00:00:00.000Z')`,
      });
      await business.client.execute({
        sql: `INSERT INTO goals (id, title, objective, success_criteria, status, thread_id, updated_at)
              VALUES ('goal-actions', '提案目标', '完成外发', '回执可核验', 'active', 'thread-actions', '2026-12-12T00:00:00.000Z')`,
      });
      await business.client.execute({
        sql: `INSERT INTO action_audit (id, idempotency_key, thread_id, tool_name, target_summary, status, created_at)
              VALUES ('audit-actions', 'idem-actions', 'thread-actions', 'mail.send', '发送月报到客户邮箱 sk-live-secret1234567890abcdef', 'committed', '2026-12-13T00:00:00.000Z')`,
      });
      await business.client.execute({
        sql: `INSERT INTO action_proposals (id, thread_id, partner_id, goal_id, tool_name, action_summary, payload_json, input_digest, raw_input_json, status, note, created_at, decided_at, executed_at)
              VALUES ('proposal-actions', 'thread-actions', 'main', 'goal-actions', 'mail.send', '发送季度复盘稿', '{}', 'digest-actions', '{}', 'denied', '需要补充审阅 sk-live-secret1234567890abcdef', '2026-12-12T00:00:00.000Z', '2026-12-13T01:00:00.000Z', NULL)`,
      });
      await business.client.execute({
        sql: `INSERT INTO action_proposals (id, thread_id, partner_id, goal_id, tool_name, action_summary, payload_json, input_digest, raw_input_json, status, note, created_at, decided_at, executed_at)
              VALUES ('proposal-executed', 'thread-actions', 'main', 'goal-actions', 'mail.send', '发送已批准的橙花方案', '{}', 'digest-executed', '{}', 'executed', '外发已完成并留存回执', '2026-12-12T00:00:00.000Z', '2026-12-13T01:00:00.000Z', '2026-12-13T02:00:00.000Z')`,
      });
      await business.client.execute({
        sql: `INSERT INTO partner_jobs (id, parent_thread_id, partner_id, runtime, prompt, cwd, status, result_summary, created_at, finished_at)
              VALUES ('job-actions', 'thread-actions', 'researcher', 'pi', '查找案例', '.', 'completed', '伙伴整理了竞品案例与价格依据', '2026-12-12T00:00:00.000Z', '2026-12-13T02:00:00.000Z')`,
      });
      await index.syncNow();
      const sent = await index.search("月报客户邮箱");
      expect(sent[0]?.ref).toBe("thread:thread-actions");
      expect(sent[0]?.snippet).not.toContain("sk-live-secret1234567890abcdef");
      expect((await index.search("季度复盘稿")).some((hit) => hit.ref === "thread:thread-actions")).toBe(true);
      expect((await index.search("橙花方案")).some((hit) => hit.ref === "thread:thread-actions")).toBe(true);
      expect((await index.search("橙花方案")).some((hit) => hit.ref === "goal:goal-actions")).toBe(true);
      expect((await index.search("竞品案例"))[0]?.ref).toBe("thread:thread-actions");
      expect(await index.search("季度复盘稿", 8, "all", {
        notes: true, knowledge: true, inbox: true, artifacts: true, apps: true, threads: true,
        goals: false, tasks: true, skillPaths: [],
      })).not.toEqual(expect.arrayContaining([expect.objectContaining({ ref: "goal:goal-actions" })]));

      await business.client.execute({
        sql: `INSERT INTO action_audit (id, idempotency_key, thread_id, tool_name, target_summary, status, created_at)
              VALUES ('audit-new', 'idem-new', 'thread-actions', 'mail.send', '发送新增的青铜项目验收报告', 'committed', '2026-12-14T00:00:00.000Z')`,
      });
      expect((await index.syncNow()).indexed).toBe(1);
      expect((await index.search("青铜项目验收"))[0]?.ref).toBe("thread:thread-actions");
    } finally {
      index.close();
      business.close();
    }
  });

  it("indexes rhythm run outcomes and applies rhythm access filtering", async () => {
    const root = mkdtempSync(join(tmpdir(), "jinn-rhythm-activity-"));
    dirs.push(root);
    const paths = resolveJinnPaths({ homeDir: join(root, "home"), userDataDir: join(root, "data") });
    mkdirSync(paths.homeDir, { recursive: true });
    const business = await openJinnDatabase(paths.databaseFile);
    const index = new MemorySearchIndex({
      databaseFile: join(paths.userDataDir, "memory-index.sqlite"),
      mainMemoryFile: paths.mainMemoryFile,
      memoryDir: paths.memoryDir,
      skillsDir: paths.skillsDir,
      collectRecords: () => collectCrossSourceRecords(business.client),
    });
    try {
      await business.client.execute({
        sql: `INSERT INTO rhythms (id, title, cron_expr, prompt, dedupe_key, enabled, last_run_at)
              VALUES ('rhythm-activity', '每周复盘', '0 9 * * 1', '复盘经营指标', 'weekly-review', 1, '2026-12-12T00:00:00.000Z')`,
      });
      await business.client.execute({
        sql: `INSERT INTO run_telemetry (id, thread_id, partner_id, trigger_source, rhythm_id, model_id, status, duration_ms, created_at, finished_at, last_step_summary)
              VALUES ('run-rhythm', 'thread-rhythm', 'main', 'rhythm', 'rhythm-activity', 'model', 'completed', 1000, '2026-12-13T00:00:00.000Z', '2026-12-13T00:00:01.000Z', '分析显示青竹渠道转化稳定')`,
      });
      await index.syncNow();
      expect((await index.search("青竹渠道转化"))[0]).toMatchObject({ kind: "rhythm", ref: "rhythm:rhythm-activity" });
      expect(await index.search("青竹渠道转化", 8, "all", {
        notes: true, knowledge: true, inbox: true, artifacts: true, apps: true, threads: true,
        goals: true, tasks: true, rhythms: false, skillPaths: [],
      })).toEqual([]);
    } finally {
      index.close();
      business.close();
    }
  });

});
