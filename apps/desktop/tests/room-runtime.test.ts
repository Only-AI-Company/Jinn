import { expect, it } from "vitest";
import { roomFailureMessage } from "../src/main/room/runner";
import { findCliPresetById } from "../src/shared/runtimePresets";
import { buildCliArgs, roomPartner } from "../src/main/partners/runtimeRegistry";
import { charter } from "../src/main/room/charter";
import type { PartnerConfig, GoalRecord } from "../src/shared/domain";
import { SessionThreadMap } from "../src/main/pi/sessionThreadMap";
import { resolveSessionIsolation } from "../src/main/pi/sessionFactory";
import { roomRequest } from "../src/shared/room";
import { roomCliAnswer, runCliProcess } from "../src/main/partners/partnerCliRunner";
import { isMacOsSandboxAvailable } from "../src/main/safety/seatbeltSandbox";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
const partner: PartnerConfig = {
  id: "a",
  name: "A",
  enabled: true,
  role: "worker",
  runtime: "cli",
  cliPresetId: "codex-cli",
  defaultCwd: null,
  description: "",
  model: null,
  promptFile: "",
  allowedTools: null,
  defaultSkills: [],
};
it("拒绝扩展、无沙箱、命令替换和自定义参数", () => {
  for (const patch of [
    { runtime: "other" },
    { cliPresetId: null },
    { acpCommand: "custom" },
    { acpArgs: ["--full-auto"] },
  ]) {
    expect(() => roomPartner({ ...partner, ...patch }, true)).toThrow();
  }
  expect(() => roomPartner(partner, false)).toThrow();
  expect(roomPartner(partner, true)).toMatchObject({ readOnlyWorkspace: true, allowMcp: false });
  expect(roomPartner({ ...partner, runtime: "acp", acpCommand: "agent", acpMode: "yolo" }, true).acpMode).toBeNull();
});
it("章程只投影共享字段，摘要不受进度、来源、键顺序影响", () => {
  const goal: GoalRecord = {
    id: "g",
    title: "t",
    objective: "o",
    successCriteria: "s",
    boundaries: "b",
    stage: "private",
    status: "active",
    workspacePath: null,
    threadId: "secret",
    assets: [{ label: "x", kind: "file", target: "y" }],
    updatedAt: "1",
  };
  expect(JSON.stringify(charter(goal))).not.toMatch(/private|secret/);
  expect(charter(goal)).toEqual(
    charter({ ...goal, updatedAt: "2", assets: [{ kind: "file", target: "y", label: "x" }] }),
  );
  expect(charter(goal).digest).not.toEqual(charter({ ...goal, title: "T" }).digest);
});

it.each(["boss", "worker"] as const)("会场 %s 不继承私有授权", (role) => {
  const map = new SessionThreadMap();
  map.register("s", "t", null, [], {
    role,
    interactive: true,
    canReadPromptContext: true,
    isToolAllowed: () => true,
    privateDataBlocked: true,
  });
  expect(map.canReadPromptContext("s")).toBe(false);
  expect(map.canUseOwnerTool("s", "memory_read")).toBe(false);
  expect(
    resolveSessionIsolation({ role, interactive: true, allowMcp: true, isolationMode: "room_readonly" }),
  ).toMatchObject({
    allowMcp: false,
    workerReadGrants: [],
    interactive: false,
    readOnlyWorkspace: true,
    includeGlobalSkills: false,
  });
});
it("可信入口拒绝附件、重复点名和伪造授权", () => {
  for (const extra of [{ images: [1] }, { targets: ["a", "a"] }, { localExecution: "full" }])
    expect(
      roomRequest.safeParse({ action: "send", targets: [], text: "test", anonymous: false, ...extra }).success,
    ).toBe(false);
});


it("结构化命令只有正常结束的最终回答可公开", () => {
  const event = (type: string) => JSON.stringify({ type: "item.completed", item: { type, text: "answer" } });
  const done = '\n{"type":"turn.completed"}';
  expect(roomCliAnswer(event("reasoning") + done)).toBeNull();
  expect(roomCliAnswer(event("agent_message"))).toBeNull();
  expect(roomCliAnswer(event("agent_message") + done)).toBe("answer");
  expect(roomCliAnswer('{"type":"result","subtype":"success","result":"answer"}')).toBe("answer");
  expect(roomCliAnswer('{"type":"result","is_error":true,"result":"error"}')).toBeNull();
  expect(roomCliAnswer("log only")).toBeNull();
});


it.skipIf(!isMacOsSandboxAvailable())("命令启动回执只在已经分配进程时发出", async () => {
  let starts = 0;
  const config = {
    command: process.execPath, args: ["--version"], cwd: tmpdir(),
    authorizedRoots: [], ownSignIns: [], readOnlyWorkspace: true,
    timeoutMs: 5000, registerCancel: () => undefined, onStarted: () => { starts++; }
  };
  await expect(runCliProcess({ ...config, cwd: join(tmpdir(), randomUUID()) })).rejects.toThrow();
  expect(starts).toBe(0);
  await runCliProcess(config);
  expect(starts).toBe(1);
});

it("仅在只读群聊中允许预设命令从非仓库目录执行", () => {
  const preset = findCliPresetById("codex-cli");
  const room = roomPartner(partner, true);
  const args = buildCliArgs(room, preset, "question", "/tmp", null, true);
  expect(args).toEqual(["exec", "--json", "--sandbox", "read-only", "--skip-git-repo-check"]);
  expect(buildCliArgs(room, preset, "question", "/tmp", null)).not.toContain("--skip-git-repo-check");
  expect(buildCliArgs(partner, preset, "question", "/tmp", null, true)).not.toContain("--skip-git-repo-check");
});

it("外部认证与额度失败可辨认，错误原文不进聊天记录", () => {
  const auth = roomFailureMessage(new Error("[auth_method_unavailable] private"));
  expect(auth).toContain("认证");
  expect(auth).not.toContain("private");
  const quota = roomFailureMessage(new Error("You’ve hit your usage limit. private"));
  expect(quota).toContain("额度");
  expect(quota).not.toContain("private");
  expect(roomFailureMessage(new Error("private"))).not.toContain("private");
});

it.skipIf(!isMacOsSandboxAvailable())("只读命令用标准输入接收讨论，不将内容放进启动参数", async () => {
  const input = "群聊正文\n" + randomUUID();
  const output = await runCliProcess({
    command: process.execPath, cwd: tmpdir(), authorizedRoots: [], ownSignIns: [],
    readOnlyWorkspace: true, timeoutMs: 5000, registerCancel: () => undefined,
    args: ["-e", "process.stdin.pipe(process.stdout)"], stdinText: input,
  });
  expect(output.stdout).toBe(input);
  expect(output.exitConfirmed).toBe(true);
});
