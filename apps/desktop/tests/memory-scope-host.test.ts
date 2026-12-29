import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { bootLiveHost, type LiveHostRig } from "./helpers/liveHost";

/**
 * The generic host primitives behind memory scope: one explicit project root per session (never
 * scratch, root or the home directory itself), and the ordinary-learning delegation flag.
 */

let rig: LiveHostRig | null = null;
const dirs: string[] = [];

afterEach(async () => {
  if (rig) {
    await rig.close();
    rig = null;
  }
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("Host memory scope", () => {
  it("reports an explicit workspace project, ignores home/scratch, and adds the goal's project when bound", async () => {
    rig = await bootLiveHost();
    const workspace = mkdtempSync(join(tmpdir(), "jinn-scope-project-"));
    const goalWorkspace = mkdtempSync(join(tmpdir(), "jinn-scope-goal-"));
    dirs.push(workspace, goalWorkspace);
    const resolvedWorkspace = realpathSync.native(workspace);
    const resolvedGoalWorkspace = realpathSync.native(goalWorkspace);

    const projectThread = await rig.sessionHost.createThread({ title: "项目会话", workspacePath: workspace });
    await expect(rig.bridge.memory.resolveSessionScope!(projectThread.id)).resolves.toEqual({
      goalId: null,
      projectRoot: resolvedWorkspace,
    });

    const plain = await rig.sessionHost.createThread({ title: "普通会话" });
    await expect(rig.bridge.memory.resolveSessionScope!(plain.id)).resolves.toEqual({ goalId: null, projectRoot: null });

    const homeThread = await rig.sessionHost.createThread({ title: "家目录", workspacePath: rig.paths.homeDir });
    await expect(rig.bridge.memory.resolveSessionScope!(homeThread.id)).resolves.toEqual({ goalId: null, projectRoot: null });

    const goalThread = await rig.sessionHost.createThread({ title: "目标会话" });
    await rig.repos.upsertGoal({
      id: "goal-scope-1",
      title: "目标",
      objective: "",
      successCriteria: "",
      boundaries: "",
      stage: "",
      status: "active",
      workspacePath: goalWorkspace,
      threadId: goalThread.id,
      assets: [],
    });
    const stored = (await rig.repos.getThread(goalThread.id))!;
    await rig.repos.upsertThread({ ...stored, goalId: "goal-scope-1", updatedAt: new Date().toISOString() });
    await expect(rig.bridge.memory.resolveSessionScope!(goalThread.id)).resolves.toEqual({
      goalId: "goal-scope-1",
      projectRoot: resolvedGoalWorkspace,
    });
  }, 20_000);

  it("reports ordinary learning delegation to the memory service through the generic primitive", async () => {
    rig = await bootLiveHost();
    expect(rig.memoryService.isOrdinaryLearningDelegated()).toBe(false);
    await rig.bridge.memory.setOrdinaryLearningDelegated!(true);
    expect(rig.memoryService.isOrdinaryLearningDelegated()).toBe(true);
    await rig.bridge.memory.setOrdinaryLearningDelegated!(false);
    expect(rig.memoryService.isOrdinaryLearningDelegated()).toBe(false);
  }, 20_000);
});
