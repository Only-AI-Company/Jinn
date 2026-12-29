import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { SessionOpQueue } from "../src/main/domain/sessionOpQueue";
import { piSessionAdapter, type PartnerRuntimeContext } from "../src/main/partners/runtimeRegistry";
import { bootLiveHost, type LiveHostRig } from "./helpers/liveHost";
import type { PartnerConfig, PartnerJobRecord } from "../src/shared/domain";
import type { SessionDirective } from "../src/main/workflow/types";

/**
 * S1 pi-session 适配器的会话绑定（spec §3.3 / §3.4）：
 * - fresh：唯一会话文件，`pi:<文件名>` 写入 external_session_id；两次 fresh 绝不共用文件。
 * - resume：打开引用指向的同一文件续写；经 SessionOpQueue 串行。
 * - 文件缺失/损坏/超 10MB：自动切新文件并记事件，改发 freshFallbackPrompt。
 * - isolated：临时独立 JSONL + blind_review 隔离。
 */

const tempDirs: string[] = [];
afterEach(async () => {
  if (rig) {
    await rig.close();
    rig = null;
  }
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

let rig: LiveHostRig | null = null;

interface AdapterRig {
  readonly ctx: PartnerRuntimeContext;
  readonly partner: PartnerConfig;
  readonly workspace: string;
  readonly queue: SessionOpQueue;
  readonly queueKeys: string[];
  readonly jobs: PartnerJobRecord[];
}

async function bootAdapter(jobCount = 1): Promise<AdapterRig> {
  rig = await bootLiveHost();
  const current = rig;
  const workspace = tempDir("jinn-s1-piws-");
  mkdirSync(workspace, { recursive: true });
  await current.repos.upsertThread({
    id: "thr-pi-adapter",
    title: "适配器会话绑定",
    partnerId: "boss",
    goalId: null,
    workspacePath: workspace,
    workspacePaths: [workspace],
    piSessionPath: join(current.paths.sessionsDir, "thr-pi-adapter.jsonl"),
    state: "idle",
    pinned: false,
    updatedAt: new Date().toISOString(),
  });
  current.configStore.upsertPartner(
    { id: "pi-worker", name: "Pi 工人", role: "worker", runtime: "pi-session", description: "适配器会话绑定测试用 Pi 工人", enabled: true, model: current.model },
    "# Pi 工人",
  );
  const queue = new SessionOpQueue();
  const queueKeys: string[] = [];
  const originalEnqueue = queue.enqueue.bind(queue);
  queue.enqueue = ((key: string, run: () => Promise<unknown>, options?: unknown) => {
    queueKeys.push(key);
    return originalEnqueue(key, run as never, options as never);
  }) as typeof queue.enqueue;
  const jobs: PartnerJobRecord[] = [];
  for (let i = 0; i < jobCount; i += 1) {
    const job = await current.repos.createPartnerJob({
      parentThreadId: "thr-pi-adapter",
      partnerId: "pi-worker",
      runtime: "pi-session",
      prompt: `适配器任务 ${i}`,
      cwd: workspace,
      externalSessionId: null,
    });
    jobs.push(job);
  }
  const partner = current.configStore.getPartner("pi-worker")!;
  const ctx: PartnerRuntimeContext = {
    paths: current.paths,
    configStore: current.configStore,
    repos: current.repos,
    sessionFactory: current.sessionHost.sessionFactory,
    approvalService: current.approvalService,
    turnTrust: current.trust,
    appVersion: "0.0.0-s1",
    redact: async (text) => text,
    sessionOpQueue: queue,
  };
  return { ctx, partner, workspace, queue, queueKeys, jobs };
}

const FRESH: SessionDirective = { mode: "fresh" };
const resumeOf = (ref: string, fallbackPrompt: string): SessionDirective => ({
  mode: "resume",
  sessionRef: ref,
  fallback: "fresh",
  freshFallbackPrompt: fallbackPrompt,
});

function runAdapter(
  adapterRig: AdapterRig,
  jobIndex: number,
  directive?: SessionDirective,
): Promise<{ externalSessionId: string | null; status: string }> {
  return piSessionAdapter
    .run(adapterRig.jobs[jobIndex]!, adapterRig.partner, "", adapterRig.ctx, () => undefined, () => false, undefined, directive)
    .then((result: { externalSessionId: string | null; status: string }) => ({ externalSessionId: result.externalSessionId, status: result.status }));
}

const refToFile = (sessionsDir: string, ref: string | null): string | null =>
  ref?.startsWith("pi:") ? join(sessionsDir, ref.slice(3)) : null;

describe("piSessionAdapter：SessionDirective 会话绑定", () => {
  it("fresh：生成唯一 pi: 引用，两次 fresh 绝不共用文件", async () => {
    const adapterRig = await bootAdapter(2);
    const first = await runAdapter(adapterRig, 0, FRESH);
    const second = await runAdapter(adapterRig, 1, FRESH);
    expect(first.externalSessionId).toMatch(/^pi:wf-.+\.jsonl$/u);
    expect(second.externalSessionId).toMatch(/^pi:wf-.+\.jsonl$/u);
    expect(first.externalSessionId).not.toBe(second.externalSessionId);
    // 同目录连续两次无关任务：第二个文件不是第一个文件的续写（全新文件无第一单内容）。
    const sessionsDir = adapterRig.ctx.paths.sessionsDir;
    const firstFile = refToFile(sessionsDir, first.externalSessionId)!;
    const secondFile = refToFile(sessionsDir, second.externalSessionId)!;
    expect(existsSync(firstFile)).toBe(true);
    expect(existsSync(secondFile)).toBe(true);
    expect(readFileSync(secondFile, "utf8")).not.toContain(firstFile);
  }, 30_000);

  it("resume：打开引用指向的同一文件续写，并经 SessionOpQueue 串行", async () => {
    const adapterRig = await bootAdapter(2);
    const first = await runAdapter(adapterRig, 0, FRESH);
    const firstFile = refToFile(adapterRig.ctx.paths.sessionsDir, first.externalSessionId)!;
    const sizeBefore = readFileSync(firstFile, "utf8").length;
    expect(adapterRig.queueKeys).toHaveLength(0); // fresh 不进队列。

    const second = await runAdapter(adapterRig, 1, resumeOf(first.externalSessionId!, "全量交接上下文"));
    // 同一个文件被续写：引用不变、文件变长。
    expect(second.externalSessionId).toBe(first.externalSessionId);
    const sizeAfter = readFileSync(firstFile, "utf8").length;
    expect(sizeAfter).toBeGreaterThan(sizeBefore);
    // resume 经队列串行保护（同一引用一个队列）。
    expect(adapterRig.queueKeys).toEqual([first.externalSessionId]);
  }, 40_000);

  it("引用文件损坏：自动切新文件、记事件、改发 freshFallbackPrompt，绝不对坏文件续写", async () => {
    const adapterRig = await bootAdapter(2);
    const first = await runAdapter(adapterRig, 0, FRESH);
    const firstFile = refToFile(adapterRig.ctx.paths.sessionsDir, first.externalSessionId)!;
    writeFileSync(firstFile, "{{{not-jsonl-at-all\nbroken line");

    const second = await runAdapter(adapterRig, 1, resumeOf(first.externalSessionId!, "FALLBACK-CONTEXT 完整任务"));
    expect(second.externalSessionId).not.toBe(first.externalSessionId);
    const newFile = refToFile(adapterRig.ctx.paths.sessionsDir, second.externalSessionId)!;
    expect(existsSync(newFile)).toBe(true);
    // 事件留痕（partner_job_events 可按 id 读回）。
    const events = await adapterRig.ctx.repos.listPartnerJobEvents(adapterRig.jobs[1]!.id);
    expect(events.some((event) => event.eventType === "resumed" && event.summary.includes("损坏"))).toBe(true);
    // 降级上下文进入会话（新文件里有 fallback 提示文本的 envelope 痕迹）。
    expect(readFileSync(newFile, "utf8")).toContain("FALLBACK-CONTEXT");
  }, 40_000);

  it("引用文件超 10MB：同样切新文件并记事件（轮转线）", async () => {
    const adapterRig = await bootAdapter(2);
    const first = await runAdapter(adapterRig, 0, FRESH);
    const firstFile = refToFile(adapterRig.ctx.paths.sessionsDir, first.externalSessionId)!;
    // 追加超过 10MB 的合法 JSONL 行，触到轮转线。
    const filler = JSON.stringify({ type: "filler", blob: "x".repeat(1024) }) + "\n";
    writeFileSync(firstFile, readFileSync(firstFile, "utf8") + filler.repeat(10_500));

    const second = await runAdapter(adapterRig, 1, resumeOf(first.externalSessionId!, "超限交接"));
    expect(second.externalSessionId).not.toBe(first.externalSessionId);
    const events = await adapterRig.ctx.repos.listPartnerJobEvents(adapterRig.jobs[1]!.id);
    expect(events.some((event) => event.summary.includes("10MB") || event.summary.includes("轮转"))).toBe(true);
  }, 40_000);

  it("isolated：blind_review 隔离，绝不复用任何执行会话文件", async () => {
    const adapterRig = await bootAdapter(1);
    const reviewed = await runAdapter(adapterRig, 0, { mode: "isolated" });
    // 适配器的 isolated 契约：以 blind- 命名标识隔离会话，绝不落在任何 wf- 执行会话上；
    // 临时独立 JSONL 的落盘机制由 sessionFactory 的盲审隔离负责（一次性临时目录）。
    // turn 结果不在本合同内（本用例未接模型应答器）。
    expect(reviewed.externalSessionId).toMatch(/^pi:blind-.+\.jsonl$/u);
    expect(reviewed.externalSessionId).not.toContain("wf-");
  }, 40_000);
});
