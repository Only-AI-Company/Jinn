import { realpathSync } from "node:fs";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import type { EventOf } from "@shared/room";
import type { PartnerConfig } from "@shared/domain";
import { PoolAdmissionGate, type GatePermit } from "../domain/admissionGates";
import type { ResourceLeaseCoordinator, ResourceLeaseRecord } from "../domain/resourceLeaseCoordinator";
import {
  PartnerRuntimeRegistry,
  roomPartner,
  selectWorkerModel,
  type PartnerRuntimeContext,
} from "../partners/runtimeRegistry";
import { isMacOsSandboxAvailable } from "../safety/seatbeltSandbox";
import { isPathInsideWorkspaces } from "../safety/pathPolicy";
import { permissionExecutionRevision, permissionPolicyFilePath } from "../safety/permissionPolicy";
import { resolveThreadExecution } from "../pi/threadPaths";
import { AcpKeychainDeniedError } from "../partners/acpClient";
import { classifyInferenceError } from "../pi/inferenceRecovery";
import { runPromptTurn } from "../pi/promptTurn";
import { retireSession } from "../pi/sessionRetire";
import { digest } from "./charter";
import { Journal, projection, question, members } from "./journal";
type Ask = EventOf<"ask">;
type Result = EventOf<"result">;

export function previous(j: Journal, q: Ask, id: string, binding: string) {
  if (q.anonymous || q.original) return null;
  const last = j.events.findLast(
    (e): e is Result => e.type === "result" && e.partner === id && !question(j.events, e.batch).anonymous,
  );
  if (!last?.cursor || last.cursor.binding !== binding || last.seq >= q.seq) return null;
  // The remote session remembers its own output even if the host still withholds the batch.
  const published = new Set(j.events.flatMap((e) => (e.type === "publish" && e.seq < q.seq ? e.results : [])));
  return last.cursor.own.every((key) => published.has(key)) ? last.cursor : null;
}
// External errors may include stderr, session IDs and partial replies. Only persist fixed messages.
export function roomFailureMessage(error: unknown): string {
  if (error instanceof AcpKeychainDeniedError) return error.message;
  const message = error instanceof Error ? error.message : "";
  const { kind } = classifyInferenceError(message);
  if (kind === "auth" || /^\[auth_(?:required|method_unavailable)\]/i.test(message)) {
    return "伙伴在只读环境中无法完成认证。请检查伙伴的登录状态和认证方式后重试。其他回答已保留。";
  }
  if (kind === "quota") return "伙伴的可用额度不足。请等额度恢复或改用其他伙伴。其他回答已保留。";
  return "发言未完成，请检查模型、权限或目录占用后重试。其他回答已保留。";
}

export class RoomRunner {
  private readonly admission = new PoolAdmissionGate(3);
  private readonly runtimes = new PartnerRuntimeRegistry();
  constructor(
    readonly ctx: PartnerRuntimeContext,
    readonly pool: PoolAdmissionGate,
    readonly leases: ResourceLeaseCoordinator,
  ) {}
  partner(id: string): PartnerConfig {
    const p = this.ctx.configStore.getPartner(id);
    if (!p) throw Error("伙伴已移除");
    return roomPartner(p, isMacOsSandboxAvailable());
  }
  async run(j: Journal, q: Ask, id: string, controller: AbortController, notify: () => void) {
    const { signal } = controller;
    const permits: GatePermit[] = [];
    let lease: ResourceLeaseRecord | undefined;
    let heartbeat: (() => void) | undefined;
    let cleanup: boolean | null = true;
    let status: Result["status"] = "failed",
      text = "",
      reason = "";
    let cursor: Result["cursor"] = null;
    const timer = setTimeout(() => controller.abort(), 600000);
    try {
      const candidate = this.partner(id);
      const m = members(j.events);
      if (m.bindings[m.ids.indexOf(id)] !== digest(candidate)) throw Error("成员已变化");
      permits.push(await this.admission.acquire(j.thread, { signal }));
      if (candidate.resourcePoolId) permits.push(await this.pool.acquire(candidate.resourcePoolId, { signal }));
      const { paths, repos, configStore } = this.ctx;
      const thread = await repos.getThread(j.thread);
      if (!thread || thread.state === "archived") throw Error("对话已归档");
      const file = permissionPolicyFilePath(paths.homeDir);
      const revision = permissionExecutionRevision(file, j.thread);
      const scope = await resolveThreadExecution(paths, repos, thread);
      const cwd = realpathSync.native(scope.cwd);
      if (!scope.scratch) {
        if (cwd === "/" || isPathInsideWorkspaces(cwd, [paths.homeDir, paths.userDataDir]))
          throw Error("此目录不能共享");
        const lock = await this.leases.acquire({
          resourcePath: cwd,
          resourceKind: "workspace",
          mode: "shared_read",
          ownerKind: "room_turn",
          ownerId: q.batch + "-" + id,
          parentThreadId: j.thread,
          policy: "block",
        });
        if (!lock.lease || lock.outcome !== "acquired") throw Error("目录占用中");
        lease = lock.lease;
        heartbeat = this.leases.startHeartbeat(lease, {
          intervalMs: 30000,
          ttlMs: 300000,
          onLost: () => controller.abort(),
          onFailure: () => controller.abort(),
        });
      }
      signal.throwIfAborted();
      const p = this.partner(id);
      if (digest(candidate) !== digest(p) || revision !== permissionExecutionRevision(file, j.thread))
        throw Error("配置已变更");
      const binding = digest([cwd, p, revision, q.charter?.digest, configStore.getConfig().activeModel]);
      const prior = previous(j, q, id, binding);
      const full = projection(j.events, q);
      const delta = prior ? projection(j.events, q, prior.through, prior.own) : full;
      const resume = prior && !delta.omitted ? prior : null;
      const prompt = resume ? delta.text : full.text;
      j.start(q, id, binding);
      notify();
      let sessionId: string | null = null,
        continued = false,
        complete = false;
      if (p.runtime === "pi-session") {
        const model = selectWorkerModel(p, this.ctx);
        if (!model) throw Error("模型不可用");
        const session = await this.ctx.sessionFactory.create({
          role: p.role,
          partnerId: id,
          threadId: j.thread,
          model,
          cwd,
          workspaces: [cwd],
          scratch: scope.scratch,
          allowedTools: p.allowedTools,
          sessionManager: SessionManager.inMemory(cwd),
          isolationMode: "room_readonly",
        });
        cleanup = null;
        const cancel = () => {
          void session.abort().catch((e) => console.warn("群聊停止失败", e));
        };
        try {
          signal.addEventListener("abort", cancel, { once: true });
          signal.throwIfAborted();
          const outcome = await runPromptTurn(
            session,
            { text: prompt },
            {
              stopAsked: () => signal.aborted,
              telemetry: {
                threadId: j.thread,
                partnerId: id,
                triggerSource: "partner_job",
                modelId: model.provider + "/" + model.modelId,
                startContextTokens: 0,
                record: (r) => repos.recordRunTelemetry(r),
              },
            },
          );
          text = session.getLastAssistantText() ?? "";
          complete = outcome.status === "completed";
          reason = outcome.status;
        } finally {
          signal.removeEventListener("abort", cancel);
          await retireSession(session);
          cleanup = true;
        }
      } else {
        const adapter = this.runtimes.get(p.runtime);
        if (!adapter?.chatTurn) throw Error("不支持群聊");
        const out = await adapter.chatTurn(
          {
            partner: p,
            persona: p.description,
            localExecution: "sandboxed",
            prompt,
            cwd,
            authorizedRoots: [cwd],
            externalSessionId: resume?.session ?? null,
            modeOverride: null,
            room: {
              freshPrompt: full.text,
              started: () => {
                cleanup = null;
              },
              cleanup: (confirmed) => {
                cleanup = confirmed;
              },
            },
            isCancelled: () => signal.aborted,
            registerCancel: (cancel) => {
              if (signal.aborted) cancel();
              else signal.addEventListener("abort", cancel, { once: true });
            },
          },
          this.ctx,
        );
        text = out.text;
        cleanup = out.receipt?.cleanupConfirmed ?? null;
        complete = out.receipt?.outputComplete === true;
        reason = out.receipt?.stopReason ?? "unknown";
        if (out.receipt?.canResume) sessionId = out.externalSessionId;
        continued = out.receipt?.continuation === "loaded" || out.receipt?.continuation === "resumed";
      }
      text = (await this.ctx.redact!(text)).trim();
      signal.throwIfAborted();
      if (
        complete &&
        text &&
        cleanup === true &&
        revision === permissionExecutionRevision(file, j.thread) &&
        digest(p) === digest(this.partner(id))
      ) {
        status = "ok";
        if (sessionId && !q.original && !q.anonymous)
          cursor = {
            binding,
            session: sessionId,
            through: q.seq,
            own:
              continued && resume
                ? resume.own.filter(
                    (key) => !j.events.some((e) => e.type === "publish" && e.seq <= q.seq && e.results.includes(key)),
                  )
                : [],
          };
      } else if (!text) text = "没有完整回答，请检查伙伴后重试。";
    } catch (error) {
      status = signal.aborted ? "cancelled" : "failed";
      text = signal.aborted ? "发言已停止。" : roomFailureMessage(error);
    } finally {
      clearTimeout(timer);
      heartbeat?.();
      for (const permit of permits.reverse()) permit.release();
      if (lease) {
        const state = await this.leases.releaseAfterCleanup(lease, cleanup === true).catch(() => "reconcile_required");
        if (state !== "released") {
          cleanup = false;
          status = "failed";
          cursor = null;
          text = "未确认资源释放，请核对后再试。其他回答已保留。";
        }
      }
    }
    if (signal.aborted) {
      status = "cancelled";
      cursor = null;
    }
    if (cleanup !== true) text = "未确认执行已停止，请核对后再试。其他回答已保留。";
    j.finish(q, id, status, text, cleanup, cursor, reason);
  }
}
