import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { PartnerDispatchBusyError, PartnerManager } from "../src/main/partners/partnerManager";
import type { PartnerRuntimeAdapter, PartnerRuntimeRunResult } from "../src/main/partners/runtimeRegistry";
import { ResourceLeaseCoordinator } from "../src/main/domain/resourceLeaseCoordinator";
import { ConfigStore } from "../src/main/storage/configStore";
import { openJinnDatabase, type JinnDatabase } from "../src/main/storage/database";
import { resolveJinnPaths } from "../src/main/storage/paths";
import { JinnRepositories } from "../src/main/storage/repositories";
import type { PartnerJobRecord } from "../src/shared/domain";

/**
 * S0 目录锁收敛：`ResourceLeaseCoordinator` 是目录并发的唯一事实源。
 * 判据是「宿主是否真的强制只读」（Pi 沙箱或 Seatbelt 内核只读），不再按 runtime 名硬编码；
 * 写冲突以结构化 `PartnerDispatchBusyError`（code=LEASE_BUSY）返回，而不是纯中文 Error 字符串。
 */

const tempDirs: string[] = [];
const liveDatabases: Array<{ close: () => void }> = [];

afterEach(() => {
  while (liveDatabases.length > 0) liveDatabases.pop()?.close();
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

interface LeaseRig {
  readonly pm: PartnerManager;
  readonly leases: ResourceLeaseCoordinator;
  readonly workspace: string;
  readonly held: Map<string, (result: PartnerRuntimeRunResult) => void>;
  readonly dispatched: Map<string, PartnerJobRecord>;
}

async function bootLeaseStack(): Promise<LeaseRig> {
  const root = mkdtempSync(join(tmpdir(), "jinn-s0-lease-"));
  tempDirs.push(root);
  const paths = resolveJinnPaths({ homeDir: join(root, "home"), userDataDir: join(root, "ud") });
  const store = new ConfigStore(paths);
  store.ensureInitialized([]);
  const db: JinnDatabase = await openJinnDatabase(":memory:");
  liveDatabases.push(db);
  const repos = new JinnRepositories(db.client);
  const workspace = join(root, "ws");
  mkdirSync(workspace, { recursive: true });
  await repos.upsertThread({
    id: "thr-lease",
    title: "租约并发",
    partnerId: "boss",
    goalId: null,
    workspacePath: workspace,
    workspacePaths: [workspace],
    piSessionPath: join(paths.sessionsDir, "thr-lease.jsonl"),
    state: "idle",
    pinned: false,
    updatedAt: new Date().toISOString(),
  });
  store.upsertPartner(
    {
      id: "acp-ro-a",
      name: "只读 ACP A",
      role: "worker",
      runtime: "acp",
      description: "Seatbelt 内核只读的 ACP 伙伴",
      readOnlyWorkspace: true,
      acpCommand: "codex-acp",
      enabled: true,
    },
    "# 只读 A",
  );
  store.upsertPartner(
    {
      id: "acp-ro-b",
      name: "只读 ACP B",
      role: "worker",
      runtime: "acp",
      description: "Seatbelt 内核只读的 ACP 伙伴",
      readOnlyWorkspace: true,
      acpCommand: "agy",
      acpArgs: ["acp"],
      enabled: true,
    },
    "# 只读 B",
  );
  store.upsertPartner(
    {
      id: "pi-ro",
      name: "只读 Pi",
      role: "worker",
      runtime: "pi-session",
      description: "Pi 沙箱强制只读",
      readOnlyWorkspace: true,
      enabled: true,
    },
    "# 只读 Pi",
  );
  store.upsertPartner(
    {
      id: "cli-writer",
      name: "写入者",
      role: "worker",
      runtime: "cli",
      description: "需要写工作区的实施者",
      enabled: true,
    },
    "# 写入者",
  );

  const pm = new PartnerManager(paths, store, repos, { sessionFactory: {} as never }, undefined, "0.0.0-s0");
  const leases = new ResourceLeaseCoordinator(db.client);
  pm.setLeaseCoordinator(leases);
  const held = new Map<string, (result: PartnerRuntimeRunResult) => void>();
  const dispatched = new Map<string, PartnerJobRecord>();
  const adapterFor = (id: "acp" | "cli" | "pi-session"): PartnerRuntimeAdapter => ({
    id,
    name: id,
    description: id,
    probeGlobal: async () => ({ available: true, detail: "ok" }),
    checkPartnerHealth: async () => ({ ok: true, detail: "ok" }),
    run: (job) => {
      dispatched.set(job.id, job);
      return new Promise<PartnerRuntimeRunResult>((resolve) => {
        held.set(job.id, resolve);
      });
    },
  });
  pm.registerRuntime(adapterFor("acp"));
  pm.registerRuntime(adapterFor("cli"));
  pm.registerRuntime(adapterFor("pi-session"));
  return { pm, leases, workspace, held, dispatched };
}

async function waitForHeld(rig: LeaseRig, jobIds: readonly string[]): Promise<void> {
  const deadline = Date.now() + 5_000;
  while (!jobIds.every((id) => rig.held.has(id))) {
    if (Date.now() > deadline) throw new Error(`partner adapter did not start: ${jobIds.join(",")}`);
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

function release(rig: LeaseRig, jobId: string): void {
  const resolve = rig.held.get(jobId);
  if (!resolve) throw new Error(`job not held: ${jobId}`);
  rig.held.delete(jobId);
  resolve({ status: "completed", summary: "完成", externalSessionId: null });
}

/**
 * The embedded driver holds one connection: a bare read can land inside a lease transaction another
 * settling flow has open. Production writes tolerate this via `withSqliteWriteRetry`; the test's
 * reads and dispatches tolerate it the same way, and each job's lifecycle is settled in full before
 * the next begins.
 */
function isTransactionActive(error: unknown): boolean {
  const code = (error as { code?: string }).code;
  return code === "TRANSACTION_ACTIVE" || (error instanceof Error && error.message.includes("TRANSACTION_ACTIVE"));
}

async function withTxRetry<T>(work: () => Promise<T>): Promise<T> {
  let lastError: unknown = null;
  for (let attempt = 0; attempt < 20; attempt += 1) {
    try {
      return await work();
    } catch (error) {
      lastError = error;
      if (!isTransactionActive(error)) throw error;
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
  }
  throw lastError;
}

async function releaseAndSettle(rig: LeaseRig, jobId: string): Promise<void> {
  release(rig, jobId);
  const job = await withTxRetry(() => rig.pm.waitJob(jobId));
  expect(job?.status).toBe("completed");
}

/** Waits until the named owners' leases have actually left the table: `waitJob` can return the
 * moment the job row turns terminal, while the lease release is still wrapping up. */
async function waitLeasesDrained(rig: LeaseRig, ownerIds: readonly string[]): Promise<void> {
  const deadline = Date.now() + 3_000;
  for (;;) {
    const active = await withTxRetry(() => rig.leases.listActiveLeases());
    const remaining = active.filter((lease) => ownerIds.includes(lease.ownerId));
    if (remaining.length === 0) return;
    if (Date.now() > deadline) throw new Error(`leases still held for ${ownerIds.join(",")}: ${JSON.stringify(remaining)}`);
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

async function dispatch(rig: LeaseRig, input: Parameters<PartnerManager["delegate"]>[0]): Promise<PartnerJobRecord> {
  return withTxRetry(() => rig.pm.delegate(input));
}

/**
 * Dispatches and waits until the fake adapter has picked the job up, so one job's launch reads have
 * finished before the next dispatch opens its lease transaction on the shared embedded connection.
 */
async function dispatchHeld(rig: LeaseRig, input: Parameters<PartnerManager["delegate"]>[0]): Promise<PartnerJobRecord> {
  const job = await dispatch(rig, input);
  await waitForHeld(rig, [job.id]);
  return job;
}

/** Resolves with the delegation's rejection (null when it did not throw), tolerating tx-window retries. */
async function dispatchError(rig: LeaseRig, input: Parameters<PartnerManager["delegate"]>[0]): Promise<unknown> {
  return withTxRetry(() => rig.pm.delegate(input)).then(
    () => null,
    (error: unknown) => error,
  );
}

describe("S0 PartnerManager 目录锁收敛至 ResourceLeaseCoordinator", () => {
  it("两路宿主强制只读的 ACP 伙伴在同一目录并发成功（shared_read）", async () => {
    const rig = await bootLeaseStack();
    try {
      const jobA = await dispatchHeld(rig, {
        parentThreadId: "thr-lease",
        partnerId: "acp-ro-a",
        prompt: "只读审查 A",
        cwd: rig.workspace,
      });
      const jobB = await dispatchHeld(rig, {
        parentThreadId: "thr-lease",
        partnerId: "acp-ro-b",
        prompt: "只读审查 B",
        cwd: rig.workspace,
      });
      // 两个只读作业确实同时在跑（并发成立的证据）：都已 hold，再逐个收尾。
      expect(rig.held.has(jobA.id) && rig.held.has(jobB.id)).toBe(true);
      await releaseAndSettle(rig, jobA.id);
      await releaseAndSettle(rig, jobB.id);
    } finally {
      rig.pm.dispose();
    }
  });

  it("只读 ACP 与只读 Pi 伙伴同目录并发，且租约都以 shared_read 持有", async () => {
    const rig = await bootLeaseStack();
    try {
      const jobA = await dispatchHeld(rig, {
        parentThreadId: "thr-lease",
        partnerId: "acp-ro-a",
        prompt: "只读设计",
        cwd: rig.workspace,
      });
      const jobB = await dispatchHeld(rig, {
        parentThreadId: "thr-lease",
        partnerId: "pi-ro",
        prompt: "只读评审",
        cwd: rig.workspace,
      });
      await waitForHeld(rig, [jobA.id, jobB.id]);
      const active = await withTxRetry(() => rig.leases.listActiveLeases());
      expect(active).toHaveLength(2);
      expect(active.every((lease) => lease.mode === "shared_read")).toBe(true);
      await releaseAndSettle(rig, jobA.id);
      await releaseAndSettle(rig, jobB.id);
      await waitLeasesDrained(rig, [jobA.id, jobB.id]);
    } finally {
      rig.pm.dispose();
    }
  });

  it("写冲突返回结构化 PartnerDispatchBusyError（code=LEASE_BUSY），释放后目录可复用", async () => {
    const rig = await bootLeaseStack();
    try {
      // 写入者先占目录（exclusive_write）。
      const writer = await dispatchHeld(rig, {
        parentThreadId: "thr-lease",
        partnerId: "cli-writer",
        prompt: "写实现",
        cwd: rig.workspace,
      });

      const busyWhileWriting = await dispatchError(rig, {
        parentThreadId: "thr-lease",
        partnerId: "acp-ro-a",
        prompt: "只读审查",
        cwd: rig.workspace,
      });
      expect(busyWhileWriting).toBeInstanceOf(PartnerDispatchBusyError);
      expect((busyWhileWriting as PartnerDispatchBusyError).code).toBe("LEASE_BUSY");

      release(rig, writer.id);
      await withTxRetry(() => rig.pm.waitJob(writer.id));

      // 反向：只读任务在跑（shared_read），写入任务同样被拒并拿到结构化错误码。
      const reader = await dispatchHeld(rig, {
        parentThreadId: "thr-lease",
        partnerId: "acp-ro-a",
        prompt: "只读审查",
        cwd: rig.workspace,
      });
      const busyWhileReading = await dispatchError(rig, {
        parentThreadId: "thr-lease",
        partnerId: "cli-writer",
        prompt: "写实现",
        cwd: rig.workspace,
      });
      expect(busyWhileReading).toBeInstanceOf(PartnerDispatchBusyError);
      expect((busyWhileReading as PartnerDispatchBusyError).code).toBe("LEASE_BUSY");

      release(rig, reader.id);
      await withTxRetry(() => rig.pm.waitJob(reader.id));
      // waitJob 会在行已终态时立刻返回，而租约释放还在收尾；等租约真正排空再断言。
      await waitLeasesDrained(rig, [writer.id, reader.id]);
      expect(await withTxRetry(() => rig.leases.listActiveLeases())).toHaveLength(0);
    } finally {
      rig.pm.dispose();
    }
  });
});
