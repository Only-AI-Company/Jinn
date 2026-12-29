/**
 * Layer: integration contracts — the real SQLite store and domain services, no app window, no model.
 *
 * Keeps the storage and lifecycle side of the open-modeling remediation (what may be written, what
 * a migration leaves checked). Whether a model finds these openings by itself is `tests/real-model/`.
 */
import { describe, expect, it } from "vitest";
import { openJinnDatabase } from "../src/main/storage/database";
import { JinnRepositories } from "../src/main/storage/repositories";
import { DomainChanges } from "../src/main/domain/domainChanges";
import { GoalService } from "../src/main/domain/goalService";
import { TaskRepository } from "../src/main/storage/taskRepository";
import { TaskService } from "../src/main/domain/taskService";
import { RunLifecycleRepository } from "../src/main/storage/runLifecycleRepository";
import { ArtifactRepository } from "../src/main/storage/artifactRepository";
import { mergePartner } from "../src/main/storage/partnerConfig";

describe("Phase 3D — Cross-module openness and lifecycle-preserving task de-rigidification", () => {
  it("allows open Artifact.kind values after migration v14 while preserving status CHECK", async () => {
    const db = await openJinnDatabase(":memory:");
    try {
      const repo = new ArtifactRepository(db.client);
      const custom = await repo.record({
        threadId: "thr-1",
        kind: "stash_override_bundle",
        title: "jp-failover.stoverride",
        location: "/tmp/jp-failover.stoverride",
        producer: "boss",
        status: "produced",
        summary: "Custom deliverable classification",
      });
      expect(custom.kind).toBe("stash_override_bundle");
      const loaded = await repo.get(custom.id);
      expect(loaded?.kind).toBe("stash_override_bundle");

      // System status CHECK remains strictly enforced.
      await expect(
        db.client.execute({
          sql: `INSERT INTO artifacts (id, thread_id, kind, title, location, producer, status, summary, created_at)
                VALUES ('art-bad', 'thr-1', 'custom_kind', 'Bad', '/tmp/x', 'boss', 'bogus_status', '', '2026-12-18T00:00:00Z')`,
        }),
      ).rejects.toThrow();
    } finally {
      db.close();
    }
  });

  it("supports open Partner.capabilities (presets + custom labels) with normalization and dedup", () => {
    const partner = mergePartner(null, {
      id: "growth-ops",
      name: "增长运营",
      role: "worker",
      runtime: "pi-session",
      description: "负责客户外联与方案打磨",
      capabilities: ["Research", "copywriting", "客户运营", "copywriting"],
    });
    expect(partner.capabilities).toEqual(["research", "copywriting", "客户运营"]);
  });

  it("allows GoalAssetRef to carry canonical asset:<uuidv7> references", async () => {
    const db = await openJinnDatabase(":memory:");
    try {
      const repos = new JinnRepositories(db.client);
      const goals = new GoalService(repos, new DomainChanges());
      const goal = await goals.upsertGoal({
        title: "网络稳定性维护",
        objective: "保持日本节点故障转移可用",
        assets: [
          { label: "Stash JP Override", kind: "asset", target: "019b1234-5678-7abc-9def-0123456789ab" },
        ],
      });
      expect(goal.assets).toEqual([
        { label: "Stash JP Override", kind: "asset", target: "019b1234-5678-7abc-9def-0123456789ab" },
      ]);
    } finally {
      db.close();
    }
  });

  it("allows completing unheld pending/waiting tasks with evidence and deleting done tasks while keeping live-run guards", async () => {
    const db = await openJinnDatabase(":memory:");
    try {
      const runs = new RunLifecycleRepository(db.client);
      const tasks = new TaskService(new TaskRepository(db.client), new DomainChanges(), runs);

      // 1. Unheld pending task can be completed directly with concrete completionNote.
      const pending = await tasks.upsertTask({ title: "更新 Stash 手册", threadId: "thr-1", status: "pending" });
      const settled = await tasks.completeCurrentTask(pending.id, "thr-1", "已写入知识库并验证可读");
      expect(settled.status).toBe("done");
      expect(settled.completedBy).toBe("agent");

      // 2. Done task can be deleted cleanly without hidden confirmed deadlock.
      expect(await tasks.removeTask(settled.id)).toBe(true);
      expect(await tasks.getTask(settled.id)).toBeNull();

      // 3. Running task held by a live run CANNOT be deleted until execution ends.
      const activeTask = await tasks.upsertTask({ title: "运行中的任务", threadId: "thr-live" });
      await runs.startRun({
        threadId: "thr-live",
        partnerId: "boss",
        triggerSource: "user",
        modelId: "test",
        startContextTokens: 0,
      });
      await tasks.upsertTask({ id: activeTask.id, threadId: "thr-live", status: "running" }, "agent");
      await expect(tasks.removeTask(activeTask.id)).rejects.toThrow(/执行持有/);
    } finally {
      db.close();
    }
  });

  it("validates rhythm goalId FK and normalizes empty goalId to null", async () => {
    const db = await openJinnDatabase(":memory:");
    try {
      const repos = new JinnRepositories(db.client);
      const goals = new GoalService(repos, new DomainChanges());
      await expect(
        goals.upsertRhythm({
          title: "无效目标绑定",
          goalId: "goal-nonexistent",
          cronExpr: "0 9 * * *",
          prompt: "巡检",
        }),
      ).rejects.toThrow(/不存在/);

      const created = await goals.upsertRhythm({
        title: "无目标巡检",
        goalId: "   ",
        cronExpr: "0 9 * * *",
        prompt: "巡检",
      });
      expect(created.goalId).toBeNull();
    } finally {
      db.close();
    }
  });
});
