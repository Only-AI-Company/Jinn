import { createHash } from "node:crypto";
import type { CollaborationSubject, TaskCollaborationRecord } from "@shared/domain";
import type { TaskService } from "../domain/taskService";
import type { PartnerManager } from "../partners/partnerManager";
import { PartnerAssignmentError, PartnerDispatchBusyError } from "../partners/partnerManager";
import type { NodeExecutionSnapshot, TaskRepository } from "../storage/taskRepository";
import { extractWorkflowDelivery } from "./deliveryExtractor";
import { isNodeDispatchReady, type SessionDirective } from "./types";

export const WORKFLOW_ACTOR: CollaborationSubject = { kind: "system", id: "jinn-host", displayName: "Jinn" };
export function wfOpId(kind: string, ...parts: readonly (string | number)[]): string {
  return ["wf", kind, ...parts].join(":");
}
export function wfDigest(key: string): string {
  return createHash("sha256").update(key).digest("hex");
}
const payload = (fields: unknown = {}) => ({ schemaVersion: 1 as const, fields });
const writeKey = (operationId: string) => ({ operationId, requestDigest: wfDigest(operationId), actor: WORKFLOW_ACTOR });

export interface WorkflowContext {
  readonly threadId: string;
  readonly cwd?: string;
  readonly homeDir: string;
  readonly deliveryKind: "code" | "text";
}

export interface CardRunnerDependencies {
  readonly repo: TaskRepository;
  readonly service: TaskService;
  readonly partners: PartnerManager;
  readonly resolveContext: (snap: NodeExecutionSnapshot) => Promise<WorkflowContext>;
  readonly onLeaseBusy?: (taskId: string) => void;
  readonly onEscalation?: (taskId: string, reason: string, occurrence: string, route: "arbitration" | "owner") => Promise<void>;
}

function usableManifest(fields: unknown): boolean {
  if (!fields || typeof fields !== "object" || !("items" in fields)) return false;
  return Array.isArray(fields.items) && fields.items.length > 0 &&
    fields.items.some(item => item && typeof item === "object" && typeof item.ref === "string" && item.ref.trim());
}

export class CardRunner {
  constructor(private readonly deps: CardRunnerDependencies) {}

  async hold(taskId: string, reason: string, kind: "input" | "reconcile" = "input",
    route: "arbitration" | "owner" | "none" = "arbitration"): Promise<void> {
    const card = await this.deps.repo.getCollaboration(taskId);
    if (!card || card.hold === kind) return;
    const key = wfOpId("hold", taskId, "v" + card.definitionVersion, card.revision, kind);
    await this.deps.repo.appendCollaborationEvent({
      taskId, expectedRevision: card.revision, kind: "pause", ...writeKey(key),
      payload: payload({ reason }), snapshotPatch: { hold: kind, holdReason: reason },
    });
    if (route !== "none") await this.deps.onEscalation?.(taskId, reason, key, route);
  }

  /** Each call performs at most one branch. External work is dispatched without waiting for its turn. */
  async advance(snap: NodeExecutionSnapshot): Promise<boolean> {
    const { task, card } = snap;
    if (!card || card.hold !== "none" || card.activeJobId || ["done", "cancelled"].includes(task.status)) return false;
    const { repo, service, partners } = this.deps;
    const version = "v" + card.definitionVersion;

    // A — register a completed execution, then resume delivery routing after a crash.
    if (snap.hasUnprocessedExecuteReceipt || (card.phase === "execute" && card.deliveryEventId)) {
      if (!card.deliveryEventId) {
        if (!snap.latestExecuteJob) { await this.hold(task.id, "执行回执缺失。"); return true; }
        const job = await repo.getPartnerJobRecord(snap.latestExecuteJob.jobId);
        if (!job) { await this.hold(task.id, "执行作业记录缺失。"); return true; }
        const context = await this.deps.resolveContext(snap);
        const answer = await partners.readStoredFullAnswer(job.id);
        let items;
        try {
          items = await extractWorkflowDelivery({ cwd: job.cwd, homeDir: context.homeDir, answer,
            artifacts: job.artifacts, kind: context.deliveryKind });
        } catch (error) {
          await this.hold(task.id, "交付检查失败：" + String(error)); return true;
        }
        if (!items.length) { await this.hold(task.id, "执行结果不完整或没有有效交付。"); return true; }
        const key = wfOpId("delivery", task.id, version, job.id);
        await service.recordCollaborationDelivery({ taskId: task.id, expectedRevision: card.revision,
          ...writeKey(key), items });
        return true;
      }
      if (card.roles.reviewer) {
        const key = wfOpId("req_review", task.id, version, card.deliveryEventId);
        await service.requestCollaborationReview({ taskId: task.id, expectedRevision: card.revision,
          ...writeKey(key), payload: payload() });
        return true;
      }
      return this.safeSettle(snap);
    }

    // B — only persisted readiness can start or dispatch execution.
    if (isNodeDispatchReady(snap)) {
      if (card.phase === "plan") {
        const key = wfOpId("start", task.id, version);
        await service.startCollaboration({ taskId: task.id, expectedRevision: card.revision,
          ...writeKey(key), payload: payload() });
        return true;
      }
      if (card.roles.executor.kind !== "partner") { await this.hold(task.id, "执行者不是伙伴。"); return true; }
      const context = await this.deps.resolveContext(snap);
      const attempt = snap.executeAttempts + 1;
      const key = wfOpId("exec", task.id, version, card.revision, "a" + attempt);
      const prompt = await this.executionPrompt(snap);
      const directive: SessionDirective = snap.resumableSessionRef
        ? { mode: "resume", sessionRef: snap.resumableSessionRef, fallback: "fresh", freshFallbackPrompt: prompt }
        : { mode: "fresh" };
      try {
        await partners.delegateCollaborationTask({ taskId: task.id, jobId: "job-wf-" + wfDigest(key).slice(0, 24),
          partnerId: card.roles.executor.id, parentThreadId: context.threadId, ...(context.cwd ? { cwd: context.cwd } : {}),
          prompt, expectedRevision: card.revision, ...writeKey(key), payload: payload({ mode: "execute" }),
          sessionDirective: directive });
      } catch (error) {
        if (error instanceof PartnerAssignmentError) {
          await this.hold(task.id, error.message, "input", "owner");
          return true;
        }
        if (error instanceof PartnerDispatchBusyError) { this.deps.onLeaseBusy?.(task.id); return false; }
        throw error;
      }
      return true;
    }

    // C — apply a real review receipt once, or settle an already accepted delivery.
    if (card.phase === "review" && (card.verdictEventId || (snap.latestReviewJob?.status === "completed" && snap.latestReviewJob.receiptEventId && !snap.latestReviewConsumed))) {
      if (card.verdictEventId) return this.safeSettle(snap);
      const review = snap.latestReviewJob!;
      const answer = await partners.readStoredFullAnswer(review.jobId);
      const result = await service.applyCollaborationVerdict({ taskId: task.id, jobId: review.jobId,
        answerText: answer?.text ?? "", outputComplete: answer?.outputComplete === true });
      if (result.outcome.status === "invalid" || result.outcome.status === "incomplete") {
        const key = wfOpId("invalid", review.jobId);
        await repo.appendCollaborationEvent({ taskId: task.id, expectedRevision: card.revision,
          kind: "change", ...writeKey(key), payload: payload({ reason: result.outcome.reason }) });
      } else if (result.outcome.status === "reject" && "reworkUsed" in result) {
        const latest = await repo.getCollaboration(task.id);
        if (latest?.hold === "input") {
          await this.deps.onEscalation?.(task.id, latest.holdReason ?? "验收驳回需要归因。", "verdict:" + review.jobId, "arbitration");
        }
        if (latest && latest.hold === "none") {
          const dependencies = await repo.listDependenciesOf(task.id);
          const crossStage = snap.parent && task.stepId && (await Promise.all(dependencies.map(d => repo.get(d.id))))
            .some(dep => dep && dep.parentTaskId === task.parentTaskId && dep.stepId && dep.stepId !== task.stepId);
          if (result.reworkUsed > (result.reworkLimit ?? 3) || crossStage) {
            await this.hold(task.id, crossStage ? "跨阶段验收驳回，需要归因裁决。" : "返工次数超过上限，需要人工核验。");
          }
        }
      } else {
        const latest = await repo.getCollaboration(task.id);
        if (latest?.hold === "input") await this.deps.onEscalation?.(task.id, latest.holdReason ?? "验收需要核验。",
          "verdict:" + review.jobId, "arbitration");
      }
      return true;
    }

    // D — invalid reviews consume a persisted attempt without consuming execution rework.
    if (card.phase === "review" && card.deliveryEventId && !card.verdictEventId) {
      if (card.roles.reviewer?.kind !== "partner") return false;
      if (snap.reviewAttemptsForCurrentDelivery >= 2) {
        await this.hold(task.id, "本次交付的盲审已达到两次上限。"); return true;
      }
      const context = await this.deps.resolveContext(snap);
      const key = wfOpId("review", task.id, card.deliveryEventId, card.revision, "a" + (snap.reviewAttemptsForCurrentDelivery + 1));
      const evidence = snap.latestExecuteJob ? await partners.readWorkflowExecutionEvidence(snap.latestExecuteJob.jobId)
        : "没有可核验的执行工具记录。";
      try {
        await partners.delegateCollaborationTask({ taskId: task.id, jobId: "job-wf-" + wfDigest(key).slice(0, 24),
          partnerId: card.roles.reviewer.id, parentThreadId: context.threadId, ...(context.cwd ? { cwd: context.cwd } : {}),
          prompt: "独立核验本次交付，逐项依据验收条件和实际证据给出裁决。\n" + task.title,
          expectedRevision: card.revision, ...writeKey(key), payload: payload({ mode: "review" }),
          sessionDirective: { mode: "isolated" }, executionEvidence: evidence });
      } catch (error) {
        if (error instanceof PartnerAssignmentError) {
          await this.hold(task.id, error.message, "input", "owner");
          return true;
        }
        if (error instanceof PartnerDispatchBusyError) { this.deps.onLeaseBusy?.(task.id); return false; }
        throw error;
      }
      return true;
    }
    return false;
  }

  private async executionPrompt(snap: NodeExecutionSnapshot): Promise<string> {
    const { task, card } = snap;
    const sections = [task.title, task.description, task.boundaries, task.acceptanceCriteria,
      ...(card?.criteria.items.map(item => item.text) ?? [])].filter(Boolean);
    if (card?.verdictEventId) {
      const verdict = await this.deps.repo.getCollaborationEventById(card.verdictEventId);
      if (verdict) sections.push("上一轮验收反馈：" + JSON.stringify(verdict.payload.fields));
    }
    if (snap.reopenFeedback) sections.push("跨阶段重开反馈：" + snap.reopenFeedback.feedback +
      "\n实证引用：" + snap.reopenFeedback.evidenceRefs.join(", "));
    sections.push('完成后提供完整结果。可用 ```jinn-delivery-v1 围栏内的 JSON 列出交付项，格式为 {"items":[{"kind":"file","path":"相对路径","purpose":"用途"}]}，文本项使用 {"kind":"text","ref":"报告.md","text":"正文","purpose":"用途"}。');
    return sections.join("\n\n");
  }

  private async safeSettle(initial: NodeExecutionSnapshot): Promise<boolean> {
    let snap = initial;
    const original = initial.card as TaskCollaborationRecord;
    for (let attempt = 0; attempt <= 3; attempt++) {
      const card = snap.card;
      if (!card || card.definitionVersion !== original.definitionVersion || card.phase !== original.phase ||
          card.hold !== "none" || card.activeJobId || card.deliveryEventId !== original.deliveryEventId ||
          card.verdictEventId !== original.verdictEventId || snap.task.stepId !== initial.task.stepId ||
          snap.task.parentTaskId !== initial.task.parentTaskId || !snap.stageUnlocked || !snap.allDependenciesDone) return false;
      if (card.roles.reviewer?.kind === "user") return false;
      if (snap.task.stages?.items.length || (await this.deps.repo.listChildren(snap.task.id)).length) {
        await this.hold(snap.task.id, "工作流根任务需要主对话汇总确认。", "input", "owner"); return true;
      }
      if (!card.deliveryEventId) { await this.hold(snap.task.id, "缺少有效交付。"); return true; }
      const event = await this.deps.repo.getCollaborationEventById(card.deliveryEventId);
      const verified = await this.deps.service.verifyCollaborationDelivery(snap.task.id);
      if (event?.kind !== "delivery" || !usableManifest(event.payload.fields) || !verified.ok) {
        await this.hold(snap.task.id, "交付清单为空或哈希复核失败。"); return true;
      }
      if (card.roles.reviewer && !card.verdictEventId) return false;
      const key = wfOpId("settle", snap.task.id, "v" + card.definitionVersion, card.verdictEventId ?? card.deliveryEventId);
      try {
        await this.deps.service.settleCollaboration({ taskId: snap.task.id, expectedRevision: card.revision,
          expectedFlowVersion: snap.parent?.flowVersion, ...writeKey(key), payload: payload(),
          completedNote: "交付与验收已核验。" });
        return true;
      } catch (error) {
        if (!(error instanceof Error) || !error.message.includes("流程版本")) throw error;
        const fresh = await this.deps.repo.getNodeExecutionSnapshot(snap.task.id);
        if (!fresh || attempt === 3) throw error;
        snap = fresh;
      }
    }
    return false;
  }
}
